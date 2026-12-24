"use strict";

// test/audit-batch2-e.test.js —— 第二批审核缺陷 E 组（第 7 / 15 / 16 / 23 / 24 / 25 条）
//
// 覆盖：
//   #7  终端净化缺口：grep / du / gls / gshares / gtree / gsearch 把**远端可控**的
//       文件名、路径、正文行原样打到终端 —— 远端文件名里的 ESC/OSC 能劫持终端
//       （清屏、改标题、写剪贴板）。口径必须与 cat/head/tail 一致（sanitizeControl）。
//   #15 config --set 的 value 只拦了极少数具体开关名 → `bdp config --set ua --json`
//       把全局开关当成 value 静默写进了配置（UA 变成 "--json"）。
//   #16 serve --port 0 的帮助文案说「0=随机」，实现却固定用 8765。
//   #23 未知选项的报错回显**内部短键**（用户输入 --path，报错却说 --p）。
//   #24 bdp get 默认把文件落到**当前工作目录**（工作树里），而不是 bdp 的数据目录。
//   #25 --dry-run 与 --json / --json-file 的组合语义不一致（dry-run 不该影响输出通道）。
//
// 纪律（与本仓其它测试一致）：
//   · 全程**不登录账号、不碰真实网盘、不触网** —— 引擎 / curl / lib/http / 群接口
//     全部换成假实现（下面运行时生成的 preload 夹具）。
//   · 临时目录一律落仓内 .tmp/（makeTempDir + 已登记前缀 bdp-audit-cfg-），
//     BDP_CONFIG_DIR / BDP_HOME / BDP_CACHE_DIR 全部指向隔离目录 —— 绝不碰用户 ~/.bdp。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { spawnSync, spawn } = require("node:child_process");

// 装载临时目录清理钩子（afterEach / after / exit / 信号 四道钩子）
const { makeTempDir } = require("./tmp-helper");

const ROOT = path.join(__dirname, "..");
// 允许对着**别的 CLI 副本**跑（回归验证旧版本时用 BDP_BIN_JS 指向它；
// 默认就是仓内 bin/bdp.js）。
const BDP_JS = process.env.BDP_BIN_JS || path.join(ROOT, "bin", "bdp.js");
const PAN_JS = path.join(ROOT, "lib", "pan.js");
const HTTP_JS = path.join(ROOT, "lib", "http.js");

// ── 隔离环境 ───────────────────────────────────────────────────────────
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

