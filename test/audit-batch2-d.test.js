// 审核批次 2 · 缺陷 21 / 22 的回归测试
//
// 21：skills/baiduwangpan/scripts/setup.ps1|setup.sh 拿**已脱敏**的 pcsPath 去做存在性判断
//     （`bdp config --json` 输出的 pcsPath 是 <local-path> 占位符）
//     ⇒ Test-Path / -x 恒为假 ⇒ 引擎检测逻辑**从未真正生效**（永远报「未检测到」）。
// 22：scripts/sync-global.ps1 的同步清单过期（只剩 7 个文件，bin/、lib/、postinstall.js 都不在）
//     ⇒ 同步过去的全局副本是残缺的、跑不起来。
//
// 纪律（与本仓其它测试一致）：
//   · 临时目录一律用 test/tmp-store.js 的 makeTempDir（登记在册、结束必删）；
//   · 不碰用户 ~/.bdp（不设 BDP_CONFIG_DIR 以外的任何用户目录写入）；
//   · 不联网、不登录、不碰真实网盘数据；
//   · **绝不真的往全局目录同步**：sync-global.ps1 的演练一律指向仓内临时目录；
//   · 假 bdp / 假 npm 只落在临时目录里，PATH 只在子进程里临时前置。
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { makeTempDir } = require("./tmp-helper");

const ROOT = path.join(__dirname, "..");
const SETUP_PS1 = path.join(ROOT, "skills", "baiduwangpan", "scripts", "setup.ps1");
const SETUP_SH = path.join(ROOT, "skills", "baiduwangpan", "scripts", "setup.sh");
const SYNC_PS1 = path.join(ROOT, "scripts", "sync-global.ps1");

// ── 小工具 ─────────────────────────────────────────────────────────
const ANSI_RE = /\u001b\[[0-9;]*[A-Za-z]/g;
function stripAnsi(s) {
  return String(s === null || s === undefined ? "" : s).replace(ANSI_RE, "");
}
function hasCommand(cmd, args) {
  const r = spawnSync(cmd, args || ["--version"], { encoding: "utf-8", timeout: 60000 });
  return !r.error && r.status === 0;
}
const HAS_PWSH = hasCommand("pwsh", ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.Major"]);
const HAS_BASH = hasCommand("bash", ["-c", "exit 0"]);

/** 递归列出某目录下的全部文件（相对路径，正斜杠分隔）。 */
function listFilesUnder(relDir) {
  const out = [];
  const abs = path.join(ROOT, relDir);
  if (!fs.existsSync(abs)) return out;
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else out.push(path.relative(ROOT, full).split(path.sep).join("/"));
    }
  };
  walk(abs);
  return out.sort();
}

/** 递归列出某绝对目录下的全部文件（相对该目录，正斜杠分隔）。 */
function listFilesUnderAbs(absDir) {
  const out = [];
  if (!fs.existsSync(absDir)) return out;
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else out.push(path.relative(absDir, full).split(path.sep).join("/"));
    }
  };
  walk(absDir);
  return out.sort();
}

// ── 假 CLI（bdp / npm）──────────────────────────────────────────────
// 只在临时目录里，且只对子进程生效；PATH 前置只发生在子进程 env 里。
const FAKE_BDP_JS = [
  '"use strict";',
  'const fs = require("fs");',
  'const argv = process.argv.slice(2);',
  'const cmd = argv[0] || "";',
  'const logFile = process.env.BDP_FAKE_CLI_LOG || "";',
  'if (logFile) { try { fs.appendFileSync(logFile, "bdp " + argv.join(" ") + "\\n", "utf8"); } catch (e) {} }',
  'if (cmd === "config") {',
  '  process.stdout.write(JSON.stringify({',
  '    pcsPath: process.env.BDP_FAKE_PCS_PATH || "<local-path>",',
  '    configFile: "<local-path>",',
  '    bduss: "***set***", stoken: "***set***", ok: true,',
  '  }) + "\\n");',
  '  process.exit(0);',
  '}',
  'if (cmd === "doctor") {',
  '  const ok = process.env.BDP_FAKE_ENGINE_OK === "1";',
  '  process.stdout.write(JSON.stringify({',
  '    ok: true,',
  '    login: { ok: true },',
  '    config: { ok: true, detail: "配置可读" },',
  '    engine: { ok: ok, detail: ok ? "引擎可启动" : "引擎文件不存在", source: "auto" },',
  '    index: { present: false, files: 0, fresh: false, detail: "索引是空的" },',
  '    warnings: [],',
  '  }) + "\\n");',
  '  process.exit(0);',
  '}',
  'if (cmd === "whoami") {',
  '  process.stdout.write(JSON.stringify({ loggedIn: true, ok: true }) + "\\n");',
  '  process.exit(0);',
  '}',
  'process.exit(0);',
].join("\n");

