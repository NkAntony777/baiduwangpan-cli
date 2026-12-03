// test/audit-batch2-a.test.js —— 第二批审核缺陷 A 组（第 5 条 / 第 17 条）
//
//   #5  PDF / ZIP 解压炸弹：
//       · lib/pdf.js 的 inflateSync / inflateRawSync 以前**没有** maxOutputLength
//         ⇒ 恶意 PDF 内嵌的 deflate 流能膨胀到无限大（进程 OOM）；
//       · lib/preview.js 读 ZIP 成员时对成员大小**无上限**，
//         且超限时错误被 catch 吞掉（静默丢弃整个成员 = 用户只看到「没文字」）。
//   #17 lib/preview.js 的 decodeXmlEntities 是空操作：
//       5 个命名实体（&lt; &gt; &amp; &quot; &apos;）从来没被真正解码过。
//
// 纪律：BDP_CONFIG_DIR / BDP_HOME / BDP_CACHE_DIR 全部指向仓内临时目录
// （makeTempDir + 已登记前缀 bdp-audit-cfg-），绝不碰用户的 ~/.bdp；
// 也不触网 —— lib/http 被 require.cache 注入假实现（Range 从内存假 ZIP 取）。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const crypto = require("node:crypto");

// 装载临时目录清理钩子（afterEach / after / exit / 信号 四道钩子）
const { makeTempDir } = require("./tmp-helper");

// ── 隔离环境（必须在 require lib/preview 之前设好）──
const TMP_ROOT = makeTempDir("bdp-audit-cfg-", { scope: "file" });
const CFG_DIR = path.join(TMP_ROOT, "cfg");
const HOME_DIR = path.join(TMP_ROOT, "home");
const CACHE_DIR = path.join(TMP_ROOT, "cache");
for (const d of [CFG_DIR, HOME_DIR, CACHE_DIR]) fs.mkdirSync(d, { recursive: true });
process.env.BDP_CONFIG_DIR = CFG_DIR;
process.env.BDP_HOME = HOME_DIR;
process.env.BDP_CACHE_DIR = CACHE_DIR;
fs.writeFileSync(
  path.join(CFG_DIR, "config.json"),
  JSON.stringify({ ua: "test-ua", pcsPath: "BaiduPCS-Go", webTransport: "native" }),
  "utf-8"
);

// ── 假 http：Range 请求从内存里的假 ZIP 里切，零真实网络 ──────────
const httpPath = require.resolve("../lib/http");
let currentZip = null;   // 当前对外服务的假 ZIP 字节
const rangeRequests = []; // 记录每一次 Range 请求的字节区间
const mockHttp = {
  API_LIST_PAGE_SIZE: 500,
  getBdstoken: async () => "mock-bdstoken",
  fetchHead: async () => ({ headers: new Map() }),
  fetchRange: async (url, start, end) => {
    rangeRequests.push({ start, end, len: end - start + 1 });
    return currentZip ? currentZip.slice(start, end + 1) : Buffer.alloc(0);
  },
  curlRange: async () => {
    throw new Error("测试里不该走 curl 传输");
  },
  curlConfigFromHeaders: () => "",
  spawnCollected: async () => ({ stdout: "", status: 0 }),
};
require.cache[httpPath] = { id: httpPath, filename: httpPath, loaded: true, exports: mockHttp };

const pdf = require("../lib/pdf");
const zip = require("../lib/zip");
const preview = require("../lib/preview");

/** 64MB —— ZIP 侧 / PDF 侧 / 预览侧共用的解压上限口径 */
const LIMIT = 64 * 1024 * 1024;

// ── 假 ZIP 构造器（中央目录齐全，lib/zip.js 能解析）──────────────
/**
 * @param {Array<{name:string, data?:string|Buffer, declaredSize?:number}>} files
 *        declaredSize：往中央目录里写的「解压后大小」（可谎报，用于模拟目录撒谎的炸弹）
 */
function makeZip(files) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const f of files) {
    const nameBuf = Buffer.from(f.name, "utf-8");
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data || "", "utf-8");
    const comp = zlib.deflateRawSync(data);
    const crc = zlib.crc32 ? zlib.crc32(data) : 0;
    const declared = f.declaredSize != null ? f.declaredSize : data.length;
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(8, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(comp.length, 18);
    lfh.writeUInt32LE(declared, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    chunks.push(lfh, nameBuf, comp);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(declared, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);
    offset += lfh.length + nameBuf.length + comp.length;
  }
  const cdBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, cdBuf, eocd]);
}

// ── 假 PDF 构造器（1 目录 / 2 页树 / 3 页 / 4 内容流）────────────
/**
 * @param {object} opts { contentStream: Buffer, resources?: string, extra?: Array }
 */