// ── 假实现 preload（运行时生成到临时目录，不落仓内源码树）──────────────
//
// 夹具做四件事：
//   ① BaiduPCS-Go 引擎 → 按环境变量回文本的假实现（meta / locate / d 的输出可控）；
//   ② curl → 会**真的写文件**的假实现（-o 落盘 5 字节）—— 于是能验证真实的落盘位置；
//   ③ lib/http → 永远离线的假实现（webJson 一律抛错 → 调用方回退引擎文本解析）；
//   ④ lib/group → 记录型假实现；lib/pan 的 grep / du → 可注入数据的假实现。
// 于是第 7 条能喂进**带 ESC 的远端文件名**，第 24 条能验证文件真的落在哪。
const PRELOAD_SRC = [
  '"use strict";',
  'const Module = require("module");',
  'const { EventEmitter } = require("events");',
  'const fs = require("fs");',
  'const realRequire = Module.prototype.require;',
  'const cp = realRequire.call(module, "child_process");',
  'const realHttp = require(' + JSON.stringify(HTTP_JS) + ');',
  'const engineOut = JSON.parse(process.env.BDP_FAKE_ENGINE || "{}");',
  'const groupOut = JSON.parse(process.env.BDP_FAKE_GROUP || "{}");',
  'const panOut = JSON.parse(process.env.BDP_FAKE_PAN || "{}");',
  '',
  'function fakeEngineSpawn(cmd, args) {',
  '  const child = new EventEmitter();',
  '  child.stdout = new EventEmitter();',
  '  child.stderr = new EventEmitter();',
  '  child.kill = function () {};',
  '  const sub = args && args[0];',
  '  process.nextTick(function () {',
  '    let text = engineOut[sub];',
  '    if (text === undefined) text = "ok\\n";',
  '    child.stdout.emit("data", Buffer.from(text, "utf-8"));',
  '    child.emit("close", 0);',
  '  });',
  '  return child;',
  '}',
  '',
  'function fakeCurlSpawn(cmd, args) {',
  '  const child = new EventEmitter();',
  '  child.stdout = new EventEmitter();',
  '  child.stderr = new EventEmitter();',
  '  const oi = args.indexOf("-o");',
  '  process.nextTick(function () {',
  '    if (oi >= 0 && args[oi + 1]) {',
  '      try { fs.writeFileSync(args[oi + 1], Buffer.alloc(5, 0x61)); } catch (e) {}',
  '    }',
  '    child.emit("close", 0);',
  '  });',
  '  return child;',
  '}',
  '',
  'const fakeHttp = Object.assign({}, realHttp, {',
  '  webJson: async function () { throw new Error("fake http: 离线"); },',
  '  webJsonAsync: async function () { throw new Error("fake http: 离线"); },',
  '  getBdstoken: async function () { return "fake-bdstoken"; },',
  '  spawnCollected: async function () { return { error: null, status: 0, stdout: "", stderr: "" }; },',
  '});',
  '',
  'const fakeGuard = {',
  '  assertSafeLocalUpload: function () {},',
  '  assertSafeLocalWrite: function () {},',
  '  assertSafeLocalTreeWrite: function () {},',
  '  assertNotRootRemotePath: function () {},',
  '  classifyLocalPath: function () { return { sensitive: false, reason: "" }; },',
  '  hasNestedQuantifier: function () { return false; },',
  '  safeUserRegExp: function (p, f) { return new RegExp(p, f || ""); },',
  '};',
  '',
  'const fakeGroup = {',
  '  listGroups: async function () { return groupOut.listGroups || []; },',
  '  listShares: async function () { return groupOut.listShares || []; },',
  '  listFiles: async function () { return groupOut.listFiles || { files: [], hasMore: false }; },',
  '  treeFiles: async function () { return groupOut.treeFiles || { tree: [], depth: 0, failed: [], truncated: false }; },',
  '  searchFiles: async function () { return groupOut.searchFiles || { results: [], returned: 0, hasMore: false, partial: false }; },',
  '  downloadFile: async function () { return { path: "fake-out.bin", name: "a.bin", size: 5 }; },',
  '  downloadFiles: async function () { return { path: "fake-out.zip", name: "b.zip", size: 5, count: 2 }; },',
  '  getShareDlink: async function () { return {}; },',
  '  safeDownloadName: function (n, f) { return n || f; },',
  '  clearGroupCache: function () {},',
  '};',
  '',
  'Module.prototype.require = function (id) {',
  '  if (id === "child_process") {',
  '    return Object.assign({}, cp, {',
  '      spawn: function (cmd, args, opts) {',
  '        if (String(cmd).indexOf("BaiduPCS-Go") >= 0) return fakeEngineSpawn(cmd, args, opts);',
  '        if (String(cmd).indexOf("curl") >= 0) return fakeCurlSpawn(cmd, args, opts);',
  '        return cp.spawn(cmd, args, opts);',
  '      },',
  '    });',
  '  }',
  '  if (id === "./http" || id === "../lib/http" || id === "../http") return fakeHttp;',
  '  if (id === "../lib/group" || id === "./group") return fakeGroup;',
  '  // 护栏（另一条缺陷的产物）不归本组测 —— 换成空实现，避免它影响本组的用例',
  '  if (id === "../lib/guard" || id === "./guard") return fakeGuard;',
  '  return realRequire.apply(this, arguments);',
  '};',
  '',
  '// lib/pan 只替换 grep / du（下载等其余路径走真实实现 —— 测的是真链路）',
  'const pan = require(' + JSON.stringify(PAN_JS) + ');',
  'if (panOut.grep) pan.grep = async function () { return panOut.grep; };',
  'if (panOut.du) pan.du = async function () { return panOut.du; };',
  '',
].join("\n");
const PRELOAD_PATH = path.join(TMP_ROOT, "fake-preload.js");
fs.writeFileSync(PRELOAD_PATH, PRELOAD_SRC, "utf-8");

