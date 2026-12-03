// 本轮安全加固（P1/P2）的回归测试：并发闸门计费、缓存清扫、覆盖保护、
// 路径脱敏口径、Windows ACL 收紧、DEFAULT_UA。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { makeTempDir } = require("./tmp-helper");

// ── 隔离：配置与缓存都落仓内 .tmp/ ────────────────────────────────────
const TMP_CFG = makeTempDir("bdp-hard-cfg-", { scope: "file" });
const TMP_CACHE = makeTempDir("bdp-hard-cache-", { scope: "file" });
process.env.BDP_CONFIG_DIR = TMP_CFG;
process.env.BDP_CACHE_DIR = TMP_CACHE;
fs.writeFileSync(
  path.join(TMP_CFG, "config.json"),
  JSON.stringify({ ua: "test-ua", pcsPath: "BaiduPCS-Go" }),
  "utf-8"
);

// ── Mock http：保留真实实现，只替换群下载相关两个入口 ────────────────
const realHttp = require("../lib/http");
const httpPath = require.resolve("../lib/http");
const mockState = { webJson: null, spawnCollected: null };
const mockHttp = Object.create(realHttp);
// group.js 在模块加载时 `const { getBdstoken } = http` —— 必须在 require 之前替换
mockHttp.getBdstoken = async () => "mock-bdstoken";
mockHttp.webJson = async (...a) => {
  if (!mockState.webJson) throw new Error("webJson not mocked");
  return mockState.webJson(...a);
};
mockHttp.spawnCollected = async (...a) => {
  if (!mockState.spawnCollected) throw new Error("spawnCollected not mocked");
  return mockState.spawnCollected(...a);
};
require.cache[httpPath].exports = mockHttp;

const group = require("../lib/group");
const dedup = require("../lib/dedup");
const mcp = require("../lib/mcp");
const filePerm = require("../lib/file-perm");
const config = require("../lib/config");

const BDP_JS = path.join(__dirname, "..", "bin", "bdp.js");

// ── P2-8：DEFAULT_UA 必须已定义（cfg.ua 为空时也不能抛 ReferenceError）──
test("P2-8: DEFAULT_UA 已定义且为非空字符串", () => {
  assert.equal(typeof realHttp.DEFAULT_UA, "string");
  assert.ok(realHttp.DEFAULT_UA.length > 10, "UA 应是完整串: " + realHttp.DEFAULT_UA);
  assert.ok(/netdisk/i.test(realHttp.DEFAULT_UA), "应是网盘客户端 UA");
});