const FAKE_NPM_JS = [
  '"use strict";',
  'const fs = require("fs");',
  'const argv = process.argv.slice(2);',
  'const logFile = process.env.BDP_FAKE_CLI_LOG || "";',
  'if (logFile) { try { fs.appendFileSync(logFile, "npm " + argv.join(" ") + "\\n", "utf8"); } catch (e) {} }',
  'if (argv[0] === "root") {',
  '  process.stdout.write((process.env.BDP_FAKE_NPM_ROOT || "") + "\\n");',
  '  process.exit(0);',
  '}',
  'if (argv[0] === "install" || argv[0] === "i" || argv[0] === "uninstall") {',
  '  process.stderr.write("fake npm: 拒绝执行 " + argv.join(" ") + "\\n");',
  '  process.exit(1);',
  '}',
  'process.exit(0);',
].join("\n");

/** 在临时目录里造一套假 bdp / 假 npm，并返回该目录。 */
function makeFakeCliDir() {
  const dir = makeTempDir("bdp-audit-cfg-");
  fs.writeFileSync(path.join(dir, "fake-bdp.js"), FAKE_BDP_JS, "utf8");
  fs.writeFileSync(path.join(dir, "fake-npm.js"), FAKE_NPM_JS, "utf8");
  // Windows 启动器（cmd）
  fs.writeFileSync(path.join(dir, "bdp.cmd"), '@echo off\r\nnode "%~dp0fake-bdp.js" %*\r\n', "ascii");
  fs.writeFileSync(path.join(dir, "npm.cmd"), '@echo off\r\nnode "%~dp0fake-npm.js" %*\r\n', "ascii");
  // POSIX 启动器（sh）
  fs.writeFileSync(
    path.join(dir, "bdp"),
    '#!/usr/bin/env bash\nexec node "$(dirname "$0")/fake-bdp.js" "$@"\n',
    "utf8"
  );
  fs.writeFileSync(
    path.join(dir, "npm"),
    '#!/usr/bin/env bash\nexec node "$(dirname "$0")/fake-npm.js" "$@"\n',
    "utf8"
  );
  try {
    fs.chmodSync(path.join(dir, "bdp"), 0o755);
    fs.chmodSync(path.join(dir, "npm"), 0o755);
  } catch (e) {
    /* Windows 上没有可执行位 —— cmd 启动器仍然可用 */
  }
  return dir;
}

/** 假 npm 的 global root（默认空目录 ⇒ 脚本找不到已安装的 CLI 包）。 */
function makeEmptyNpmRoot(fakeDir) {
  const root = path.join(fakeDir, "npm-root");
  fs.mkdirSync(root, { recursive: true });
  return root;
}

/** 造一个「已安装的 CLI 包」：lib/config.js + 包根下的 BaiduPCS-Go.exe。 */
function makeInstalledCliPackage(npmRoot, engineFileName) {
  const pkg = path.join(npmRoot, "baiduwangpan-cli");
  fs.mkdirSync(path.join(pkg, "lib"), { recursive: true });
  fs.writeFileSync(
    path.join(pkg, "lib", "config.js"),
    [
      '"use strict";',
      'const path = require("path");',
      'module.exports = {',
      '  get: function () {',
      '    return { pcsPath: path.join(__dirname, "..", ' + JSON.stringify(engineFileName) + ') };',
      '  },',
      '};',
    ].join("\n"),
    "utf8"
  );
  const engine = path.join(pkg, engineFileName);
  fs.writeFileSync(engine, "fake engine", "utf8");
  return engine;
}