// ── 运行器 ─────────────────────────────────────────────────────────────
function envFor(opts) {
  const o = opts || {};
  return Object.assign(
    {},
    process.env,
    {
      BDP_CONFIG_DIR: o.cfgDir || CFG_DIR,
      BDP_HOME: o.home || HOME_DIR,
      BDP_CACHE_DIR: o.cacheDir || CACHE_DIR,
    },
    o.env || {}
  );
}

/** 假数据的注入方式（引擎 / 群接口 / pan 的 grep·du） */
function fakeEnv(data) {
  const d = data || {};
  return {
    BDP_FAKE_ENGINE: JSON.stringify(d.engine || {}),
    BDP_FAKE_GROUP: JSON.stringify(d.group || {}),
    BDP_FAKE_PAN: JSON.stringify(d.pan || {}),
  };
}

function runCli(args, opts) {
  const o = opts || {};
  const env = envFor(o);
  if (o.preload !== false) env.NODE_OPTIONS = "--require " + PRELOAD_PATH;
  return spawnSync(process.execPath, [BDP_JS].concat(args), {
    encoding: "utf-8",
    timeout: o.timeout || 60000,
    cwd: o.cwd || TMP_ROOT,
    env: env,
  });
}

function parseJson(text) {
  return JSON.parse(String(text).replace(/^\uFEFF/, ""));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 起一个会一直活着的 serve 子进程，等它把 JSON 打到 stdout */
function startServe(args, timeoutMs) {
  const limit = timeoutMs || 20000;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BDP_JS].concat(args), {
      env: envFor({}),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => { out += c.toString(); });
    child.stderr.on("data", (c) => { err += c.toString(); });
    const timer = setInterval(() => {
      let info = null;
      try {
        info = parseJson(out);
      } catch {
        if (child.exitCode !== null) {
          clearInterval(timer);
          reject(new Error("serve 提前退出: " + out + err));
          return;
        }
        return;
      }
      clearInterval(timer);
      resolve({
        child: child,
        info: info,
        stdout: out,
        stderr: err,
        stop: function () {
          try { child.kill(); } catch (e) {}
        },
      });
    }, 50);
    setTimeout(function () {
      clearInterval(timer);
      try { child.kill(); } catch (e) {}
      reject(new Error("serve 未在 " + limit + "ms 内输出 JSON: " + out + err));
    }, limit);
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", function () {
      const p = srv.address().port;
      srv.close(function () { resolve(p); });
    });
  });
}

// ── 远端可控的「恶意」文本（ESC = 终端控制序列 introducer）─────────────
const ESC = "\u001b";
const EVIL = ESC + "[31mRED" + ESC + "[0m";
const EVIL_NAME = "evil" + EVIL + ".txt";

// ══════════════════════════════════════════════════════════════════════
// 第 7 条：终端净化缺口（grep / du / gls / gshares / gtree / gsearch）
// ══════════════════════════════════════════════════════════════════════

