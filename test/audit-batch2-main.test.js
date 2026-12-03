// 第二批第 6 / 12 / 13 / 20 / 27 / 28 条的回归测试（主会话自办部分）。
//
// 覆盖：
//   · 第 6 条  索引：一次瞬时抽取失败不能被永久记成「已索引」；
//              index prune 必须尊重 scan.partial（扫描不全 ≠ 已删除）。
//   · 第 12 条 ask -p /med 不能命中 /medical/…（路径边界匹配）。
//   · 第 13 条 BDP_HOME / BDP_CONFIG_DIR / BDP_CACHE_DIR 的语义与优先级。
//   · 第 20 条 安全护栏：rm 根目录、put/get 敏感本地路径、MCP bdp_move 确认、
//              用户正则的灾难性回溯防护。
//   · 第 27 条 本仓测试自身不许出现恒真断言 / 无 matcher 的 assert.rejects。
//   · 第 28 条 README 的安全模型必须写清「登录时凭证进 argv」这条残余风险。
//
// 纪律：全程隔离（BDP_CONFIG_DIR / BDP_HOME / BDP_CACHE_DIR 指向仓内 .tmp/），
// 不登录、不碰真实网盘数据、不写真实 ~/.bdp。

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const store = require("../lib/index-store");
const builder = require("../lib/index-builder");
const paths = require("../lib/paths");
const guard = require("../lib/guard");
const { makeTempDir } = require("./tmp-helper");

const ROOT = path.join(__dirname, "..");

function tmpDb() {
  return path.join(makeTempDir("bdp-audit-cfg-"), "idx.db");
}

// ══════════════════════════════════════════════════════════════════
// 第 6 条：索引的正确性
// ══════════════════════════════════════════════════════════════════

test("第 6 条：抽取失败的文件必须被记成「待重试」，不能被永久记成「已索引」", () => {
  const dbPath = tmpDb();
  const h = store.openIndex(dbPath);
  try {
    store.upsertFile(h, {
      path: "/a.txt",
      name: "a.txt",
      size: 10,
      mtime: 1000,
      md5: "m1",
      ext: "txt",
      content: "/a.txt\na.txt\n",
      extractOk: false,
    });
    assert.equal(
      store.needsReindex(h, { path: "/a.txt", size: 10, md5: "m1", mtime: 1000 }),
      true,
      "抽取失败的文件必须重试（修前会被 md5 判成「内容未变」而永久跳过）"
    );
    store.upsertFile(h, {
      path: "/a.txt",
      name: "a.txt",
      size: 10,
      mtime: 1000,
      md5: "m1",
      ext: "txt",
      content: "/a.txt\na.txt\n正文内容",
      extractOk: true,
    });
    assert.equal(
      store.needsReindex(h, { path: "/a.txt", size: 10, md5: "m1", mtime: 1000 }),
      false,
      "抽取成功后应能按 md5 跳过（增量语义不能被破坏）"
    );
  } finally {
    h.close();
  }
});

test("第 6 条：extractOk 默认 true（不传该字段的老调用方行为不变）", () => {
  const dbPath = tmpDb();
  const h = store.openIndex(dbPath);
  try {
    store.upsertFile(h, { path: "/b.txt", name: "b.txt", size: 3, md5: "m2", content: "/b.txt\nb.txt\n正文" });
    assert.equal(
      store.needsReindex(h, { path: "/b.txt", size: 3, md5: "m2", mtime: 1000 }),
      false,
      "未显式标注 extractOk 时应按「已成功抽取」处理"
    );
  } finally {
    h.close();
  }
});