/** 子进程 env：PATH 前置假 CLI 目录 + 假 npm 的 global root。 */
function fakeEnv(fakeDir, extra) {
  const env = Object.assign({}, process.env, {
    PATH: fakeDir + path.delimiter + (process.env.PATH || ""),
    BDP_FAKE_CLI_LOG: path.join(fakeDir, "cli.log"),
    BDP_FAKE_NPM_ROOT: makeEmptyNpmRoot(fakeDir),
    BDP_FAKE_ENGINE_OK: "0",
    BDP_FAKE_PCS_PATH: "<local-path>",
  });
  delete env.BDP_ENGINE_PATH;
  return Object.assign(env, extra || {});
}

/** 读假 CLI 的调用日志。 */
function readFakeLog(fakeDir) {
  const p = path.join(fakeDir, "cli.log");
  try {
    return fs.readFileSync(p, "utf8");
  } catch (e) {
    return "";
  }
}

/** 跑 setup.ps1（只读模式）。 */
function runSetupPs1(env) {
  const r = spawnSync(
    "pwsh",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", SETUP_PS1, "-CheckOnly"],
    { encoding: "utf-8", env: env, timeout: 180000 }
  );
  return { status: r.status, out: stripAnsi(r.stdout), err: stripAnsi(r.stderr) };
}

/** 跑 setup.sh（只读模式）。 */
function runSetupSh(env) {
  const r = spawnSync("bash", [SETUP_SH.split(path.sep).join("/"), "--check"], {
    encoding: "utf-8",
    env: env,
    timeout: 180000,
  });
  return { status: r.status, out: stripAnsi(r.stdout), err: stripAnsi(r.stderr) };
}

/** 从脚本输出里取引擎判定结论。 */
function verdictOf(out) {
  if (out.indexOf("已检测到 BaiduPCS-Go 引擎") >= 0) return "detected";
  if (out.indexOf("未检测到 BaiduPCS-Go 引擎") >= 0) return "missing";
  return "unknown";
}

// ── 第 21 条：setup.ps1 ────────────────────────────────────────────

test("21-1 setup.ps1：脱敏占位符 <local-path> 被显式跳过，判定为未检测到", { skip: !HAS_PWSH && "没装 pwsh" }, () => {
  const dir = makeFakeCliDir();
  const r = runSetupPs1(fakeEnv(dir));
  assert.equal(verdictOf(r.out), "missing", "占位符不是真实路径 ⇒ 必须报未检测到：\n" + r.out);
  assert.match(r.out, /跳过脱敏占位符/, "必须显式说明占位符被跳过：\n" + r.out);
  assert.match(r.out, /reference\/troubleshooting\.md/, "未检测到时必须给出可执行提示：\n" + r.out);
});

test("21-2 setup.ps1：真实存在的引擎路径被判为已检测到", { skip: !HAS_PWSH && "没装 pwsh" }, () => {
  const dir = makeFakeCliDir();
  const engine = path.join(dir, "BaiduPCS-Go.exe");
  fs.writeFileSync(engine, "fake engine", "utf8");
  const r = runSetupPs1(fakeEnv(dir, { BDP_ENGINE_PATH: engine }));
  assert.equal(verdictOf(r.out), "detected", "真实存在的引擎必须被判为已检测到：\n" + r.out);
  assert.ok(r.out.indexOf(engine) >= 0, "输出里必须带上真实引擎路径：\n" + r.out);
});

test("21-3 setup.ps1：路径不存在时报未检测到并给出原因", { skip: !HAS_PWSH && "没装 pwsh" }, () => {
  const dir = makeFakeCliDir();
  const missing = path.join(dir, "nope", "BaiduPCS-Go.exe");
  const r = runSetupPs1(fakeEnv(dir, { BDP_ENGINE_PATH: missing }));
  assert.equal(verdictOf(r.out), "missing", "不存在的引擎必须报未检测到：\n" + r.out);
  assert.match(r.out, /原因/, "必须说明为什么没检测到：\n" + r.out);
});