test("第 7 条: grep 的文本输出必须净化远端正文行（ESC 不得进终端）", () => {
  const r = runCli(["grep", "pat", "/x.txt"], {
    env: fakeEnv({ pan: { grep: [{ line: 3, content: "hit " + EVIL_NAME }] } }),
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stdout.indexOf(ESC), -1, "stdout 不得含 ESC 字节: " + JSON.stringify(r.stdout));
  assert.ok(r.stdout.indexOf("hit evil[31mRED[0m.txt") >= 0, "净化后要保留可见内容: " + JSON.stringify(r.stdout));
});

test("第 7 条: grep 的行号输出同样必须净化", () => {
  const r = runCli(["grep", "pat", "/x.txt", "-N"], {
    env: fakeEnv({ pan: { grep: [{ line: 3, content: "hit " + EVIL_NAME }] } }),
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stdout.indexOf(ESC), -1, "stdout 不得含 ESC 字节: " + JSON.stringify(r.stdout));
});

test("第 7 条: du 的文本输出必须净化远端路径", () => {
  const r = runCli(["du", "/x"], {
    env: fakeEnv({
      pan: {
        du: {
          size: 10,
          path: "/dir" + EVIL,
          files: 1,
          dirs: 0,
          children: [{ size: 10, path: "/dir/sub" + EVIL }],
          elapsedMs: 1,
        },
      },
    }),
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stdout.indexOf(ESC), -1, "stdout 不得含 ESC 字节: " + JSON.stringify(r.stdout));
  assert.ok(r.stdout.indexOf("/dir[31mRED[0m") >= 0, "路径的可见部分要保留: " + JSON.stringify(r.stdout));
});

test("第 7 条: gls 的文本输出必须净化远端文件名", () => {
  const r = runCli(["gls", "123", "456"], {
    env: fakeEnv({
      group: {
        listFiles: {
          files: [{ name: EVIL_NAME, isDir: false, size: 1, fsId: "1" }],
          hasMore: false,
        },
      },
    }),
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stdout.indexOf(ESC), -1, "stdout 不得含 ESC 字节: " + JSON.stringify(r.stdout));
  assert.ok(r.stdout.indexOf("evil[31mRED[0m.txt") >= 0, "文件名的可见部分要保留: " + JSON.stringify(r.stdout));
});

test("第 7 条: gshares 的文本输出必须净化远端分享名", () => {
  const r = runCli(["gshares", "123"], {
    env: fakeEnv({
      group: {
        listShares: [
          { name: EVIL_NAME, isDir: false, size: 1, fsId: "1", fromUser: "u", msgId: "m" },
        ],
      },
    }),
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stdout.indexOf(ESC), -1, "stdout 不得含 ESC 字节: " + JSON.stringify(r.stdout));
});

test("第 7 条: gtree 的文本输出必须净化远端路径", () => {
  const r = runCli(["gtree", "123"], {
    env: fakeEnv({
      group: {
        treeFiles: {
          tree: [{ path: "/t" + EVIL, name: "t" + EVIL, isDir: false, size: 1, fsId: "1" }],
          depth: 1,
          failed: [],
          truncated: false,
        },
      },
    }),
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stdout.indexOf(ESC), -1, "stdout 不得含 ESC 字节: " + JSON.stringify(r.stdout));
});

test("第 7 条: gsearch 的文本输出必须净化远端路径", () => {
  const r = runCli(["gsearch", "123", "kw"], {
    env: fakeEnv({
      group: {
        searchFiles: {
          results: [{ path: "/s" + EVIL, name: "s" + EVIL, isDir: false, size: 1, fsId: "1" }],
          returned: 1,
          hasMore: false,
          partial: false,
        },
      },
    }),
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stdout.indexOf(ESC), -1, "stdout 不得含 ESC 字节: " + JSON.stringify(r.stdout));
});

test("第 7 条: JSON 通道仍只套一层 <untrusted_file>（不得重复标记）", () => {
  const r = runCli(["grep", "pat", "/x.txt", "--json"], {
    env: fakeEnv({ pan: { grep: [{ line: 3, content: "hit " + EVIL_NAME }] } }),
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const j = parseJson(r.stdout);
  const c = j.matches[0].content;
  assert.equal(c.indexOf(ESC), -1, "JSON 通道也不得含 ESC: " + JSON.stringify(c));
  assert.equal(c.split("<untrusted_file>").length - 1, 1, "只能有一层开标记: " + JSON.stringify(c));
  assert.equal(c.split("</untrusted_file>").length - 1, 1, "只能有一层闭标记: " + JSON.stringify(c));
  assert.ok(c.indexOf("hit evil[31mRED[0m.txt") >= 0, "可见内容要保留: " + JSON.stringify(c));
});

// ══════════════════════════════════════════════════════════════════════
// 第 15 条：config --set 把全局开关当成了 value
// ══════════════════════════════════════════════════════════════════════

test("第 15 条: config --set ua --json 必须报错（不得把 --json 写成 UA）", () => {
  const dir = makeTempDir("bdp-audit-cfg-");
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ ua: "old-ua" }), "utf-8");
  const r = runCli(["config", "--set", "ua", "--json"], { cfgDir: dir });
  assert.notEqual(r.status, 0, "必须非 0 退出: " + r.stdout + r.stderr);
  const out = r.stdout + r.stderr;
  assert.ok(/不能以 - 开头/.test(out), "错误要说清 value 不能以 - 开头: " + out);
  assert.ok(/选项而不是值/.test(out), "错误要点明「看起来是选项而不是值」: " + out);
  assert.ok(/--set <key> <value>/.test(out), "错误要给出正确用法: " + out);
  const cfg = parseJson(fs.readFileSync(path.join(dir, "config.json"), "utf-8"));
  assert.equal(cfg.ua, "old-ua", "UA 不得被写成 --json: " + JSON.stringify(cfg));
});

test("第 15 条: --set 的 value 一律拒绝以 - 开头（不只拦 --json 一个名字）", () => {
  for (const bad of ["--verbose", "-x", "--dry-run", "--json-file"]) {
    const dir = makeTempDir("bdp-audit-cfg-");
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ ua: "old-ua" }), "utf-8");
    const r = runCli(["config", "--set", "ua", bad], { cfgDir: dir });
    assert.notEqual(r.status, 0, bad + " 必须被拒: " + r.stdout + r.stderr);
    const cfg = parseJson(fs.readFileSync(path.join(dir, "config.json"), "utf-8"));
    assert.equal(cfg.ua, "old-ua", bad + " 不得被写进配置: " + JSON.stringify(cfg));
  }
});

test("第 15 条: 合法用法 config --set ua MyUA --json 仍然正常（--json 是全局开关）", () => {
  const dir = makeTempDir("bdp-audit-cfg-");
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ ua: "old-ua" }), "utf-8");
  const r = runCli(["config", "--set", "ua", "MyUA", "--json"], { cfgDir: dir });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const j = parseJson(r.stdout);
  assert.equal(j.value, "MyUA", "JSON 通道要真的回显值: " + r.stdout);
  assert.equal(j.updated, "ua");
  const cfg = parseJson(fs.readFileSync(path.join(dir, "config.json"), "utf-8"));
  assert.equal(cfg.ua, "MyUA", "UA 必须被正确写入: " + JSON.stringify(cfg));
});

