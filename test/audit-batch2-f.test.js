/**
 * 审核批次 2 · 第 8 / 10 / 11 条（lib/pan.js）
 *
 * 第 8 条：du 的 --depth 按**网盘根 "/" 的绝对深度**算，而 lib/dedup.js 的扫描是
 *          **相对扫描根的深度** —— 同一个 --depth 在 du 与 dedup/index 扫描里含义不同。
 *          要求：du 改成相对深度（与 dedup 对齐）。
 * 第 10 条：① cat/grep 超过 maxBytes 时**静默截断**（返回值与输出里没有任何标记，
 *              Agent 以为读到的是全文）；② 0 字节文件仍发 Range: bytes=0-N →
 *              远端回 416（Range Not Satisfiable）→ 读空文件直接失败。
 *              要求：截断要有显式标记 + 真实总字节数；0 字节文件不发 Range。
 * 第 11 条：tail -n 对以换行结尾的文件多返回一个**伪空行**（末尾 ""）。
 *
 * 纪律：
 *   · 绝不碰用户的 ~/.bdp —— BDP_CONFIG_DIR / BDP_HOME / BDP_CACHE_DIR 全部指向
 *     仓内 .tmp/ 下的隔离目录（makeTempDir("bdp-audit-cfg-")，已登记前缀）。
 *   · 临时目录一律用 test/tmp-store.js 的 makeTempDir（仓内 .tmp/，禁止裸 os.tmpdir()）。
 *   · **绝不真连网**：引擎走假 spawn；HTTP 走假 fetch，但**保留真实的 lib/http.fetchRange**
 *     —— 于是**实际发出的 Range 头**可被观测（第 10 条要验的正是它）。
 *   · 假 fetch 按真实服务端语义工作：Range 起点越界 → 416 Range Not Satisfiable。
 */
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");

const { makeTempDir } = require("./tmp-helper");

// ── 隔离环境（必须在 require lib/pan.js 之前设好：lib/config.js 在 require 时固定路径）──
const TMP_ROOT = makeTempDir("bdp-audit-cfg-", { scope: "file" });
const CFG_DIR = path.join(TMP_ROOT, "cfg");
const HOME_DIR = path.join(TMP_ROOT, "home");
const CACHE_DIR = path.join(TMP_ROOT, "cache");
for (const d of [CFG_DIR, HOME_DIR, CACHE_DIR]) fs.mkdirSync(d, { recursive: true });
process.env.BDP_CONFIG_DIR = CFG_DIR;
process.env.BDP_HOME = HOME_DIR;
process.env.BDP_CACHE_DIR = CACHE_DIR;

// cfg.maxBytes 默认 1MB —— 本次**不改口径**，测试里按需临时改小再改回。
const DEFAULT_MAX_BYTES = 1048576;

function writeConfig(extra) {
  const cfg = Object.assign(
    { ua: "test-ua", pcsPath: "BaiduPCS-Go", webTransport: "native", maxBytes: DEFAULT_MAX_BYTES },
    extra || {}
  );
  fs.writeFileSync(path.join(CFG_DIR, "config.json"), JSON.stringify(cfg, null, 2), "utf-8");
}
writeConfig();

// ── 假网盘状态 ───────────────────────────────────────────────────────────
const disk = {
  files: new Map(),  // path → Buffer（文件正文）
  dirs: new Map(),   // path → 条目数组（{ server_filename, size, isdir }）
  meta: new Map(),   // path → 字节数（引擎 meta 输出的"文件大小"）
  dlinks: new Map(), // dlink URL → path
};
const rangeLog = []; // 实际发出的 Range 请求（url + Range 头）

function resetDisk() {
  disk.files.clear();
  disk.dirs.clear();
  disk.meta.clear();
  disk.dlinks.clear();
  rangeLog.length = 0;
}

/** 放一个文件（正文 + 引擎 meta 大小 + 目录列表项） */
function putFile(remotePath, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf-8");
  disk.files.set(remotePath, buf);
  disk.meta.set(remotePath, buf.length);
  const parent = remotePath.slice(0, remotePath.lastIndexOf("/")) || "/";
  const name = remotePath.slice(remotePath.lastIndexOf("/") + 1);
  const list = disk.dirs.get(parent) || [];
  list.push({ server_filename: name, size: buf.length, isdir: 0 });
  disk.dirs.set(parent, list);
}