test("21-4 setup.ps1：占位符候选不会被当成真实文件名去做存在性判断", { skip: !HAS_PWSH && "没装 pwsh" }, () => {
  const dir = makeFakeCliDir();
  const r = runSetupPs1(fakeEnv(dir, { BDP_ENGINE_PATH: "<local-path>" }));
  assert.equal(verdictOf(r.out), "missing", "<local-path> 不是真实路径 ⇒ 必须报未检测到：\n" + r.out);
  assert.match(r.out, /占位符/, "必须明确指出这是脱敏占位符：\n" + r.out);
  assert.ok(
    r.out.indexOf("已检测到 BaiduPCS-Go 引擎") < 0,
    "占位符绝不能被判成已检测到：\n" + r.out
  );
});

test("21-5 setup.ps1：引擎路径取自已安装 CLI 包的真实解析（lib/config.js），不是自己拼的", { skip: !HAS_PWSH && "没装 pwsh" }, () => {
  const dir = makeFakeCliDir();
  const npmRoot = makeEmptyNpmRoot(dir);
  const engine = makeInstalledCliPackage(npmRoot, "BaiduPCS-Go.exe");
  const r = runSetupPs1(fakeEnv(dir, { BDP_FAKE_NPM_ROOT: npmRoot }));
  assert.equal(verdictOf(r.out), "detected", "CLI 包里的引擎必须被检出：\n" + r.out);
  assert.ok(r.out.indexOf(engine) >= 0, "输出里必须带上 CLI 解析出的真实路径：\n" + r.out);
});

test("21-6 setup.ps1：只读模式不安装、不登录", { skip: !HAS_PWSH && "没装 pwsh" }, () => {
  const dir = makeFakeCliDir();
  const r = runSetupPs1(fakeEnv(dir));
  const log = readFakeLog(dir);
  assert.equal(r.status, 0, "只读检测应当正常结束：\n" + r.out + r.err);
  assert.match(r.out, /只读/, "只读模式必须在输出里说明自己没有安装 / 改动：\n" + r.out);
  assert.ok(log.indexOf("npm install") < 0, "只读模式不许执行 npm install：\n" + log);
  assert.ok(log.indexOf("bdp login") < 0, "只读模式不许执行 bdp login：\n" + log);
});

// ── 第 21 条：setup.sh ─────────────────────────────────────────────

test("21-7 setup.sh：脱敏占位符被显式跳过，判定为未检测到", { skip: !HAS_BASH && "没装 bash" }, () => {
  const dir = makeFakeCliDir();
  const r = runSetupSh(fakeEnv(dir));
  assert.equal(verdictOf(r.out), "missing", "占位符不是真实路径 ⇒ 必须报未检测到：\n" + r.out + r.err);
  assert.match(r.out, /跳过脱敏占位符/, "必须显式说明占位符被跳过：\n" + r.out + r.err);
  assert.match(r.out, /只读/, "--check 必须进入只读检测模式：\n" + r.out + r.err);
});

test("21-8 setup.sh：真实存在的引擎路径被判为已检测到", { skip: !HAS_BASH && "没装 bash" }, () => {
  const dir = makeFakeCliDir();
  const engine = path.join(dir, "BaiduPCS-Go.exe");
  fs.writeFileSync(engine, "fake engine", "utf8");
  const r = runSetupSh(fakeEnv(dir, { BDP_ENGINE_PATH: engine }));
  assert.equal(verdictOf(r.out), "detected", "真实存在的引擎必须被判为已检测到：\n" + r.out + r.err);
  assert.ok(r.out.indexOf(engine) >= 0, "输出里必须带上真实引擎路径：\n" + r.out + r.err);
});

test("21-9 setup.sh：路径不存在时报未检测到并给出原因", { skip: !HAS_BASH && "没装 bash" }, () => {
  const dir = makeFakeCliDir();
  const missing = path.join(dir, "nope", "BaiduPCS-Go.exe");
  const r = runSetupSh(fakeEnv(dir, { BDP_ENGINE_PATH: missing }));
  assert.equal(verdictOf(r.out), "missing", "不存在的引擎必须报未检测到：\n" + r.out + r.err);
  assert.match(r.out, /原因/, "必须说明为什么没检测到：\n" + r.out + r.err);
});