test("第 15 条: 合法的值不被误伤（含 - 但不以 - 开头）", () => {
  const dir = makeTempDir("bdp-audit-cfg-");
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ ua: "old-ua" }), "utf-8");
  const r = runCli(["config", "--set", "ua", "My-UA-1.0"], { cfgDir: dir });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const cfg = parseJson(fs.readFileSync(path.join(dir, "config.json"), "utf-8"));
  assert.equal(cfg.ua, "My-UA-1.0");
});

// ══════════════════════════════════════════════════════════════════════
// 第 16 条：serve --port 0 帮助说「0=随机」，实现却固定 8765
// ══════════════════════════════════════════════════════════════════════

test("第 16 条: serve --port 0 必须真的随机端口（且不得报端口冲突）", async () => {
  const s = await startServe(["serve", "--mcp", "--http", "--port", "0", "--json"]);
  try {
    assert.ok(s.info && s.info.url, "必须给出实际端点: " + JSON.stringify(s.info));
    const port = Number(new URL(s.info.url).port);
    assert.ok(port > 0, "必须打印实际端口: " + s.info.url);
    assert.notEqual(port, 8765, "--port 0 不得再固定用 8765: " + s.info.url);
    assert.ok(!/EADDRINUSE|端口冲突|端口已被占用/.test(s.stdout + s.stderr), "不得报端口冲突");
    const res = await fetch("http://127.0.0.1:" + port + "/health");
    assert.equal(res.status, 200, "随机端口必须真的在监听");
    const body = await res.json();
    assert.equal(body.ok, true);
  } finally {
    s.stop();
  }
});

test("第 16 条: serve --port N 的固定端口行为不变", async () => {
  const port = await freePort();
  const s = await startServe(["serve", "--mcp", "--http", "--port", String(port), "--json"]);
  try {
    assert.equal(Number(new URL(s.info.url).port), port, "必须监听指定的固定端口");
    const res = await fetch("http://127.0.0.1:" + port + "/health");
    assert.equal(res.status, 200);
  } finally {
    s.stop();
  }
});