test("第 6 条：index prune 在扫描不完整（partial）时不得删除任何条目", async () => {
  const dbPath = tmpDb();
  const h = store.openIndex(dbPath);
  store.upsertFile(h, { path: "/med/a.txt", name: "a.txt", size: 1, md5: "x", content: "/med/a.txt\na.txt\n内容" });
  store.upsertFile(h, { path: "/other/b.txt", name: "b.txt", size: 1, md5: "y", content: "/other/b.txt\nb.txt\n内容" });
  h.close();

  const dedup = require("../lib/dedup");
  const realScan = dedup.scanFiles;
  dedup.scanFiles = async () => ({
    root: "/",
    files: [{ path: "/other/b.txt", name: "b.txt", size: 1, md5: "y" }],
    dirs: 2,
    failed: 1,
    failedDirs: ["/med"],
    partial: true,
    depthLimit: 12,
    elapsedMs: 1,
  });
  try {
    const r = await builder.pruneIndex("/", { dbPath: dbPath });
    assert.equal(r.partial, true, "partial 必须被报出来");
    assert.equal(r.removed, 0, "扫描不完整时不得删除任何条目（修前会把 /med/a.txt 误删）");
    assert.ok(r.skipped >= 1, "被跳过的条目数要报出来，实际 " + r.skipped);
    assert.match(r.reason, /扫描不完整/, "必须说明为什么没删");
    const h2 = store.openIndex(dbPath);
    try {
      const rows = store.listFiles(h2, { noLimit: true });
      const paths2 = rows.map((x) => x.path).sort();
      assert.deepEqual(paths2, ["/med/a.txt", "/other/b.txt"], "扫描不全时两条索引都应保留");
    } finally {
      h2.close();
    }
  } finally {
    dedup.scanFiles = realScan;
  }
});

test("第 6 条：index prune 在扫描完整时照常删除已不存在的条目", async () => {
  const dbPath = tmpDb();
  const h = store.openIndex(dbPath);
  store.upsertFile(h, { path: "/gone.txt", name: "gone.txt", size: 1, md5: "z", content: "/gone.txt\ngone.txt\n内容" });
  store.upsertFile(h, { path: "/alive.txt", name: "alive.txt", size: 1, md5: "w", content: "/alive.txt\nalive.txt\n内容" });
  h.close();

  const dedup = require("../lib/dedup");
  const realScan = dedup.scanFiles;
  dedup.scanFiles = async () => ({
    root: "/",
    files: [{ path: "/alive.txt", name: "alive.txt", size: 1, md5: "w" }],
    dirs: 1,
    failed: 0,
    failedDirs: [],
    partial: false,
    depthLimit: 12,
    elapsedMs: 1,
  });
  try {
    const r = await builder.pruneIndex("/", { dbPath: dbPath });
    assert.equal(r.partial, false);
    assert.equal(r.removed, 1, "扫描完整时照常删除 1 条");
    assert.deepEqual(r.paths, ["/gone.txt"]);
  } finally {
    dedup.scanFiles = realScan;
  }
});

// ══════════════════════════════════════════════════════════════════
// 第 12 条：ask -p 的目录前缀必须按路径边界匹配
// ══════════════════════════════════════════════════════════════════

test("第 12 条：ask -p /med 不得命中 /medical/…（路径边界匹配）", () => {
  const dbPath = tmpDb();
  const h = store.openIndex(dbPath);
  try {
    store.upsertFile(h, { path: "/med/a.txt", name: "a.txt", content: "/med/a.txt\na.txt\n甘草 内容" });
    store.upsertFile(h, { path: "/medical/b.txt", name: "b.txt", content: "/medical/b.txt\nb.txt\n甘草 内容" });
    store.upsertFile(h, { path: "/medsub/c.txt", name: "c.txt", content: "/medsub/c.txt\nc.txt\n甘草 内容" });
    const hits = store.search(h, "甘草", { dirPrefix: "/med" });
    const hitPaths = hits.map((x) => x.path).sort();
    assert.deepEqual(hitPaths, ["/med/a.txt"], "只有 /med 本身与 /med/… 算命中；/medical 与 /medsub 不算");
    const hits2 = store.search(h, "甘草", { dirPrefix: "/med/" });
    assert.deepEqual(hits2.map((x) => x.path).sort(), ["/med/a.txt"], "带尾斜杠的前缀只命中子路径");
  } finally {
    h.close();
  }
});