// ── 假引擎（BaiduPCS-Go：locate / meta）─────────────────────────────────
function fakeEngineSpawn(cmd, args) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => true;
  let stdout = "";
  const sub = args[0];
  if (sub === "locate") {
    const p = args[1];
    const url = "https://d.example.com/dl/" + encodeURIComponent(p);
    disk.dlinks.set(url, p);
    stdout = "  0  " + url + "\n";
  } else if (sub === "meta") {
    const p = args[1];
    const size = disk.meta.has(p) ? disk.meta.get(p) : 0;
    stdout =
      "  类型              文件\n" +
      "  文件路径          " + p + "\n" +
      "  文件大小          " + size + ", " + (size / 1024).toFixed(2) + "KB\n";
  }
  setImmediate(() => {
    child.stdout.write(stdout);
    child.stdout.end();
    child.emit("close", 0);
  });
  return child;
}

const cpPath = require.resolve("child_process");
const realCp = require("child_process");
require.cache[cpPath] = {
  id: cpPath,
  filename: cpPath,
  loaded: true,
  exports: Object.assign({}, realCp, { spawn: fakeEngineSpawn }),
};

// ── 假 HTTP 服务器（观测实际发出的 Range 头；越界 → 416）────────────────
function makeResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status: status,
    headers: { get: () => null },
    arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
    text: async () => body.toString("utf-8"),
  };
}

globalThis.fetch = async function fakeFetch(url, init) {
  const headers = (init && init.headers) || {};
  const range = headers.Range || headers.range || null;
  const key = String(url);
  rangeLog.push({ url: key, range: range || null });
  const p = disk.dlinks.get(key);
  if (p === undefined) return makeResponse(404, Buffer.alloc(0));
  const buf = disk.files.get(p) || Buffer.alloc(0);
  const size = buf.length;
  let start = 0;
  let end = size - 1;
  const m = /^bytes=(\d+)-(\d*)$/.exec(range || "");
  if (m) {
    start = parseInt(m[1], 10);
    end = m[2] === "" ? size - 1 : parseInt(m[2], 10);
  }
  // 真实服务端语义：起点越界（0 字节文件 / 起点 ≥ 文件长度）→ 416 Range Not Satisfiable
  if (size === 0 || start >= size) return makeResponse(416, Buffer.alloc(0));
  if (end > size - 1) end = size - 1;
  return makeResponse(206, buf.slice(start, end + 1));
};

// ── Mock lib/http：webJson / getBdstoken 走假实现，**fetchRange 保持真实** ──
// （真实 fetchRange 才会按 start/end 组装 Range 头 → 才有"实际发出的 Range"可观测）
const httpPath = require.resolve("../lib/http");
const realHttp = require(httpPath);
require.cache[httpPath] = {
  id: httpPath,
  filename: httpPath,
  loaded: true,
  exports: Object.assign({}, realHttp, {
    getBdstoken: async () => "mock-bdstoken",
    webJson: async (url) => {
      const m = /[?&]dir=([^&]*)/.exec(String(url));
      const dir = m ? decodeURIComponent(m[1]) : "/";
      const list = disk.dirs.get(dir) || [];
      return {
        errno: 0,
        list: list.map((e) => ({
          server_filename: e.server_filename,
          size: e.size,
          isdir: e.isdir,
          path: (dir === "/" ? "" : dir) + "/" + e.server_filename,
        })),
      };
    },
  }),
};

const pan = require("../lib/pan");

/** 实际发出的 Range 请求条数 */
function rangeCount() {
  return rangeLog.filter((r) => r.range).length;
}

test.beforeEach(() => {
  resetDisk();
  writeConfig();
});

// ── 第 8 条：du 的 --depth 必须是**相对扫描根**的深度 ─────────────────────