test("21-10 setup.sh 与 setup.ps1 在同一组输入下判定结论一致", { skip: (!HAS_BASH || !HAS_PWSH) && "缺 bash 或 pwsh" }, () => {
  const cases = [
    { name: "占位符", engine: "<local-path>" },
    { name: "不存在的路径", engine: "no-such-dir/BaiduPCS-Go.exe" },
  ];
  for (const c of cases) {
    const dir = makeFakeCliDir();
    const env = fakeEnv(dir, { BDP_ENGINE_PATH: c.engine });
    const ps = runSetupPs1(env);
    const sh = runSetupSh(env);
    assert.equal(
      verdictOf(ps.out),
      verdictOf(sh.out),
      "两个脚本对「" + c.name + "」的判定必须一致（ps1:\n" + ps.out + "\nsh:\n" + sh.out + ")"
    );
  }
});

test("21-11 两个脚本用同一套占位符判定口径，且不再拿脱敏 pcsPath 做存在性判断", () => {
  const ps = fs.readFileSync(SETUP_PS1, "utf8");
  const sh = fs.readFileSync(SETUP_SH, "utf8");
  for (const [name, src] of [["setup.ps1", ps], ["setup.sh", sh]]) {
    assert.ok(src.indexOf("<[^>]*>") >= 0, name + " 必须含占位符判定正则 <[^>]*>");
    assert.ok(src.indexOf("跳过脱敏占位符") >= 0, name + " 必须显式跳过脱敏占位符");
  }
  assert.ok(
    ps.indexOf("Test-Path $cfg.pcsPath") < 0,
    "setup.ps1 不得再拿（已脱敏的）config pcsPath 做存在性判断"
  );
});

// ── 第 22 条：scripts/sync-global.ps1 ──────────────────────────────

function runSync(args, envExtra) {
  const r = spawnSync(
    "pwsh",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", SYNC_PS1].concat(args),
    { encoding: "utf-8", env: Object.assign({}, process.env, envExtra || {}), timeout: 180000 }
  );
  return { status: r.status, out: stripAnsi(r.stdout), err: stripAnsi(r.stderr) };
}

