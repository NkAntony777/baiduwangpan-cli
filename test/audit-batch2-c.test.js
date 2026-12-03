/**
 * 审核批次 2 · 第 19 条：多 profile 浏览器登录**共用同一个 Chrome profile**
 *
 * 缺陷（lib/browser-login.js，第 262 行附近）：
 *   ① 所有 profile 共用同一个 Chrome user-data-dir（~/.bdp/browser-profile）
 *      → 第二个账号登录时可能读到第一个账号的 cookie（**账号串味** = 凭证隔离缺陷）；
 *   ② 浏览器调试端口被占用时**不换端口重试**，直接失败。
 *
 * 纪律：
 *   · 本文件**绝不**碰用户的 ~/.bdp —— BDP_CONFIG_DIR / BDP_HOME / BDP_CACHE_DIR
 *     全部指向仓内 .tmp/ 下的隔离目录（makeTempDir("bdp-audit-cfg-")，已登记前缀）。
 *   · **绝不**拉起真实浏览器 —— 端口/启动相关用例全部走**注入的假依赖**
 *     （假 spawn / 假 DevTools 探测 / 假端口探测），不会有 Chrome 被启动。
 *   · 临时目录一律用 test/tmp-store.js 的 makeTempDir（仓内 .tmp/，禁止裸 os.tmpdir()）。
 */
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { makeTempDir } = require("./tmp-helper");

// ── 隔离环境（必须在 require lib/browser-login 之前设好：lib/config.js 在 require 时固定路径）──
const TMP_ROOT = makeTempDir("bdp-audit-cfg-", { scope: "file" });
const CFG_DIR = path.join(TMP_ROOT, "cfg");
const HOME_DIR = path.join(TMP_ROOT, "home");
const CACHE_DIR = path.join(TMP_ROOT, "cache");
for (const d of [CFG_DIR, HOME_DIR, CACHE_DIR]) fs.mkdirSync(d, { recursive: true });
process.env.BDP_CONFIG_DIR = CFG_DIR;
process.env.BDP_HOME = HOME_DIR;
process.env.BDP_CACHE_DIR = CACHE_DIR;

const bl = require("../lib/browser-login");