test("第 12 条：索引按 profile 隔离（两个账号不得共用一份索引库）", () => {
  const dir = makeTempDir("bdp-audit-cfg-");
  const prevCfg = process.env.BDP_CONFIG_DIR;
  const prevHome = process.env.BDP_HOME;
  try {
    process.env.BDP_CONFIG_DIR = dir;
    process.env.BDP_HOME = dir;
    // 写一个带 activeProfile 的配置
    fs.writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({ activeProfile: "alice", profiles: { alice: { bduss: "a", stoken: "b" } } }),
      "utf-8"
    );
    // 清掉 config 模块缓存，让它重新读配置
    for (const k of Object.keys(require.cache)) {
      if (k.indexOf("lib") >= 0 && /[\\/]lib[\\/](config|index-store)\.js$/.test(k)) {
        delete require.cache[k];
      }
    }
    const store2 = require("../lib/index-store");
    const alice = store2.defaultIndexPath();
    assert.match(alice, /alice\.db$/, "激活 profile alice 时索引应落在 alice.db，实际 " + alice);
    // 显式传 profile 也要可用（不同 profile → 不同文件）
    const bob = store2.defaultIndexPath("bob");
    assert.match(bob, /bob\.db$/);
    assert.notEqual(alice, bob, "不同 profile 不得共用同一份索引库");
    // 显式指定 profile 时不受激活 profile 影响
    assert.match(store2.defaultIndexPath("carol"), /carol\.db$/);
  } finally {
    if (prevCfg === undefined) delete process.env.BDP_CONFIG_DIR; else process.env.BDP_CONFIG_DIR = prevCfg;
    if (prevHome === undefined) delete process.env.BDP_HOME; else process.env.BDP_HOME = prevHome;
    for (const k of Object.keys(require.cache)) {
      if (/[\\/]lib[\\/](config|index-store)\.js$/.test(k)) delete require.cache[k];
    }
  }
});

// ══════════════════════════════════════════════════════════════════
// 第 13 条：目录环境变量的语义与优先级
// ══════════════════════════════════════════════════════════════════

test("第 13 条：三个目录环境变量各有明确语义与优先级", () => {
  const env = {};
  const home = paths.homeDir(env);
  assert.ok(home.endsWith(path.join(".bdp")), "缺省数据根应是 ~/.bdp，实际 " + home);
  assert.equal(paths.configDir(env), home, "未设 BDP_CONFIG_DIR 时配置目录 = 数据根");
  assert.equal(paths.cacheDir(env), path.join(home, "cache"), "未设 BDP_CACHE_DIR 时缓存落在数据根下");
  assert.equal(paths.indexDir(env), path.join(home, "index"), "索引落在数据根下");

  const e2 = { BDP_HOME: "D:/data/bdp" };
  assert.equal(paths.homeDir(e2), path.resolve("D:/data/bdp"));
  assert.equal(paths.configDir(e2), path.resolve("D:/data/bdp"), "BDP_HOME 也应带走配置目录");
  assert.equal(paths.cacheDir(e2), path.resolve("D:/data/bdp/cache"), "BDP_HOME 也应带走缓存目录");

  const e3 = { BDP_CONFIG_DIR: "D:/cfg/bdp" };
  assert.equal(paths.configDir(e3), path.resolve("D:/cfg/bdp"));
  assert.equal(paths.homeDir(e3), path.resolve("D:/cfg/bdp"), "BDP_HOME 未设时数据根 = BDP_CONFIG_DIR");

  const e4 = { BDP_CONFIG_DIR: "D:/cfg", BDP_HOME: "D:/home", BDP_CACHE_DIR: "D:/cache" };
  assert.equal(paths.configDir(e4), path.resolve("D:/cfg"));
  assert.equal(paths.homeDir(e4), path.resolve("D:/home"));
  assert.equal(paths.cacheDir(e4), path.resolve("D:/cache"));
  assert.equal(paths.configFile(e4), path.join(path.resolve("D:/cfg"), "config.json"));
});

test("第 13 条：缓存目录与配置目录与脱敏读的是同一套口径", () => {
  const dir = makeTempDir("bdp-audit-cfg-");
  const prevCfg = process.env.BDP_CONFIG_DIR;
  const prevHome = process.env.BDP_HOME;
  const prevCache = process.env.BDP_CACHE_DIR;
  try {
    process.env.BDP_CONFIG_DIR = dir;
    delete process.env.BDP_HOME;
    delete process.env.BDP_CACHE_DIR;
    const sanitize = require("../lib/sanitize");
    const fn = sanitize._internals && sanitize._internals.currentConfigFile;
    if (typeof fn === "function") {
      assert.equal(fn(), path.join(dir, "config.json"), "脱敏读的配置必须与 CLI 用的是同一个文件");
    }
    assert.equal(paths.cacheDir(), path.join(dir, "cache"), "缓存目录应落在数据根下");
  } finally {
    if (prevCfg === undefined) delete process.env.BDP_CONFIG_DIR; else process.env.BDP_CONFIG_DIR = prevCfg;
    if (prevHome === undefined) delete process.env.BDP_HOME; else process.env.BDP_HOME = prevHome;
    if (prevCache === undefined) delete process.env.BDP_CACHE_DIR; else process.env.BDP_CACHE_DIR = prevCache;
  }
});

