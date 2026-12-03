const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");

const postinstall = require("../scripts/postinstall");
require("./tmp-helper");

const TMP = require("./tmp-helper");

/**
 * 构造一个最小 ZIP（store 方式，无压缩），成员名可自定义。
 * 用来测「纯 Node 解压」与 zip-slip 防护，不需要外部 zip 工具。
 */
function buildZip(entries) {
  const zlib = require("node:zlib");
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const raw = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data), "utf8");
    // method 8 = deflate（真实 release zip 就是 deflate）；默认 store 便于对照
    const method = e.method === 8 ? 8 : 0;
    const data = method === 8 ? zlib.deflateRawSync(raw) : raw;
    const crc = zlibCrc32(raw);
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(data.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    chunks.push(lfh, nameBuf, data);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(data.length, 20);
    cdh.writeUInt32LE(raw.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);
    central.push(cdh, nameBuf);

    offset += lfh.length + nameBuf.length + data.length;
  }
  const cdBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([Buffer.concat(chunks), cdBuf, eocd]);
}

// 简单的 CRC32（zip 用），表驱动
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function zlibCrc32(buf) {
  let c = 0 ^ -1;
  for (let i = 0; i < buf.length; i++) c = (c >>> 8) ^ CRC_TABLE[(c ^ buf[i]) & 0xff];
  return (c ^ -1) >>> 0;
}

// ── P0-1：sha256 完整性校验 ────────────────────────────────

test("postinstall: EXPECTED_SHA256 常量存在（每个平台的期望 sha256 写死在这里）", () => {
  assert.ok(postinstall.EXPECTED_SHA256 && typeof postinstall.EXPECTED_SHA256 === "object");
  // 表允许为空（未填值 = 拒绝安装的安全默认），但键名必须是资产名形态
  for (const key of Object.keys(postinstall.EXPECTED_SHA256)) {
    assert.match(key, /^BaiduPCS-Go-v\d+\.\d+\.\d+-.+\.zip$/, "资产名形态不对: " + key);
    assert.match(postinstall.EXPECTED_SHA256[key], /^[0-9a-f]{64}$/, "sha256 必须是 64 位 hex");
  }
});

test("postinstall: 表里没有的资产返回 missing（安全默认 → 拒绝安装）", () => {
  // 信任根表已填入官方 8 个平台的哈希（第二批第 1 条），
  // 所以「missing」不再由「表是空的」触发，而是由「这个资产不在表里」触发 ——
  // 后者才是仍然有效的安全默认（表外的资产无法证明完整性 ⇒ 拒绝安装）。
  const r = postinstall.expectedSha256For("BaiduPCS-Go-v4.0.2-windows-arm64.zip", {});
  assert.equal(r.sha256, "");
  assert.equal(r.source, "missing");
  // 表内的资产必须解析出期望值（不再是 missing）
  const known = postinstall.expectedSha256For("BaiduPCS-Go-v4.0.2-windows-x64.zip", {});
  assert.notEqual(known.source, "missing", "表内的资产必须有期望值");
  assert.match(known.sha256, /^[0-9a-f]{64}$/);
});

test("postinstall: 期望 sha256 可用环境变量注入（平台精确优先于通用）", () => {
  const generic = "a".repeat(64);
  const specific = "b".repeat(64);
  const asset = "BaiduPCS-Go-v4.0.2-windows-x64.zip";
  const key = postinstall.assetEnvKey(asset);
  assert.match(key, /^BDP_PCS_SHA256_[0-9A-Z_]+$/);

  const onlyGeneric = postinstall.expectedSha256For(asset, { BDP_PCS_SHA256: generic });
  assert.equal(onlyGeneric.sha256, generic);
  assert.equal(onlyGeneric.source, "env:BDP_PCS_SHA256");

  const both = postinstall.expectedSha256For(asset, { BDP_PCS_SHA256: generic, [key]: specific });
  assert.equal(both.sha256, specific, "平台精确变量应优先");
  assert.equal(both.source, "env:" + key);
});

test("postinstall: 非法 sha256 值被拒绝（不会当成 0 或空串放行）", () => {
  assert.equal(postinstall.normalizeSha256(""), "");
  assert.equal(postinstall.normalizeSha256(null), "");
  assert.equal(postinstall.normalizeSha256("deadbeef"), "", "短值必须拒绝");
  assert.equal(postinstall.normalizeSha256("z".repeat(64)), "", "非 hex 必须拒绝");
  assert.equal(postinstall.normalizeSha256("A".repeat(64)), "a".repeat(64), "大写应归一化为小写");
  assert.equal(postinstall.expectedSha256For("x.zip", { BDP_PCS_SHA256: "nothex" }).sha256, "");
});