test.after(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

/** 写测试配置（config.js 每次 load 都重新读盘，测试里可随时切换激活 profile）。 */
function writeConfig(cfg) {
  fs.writeFileSync(path.join(CFG_DIR, "config.json"), JSON.stringify(cfg, null, 2), "utf-8");
}

function internals() {
  return bl._internals || {};
}

/**
 * 对照 shim —— 让本文件在**修前**也能跑起来（好让「修前红」是语义上的真红）。
 *
 * 修前 lib/browser-login.js 根本没有「按 profile 派生目录」这个概念：
 * 所有账号一律用 DEFAULT_PROFILE_DIR（**同一个** Chrome user-data-dir）。
 * 这里显式还原修前行为，于是「profile A 与 B 目录相同」的断言在修前会**如实失败**。
 */
function profileDirFor(name) {
  const i = internals();
  if (typeof i.browserProfileDir === "function") return i.browserProfileDir(name);
  return bl.DEFAULT_PROFILE_DIR; // 修前：所有 profile 共用同一个目录
}

/** 同上：账号上下文（当前激活 profile → 自己的浏览器目录/端口绑定）。 */
function accountContext() {
  const i = internals();
  if (typeof i.resolveAccountContext === "function") return i.resolveAccountContext();
  return { name: null, dir: bl.DEFAULT_PROFILE_DIR, attachPort: 0, binding: { port: 0, profileDir: "" } };
}

/** 假浏览器进程（killed=true ⇒ killBrowser 直接返回，绝不会真的 taskkill）。 */
function fakeProc() {
  return { pid: 999999, killed: true, unref() {}, kill() {} };
}

// ── ① profile 隔离 ──────────────────────────────────────────────────────

test("profile A 与 profile B 拿到的浏览器 profile 目录不同（否则第二个账号会读到第一个账号的 cookie）", () => {
  const dirA = profileDirFor("alpha");
  const dirB = profileDirFor("beta");
  assert.notEqual(
    dirA,
    dirB,
    "不同 profile 必须用不同的 Chrome user-data-dir（修前两者都落在同一个 " +
      bl.DEFAULT_PROFILE_DIR + " → 账号串味）"
  );
});

test("同一 profile 重复登录复用同一个 profileDir（不新建目录冲掉登录态）", () => {
  assert.equal(profileDirFor("alpha"), profileDirFor("alpha"), "同一个 profile 必须稳定映射到同一个目录");
  assert.equal(profileDirFor("alpha"), profileDirFor("alpha"), "重复解析也必须一致");
});

test("profile 名含路径分隔符/.. 时，目录仍落在浏览器 profile 根目录内（路径逃逸防护）", () => {
  const i = internals();
  const root = typeof i.browserProfileRoot === "function"
    ? i.browserProfileRoot()
    : path.dirname(bl.DEFAULT_PROFILE_DIR);
  for (const bad of ["../../evil", "..", "../..", "a/b", "a\\b", "..\\..\\evil", "__proto__", "constructor"]) {
    const dir = profileDirFor(bad);
    const rel = path.relative(root, dir);
    assert.ok(
      rel && !rel.startsWith("..") && !path.isAbsolute(rel),
      "profile 名 " + JSON.stringify(bad) + " 逃出了基目录：" + dir
    );
  }
});

test("浏览器 profile 目录落在数据根（BDP_CONFIG_DIR）内，不写到用户主目录之外的散落位置", () => {
  const dir = profileDirFor("alpha");
  const rel = path.relative(CFG_DIR, dir);
  assert.ok(rel && !rel.startsWith("..") && !path.isAbsolute(rel), "浏览器 profile 目录必须落在数据根内：" + dir);
});

test("激活 profile 决定账号上下文里的浏览器目录：A 与 B 不同，且都与全局账号不同", () => {
  writeConfig({ activeProfile: "alpha", profiles: { alpha: {}, beta: {} } });
  const ctxA = accountContext();
  writeConfig({ activeProfile: "beta", profiles: { alpha: {}, beta: {} } });
  const ctxB = accountContext();
  writeConfig({ profiles: { alpha: {}, beta: {} } });
  const ctxGlobal = accountContext();

  assert.notEqual(ctxA.dir, ctxB.dir, "两个 profile 的浏览器目录必须不同");
  assert.notEqual(ctxA.dir, ctxGlobal.dir, "profile 账号与全局账号也不能共用浏览器目录");
  assert.notEqual(ctxB.dir, ctxGlobal.dir, "profile 账号与全局账号也不能共用浏览器目录");
});

test("新 profile 不接管全局账号正在跑的浏览器（自己的绑定里没有端口就不复用）", () => {
  // 全局账号记着自己在用的浏览器端口/目录；beta 自己**没有**绑定
  writeConfig({
    browserPort: 9444,
    browserProfile: path.join(CFG_DIR, "browser-profiles", "default"),
    profiles: { alpha: {}, beta: {} },
  });
  writeConfig({
    browserPort: 9444,
    browserProfile: path.join(CFG_DIR, "browser-profiles", "default"),
    activeProfile: "beta",
    profiles: { alpha: {}, beta: {} },
  });
  const ctx = accountContext();
  assert.equal(ctx.attachPort, 0, "没有自己的绑定就不能复用（更不能复用别的账号的浏览器）");
});

test("账号自己记录的浏览器端口会被复用（同账号重复登录不再新开浏览器）", () => {
  const own = path.join(CFG_DIR, "browser-profiles", "alpha");
  writeConfig({
    activeProfile: "alpha",
    profiles: { alpha: { browserProfile: own, browserPort: 9445 } },
  });
  const ctx = accountContext();
  assert.equal(ctx.attachPort, 9445, "自己记录的端口应当被复用");
  assert.equal(ctx.dir, own, "自己记录的目录应当被复用");
});

// ── ② 端口冲突换端口重试 ────────────────────────────────────────────────

test("调试端口被占用时换一个端口重试（不是一次就放弃）", async () => {
  const i = internals();
  assert.ok(
    typeof i.launchOrReuse === "function",
    "浏览器会话启动必须提供「端口冲突 → 换端口重试」的能力（修前一次失败就整条报错）"
  );
  const busy = 9101;
  const free = 9102;
  const launched = [];
  let randomCalls = 0;
  const deps = {
    getDevToolsVersion: async () => { throw new Error("没有 DevTools"); },
    isPortAvailable: async (port) => port !== busy,
    launchBrowser: (browser, profileDir, port) => {
      launched.push({ browser, profileDir, port });
      return fakeProc();
    },
    waitForDevTools: async () => {},
    randomPort: () => { randomCalls += 1; return free; },
  };

  const res = await i.launchOrReuse(deps, {
    browser: "fake-chrome",
    profileDir: profileDirFor("alpha"),
    preferredPort: busy,
  });

  assert.equal(res.port, free, "端口被占用时应换一个端口重试");
  assert.equal(launched.length, 1, "只应真正启动一次浏览器");
  assert.equal(launched[0].port, free, "启动时必须用换过的端口");
  assert.equal(randomCalls, 1, "换端口应重新挑一个可用端口");
});

test("端口连续被占用时重试有上限，并给出清晰错误信息", async () => {
  const i = internals();
  assert.ok(typeof i.launchOrReuse === "function", "浏览器会话启动必须提供端口重试能力");
  let randomCalls = 0;
  const deps = {
    getDevToolsVersion: async () => { throw new Error("没有 DevTools"); },
    isPortAvailable: async () => false, // 每个端口都被占用
    launchBrowser: () => { throw new Error("端口被占用时不应启动浏览器"); },
    waitForDevTools: async () => {},
    randomPort: () => { randomCalls += 1; return 9200 + randomCalls; },
  };

  await assert.rejects(
    () =>
      i.launchOrReuse(deps, {
        browser: "fake-chrome",
        profileDir: profileDirFor("alpha"),
        preferredPort: 9200,
      }),
    (err) => {
      assert.match(err.message, /端口/, "错误信息要说清是端口问题：" + err.message);
      assert.match(err.message, /5/, "错误信息要给出重试次数上限：" + err.message);
      return true;
    }
  );
  assert.equal(randomCalls, 4, "重试上限 5 次 = 首次尝试 + 4 次重试");
});

test("端口冲突重试全程不启动真实浏览器（只用注入的假依赖）", async () => {
  const i = internals();
  assert.ok(typeof i.launchOrReuse === "function", "浏览器会话启动必须提供端口重试能力");
  let spawnCalls = 0;
  const deps = {
    getDevToolsVersion: async () => { throw new Error("没有 DevTools"); },
    isPortAvailable: async (port) => port !== 9301,
    launchBrowser: () => { spawnCalls += 1; return fakeProc(); },
    waitForDevTools: async () => {},
    randomPort: () => 9302,
  };
  const res = await i.launchOrReuse(deps, {
    browser: "fake-chrome",
    profileDir: profileDirFor("alpha"),
    preferredPort: 9301,
  });
  assert.equal(spawnCalls, 1);
  assert.equal(res.port, 9302);
});