test("第 16 条: 帮助文案与实现一致（--port 0 = 随机端口）", () => {
  const r = runCli(["help", "serve", "--json"], { preload: false });
  assert.equal(r.status, 0, r.stderr);
  const j = parseJson(r.stdout);
  const opt = (j.options || []).find((o) => o.indexOf("--port") === 0);
  assert.ok(opt, "help 必须列出 --port: " + JSON.stringify(j.options));
  assert.ok(/0\s*=\s*随机/.test(opt), "帮助必须说明 0=随机: " + opt);
});

// ══════════════════════════════════════════════════════════════════════
// 第 23 条：未知选项报错回显内部短键（--path 被说成 --p）
// ══════════════════════════════════════════════════════════════════════

test("第 23 条: 未知选项报错必须回显用户真实输入的选项名（--path 不是 --p）", () => {
  const r = runCli(["ls", "--path", "/x"], { preload: false });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const m = /不支持选项: ([^（(]+)/.exec(String(r.stderr));
  assert.ok(m, "必须报「不支持选项」: " + r.stderr);
  const list = m[1].split(",").map((x) => x.trim());
  assert.deepEqual(list, ["--path"], "必须回显 --path（用户从没输入过 --p）: " + r.stderr);
});

test("第 23 条: JSON 通道同样回显真实选项名", () => {
  const r = runCli(["ls", "--path", "/x", "--json"], { preload: false });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const j = parseJson(r.stdout);
  const m = /不支持选项: ([^（(]+)/.exec(String(j.error));
  assert.ok(m, "必须有 error 字段: " + r.stdout);
  const list = m[1].split(",").map((x) => x.trim());
  assert.deepEqual(list, ["--path"], "必须回显 --path: " + j.error);
});

test("第 23 条: 其它长选项同样不得被截断成前缀", () => {
  const r = runCli(["ls", "--output", "/x"], { preload: false });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const m = /不支持选项: ([^（(]+)/.exec(String(r.stderr));
  assert.ok(m, r.stderr);
  assert.deepEqual(m[1].split(",").map((x) => x.trim()), ["--output"]);
});

// ══════════════════════════════════════════════════════════════════════
// 第 24 条：bdp get 默认落盘到当前工作目录
// ══════════════════════════════════════════════════════════════════════

test("第 24 条: bdp get 默认落盘目录不是 cwd（落到数据目录的 downloads 下）", () => {
  const home = makeTempDir("bdp-audit-cfg-");
  const cwd = makeTempDir("bdp-audit-cfg-");
  const r = runCli(["get", "/docs/report.txt", "--json"], {
    home: home,
    cwd: cwd,
    env: fakeEnv({ engine: { meta: "类型          文件\n", locate: "https://example.invalid/f\n" } }),
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const landed = path.join(home, "downloads", "report.txt");
  assert.ok(fs.existsSync(landed), "文件必须落在数据目录的 downloads 下: " + landed + "\n" + r.stdout + r.stderr);
  assert.ok(!fs.existsSync(path.join(cwd, "report.txt")), "不得落在当前工作目录");
  assert.deepEqual(fs.readdirSync(cwd), [], "cwd 必须保持干净");
});

test("第 24 条: --dry-run 分支也必须创建 -o 目录（与真实下载一致）", () => {
  const outDir = path.join(makeTempDir("bdp-audit-cfg-"), "out");
  const r = runCli(["get", "/docs/report.txt", "--dry-run", "-o", outDir, "--json"], {
    env: fakeEnv({ engine: { meta: "类型          文件\n", locate: "https://example.invalid/f\n" } }),
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(fs.existsSync(outDir), "-o 目录在 dry-run 分支也必须被创建: " + outDir);
});

test("第 24 条: 引擎回退分支也必须创建 -o 目录", () => {
  const outDir = path.join(makeTempDir("bdp-audit-cfg-"), "out");
  const r = runCli(["get", "/docs/report.txt", "-o", outDir, "--json"], {
    env: fakeEnv({ engine: { meta: "类型          文件\n", locate: "没有链接\n" } }),
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(fs.existsSync(outDir), "引擎回退分支也必须创建 -o 目录: " + outDir + "\n" + r.stdout + r.stderr);
});

test("第 24 条: 文本输出与 JSON 输出的落地路径是同一个真实路径", () => {
  const home = makeTempDir("bdp-audit-cfg-");
  const cwd = makeTempDir("bdp-audit-cfg-");
  const env = fakeEnv({ engine: { meta: "类型          文件\n", locate: "https://example.invalid/f\n" } });
  const j = runCli(["get", "/docs/report.txt", "--json"], { home: home, cwd: cwd, env: env });
  const t = runCli(["get", "/docs/report.txt", "--force"], { home: home, cwd: cwd, env: env });
  assert.equal(j.status, 0, j.stdout + j.stderr);
  assert.equal(t.status, 0, t.stdout + t.stderr);
  const payload = parseJson(j.stdout);
  assert.ok(typeof payload.localPath === "string" && payload.localPath.length > 0, "JSON 必须给出落地路径");
  assert.ok(t.stdout.indexOf(payload.localPath) >= 0, "文本输出必须给出同一个路径: " + t.stdout);
  assert.ok(fs.existsSync(path.join(home, "downloads", "report.txt")), "两个通道指向的必须是同一个真实落点");
});

// ══════════════════════════════════════════════════════════════════════
// 第 25 条：--dry-run 与 --json / --json-file 的组合语义
// ══════════════════════════════════════════════════════════════════════

test("第 25 条: --dry-run + --json 必须输出 JSON 计划（dry-run 不影响输出通道）", () => {
  const r = runCli(["put", "a.txt", "/x", "--dry-run", "--json"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const j = parseJson(r.stdout);
  assert.equal(j.dryRun, true, "必须标出 dry-run: " + r.stdout);
  assert.equal(j.local, "a.txt", "计划要带上本地路径: " + r.stdout);
  assert.equal(j.remote, "/x", "计划要带上远端路径: " + r.stdout);
});

test("第 25 条: --dry-run + --json-file 必须真的写出 dry-run 计划文件", () => {
  const out = path.join(makeTempDir("bdp-audit-cfg-"), "plan.json");
  const r = runCli(["put", "a.txt", "/x", "--dry-run", "--json-file", out]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(fs.existsSync(out), "--json-file 必须真的写文件: " + r.stdout + r.stderr);
  const j = parseJson(fs.readFileSync(out, "utf-8"));
  assert.equal(j.error, undefined, "不得是错误信封: " + JSON.stringify(j));
  assert.equal(j.dryRun, true, "文件里必须是 dry-run 计划: " + JSON.stringify(j));
});

test("第 25 条: dry-run 下 --json 与 --json-file 给出同一份事实", () => {
  const out = path.join(makeTempDir("bdp-audit-cfg-"), "plan.json");
  const a = runCli(["put", "a.txt", "/x", "--dry-run", "--json"]);
  const b = runCli(["put", "a.txt", "/x", "--dry-run", "--json-file", out]);
  assert.equal(a.status, 0, a.stdout + a.stderr);
  assert.equal(b.status, 0, b.stdout + b.stderr);
  const fromStdout = parseJson(a.stdout);
  const fromFile = parseJson(fs.readFileSync(out, "utf-8"));
  delete fromStdout.meta;
  delete fromFile.meta;
  assert.deepEqual(fromFile, fromStdout, "两个通道必须给出同一份事实");
});

test("第 25 条: gls --legacy-json 输出裸数组（不是对象）", () => {
  const r = runCli(["gls", "123", "456", "--legacy-json"], {
    env: fakeEnv({
      group: {
        listFiles: {
          files: [{ name: "a.txt", isDir: false, size: 1, fsId: "1" }],
          hasMore: false,
        },
      },
    }),
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const parsed = parseJson(r.stdout);
  assert.ok(Array.isArray(parsed), "--legacy-json 必须是裸数组: " + String(r.stdout).slice(0, 200));
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].name, "a.txt");
  assert.equal(parsed.meta, undefined, "裸数组不得带 meta");
});