function parsePlan(out) {
  const m = out.match(/--- BEGIN PLAN ---([\s\S]*?)--- END PLAN ---/);
  if (!m) return null;
  return m[1]
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

test("22-1 同步清单覆盖 bin/ 与 lib/ 下的全部文件", { skip: !HAS_PWSH && "没装 pwsh" }, () => {
  const dir = makeTempDir("bdp-audit-cfg-");
  const globalRoot = path.join(dir, "global");
  fs.mkdirSync(globalRoot, { recursive: true });
  const r = runSync(["-PlanOnly", "-GlobalRoot", globalRoot]);
  assert.equal(r.status, 0, "PlanOnly 应当成功退出：\n" + r.out + r.err);
  const plan = parsePlan(r.out);
  assert.ok(plan, "输出里必须有同步计划块：\n" + r.out);
  const expected = listFilesUnder("bin").concat(listFilesUnder("lib"));
  assert.ok(expected.length > 10, "仓库里 bin/ + lib/ 应当有不少文件，实际 " + expected.length);
  for (const rel of expected) {
    assert.ok(plan.indexOf(rel) >= 0, "同步清单漏了 " + rel);
  }

  // 默认目标必须跟随 npm root -g（活动 npm 全局树），不能写死 %APPDATA%：
  // npm prefix 改到别的盘时，%APPDATA% 下可能只是指向源仓的旧 Junction（自检假绿），
  // 真正的活动副本却停在旧版本。
  const prefix = path.join(makeTempDir("bdp-audit-cfg-"), "prefix");
  const pkgDir = path.join(prefix, "node_modules", "baiduwangpan-cli");
  fs.mkdirSync(pkgDir, { recursive: true });
  const rDefault = runSync(["-PlanOnly"], { npm_config_prefix: prefix });
  assert.equal(rDefault.status, 0, "默认解析应当成功退出：\n" + rDefault.out + rDefault.err);
  assert.ok(
    rDefault.out.indexOf(pkgDir) >= 0,
    "未指定 -GlobalRoot 时应优先解析 npm root -g 下的活动副本（" + pkgDir + "）：\n" + rDefault.out
  );
});

test("22-2 同步清单包含 postinstall.js / package.json / README 与 skills 下的文件", { skip: !HAS_PWSH && "没装 pwsh" }, () => {
  const dir = makeTempDir("bdp-audit-cfg-");
  const globalRoot = path.join(dir, "global");
  fs.mkdirSync(globalRoot, { recursive: true });
  const plan = parsePlan(runSync(["-PlanOnly", "-GlobalRoot", globalRoot]).out);
  assert.ok(plan, "输出里必须有同步计划块");
  for (const rel of ["scripts/postinstall.js", "package.json", "README.md"]) {
    assert.ok(plan.indexOf(rel) >= 0, "同步清单漏了 " + rel);
  }
  for (const rel of listFilesUnder("skills")) {
    assert.ok(plan.indexOf(rel) >= 0, "同步清单漏了 " + rel);
  }
});

test("22-3 同步清单不含 test/ .tmp/ .git/ node_modules/ docs/ 等目录", { skip: !HAS_PWSH && "没装 pwsh" }, () => {
  const dir = makeTempDir("bdp-audit-cfg-");
  const globalRoot = path.join(dir, "global");
  fs.mkdirSync(globalRoot, { recursive: true });
  const plan = parsePlan(runSync(["-PlanOnly", "-GlobalRoot", globalRoot]).out);
  assert.ok(plan, "输出里必须有同步计划块");
  const forbidden = ["test/", ".tmp/", ".git/", "node_modules/", "docs/", "fixtures/", ".github/"];
  for (const f of forbidden) {
    const hit = plan.filter((p) => p.indexOf(f) >= 0);
    assert.deepEqual(hit, [], "同步清单不许包含 " + f + " 下的文件：" + hit.join(", "));
  }
});

test("22-4 同步清单无重复项，且两次计算结果一致（幂等）", { skip: !HAS_PWSH && "没装 pwsh" }, () => {
  const dir = makeTempDir("bdp-audit-cfg-");
  const globalRoot = path.join(dir, "global");
  fs.mkdirSync(globalRoot, { recursive: true });
  const plan = parsePlan(runSync(["-PlanOnly", "-GlobalRoot", globalRoot]).out);
  assert.ok(plan, "输出里必须有同步计划块");
  assert.equal(new Set(plan).size, plan.length, "同步清单里有重复项");
  const plan2 = parsePlan(runSync(["-PlanOnly", "-GlobalRoot", globalRoot]).out);
  assert.deepEqual(plan2, plan, "同一份源仓两次算出的同步计划必须一致");
});

test("22-5 演练同步（临时全局副本）：两次运行都成功、第二次全部已一致、无重复副本", { skip: !HAS_PWSH && "没装 pwsh" }, () => {
  const dir = makeTempDir("bdp-audit-cfg-");
  const globalRoot = path.join(dir, "global");
  fs.mkdirSync(globalRoot, { recursive: true });
  const plan = parsePlan(runSync(["-PlanOnly", "-GlobalRoot", globalRoot]).out);
  assert.ok(plan, "输出里必须有同步计划块");

  const r1 = runSync(["-GlobalRoot", globalRoot]);
  assert.equal(r1.status, 0, "第一次同步应当成功：\n" + r1.out + r1.err);
  const r2 = runSync(["-GlobalRoot", globalRoot]);
  assert.equal(r2.status, 0, "第二次同步（幂等重跑）应当成功：\n" + r2.out + r2.err);
  assert.ok(r2.out.indexOf("[已同步]") < 0, "第二次运行不应再复制任何文件：\n" + r2.out);
  assert.ok(r2.out.indexOf("[一致]") >= 0, "第二次运行应当全部报「已一致」：\n" + r2.out);

  const copied = listFilesUnderAbs(globalRoot);
  assert.equal(copied.length, plan.length, "全局副本里的文件数应当与清单条数一致（不许有重复副本）");
  for (const rel of plan) {
    assert.ok(copied.indexOf(rel) >= 0, "全局副本里缺少 " + rel);
  }
});