// ══════════════════════════════════════════════════════════════════
// 第 20 条：安全护栏
// ══════════════════════════════════════════════════════════════════

test("第 20 条：拒绝删除网盘根目录（/ 与空串）", () => {
  assert.throws(() => guard.assertNotRootRemotePath("/"), /拒绝删除网盘根目录/);
  assert.throws(() => guard.assertNotRootRemotePath(""), /拒绝删除网盘根目录/);
  assert.throws(() => guard.assertNotRootRemotePath("   "), /拒绝删除网盘根目录/);
  assert.throws(() => guard.assertNotRootRemotePath("//"), /拒绝删除网盘根目录/);
  assert.equal(guard.assertNotRootRemotePath("/文档/a.pdf"), true);
  assert.equal(guard.assertNotRootRemotePath("/文档"), true);
});

test("第 20 条：拒绝上传/覆盖凭证类本地文件", () => {
  const dir = makeTempDir("bdp-audit-cfg-");
  // 让「bdp 配置目录」指向这个临时目录（护栏按它判定 engine/ 与 browser-profiles/）
  const prevCfg = process.env.BDP_CONFIG_DIR;
  process.env.BDP_CONFIG_DIR = dir;
  const cfgFile = path.join(dir, "config.json");
  fs.writeFileSync(cfgFile, "{}", "utf8");
  assert.throws(() => guard.assertSafeLocalUpload(cfgFile), /拒绝上传敏感本地文件/);
  assert.throws(() => guard.assertSafeLocalWrite(cfgFile), /拒绝写入敏感本地路径/);
  for (const name of [".env", ".npmrc", "id_rsa", ".git-credentials"]) {
    assert.throws(
      () => guard.assertSafeLocalUpload(path.join(dir, name)),
      /拒绝上传敏感本地文件/,
      name + " 应被拒绝上传"
    );
  }
  const plain = path.join(dir, "report.pdf");
  fs.writeFileSync(plain, "x", "utf8");
  assert.equal(guard.assertSafeLocalUpload(plain), true);
  assert.equal(guard.assertSafeLocalWrite(plain), true);
  // 默认下载落点（<数据根>/downloads）**不得**被自己拒掉
  const dl = path.join(dir, "downloads");
  assert.equal(guard.assertSafeLocalWrite(dl), true, "默认下载目录不应被判为敏感");
  // 但引擎凭证目录与浏览器 profile 目录必须被拒
  assert.throws(
    () => guard.assertSafeLocalWrite(path.join(dir, "engine", "pcs_config.json")),
    /拒绝写入敏感本地路径/
  );
  assert.throws(
    () => guard.assertSafeLocalUpload(path.join(dir, "browser-profiles", "Default", "Cookies")),
    /拒绝上传敏感本地文件/
  );
  if (prevCfg === undefined) delete process.env.BDP_CONFIG_DIR;
  else process.env.BDP_CONFIG_DIR = prevCfg;
});

test("第 20 条：用户正则的灾难性回溯被拦下（ReDoS 护栏）", () => {
  for (const bad of ["(.+)+", "(a*)*", "(a+)+", "(x+x+)+y"]) {
    assert.throws(
      () => guard.safeUserRegExp(bad, "i"),
      /灾难性回溯/,
      "危险正则必须被拦下：" + bad
    );
  }
  assert.equal(guard.safeUserRegExp("^a+b$", "i").test("aab"), true);
  assert.equal(guard.safeUserRegExp("a{1,3}", "").test("aa"), true);
  assert.throws(
    () => guard.safeUserRegExp("a".repeat(guard.MAX_USER_REGEX_LENGTH + 1), ""),
    /正则过长/
  );
  assert.throws(() => guard.safeUserRegExp("(", ""), /正则语法错误/);
});

