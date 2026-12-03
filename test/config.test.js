const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { makeTempDir, TMP_ROOT: TMP_BASE } = require("./tmp-helper");

const configDir = makeTempDir("bdp-config-test-", { scope: "file" });
process.env.BDP_CONFIG_DIR = configDir;
const config = require("../lib/config");

test.after(() => {
  const resolved = path.resolve(configDir);
  assert.ok(resolved.startsWith(path.resolve(TMP_BASE) + path.sep));
  fs.rmSync(resolved, { recursive: true, force: true });
});

test("setAuth replaces all transport-specific authentication state", () => {
  config.save({
    bduss: "old",
    stoken: "old",
    cookie: "BDUSS=stale",
    webTransport: "browser",
    browserProfile: "old-profile",
    browserPort: 9999,
    maxBytes: 2048,
  });

  config.setAuth({ bduss: "new-bduss", stoken: "new-stoken", webTransport: "curl" });

  assert.deepEqual(config.load(), {
    bduss: "new-bduss",
    stoken: "new-stoken",
    webTransport: "curl",
    maxBytes: 2048,
  });
});

test("findPCS discovers binary inside versioned subdirectory", () => {
  const dir = makeTempDir("bdp-pcs-dir-");
  try {
    const sub = path.join(dir, "BaiduPCS-Go-v4.0.2-windows-x64");
    fs.mkdirSync(sub);
    const exe = path.join(sub, "BaiduPCS-Go.exe");
    fs.writeFileSync(exe, "dummy");
    assert.equal(config.findPCSInDir(dir), exe);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolvePcsPath keeps a valid stored absolute path", () => {
  const auto = config.findPCS();
  assert.ok(auto, "auto-discovery should find a binary in this repo");
  assert.equal(config.resolvePcsPath({ pcsPath: auto }), auto);
});

test("resolvePcsPath falls back to auto-discovery when stored absolute path is dead (1.1.0 upgrade loss)", () => {
  const auto = config.findPCS();
  const dead = path.join(TMP_BASE, "no-such-BaiduPCS-Go.exe");
  assert.equal(config.resolvePcsPath({ pcsPath: dead }), auto);
  // 裸命令名（PATH 查找）保持原样
  assert.equal(config.resolvePcsPath({ pcsPath: "BaiduPCS-Go" }), "BaiduPCS-Go");
  assert.equal(config.resolvePcsPath({}), auto);
});

// ---------- profile（多账号）----------
// 每个用例开头显式重置全局配置与激活状态，保证用例间隔离
function resetGlobal(values = {}) {
  config.unsetProfile();
  config.save({ ...values });
}

test("useProfile activates a profile and setAuth writes into it", () => {
  resetGlobal({ bduss: "global-bduss", stoken: "global-stoken", maxBytes: 2048 });

  assert.equal(config.ensureProfile("svip"), "svip");
  assert.equal(config.getProfile(), "svip");
  config.setAuth({ bduss: "svip-bduss", stoken: "svip-stoken", webTransport: "browser" });

  const cfg = config.load();
  assert.equal(cfg.activeProfile, "svip");
  assert.equal(cfg.bduss, "global-bduss", "global bduss untouched");
  assert.equal(cfg.stoken, "global-stoken", "global stoken untouched");
  assert.equal(cfg.maxBytes, 2048, "global maxBytes untouched");
  assert.deepEqual(cfg.profiles.svip, {
    bduss: "svip-bduss",
    stoken: "svip-stoken",
    webTransport: "browser",
  });

  const merged = config.get();
  assert.equal(merged.bduss, "svip-bduss");
  assert.equal(merged.stoken, "svip-stoken");
  assert.equal(merged.webTransport, "browser");
  assert.equal(merged.maxBytes, 2048, "pcsPath/ua/maxBytes stay global");
  assert.equal(config.isLoggedIn(), true);
  config.unsetProfile();
});

test("get(): 激活 profile 时凭证**不继承全局**（profile 是独立账号作用域）", () => {
  resetGlobal({ bduss: "global-bduss", stoken: "global-stoken", cookie: "BDUSS=global-cookie" });
  config.ensureProfile("svip");
  config.setAuth({ bduss: "svip-bduss", stoken: "svip-stoken" });

  const merged = config.get();
  assert.equal(merged.bduss, "svip-bduss");
  // 此前 cookie 会回落到全局 —— 于是「只写了 bduss 的 profile」会拿全局的 stoken
  // 去配对，两条凭证不配套，远端返回莫名其妙的鉴权错误。
  assert.equal(merged.cookie, "", "profile 未设置 cookie 就不继承全局 cookie");
  assert.equal(merged.webTransport, "native", "非凭证字段仍走默认值/全局");
  config.unsetProfile();
});

test("get(): 空 profile 不继承全局凭证（不能显示已登录）", () => {
  resetGlobal({ bduss: "global-bduss", stoken: "global-stoken" });
  config.ensureProfile("fresh");

  const merged = config.get();
  assert.equal(merged.bduss, "", "空 profile 不得继承全局 bduss");
  assert.equal(merged.stoken, "", "空 profile 不得继承全局 stoken");
  assert.equal(config.isLoggedIn(), false, "空 profile 未登录");
  config.unsetProfile();
});

test("profile cannot override global pcsPath/ua/maxBytes (hand-edited profile ignored)", () => {
  resetGlobal({ bduss: "g", stoken: "g", maxBytes: 4096 });
  config.ensureProfile("svip");
  const cfg = config.load();
  cfg.profiles.svip.maxBytes = 9999;
  cfg.profiles.svip.pcsPath = "/fake/path";
  config.save(cfg);

  const merged = config.get();
  assert.equal(merged.maxBytes, 4096);
  assert.notEqual(merged.pcsPath, "/fake/path");
  config.unsetProfile();
});

test("setAuth with active profile preserves other profiles and global fields", () => {
  resetGlobal({ bduss: "g", stoken: "g" });
  config.ensureProfile("svip");
  config.setAuth({ bduss: "svip-bduss", stoken: "svip-stoken" });
  config.ensureProfile("work");
  config.setAuth({ bduss: "work-bduss" });
  config.ensureProfile("svip");
  config.setAuth({ bduss: "svip-bduss2", stoken: "svip-stoken" });

  const cfg = config.load();
  assert.deepEqual(cfg.profiles.work, { bduss: "work-bduss" });
  assert.deepEqual(cfg.profiles.svip, { bduss: "svip-bduss2", stoken: "svip-stoken" });
  assert.equal(cfg.bduss, "g");
  assert.equal(cfg.activeProfile, "svip");
  config.unsetProfile();
});

test("listProfiles returns [{name, bduss?}] in stored order", () => {
  resetGlobal();
  config.ensureProfile("svip");
  config.setAuth({ bduss: "svip-bduss", stoken: "svip-stoken" });
  config.ensureProfile("work");
  config.setAuth({ bduss: "work-bduss" });
  config.ensureProfile("empty");

  // bduss 必须掩码 —— 它就是完整的网盘会话凭据，
  // 而 `bdp profile list --json` 是 Agent 优先调用的接口。
  assert.deepEqual(config.listProfiles(), [
    { name: "svip", bduss: "***set***" },
    { name: "work", bduss: "***set***" },
    { name: "empty" },
  ]);
  assert.equal(config.getProfile(), "empty");
  config.unsetProfile();
});

test("useProfile('') / unsetProfile switch back to global and setAuth writes global again", () => {
  resetGlobal({ bduss: "global-bduss", stoken: "global-stoken" });
  config.ensureProfile("svip");
  config.setAuth({ bduss: "svip-bduss", stoken: "svip-stoken" });
  assert.equal(config.get().bduss, "svip-bduss");

  assert.equal(config.useProfile(""), null);
  assert.equal(config.getProfile(), null);
  assert.equal(config.get().bduss, "global-bduss", "back to global credentials");

  config.setAuth({ bduss: "new-global-bduss", stoken: "new-global-stoken" });
  const cfg = config.load();
  assert.equal(cfg.bduss, "new-global-bduss", "setAuth writes global when no active profile");
  assert.equal(cfg.activeProfile, undefined);
  assert.deepEqual(cfg.profiles.svip, { bduss: "svip-bduss", stoken: "svip-stoken" }, "profiles data kept");
  assert.equal(config.get().bduss, "new-global-bduss");
});

test("useProfile 拒绝不存在的 profile（拼错名报错，不新建也不激活）", () => {
  resetGlobal();
  assert.throws(
    () => config.useProfile("brand-new"),
    (e) => e && e.code === "EBDP_PROFILE_NOT_FOUND",
    "不存在的 profile 必须报错"
  );
  const cfg = config.load();
  assert.deepEqual(cfg.profiles, undefined, "不得静默建出空 profile");
  assert.equal(cfg.activeProfile, undefined, "不得静默激活");
});

test("ensureProfile 才会建号（显式登录路径）", () => {
  resetGlobal();
  assert.equal(config.ensureProfile("brand-new"), "brand-new");
  const cfg = config.load();
  assert.deepEqual(cfg.profiles["brand-new"], {});
  assert.equal(cfg.activeProfile, "brand-new");
  config.unsetProfile();
});

test("profile 名必须合法（拒绝 __proto__ 等危险名与路径穿越）", () => {
  resetGlobal();
  for (const bad of ["__proto__", "constructor", "prototype", "a/b", "..", "", " ", "-x"]) {
    assert.throws(
      () => config.ensureProfile(bad),
      (e) => e && e.code === "EBDP_PROFILE_INVALID_NAME",
      "profile 名 " + JSON.stringify(bad) + " 必须被拒绝"
    );
  }
  const cfg = config.load();
  assert.equal(cfg.profiles, undefined, "非法名不得落进配置");
});

test("no profile configured: get/setAuth behave exactly as before", () => {
  resetGlobal({ bduss: "g", stoken: "s", maxBytes: 1024 });
  assert.equal(config.getProfile(), null);
  assert.deepEqual(config.listProfiles(), []);
  config.setAuth({ bduss: "new-g", stoken: "new-s" });
  assert.deepEqual(config.load(), { bduss: "new-g", stoken: "new-s", maxBytes: 1024 });
  assert.equal(config.get().bduss, "new-g");
});

test("config --set: 白名单键可设置并返回 previous", () => {
  const h = config.setConfig("webTransport", "native");
  assert.equal(h.ok, true);
  assert.equal(h.value, "native");
  assert.equal(config.get().webTransport, "native");
});

test("config --set: 枚举值非法时报错并列出可选值", () => {
  const h = config.setConfig("webTransport", "bogus");
  assert.equal(h.ok, false);
  assert.match(h.error, /取值非法/);
  assert.match(h.error, /native/);
});

test("config --set: 未知键被拒绝并列出可设置项", () => {
  const h = config.setConfig("evilKey", "1");
  assert.equal(h.ok, false);
  assert.match(h.error, /未知配置项/);
  assert.match(h.error, /webTransport/);
});

test("config --set: 非整数被拒绝", () => {
  const h = config.setConfig("maxBytes", "abc");
  assert.equal(h.ok, false);
  assert.match(h.error, /整数/);
});

test("config --set: 凭证类字段不在白名单内", () => {
  for (const k of ["bduss", "stoken", "cookie"]) {
    assert.ok(!config.CONFIG_SETTABLE[k], k + " 不应可设置");
  }
  assert.ok(config.CONFIG_SECRET_KEYS.includes("bduss"));
  assert.ok(config.CONFIG_SECRET_KEYS.includes("stoken"));
});