test("P2-8: cfg.ua 为空时 webJsonAsync 仍发出有效 User-Agent", async () => {
  const realGet = config.get;
  const realFetch = global.fetch;
  const seen = [];
  global.fetch = async (url, init) => {
    seen.push(init && init.headers);
    return new Response(JSON.stringify({ errno: 0 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  config.get = () => Object.assign({}, realGet(), { ua: "" });
  try {
    const data = await realHttp.webJsonAsync("https://pan.baidu.com/api/probe");
    assert.deepEqual(data, { errno: 0 });
  } finally {
    config.get = realGet;
    global.fetch = realFetch;
  }
  assert.equal(seen.length, 1);
  const ua = seen[0]["User-Agent"];
  assert.ok(ua && ua !== "undefined", "UA 不能是 undefined: " + ua);
  assert.equal(ua, realHttp.DEFAULT_UA, "应回落到 DEFAULT_UA");
});

// ── P1-6：并发闸门按扇出系数计费 ──────────────────────────────────────
test("P1-6: 扇出型工具按内部并发占槽位（普通工具 1 个）", () => {
  assert.equal(mcp.toolSlotCost("bdp_ls", {}), 1);
  assert.equal(mcp.toolSlotCost("bdp_dedup", {}), dedup.DEFAULT_CONCURRENCY);
  assert.equal(mcp.toolSlotCost("bdp_organize", {}), dedup.DEFAULT_CONCURRENCY);
  assert.equal(mcp.toolSlotCost("bdp_dedup", { concurrency: 3 }), 3);
  assert.equal(mcp.toolSlotCost("bdp_dedup", { concurrency: 999 }), dedup.MAX_CONCURRENCY);
  assert.equal(mcp.toolSlotCost("bdp_dedup", { concurrency: "abc" }), dedup.DEFAULT_CONCURRENCY);
});

test("P1-6: dedup 默认并发已下调（8 → 4），上限 16", () => {
  assert.equal(dedup.DEFAULT_CONCURRENCY, 4);
  assert.equal(dedup.MAX_CONCURRENCY, 16);
  assert.ok(dedup.DEFAULT_CONCURRENCY <= mcp.MAX_CONCURRENT_TOOLS || mcp.MAX_CONCURRENT_TOOLS < 4);
});

test("P1-6: createGate 按权重计费，排队与释放都正确（权重超上限不死锁）", async () => {
  const gate = mcp.createGate(4);
  assert.equal(await gate.acquire(4), 4);
  assert.equal(gate.inflight, 4);

  let small = false;
  const p = gate.acquire(1).then(() => { small = true; });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(small, false, "满额时小请求应排队");

  gate.release(4);
  await p;
  assert.equal(small, true, "释放后排队者应被唤醒");
  assert.equal(gate.inflight, 1);
  gate.release(1);
  assert.equal(gate.inflight, 0);

  // 权重超过上限 → 夹到上限，不会永久等待
  const huge = await gate.acquire(99);
  assert.equal(huge, 4);
  gate.release(huge);
  assert.equal(gate.inflight, 0);
});

// ── P2-10：群缓存清扫（不再只删被读到的过期条目）──────────────────────
test("P2-10: sweepStaleCacheFiles 按 mtime 删除过期缓存文件", () => {
  const dir = makeTempDir("bdp-hard-sweep-");
  const fresh = path.join(dir, "fresh.json");
  const stale = path.join(dir, "stale.json");
  const notJson = path.join(dir, "keep.txt");
  for (const f of [fresh, stale, notJson]) fs.writeFileSync(f, "{}");
  const old = new Date(Date.now() - 30 * 24 * 3600 * 1000);
  fs.utimesSync(stale, old, old);
  fs.utimesSync(notJson, old, old);

  const stats = group.sweepStaleCacheFiles({ dir, maxAgeMs: 7 * 24 * 3600 * 1000 });
  assert.equal(stats.scanned, 2, "只扫 .json（应扫到 2 个）");
  assert.equal(stats.removed, 1);
  assert.ok(fs.existsSync(fresh), "新文件必须保留");
  assert.equal(fs.existsSync(stale), false, "过期文件必须删除");
  assert.ok(fs.existsSync(notJson), "非缓存文件不动");

  // 目录不存在 → 不抛，返回零计数
  const none = group.sweepStaleCacheFiles({ dir: path.join(dir, "nope") });
  assert.deepEqual({ scanned: none.scanned, removed: none.removed }, { scanned: 0, removed: 0 });
});

// ── P2-11：下载落盘不静默覆盖 ────────────────────────────────────────
test("P2-11: 群文件下载默认拒绝覆盖同名文件，--force 才覆盖", async () => {
  mockState.webJson = async () => ({
    errno: 0,
    list: [{
      dlink: "https://d.pcs.baidu.com/file/1",
      server_filename: "a.txt",
      size: "5",
      isdir: 0,
      fs_id: "1",
      path: "/a.txt",
    }],
  });
  mockState.spawnCollected = async (cmd, args) => {
    const i = args.indexOf("-o");
    fs.writeFileSync(args[i + 1], "hello");
    return { error: null, status: 0, stdout: "", stderr: "" };
  };

  const outDir = makeTempDir("bdp-hard-dl-");
  const target = path.join(outDir, "a.txt");
  fs.writeFileSync(target, "OLD!!");

  await assert.rejects(
    group.downloadFile("1", "1", { outDir, fromUk: "u", msgId: "m" }),
    /已拒绝覆盖/
  );
  assert.equal(fs.readFileSync(target, "utf-8"), "OLD!!", "拒绝覆盖时原文件必须原封不动");

  const r = await group.downloadFile("1", "1", { outDir, fromUk: "u", msgId: "m", force: true });
  assert.equal(r.size, 5);
  assert.equal(fs.readFileSync(target, "utf-8"), "hello", "--force 才允许覆盖");
});

test("P2-11: 群 zip 批量下载同样拒绝覆盖", async () => {
  mockState.webJson = async () => ({ errno: 0, dlink: "https://d.pcs.baidu.com/zip/1" });
  mockState.spawnCollected = async (cmd, args) => {
    const i = args.indexOf("-o");
    fs.writeFileSync(args[i + 1], "ZIPDATA");
    return { error: null, status: 0, stdout: "", stderr: "" };
  };

  const outDir = makeTempDir("bdp-hard-zip-");
  const target = path.join(outDir, "bdp-group-2files.zip");
  fs.writeFileSync(target, "OLD-ZIP");

  await assert.rejects(
    group.downloadFiles("1", ["1", "2"], { outDir, fromUk: "u", msgId: "m" }),
    /已拒绝覆盖/
  );
  assert.equal(fs.readFileSync(target, "utf-8"), "OLD-ZIP");

  const r = await group.downloadFiles("1", ["1", "2"], { outDir, fromUk: "u", msgId: "m", force: true });
  assert.equal(r.count, 2);
  assert.equal(fs.readFileSync(target, "utf-8"), "ZIPDATA");
});

// ── P2-12：本地路径脱敏口径一致（文本分支 == JSON 分支）────────────────
test("P2-12: bdp cache 的文本分支与 JSON 分支都脱敏", () => {
  const cacheDir = makeTempDir("bdp-hard-cacheloc-");
  const env = Object.assign({}, process.env, { BDP_CACHE_DIR: cacheDir, BDP_CONFIG_DIR: TMP_CFG });

  const text = spawnSync(process.execPath, [BDP_JS, "cache"], { encoding: "utf-8", env });
  assert.equal(text.status, 0, text.stderr);
  assert.equal((text.stdout || "").includes(cacheDir), false, "文本分支不得打印未脱敏路径: " + text.stdout);
  assert.ok((text.stdout || "").includes("<local-path>"), "文本分支应出现脱敏标记: " + text.stdout);

  const asJson = spawnSync(process.execPath, [BDP_JS, "cache", "--json"], { encoding: "utf-8", env });
  assert.equal(asJson.status, 0, asJson.stderr);
  const parsed = JSON.parse(asJson.stdout);
  assert.equal(String(parsed.cacheDir).includes(cacheDir), false, "JSON 分支同样不得含原始路径");
  assert.ok(String(parsed.cacheDir).includes("<local-path>"));
});

// ── P1-7：Windows 上 mode:0o600 不生效 → 显式收紧 ─────────────────────
test("P1-7: hardenFileMode 收紧文件权限（POSIX 0600；Windows 走 icacls）", () => {
  const dir = makeTempDir("bdp-hard-perm-");
  const f = path.join(dir, "secret.json");
  fs.writeFileSync(f, "{}", { mode: 0o644 });

  const r = filePerm.hardenFileMode(f, { force: true });
  assert.equal(r.ok, true, "收紧失败: " + JSON.stringify(r));

  if (process.platform !== "win32") {
    assert.equal(fs.statSync(f).mode & 0o777, 0o600, "POSIX 上应是 0600");
  }
  // 不存在的文件不抛
  const missing = filePerm.hardenFileMode(path.join(dir, "nope.json"), { force: true });
  assert.equal(missing.ok, false);
  assert.equal(missing.skipped, true);
});

test("P1-7: config.json 写入后权限被收紧（不再只依赖 mode）", () => {
  config.update({ ua: "perm-probe" });
  const f = path.join(TMP_CFG, "config.json");
  assert.ok(fs.existsSync(f));
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  }
  // 内容仍可读（收紧不是加密）
  const saved = JSON.parse(fs.readFileSync(f, "utf-8"));
  assert.equal(saved.ua, "perm-probe");
});