test("第 20 条：正则护栏接在真正使用用户正则的入口上（name-match 的 regex 模式）", () => {
  const { matchesName } = require("../lib/name-match");
  assert.throws(
    () => matchesName("(.+)+", "aaaa", { mode: "regex" }),
    /灾难性回溯/,
    "regex 模式必须走护栏"
  );
  assert.equal(matchesName("^a+$", "aaa", { mode: "regex" }), true, "正常 regex 仍可用");
});

test("第 20 条：bdp get 拒绝把下载内容写进凭证类本地文件（-o 指向敏感路径）", () => {
  const { spawnSync } = require("node:child_process");
  const dir = makeTempDir("bdp-audit-cfg-");
  const cfg = path.join(dir, "cfg");
  fs.mkdirSync(cfg, { recursive: true });
  fs.writeFileSync(path.join(cfg, "config.json"), JSON.stringify({ ua: "x", pcsPath: "BaiduPCS-Go" }), "utf-8");
  const target = path.join(cfg, "config.json");
  const r = spawnSync(
    process.execPath,
    [path.join(ROOT, "bin", "bdp.js"), "get", "/x.txt", "-o", target, "--json"],
    { encoding: "utf-8", env: Object.assign({}, process.env, { BDP_CONFIG_DIR: cfg, BDP_HOME: dir }) }
  );
  assert.notEqual(r.status, 0, "必须非 0 退出（拒绝写入敏感路径）: " + r.stdout);
  const j = JSON.parse(r.stdout);
  assert.match(j.error, /敏感|拒绝写入/, "错误要说清原因: " + r.stdout);
  // 关键：目标文件不得被改动
  assert.equal(
    fs.readFileSync(target, "utf-8"),
    JSON.stringify({ ua: "x", pcsPath: "BaiduPCS-Go" }),
    "凭证文件必须原封不动"
  );
});

test("第 20 条：MCP bdp_move 必须显式确认（confirm=true）", async () => {
  const mcp = require("../lib/mcp");
  let err = null;
  try {
    await mcp.callTool("bdp_move", { src: "/a.txt", dst: "/b.txt" });
  } catch (e) {
    err = e;
  }
  assert.ok(err, "未确认时必须报错（移动会让源路径消失）");
  assert.equal(err.toolArgumentError, true, "应是参数错误（-32001）");
  assert.match(err.message, /confirm/);
  let err2 = null;
  try {
    await mcp.callTool("bdp_move", { src: "/a.txt", dst: "/b.txt", confirm: "true" });
  } catch (e) {
    err2 = e;
  }
  assert.ok(err2, "confirm 为字符串 true 也必须拒绝");
  assert.match(err2.message, /confirm/);
});

// ══════════════════════════════════════════════════════════════════
// 第 27 条：本仓测试自身不许留弱断言
// ══════════════════════════════════════════════════════════════════

/** 把 assert.xxx( 的实参按顶层逗号切分。 */
function splitTopLevel(body) {
  const parts = [];
  let cur = "";
  let depth = 0;
  let str = null;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (str) {
      cur += c;
      if (c === "\\") { cur += body[++i] || ""; continue; }
      if (c === str) str = null;
      continue;
    }
    if (c === "\"" || c === "'" || c === "`") { str = c; cur += c; continue; }
    if ("([{".indexOf(c) >= 0) { depth++; cur += c; continue; }
    if (")]}".indexOf(c) >= 0) { depth--; cur += c; continue; }
    if (c === "," && depth === 0) { parts.push(cur); cur = ""; continue; }
    cur += c;
  }
  parts.push(cur);
  return parts;
}

/** 取 assert.xxx( 后匹配括号的结束位置。 */
function matchParen(src, i) {
  let d = 1;
  let j = i;
  let str = null;
  while (j < src.length) {
    const c = src[j];
    if (str) {
      if (c === "\\") { j += 2; continue; }
      if (c === str) str = null;
      j++;
      continue;
    }
    if (c === "\"" || c === "'" || c === "`") { str = c; j++; continue; }
    if ("([{".indexOf(c) >= 0) d++;
    else if (")]}".indexOf(c) >= 0) { d--; if (d === 0) return j; }
    j++;
  }
  return -1;
}

const TEST_DIR = path.join(ROOT, "test");

function listTestFiles() {
  return fs.readdirSync(TEST_DIR).filter((f) => f.endsWith(".test.js"));
}