function makePdf(opts) {
  const objects = [
    { num: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
    { num: 2, body: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>" },
    {
      num: 3,
      body:
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources " +
        (opts.resources || "<< >>") + " >>",
    },
    { num: 4, stream: opts.contentStream },
  ];
  for (const o of opts.extra || []) objects.push(o);
  objects.sort((a, b) => a.num - b.num);
  const chunks = [Buffer.from("%PDF-1.7\n", "latin1")];
  for (const o of objects) {
    if (o.stream) {
      chunks.push(
        Buffer.from(o.num + " 0 obj\n<< /Length " + o.stream.length + " >>\nstream\n", "latin1"),
        o.stream,
        Buffer.from("\nendstream\nendobj\n", "latin1")
      );
    } else {
      chunks.push(Buffer.from(o.num + " 0 obj\n" + o.body + "\nendobj\n", "latin1"));
    }
  }
  chunks.push(Buffer.from("%%EOF\n", "latin1"));
  return Buffer.concat(chunks);
}

// ══ 第 5 条：PDF / ZIP 解压炸弹 ════════════════════════════════════

test("pdf: 解压上限与 ZIP 侧是同一个常量（64MB，一处定义、多处使用）", () => {
  assert.equal(pdf.MAX_INFLATE_BYTES, zip.MAX_INFLATE_BYTES);
  assert.equal(pdf.MAX_INFLATE_BYTES, LIMIT);
  assert.equal(preview.MAX_MEMBER_BYTES, zip.MAX_INFLATE_BYTES);
});

test("pdf: 内嵌 deflate 内容流解压超过上限时抛错（不做无限膨胀）", () => {
  // 4MB 的数据压成 4KB —— 典型的膨胀型 deflate 流
  const bomb = zlib.deflateSync(Buffer.alloc(4 * 1024 * 1024, 0x41));
  const buf = makePdf({ contentStream: bomb });
  assert.throws(
    () => pdf.extractText(buf, { maxInflateBytes: 64 * 1024 }),
    (err) => {
      assert.match(err.message, /超过上限/, "错误消息要说清是哪个限制");
      assert.match(err.message, /65536/, "错误消息要说清限制是多少");
      assert.match(err.message, /解压炸弹/, "错误消息要点明这是解压炸弹");
      return true;
    }
  );
});

test("pdf: raw deflate 内容流同样受解压上限约束", () => {
  const bomb = zlib.deflateRawSync(Buffer.alloc(4 * 1024 * 1024, 0x41));
  const buf = makePdf({ contentStream: bomb });
  assert.throws(
    () => pdf.extractText(buf, { maxInflateBytes: 64 * 1024 }),
    /超过上限/
  );
});

test("pdf: ToUnicode 字体映射流同样受解压上限约束", () => {
  const bomb = zlib.deflateSync(Buffer.alloc(4 * 1024 * 1024, 0x41));
  const buf = makePdf({
    contentStream: Buffer.from("BT /FT1 12 Tf (x) Tj ET", "latin1"),
    resources: "<< /Font << /FT1 5 0 R >> >>",
    extra: [
      { num: 5, body: "<< /Type /Font /ToUnicode 6 0 R >>" },
      { num: 6, stream: bomb },
    ],
  });
  assert.throws(
    () => pdf.extractText(buf, { maxInflateBytes: 64 * 1024 }),
    /超过上限/
  );
});

test("pdf: 兜底扫描（无文本层时扫全文件流）同样受解压上限约束", () => {
  const bomb = zlib.deflateSync(Buffer.alloc(4 * 1024 * 1024, 0x41));
  const buf = makePdf({
    contentStream: Buffer.from("nothing extractable here", "latin1"),
    extra: [{ num: 6, stream: bomb }],
  });
  assert.throws(
    () => pdf.extractText(buf, { maxInflateBytes: 64 * 1024 }),
    /超过上限/
  );
});

test("pdf: 未超限的正常内容流不受影响（上限不误伤）", () => {
  const buf = makePdf({ contentStream: Buffer.from("BT /FT1 12 Tf (Hello) Tj ET", "latin1") });
  const r = pdf.extractText(buf);
  assert.equal(r.hasText, true);
  assert.match(r.text, /Hello/);
});

test("preview: ZIP 成员声明的解压大小超上限时报错，且成员数据不被下载", async () => {
  // 目录里宣称解压后 8MB（超过注入的 64KB 上限）
  const small = Buffer.from("<w:p><w:t>x</w:t></w:p>", "utf-8");
  // 末尾塞一个 200KB 的填充成员（不可压缩）⇒ 假 ZIP 大于 128KB，
  // 于是「读中央目录尾部」那次请求**不会**顺带覆盖到炸弹成员的数据区。
  const filler = crypto.randomBytes(200 * 1024);
  currentZip = makeZip([
    { name: "word/document.xml", data: small, declaredSize: 8 * 1024 * 1024 },
    { name: "filler.bin", data: filler },
  ]);
  rangeRequests.length = 0;

  const entries = zip.readZipEntries(currentZip);
  const member = entries[0];
  const lfh = zip.parseLocalFileHeader(
    currentZip.slice(member.localOffset, member.localOffset + 30 + 512)
  );
  const dataStart = member.localOffset + lfh.dataOffset;
  const dataEnd = dataStart + member.compSize - 1;

  const result = { path: "/x.docx", type: "zip", truncated: false, size: null };
  const r = await preview.previewZip(
    "/x.docx",
    "https://example.invalid/dlink",
    "docx",
    { size: currentZip.length, maxMemberBytes: 64 * 1024 },
    result
  );

  assert.ok(r.error, "超限成员必须报错，不能静默丢弃");
  assert.match(r.error, /超过上限/, "错误消息要说清是哪个限制");
  assert.match(r.error, /65536/, "错误消息要说清限制是多少");
  assert.match(r.error, /超出 \d+ 字节/, "错误消息要说清超了多少");
  assert.equal(
    rangeRequests.some((q) => q.start === dataStart && q.len === member.compSize),
    false,
    "超限成员的压缩数据不该被下载"
  );
  assert.ok(dataEnd < currentZip.length - 128 * 1024, "填充成员应把炸弹成员挤出尾部窗口");
});

test("preview: 成员实际解压超上限时报错，而不是静默丢弃（中央目录谎报大小）", async () => {
  // 目录谎报解压大小（10 字节），实际解出来 1MB
  // （注意：makeZip 内部会自己 deflate，这里给的是**原始**数据）
  currentZip = makeZip([
    { name: "word/document.xml", data: Buffer.alloc(1024 * 1024, 0x41), declaredSize: 10 },
  ]);
  rangeRequests.length = 0;

  const result = { path: "/x.docx", type: "zip", truncated: false, size: null };
  const r = await preview.previewZip(
    "/x.docx",
    "https://example.invalid/dlink",
    "docx",
    { size: currentZip.length, maxMemberBytes: 64 * 1024 },
    result
  );

  assert.ok(r.error, "实际解压超限必须报错，不能静默丢弃");
  assert.match(r.error, /超过上限/);
  assert.match(r.error, /65536/);
  assert.equal(r.text, undefined, "超限时不能产出半个文件");
});

test("preview: 正常 DOCX 成员仍能正常抽出正文（上限不误伤）", async () => {
  const doc = Buffer.from(
    '<?xml version="1.0"?><w:document><w:body><w:p><w:t>Hello Docx</w:t></w:p></w:body></w:document>',
    "utf-8"
  );
  currentZip = makeZip([{ name: "word/document.xml", data: doc }]);
  rangeRequests.length = 0;

  const result = { path: "/x.docx", type: "zip", truncated: false, size: null };
  const r = await preview.previewZip(
    "/x.docx",
    "https://example.invalid/dlink",
    "docx",
    { size: currentZip.length },
    result
  );

  assert.equal(r.error, undefined);
  assert.match(r.text, /Hello Docx/);
});

test("preview: assertZipMemberWithinLimit 对超限成员抛错，并说清超了多少 / 限制是多少", () => {
  assert.throws(
    () => preview.assertZipMemberWithinLimit({ name: "big.bin", size: LIMIT + 1024, compSize: 100 }),
    (err) => {
      assert.match(err.message, /超过上限/, "要说清是哪个限制");
      assert.match(err.message, new RegExp(String(LIMIT)), "要说清限制是多少");
      assert.match(err.message, /超出 1024 字节/, "要说清超了多少");
      return true;
    }
  );
  // 未超限 → 不抛
  assert.equal(
    preview.assertZipMemberWithinLimit({ name: "ok.bin", size: 10, compSize: 5 }),
    true
  );
});

// ══ 第 17 条：decodeXmlEntities 是空操作 ═══════════════════════════

test("preview: decodeXmlEntities 真正解码 5 个命名实体", () => {
  assert.equal(preview.decodeXmlEntities("&lt;a&gt;"), "<a>");
  assert.equal(preview.decodeXmlEntities("a &amp; b"), "a & b");
  assert.equal(preview.decodeXmlEntities("&quot;q&quot;"), '"q"');
  assert.equal(preview.decodeXmlEntities("&apos;s&apos;"), "'s'");
});

test("preview: decodeXmlEntities 只解码一遍（&amp;lt; 得到字面文本 &lt;）", () => {
  // 先解码 &amp; 再解码 &lt; 会把 &amp;lt; 二次解码成 "<" —— 经典 bug
  assert.equal(preview.decodeXmlEntities("&amp;lt;"), "&lt;");
  assert.equal(preview.decodeXmlEntities("&amp;amp;"), "&amp;");
  assert.equal(preview.decodeXmlEntities("&amp;quot;"), "&quot;");
});

test("preview: decodeXmlEntities 支持数字实体，未知实体原样保留", () => {
  assert.equal(preview.decodeXmlEntities("&#65;&#x42;"), "AB");
  assert.equal(preview.decodeXmlEntities("&unknown;"), "&unknown;");
  assert.equal(preview.decodeXmlEntities("100% & 50%"), "100% & 50%");
});

test("preview: extractDocxText 集成 —— 正文里的 &amp;lt; 不被二次解码", () => {
  const xml = Buffer.from("<w:p><w:t>&amp;lt;</w:t></w:p>", "utf-8");
  assert.equal(preview.extractDocxText(xml), "&lt;");
});