test("第8条: du 的 --depth 相对扫描根（/a/b 的直接子目录也要扫到，修前按绝对深度只扫一层）", async () => {
  disk.dirs.set("/a/b", [{ server_filename: "x", size: 0, isdir: 1 }]);
  disk.dirs.set("/a/b/x", [
    { server_filename: "f.bin", size: 100, isdir: 0 },
    { server_filename: "y", size: 0, isdir: 1 },
  ]);
  disk.dirs.set("/a/b/x/y", [{ server_filename: "g.bin", size: 500, isdir: 0 }]);

  const r = await pan.du("/a/b", { depth: 1 });
  assert.equal(
    r.size,
    100,
    "相对深度 1：/a/b 的直接子目录 /a/b/x 应被扫到（修前按网盘根绝对深度 → /a/b/x 的绝对深度 3 > 1 → 封顶 → size 0）"
  );
  const x = r.children.find((c) => c.name === "x");
  assert.ok(x, "children 应包含 x");
  assert.equal(x.capped, false, "相对深度 1 下 /a/b/x 不该被封顶");
  assert.equal(x.size, 100, "/a/b/x 的内容应计入");

  const r2 = await pan.du("/a/b", { depth: 2 });
  assert.equal(r2.size, 600, "相对深度 2：/a/b/x/y 也应被扫到");
});

test("第8条: du 的深度字段自洽（depthLimit 相对扫描根，带 depthBase/depthMode）", async () => {
  disk.dirs.set("/a/b", [{ server_filename: "x", size: 0, isdir: 1 }]);
  disk.dirs.set("/a/b/x", [{ server_filename: "f.bin", size: 100, isdir: 0 }]);

  const r = await pan.du("/a/b", { depth: 1 });
  assert.equal(r.depthRequested, 1);
  assert.equal(r.depthLimit, 1);
  assert.equal(r.depthCapped, false);
  assert.equal(r.depthBase, "/a/b", "深度基准必须是扫描根（相对深度的起点）");
  assert.equal(r.depthMode, "relative", "必须自报深度口径是相对深度");
});

test("第8条: 扫描根为 / 时 du 的深度口径不变（回归护栏）", async () => {
  disk.dirs.set("/", [
    { server_filename: "a.txt", size: 100, isdir: 0 },
    { server_filename: "big", size: 0, isdir: 1 },
  ]);
  disk.dirs.set("/big", [
    { server_filename: "x.bin", size: 500, isdir: 0 },
    { server_filename: "sub", size: 0, isdir: 1 },
  ]);
  disk.dirs.set("/big/sub", [{ server_filename: "deep.bin", size: 300, isdir: 0 }]);

  const r = await pan.du("/", { depth: 1 });
  assert.equal(r.size, 600, "depth=1：/ 与 /big 的直接文件计入，/big/sub 封顶");
  const r3 = await pan.du("/", { depth: 3 });
  assert.equal(r3.size, 900, "depth=3：三层都扫到");
});

// ── 第 10 条：截断必须显式标记；0 字节文件不得发 Range ───────────────────

test("第10条: cat 超过 maxBytes 时返回值必须带 truncated 标记与真实总字节数", async () => {
  putFile("/big.txt", "x".repeat(100));

  const text = await pan.cat("/big.txt", 10);
  assert.ok(text.indexOf("[truncated]") >= 0, "截断必须有显式标记，实际: " + JSON.stringify(text));
  assert.ok(text.indexOf("共 100 字节") >= 0, "标记必须给出真实总字节数，实际: " + JSON.stringify(text));
  assert.ok(text.indexOf("已读 10 字节") >= 0, "标记必须给出已读字节数，实际: " + JSON.stringify(text));
  assert.ok(text.indexOf("xxxx") === 0, "正文仍应在前，实际: " + JSON.stringify(text));
});

test("第10条: cat 的结构化返回带 truncated / totalBytes / readBytes", async () => {
  putFile("/big.txt", "x".repeat(100));

  const r = await pan.catDetailed("/big.txt", 10);
  assert.equal(r.truncated, true, "必须自报被截断");
  assert.equal(r.totalBytes, 100, "totalBytes 必须是真实总大小");
  assert.equal(r.readBytes, 10, "readBytes 必须是实际读到的字节数");
  assert.ok(r.content.indexOf("[truncated]") >= 0, "文本内容里也要能看到标记");
});

test("第10条: 未超限时不得出现截断标记", async () => {
  putFile("/small.txt", "hello");

  const text = await pan.cat("/small.txt", 1024);
  assert.equal(text, "hello", "未截断时内容必须原样返回");
  assert.equal(text.indexOf("[truncated]"), -1, "未截断不得出现标记");
});