test("第 27 条：测试里不许出现恒真断言（assert.ok(true) 之类）", () => {
  const offenders = [];
  for (const f of listTestFiles()) {
    const src = fs.readFileSync(path.join(TEST_DIR, f), "utf8");
    src.split("\n").forEach((line, i) => {
      const t = line.trim();
      if (/^assert\.ok\(\s*(true|1)\s*\)\s*;?$/.test(t)) {
        offenders.push(f + ":" + (i + 1) + ": " + t);
      }
    });
  }
  assert.deepEqual(offenders, [], "这些断言恒真（删掉实现也照样绿）:\n  " + offenders.join("\n  "));
});

test("第 27 条：assert.rejects / assert.throws 必须带 matcher", () => {
  const offenders = [];
  for (const f of listTestFiles()) {
    const src = fs.readFileSync(path.join(TEST_DIR, f), "utf8");
    const re = /assert\.(rejects|throws)\(/g;
    let m;
    while ((m = re.exec(src))) {
      const line = src.slice(0, m.index).split("\n").length;
      const end = matchParen(src, m.index + m[0].length);
      if (end < 0) continue;
      const parts = splitTopLevel(src.slice(m.index + m[0].length, end));
      if (parts.length < 2) {
        offenders.push(f + ":" + line + " （无 matcher：任意失败都算通过）");
      }
    }
  }
  assert.deepEqual(offenders, [], "这些断言没有 matcher:\n  " + offenders.join("\n  "));
});

test("第 27 条：matcher 不得是「恒真函数」（函数体内没有任何断言）", () => {
  const offenders = [];
  for (const f of listTestFiles()) {
    const src = fs.readFileSync(path.join(TEST_DIR, f), "utf8");
    const re = /assert\.(rejects|throws)\(/g;
    let m;
    while ((m = re.exec(src))) {
      const line = src.slice(0, m.index).split("\n").length;
      const end = matchParen(src, m.index + m[0].length);
      if (end < 0) continue;
      const parts = splitTopLevel(src.slice(m.index + m[0].length, end));
      if (parts.length < 2) continue;
      const matcher = parts.slice(1).join(",").trim();
      const isFn = /=>/.test(matcher) || /function/.test(matcher);
      // 只抓**恒真**的 matcher（函数体就是一个字面量 true / 1 / 空）。
      // 「e => e.errno === 18210」这类虽然没写 assert，但它确实在校验属性，
      // 不是恒真 —— 不在本次整改范围内，不误伤。
      if (isFn && !/assert\.|t\.assert/.test(matcher)) {
        const body = matcher
          .replace(/^\s*(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/, "")
          .replace(/^\s*function\s*\([^)]*\)\s*\{/, "")
          .replace(/\}\s*$/, "")
          .trim();
        if (/^(?:true|1)$/.test(body) || body === "") {
          offenders.push(f + ":" + line + " （matcher 恒真：" + body + "）");
        }
      }
    }
  }
  assert.deepEqual(offenders, [], "这些 matcher 恒真:\n  " + offenders.join("\n  "));
});

// ══════════════════════════════════════════════════════════════════
// 第 28 条：README 必须写清「登录时凭证进 argv」这条残余风险
// ══════════════════════════════════════════════════════════════════

test("第 28 条：README 的安全模型必须写清引擎登录的 argv 残余风险与缓解", () => {
  const md = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  assert.ok(md.indexOf("安全模型") >= 0, "README 应有安全模型章节");
  assert.match(md, /残余风险/, "必须写明这是残余风险");
  assert.match(md, /上游限制/, "必须写明这是上游引擎的限制（本仓无法消除）");
  assert.match(md, /argv/, "必须点明凭证出现在进程命令行参数里");
  assert.match(md, /手动登录/, "必须覆盖「手动登录同样会同步引擎」这条路径");
  assert.match(md, /只在登录命令里出现|仅在登录命令/, "必须给出「只在登录命令里出现」的缓解");
  assert.match(md, /超时即退|超时压到/, "必须给出「超时即退」的缓解");
});

test("第 28 条：README 必须写明 EXPECTED_SHA256 已填入官方哈希（不再是空表）", () => {
  const md = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  assert.match(md, /EXPECTED_SHA256/, "README 的安全模型应提到信任根表");
  const section = md.split("安全模型")[1] || "";
  assert.ok(
    !/空表|尚未配置|待填/.test(section),
    "README 不该再说信任根表是空的（已填入官方 8 个资产的哈希）"
  );
});