test("postinstall: sha256File 算出真实摘要", async () => {
  const dir = TMP.makeTempDir("postinstall-sha256-");
  const file = path.join(dir, "payload.bin");
  const data = Buffer.from("BaiduPCS-Go integrity probe");
  fs.writeFileSync(file, data);
  const got = await postinstall.sha256File(file);
  const want = crypto.createHash("sha256").update(data).digest("hex");
  assert.equal(got, want);
});

test("postinstall: 源码里不再有任何 execSync / shell 命令串拼接", () => {
  const raw = fs.readFileSync(path.join(__dirname, "..", "scripts", "postinstall.js"), "utf8");
  // 只看**代码**：注释里会引用旧写法做对照说明，不能算作调用
  const src = raw
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
  assert.ok(!/execSync\s*\(/.test(src), "postinstall 不应再使用 execSync");
  assert.ok(!/\bexec\s*\(/.test(src), "postinstall 不应再使用 exec");
  // 旧的注入面：把路径拼进 "-Path 'xxx'" 命令串
  assert.ok(!/-Path\s+'/.test(src), "不应把路径拼进单引号命令串");
  // shell 必须显式关闭
  assert.ok(!/shell\s*:\s*true/.test(src), "不得启用 shell");
  // 传给子进程的命令**不能**是模板字符串（那才是「拼命令」）
  assert.ok(!/spawnSync\(\s*`/.test(src), "spawnSync 的命令不能是模板字符串");
});

test("postinstall: PowerShell 兜底把路径作为独立 argv 传入（不经命令串插值）", () => {
  const raw = fs.readFileSync(path.join(__dirname, "..", "scripts", "postinstall.js"), "utf8");
  const m = raw.match(/function extractZipPowerShell[\s\S]*?\n}/);
  assert.ok(m, "应存在 extractZipPowerShell");
  const body = m[0];
  // 路径必须作为数组元素出现，而不是插值进命令文本
  assert.ok(/zipPath,\s*destDir/.test(body), "zipPath/destDir 应作为独立 argv 元素");
  assert.ok(!/\$\{/.test(body), "PowerShell 兜底里不得有任何路径插值");
  assert.ok(/"-NoProfile"/.test(body), "应禁用 profile");
});

// ── P1-5：解压不经 shell + zip-slip 防护 ──────────────────

test("postinstall: 纯 Node 解压可用（不经任何 shell）", () => {
  const dir = TMP.makeTempDir("postinstall-extract-");
  const zipPath = path.join(dir, "pkg.zip");
  const outDir = path.join(dir, "out");
  fs.writeFileSync(
    zipPath,
    buildZip([
      { name: "BaiduPCS-Go-v4.0.2-windows-x64/BaiduPCS-Go.exe", data: "MZ-fake-binary" },
      { name: "BaiduPCS-Go-v4.0.2-windows-x64/README.txt", data: "hello" },
    ])
  );
  assert.equal(postinstall.extractZipPureNode(zipPath, outDir), true);
  const exe = path.join(outDir, "BaiduPCS-Go-v4.0.2-windows-x64", "BaiduPCS-Go.exe");
  assert.equal(fs.readFileSync(exe, "utf8"), "MZ-fake-binary");
  assert.equal(
    fs.readFileSync(path.join(outDir, "BaiduPCS-Go-v4.0.2-windows-x64", "README.txt"), "utf8"),
    "hello"
  );
});

test("postinstall: deflate 压缩的真实形态也能解压（发布包不是 store 方式）", () => {
  const dir = TMP.makeTempDir("postinstall-deflate-");
  const zipPath = path.join(dir, "pkg.zip");
  const outDir = path.join(dir, "out");
  const big = Buffer.alloc(200000, 7);
  fs.writeFileSync(
    zipPath,
    buildZip([
      { name: "BaiduPCS-Go-v4.0.2-windows-x64/BaiduPCS-Go.exe", data: big, method: 8 },
      { name: "BaiduPCS-Go-v4.0.2-windows-x64/README.txt", data: "deflate me".repeat(500), method: 8 },
    ])
  );
  // 压缩后应显著小于原文，证明确实走了 deflate 分支
  assert.ok(fs.statSync(zipPath).size < big.length / 2, "测试夹具应是压缩过的");
  assert.equal(postinstall.extractZipPureNode(zipPath, outDir), true);
  const exe = path.join(outDir, "BaiduPCS-Go-v4.0.2-windows-x64", "BaiduPCS-Go.exe");
  assert.equal(fs.statSync(exe).size, big.length);
  assert.ok(fs.readFileSync(exe).equals(big), "解压内容应与原文逐字节一致");
  assert.equal(
    fs.readFileSync(path.join(outDir, "BaiduPCS-Go-v4.0.2-windows-x64", "README.txt"), "utf8"),
    "deflate me".repeat(500)
  );
});

test("postinstall: 安装路径含单引号 / 空格 / $ 时仍能安全解压（无命令注入）", () => {
  // 旧实现：`powershell -Command \"Expand-Archive -Path '${zipPath}' ...\"`
  // 路径里出现单引号会提前闭合引号，剩余部分被 PowerShell 当代码解析。
  const parent = TMP.makeTempDir("postinstall-quote-");
  const tricky = path.join(parent, "O'Brien $HOME; calc.exe");
  fs.mkdirSync(tricky, { recursive: true });
  const zipPath = path.join(tricky, "pkg's $x.zip");
  const outDir = path.join(tricky, "out dir");
  fs.writeFileSync(zipPath, buildZip([{ name: "a/b.txt", data: "payload" }]));
  assert.equal(postinstall.extractZipPureNode(zipPath, outDir), true);
  assert.equal(fs.readFileSync(path.join(outDir, "a", "b.txt"), "utf8"), "payload");
});

test("postinstall: zip-slip 成员被拒绝（不写到 destDir 之外）", () => {
  assert.equal(postinstall.resolveInside("/tmp/x", "../evil.txt"), null);
  assert.equal(postinstall.resolveInside("/tmp/x", "a/../../evil.txt"), null);
  assert.equal(postinstall.resolveInside("/tmp/x", "/etc/passwd"), null);
  assert.equal(postinstall.resolveInside("/tmp/x", "C:\\Windows\\evil.exe"), null);
  assert.ok(postinstall.resolveInside("/tmp/x", "a/b.txt"));

  const dir = TMP.makeTempDir("postinstall-slip-");
  const zipPath = path.join(dir, "evil.zip");
  const outDir = path.join(dir, "out");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(zipPath, buildZip([{ name: "../escaped.txt", data: "pwn" }]));
  postinstall.extractZipPureNode(zipPath, outDir);
  assert.ok(!fs.existsSync(path.join(dir, "escaped.txt")), "越界成员不得写到 destDir 之外");
  assert.ok(!fs.existsSync(path.join(path.dirname(outDir), "escaped.txt")));
});

test("postinstall: 校验不通过必须删除已下载文件（绝不留在磁盘上）", async () => {
  const dir = TMP.makeTempDir("postinstall-verify-");
  const good = crypto.createHash("sha256").update("payload").digest("hex");

  // 1) 哈希不匹配 → 删除文件 + reason=mismatch
  const zipA = path.join(dir, "a.zip");
  fs.writeFileSync(zipA, "payload");
  const wrong = await postinstall.verifyZipIntegrity(zipA, "0".repeat(64));
  assert.equal(wrong.ok, false);
  assert.equal(wrong.reason, "mismatch");
  assert.equal(fs.existsSync(zipA), false, "校验失败的下载文件必须被删除");
  assert.equal(wrong.actual, good, "应回报实际摘要（便于排查）");

  // 2) 没有期望值 → 同样按失败处理并删除（安全默认）
  const zipB = path.join(dir, "b.zip");
  fs.writeFileSync(zipB, "payload");
  const missing = await postinstall.verifyZipIntegrity(zipB, "");
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, "mismatch");
  assert.equal(fs.existsSync(zipB), false);

  // 3) 哈希正确 → 保留文件
  const zipC = path.join(dir, "c.zip");
  fs.writeFileSync(zipC, "payload");
  const ok = await postinstall.verifyZipIntegrity(zipC, good.toUpperCase());
  assert.equal(ok.ok, true);
  assert.equal(ok.reason, null);
  assert.ok(fs.existsSync(zipC), "校验通过时不得删除");

  // 4) 文件读不到 → read-error（调用方据此给不同提示），且不抛
  const missingFile = await postinstall.verifyZipIntegrity(path.join(dir, "nope.zip"), good);
  assert.equal(missingFile.ok, false);
  assert.equal(missingFile.reason, "read-error");
});