test("第10条: 0 字节文件 cat 不发 Range（远端会回 416），且返回空内容", async () => {
  putFile("/empty.txt", "");

  const text = await pan.cat("/empty.txt");
  assert.equal(text, "", "0 字节文件应返回空内容");
  assert.equal(rangeCount(), 0, "0 字节文件不该发任何 Range 请求，实际: " + JSON.stringify(rangeLog));
});

test("第10条: 0 字节文件 peek 不发 Range", async () => {
  putFile("/empty.txt", "");

  const info = await pan.peek("/empty.txt");
  assert.equal(info.size, 0);
  assert.equal(rangeCount(), 0, "0 字节文件不该发任何 Range 请求，实际: " + JSON.stringify(rangeLog));
});

test("第10条: 0 字节文件 grep 不发 Range", async () => {
  putFile("/empty.txt", "");

  const matches = await pan.grep("x", "/empty.txt");
  assert.deepEqual(matches, [], "0 字节文件没有匹配项");
  assert.equal(rangeCount(), 0, "0 字节文件不该发任何 Range 请求，实际: " + JSON.stringify(rangeLog));
});

test("第10条: grep 读全文被 maxBytes 截断时返回值必须带标记与真实总字节数", async () => {
  writeConfig({ maxBytes: 20 });
  putFile("/many.txt", "hit\n".repeat(50)); // 200 字节

  const r = await pan.grepDetailed("hit", "/many.txt");
  assert.equal(r.truncated, true, "必须自报被截断");
  assert.equal(r.totalBytes, 200, "totalBytes 必须是真实总大小");
  assert.equal(r.readBytes, 20, "readBytes 必须是实际读到的字节数");

  // 文本通道：grep 的返回值（CLI 逐条打印 content）末尾必须能看到标记
  const arr = await pan.grep("hit", "/many.txt");
  const last = arr[arr.length - 1];
  assert.ok(last && last.marker === true, "grep 返回值末尾必须带截断标记条目");
  assert.ok(last.content.indexOf("[truncated]") >= 0, "标记内容必须在末尾条目里");
  assert.ok(last.content.indexOf("共 200 字节") >= 0, "标记必须给出真实总字节数");
});

test("第10条: grep 未超限时不得出现截断标记", async () => {
  putFile("/few.txt", "hit\nhit\n");

  const arr = await pan.grep("hit", "/few.txt");
  for (const m of arr) {
    assert.notEqual(m.marker, true, "未截断不得出现标记条目");
  }
  const r = await pan.grepDetailed("hit", "/few.txt");
  assert.equal(r.truncated, false);
});

// ── 第 11 条：tail -n 不得多出末尾伪空行 ────────────────────────────────

test("第11条: tail -n 2 对以换行结尾的文件必须恰好返回 2 行（不含末尾伪空行）", async () => {
  putFile("/lines.txt", "l1\nl2\nl3\n");

  const lines = await pan.tail("/lines.txt", 2);
  assert.deepEqual(lines, ["l2", "l3"], '修前会返回 ["l3", ""]（末尾空串是换行切出来的伪行）');
  assert.equal(lines.length, 2, "返回行数必须恰好等于 n");
});

test("第11条: 文件不以换行结尾时最后一行是真实内容，必须保留", async () => {
  putFile("/lines2.txt", "l1\nl2\nl3");

  const lines = await pan.tail("/lines2.txt", 2);
  assert.deepEqual(lines, ["l2", "l3"]);
});

test("第11条: 行数不足 n 时少给，不补空串", async () => {
  putFile("/few.txt", "l1\nl2\n");

  const lines = await pan.tail("/few.txt", 5);
  assert.deepEqual(lines, ["l1", "l2"]);
  assert.equal(lines.length, 2);
});

test("第11条: 行数多于 n 时恰好给 n 行", async () => {
  const body = Array.from({ length: 10 }, (_, i) => "l" + (i + 1)).join("\n") + "\n";
  putFile("/ten.txt", body);

  const lines = await pan.tail("/ten.txt", 3);
  assert.deepEqual(lines, ["l8", "l9", "l10"]);
  assert.equal(lines.length, 3);
});

test("第11条: 文件末尾本来就有空行时，空行是真实内容，必须保留", async () => {
  putFile("/blank.txt", "l1\nl2\nl3\n\n");

  const lines = await pan.tail("/blank.txt", 2);
  assert.deepEqual(lines, ["l3", ""], "末尾的真实空行要保留，只去掉换行切出来的伪行");
});
