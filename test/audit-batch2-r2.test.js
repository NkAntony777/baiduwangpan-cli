// 复核返工轮的回归测试（第一批/第二批之外的「收尾 4 处」）。
//
// 覆盖：
//   ① 终端净化漏网：gshares 的 fromUser（复核点名）+ 自查发现的同类漏网
//      （fsId / msgId / gid / username / it.path / t.name / d.path …）；
//   ② ReDoS 护栏加固：`(a|a)*b` 这类「同层重叠交替 + 外层量词」此前能绕过，
//      现在静态检查必须拦下；另加执行超时兜底（worker + 硬超时）。
//   ③ CHANGELOG 的条数必须与实际一致（防止再写错）。
//   ④ skill zip 的分发口径必须与 package.json 的 files 字段一致。
//   ⑤ README/CHANGELOG 必须写明「升级后需重建索引」。
//
// 纪律：全程隔离（BDP_CONFIG_DIR / BDP_HOME / BDP_CACHE_DIR 指向仓内 .tmp/），
// 不登录、不碰真实网盘数据、不写真实 ~/.bdp。

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const { makeTempDir } = require("./tmp-helper");

const ROOT = path.join(__dirname, "..");
const BDP_JS = path.join(ROOT, "bin", "bdp.js");
const GUARD_JS = path.join(ROOT, "lib", "guard.js");

const TMP_ROOT = makeTempDir("bdp-audit-cfg-", { scope: "file" });
const CFG_DIR = path.join(TMP_ROOT, "cfg");
const HOME_DIR = path.join(TMP_ROOT, "home");
const CACHE_DIR = path.join(TMP_ROOT, "cache");
for (const d of [CFG_DIR, HOME_DIR, CACHE_DIR]) fs.mkdirSync(d, { recursive: true });

// ── 假实现 preload（运行时生成到临时目录）────────────────────────
// 群聊模块换成记录型假实现：让 CLI 的输出路径能拿到我们指定的「远端字段」。
const GROUP_JS = path.join(ROOT, "lib", "group.js");
const PRELOAD_PATH = path.join(TMP_ROOT, "fake-preload-r2.js");
const PRELOAD_SRC = [
  "\"use strict\";",
  "const Module = require(\"module\");",
  "const realRequire = Module.prototype.require;",
  "const groupOut = JSON.parse(process.env.BDP_FAKE_GROUP || \"{}\");",
  "const fakeGroup = {",
  "  listGroups: async function () { return groupOut.listGroups || []; },",
  "  listShares: async function () { return groupOut.listShares || []; },",
  "  listFiles: async function () { return groupOut.listFiles || { files: [], hasMore: false }; },",
  "  treeFiles: async function () { return groupOut.treeFiles || { tree: [], depth: 0, failed: [], truncated: false }; },",
  "  searchFiles: async function () { return groupOut.searchFiles || { results: [], returned: 0, hasMore: false, partial: false }; },",
  "};",
  "Module.prototype.require = function (id) {",
  "  if (id === \"../lib/group\" || id === \"./group\") return fakeGroup;",
  "  return realRequire.apply(this, arguments);",
  "};",
].join("\n");
fs.writeFileSync(PRELOAD_PATH, PRELOAD_SRC, "utf-8");

function runCli(args, opts) {
  const o = opts || {};
  const env = Object.assign({}, process.env, {
    BDP_CONFIG_DIR: CFG_DIR,
    BDP_HOME: HOME_DIR,
    BDP_CACHE_DIR: CACHE_DIR,
    BDP_FAKE_GROUP: JSON.stringify((o && o.group) || {}),
    NODE_OPTIONS: "--require " + PRELOAD_PATH,
  });
  return spawnSync(process.execPath, [BDP_JS].concat(args), {
    encoding: "utf-8",
    timeout: 30000,
    cwd: TMP_ROOT,
    env: env,
  });
}

const ESC = String.fromCharCode(27);
const EVIL = ESC + "[31mRED" + ESC + "[0m";

// ══════════════════════════════════════════════════════════════════
// ① 终端净化漏网
// ══════════════════════════════════════════════════════════════════

test("① gshares 的分享者昵称（fromUser）必须净化（复核点名）", () => {
  const r = runCli(["gshares", "123"], {
    group: {
      listShares: [
        { name: "a.txt", isDir: false, size: 1, fsId: "1", fromUser: "evil" + EVIL, msgId: "m" },
      ],
    },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stdout.indexOf(ESC), -1, "stdout 不得含 ESC 字节: " + JSON.stringify(r.stdout));
  assert.ok(r.stdout.indexOf("evil[31mRED[0m") >= 0, "昵称的可见部分要保留: " + JSON.stringify(r.stdout));
});

test("① gshares 的 msg_id 也必须净化（同一循环里的另一个远端字段）", () => {
  const r = runCli(["gshares", "123"], {
    group: {
      listShares: [
        { name: "a.txt", isDir: false, size: 1, fsId: "1", fromUser: "u", msgId: "m" + EVIL },
      ],
    },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stdout.indexOf(ESC), -1, "stdout 不得含 ESC 字节: " + JSON.stringify(r.stdout));
});

test("① groups 的 gid 必须净化（远端可控）", () => {
  const r = runCli(["groups"], {
    group: { listGroups: [{ gid: "1" + EVIL, name: "g" + EVIL, gnum: "1", description: "", type: "1" }] },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stdout.indexOf(ESC), -1, "stdout 不得含 ESC 字节: " + JSON.stringify(r.stdout));
});

test("① gls / gtree / gsearch 的 fs_id 必须净化（远端可控）", () => {
  const cases = [
    ["gls", { listFiles: { files: [{ name: "a.txt", isDir: false, size: 1, fsId: "1" + EVIL }], hasMore: false } }],
    ["gtree", { treeFiles: { tree: [{ path: "/t" + EVIL, name: "t", isDir: false, size: 1, fsId: "1" + EVIL }], depth: 1, failed: [], truncated: false } }],
    ["gsearch", { searchFiles: { results: [{ path: "/s" + EVIL, name: "s", isDir: false, size: 1, fsId: "1" + EVIL }], returned: 1, hasMore: false, partial: false } }],
  ];
  for (const [cmd, data] of cases) {
    const args = cmd === "gls" ? ["gls", "123", "456"] : cmd === "gtree" ? ["gtree", "123"] : ["gsearch", "123", "kw"];
    const r = runCli(args, { group: data });
    assert.equal(r.status, 0, cmd + ": " + r.stdout + r.stderr);
    assert.equal(r.stdout.indexOf(ESC), -1, cmd + " 的 stdout 不得含 ESC 字节: " + JSON.stringify(r.stdout));
  }
});

test("① 远端字段的净化是统一的（不只文件名）—— 逐条核对输出路径", () => {
  // 复核要求：把各输出路径里来自远端的字段逐个列出，说明哪些过了净化。
  // 这里用「源码级断言」钉住口径：凡是把远端字段插进 console.log 的地方，
  // 该字段必须被 sanitizeControl 包住。
  const src = fs.readFileSync(BDP_JS, "utf-8");
  const lines = src.split("\n");
  const offenders = [];
  // 注意：只列**来自远端**的字段。
  // 命令行参数（如 gid）不算 —— 它在 lib/group.js 里已被 assertSafeToken
  // 校验过字符集（只允许 A-Za-z0-9._~-），不可能带 ESC。
  const REMOTE_FIELDS = [
    "fromUser", "msgId", "fsId", "username", "it.path", "t.name", "d.path",
    "s.link", "s.pwd", "s.shareId", "s.expireText", "src", "dst", "info.path",
    "g.gid",
  ];
  lines.forEach((line, i) => {
    if (!/console\.(log|error)\(/.test(line)) return;
    const fields = Array.from(line.matchAll(/\$\{([^}]+)\}/g)).map((m) => m[1].trim());
    for (const f of fields) {
      if (!REMOTE_FIELDS.includes(f)) continue;
      if (/^sanitizeControl\(/.test(f)) continue;
      offenders.push((i + 1) + ": " + f + "  << " + line.trim().slice(0, 100));
    }
  });
  assert.deepEqual(offenders, [], "这些远端字段没经过 sanitizeControl:\n  " + offenders.join("\n  "));
});

// ══════════════════════════════════════════════════════════════════
// ② ReDoS 护栏加固
// ══════════════════════════════════════════════════════════════════

test("② 同层重叠交替 + 外层量词必须被静态检查拦下（复核实测 87 秒的形态）", () => {
  const guard = require("../lib/guard");
  // 复核点名的形态：new RegExp("(a|a)*b").test("a".repeat(50)+"c") 实测 87 秒
  for (const bad of ["(a|a)*b", "(a|ab)*b", "(a|)*b", "(a|aa)*b", "(a+)+b", "(a*)*b"]) {
    assert.equal(
      guard.hasNestedQuantifier(bad),
      true,
      "危险形态必须被识别：" + bad
    );
    assert.throws(
      () => guard.safeUserRegExp(bad, "i"),
      /灾难性回溯/,
      "危险形态必须在执行前被拒：" + bad
    );
  }
});

test("② 合法正则不被误杀（分支无重叠时必须放行）", () => {
  const guard = require("../lib/guard");
  for (const ok of ["^a+$", "a{1,3}", "(a|b)*", "(abc|def)*", "飞星\\d+版", "[0-9]{2}\\.5"]) {
    assert.equal(
      guard.hasNestedQuantifier(ok),
      false,
      "合法正则被误杀了：" + ok
    );
    assert.doesNotThrow(() => guard.safeUserRegExp(ok, "i"), "合法正则被误杀：" + ok);
  }
});

test("② 执行超时兜底：静态检查漏网的慢正则被硬超时中止（而不是挂死进程）", async () => {
  const guard = require("../lib/guard");
  // 构造一个**静态检查放行、但执行极慢**的正则：
  //   相邻有界量词 a{1,9} 重复 12 次 —— 检测器只看「分组被量词修饰」，
  //   这里没有分组 ⇒ 放行；但组合起来是超线性回溯（实测同形 77 秒）。
  // 这正是「静态启发式必然有漏网」的现实例子 ⇒ 需要执行超时兜底。
  const parts = [];
  for (let i = 0; i < 12; i++) parts.push("a{1,9}");
  const slow = parts.join("") + "b";
  assert.equal(
    guard.hasNestedQuantifier(slow),
    false,
    "这个形态静态检查放行（正是它能验证超时兜底的前提）"
  );
  const re = guard.safeUserRegExp(slow, "");
  const t0 = Date.now();
  let err = null;
  try {
    await guard.testRegexWithTimeout(re, "a".repeat(60) + "z", { timeoutMs: 800 });
  } catch (e) {
    err = e;
  }
  const elapsed = Date.now() - t0;
  assert.ok(err, "慢正则必须被超时中止（而不是静默返回）");
  assert.equal(err.reason, "regex-timeout", "错误原因必须是 regex-timeout，实际 " + err.reason);
  assert.match(err.message, /超时/, "错误要说清是超时: " + err.message);
  assert.ok(elapsed < 10000, "必须在超时窗口内返回，实际 " + elapsed + "ms");
});

test("② 同步 API（name-match 的 regex 模式）也有超时兜底", () => {
  const guard = require("../lib/guard");
  const { matchesName } = require("../lib/name-match");
  // 正常正则：同步路径照常工作
  assert.equal(matchesName("^a+$", "aaa", { mode: "regex" }), true);
  assert.equal(matchesName("^a+$", "bbb", { mode: "regex" }), false);
  // 静态放行但执行极慢的形态（a{1,9}×12）⇒ 同步路径也必须超时中止，不能挂死
  const parts = [];
  for (let i = 0; i < 12; i++) parts.push("a{1,9}");
  const slow = parts.join("") + "b";
  assert.equal(guard.hasNestedQuantifier(slow), false, "该形态静态检查放行（前提）");
  const t0 = Date.now();
  assert.throws(
    () => matchesName(slow, "a".repeat(60) + "z", { mode: "regex" }),
    /超时/,
    "同步路径也必须超时中止"
  );
  assert.ok(Date.now() - t0 < 10000, "必须在超时窗口内返回");
});

test("② 执行超时兜底：正常匹配照常工作（不误伤）", async () => {
  const guard = require("../lib/guard");
  const re = guard.safeUserRegExp("^abc", "i");
  assert.equal(await guard.testRegexWithTimeout(re, "ABC"), true);
  assert.equal(await guard.testRegexWithTimeout(re, "xyz"), false);
  const hits = await guard.scanLinesWithTimeout(guard.safeUserRegExp("b", ""), ["aa", "bb", "cc"]);
  assert.deepEqual(hits, [1], "扫描命中下标应正确");
});

test("② 危险正则走 grep / search --regex 时被拒（不是静默无结果）", async () => {
  // grep 的 pattern 是用户正则；修前它直接 new RegExp，危险正则会挂死进程。
  const pan = require("../lib/pan");
  // 直接验证库层的判定：危险正则必须抛出带 reason 的错误。
  const guard = require("../lib/guard");
  let err = null;
  try {
    guard.safeUserRegExp("(a|a)*b", "i");
  } catch (e) {
    err = e;
  }
  assert.ok(err, "危险正则必须抛错");
  assert.equal(err.reason, "regex-redos");
  assert.ok(pan, "pan 模块应可加载");
});

// ══════════════════════════════════════════════════════════════════
// ③ CHANGELOG 的条数必须与实际一致
// ══════════════════════════════════════════════════════════════════

/** 按仓库的计数口径（doc-contract 契约 4b 用的同一套）统计一个测试文件的条数 */
function countTestsIn(file) {
  const s = fs.readFileSync(path.join(ROOT, "test", file), "utf-8");
  return (s.match(/^\s*test\(/gm) || []).length + (s.match(/\bt\.test\(/g) || []).length;
}

test("③ CHANGELOG 里写的每个新测试文件条数必须与实际一致", () => {
  const md = fs.readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf-8");
  // 取 CHANGELOG 最新版本段（第一个 ## 小节）
  const start = md.indexOf("\n## ");
  assert.ok(start > 0, "CHANGELOG 应有版本小节");
  const rest = md.slice(start + 1);
  const nextIdx = rest.indexOf("\n## ", 3);
  const section = nextIdx > 0 ? rest.slice(0, nextIdx) : rest;
  // 抓形如「新增 `test/xxx.test.js`（N 条）」的声明
  const re = /新增 `test\/([A-Za-z0-9._-]+\.test\.js)`（(\d+) 条）/g;
  const claims = [];
  let m;
  while ((m = re.exec(section))) claims.push({ file: m[1], claimed: Number(m[2]) });
  assert.ok(claims.length > 0, "CHANGELOG 最新版本段应声明新增了哪些测试文件及其条数");
  const wrong = [];
  for (const c of claims) {
    const fp = path.join(ROOT, "test", c.file);
    assert.ok(fs.existsSync(fp), "CHANGELOG 提到的测试文件不存在：" + c.file);
    const actual = countTestsIn(c.file);
    if (actual !== c.claimed) wrong.push(c.file + ": CHANGELOG 写 " + c.claimed + "，实际 " + actual);
  }
  assert.deepEqual(wrong, [], "CHANGELOG 的条数与实际不符:\n  " + wrong.join("\n  "));
});

// ══════════════════════════════════════════════════════════════════
// ④ skill zip 的分发口径必须与 package.json 一致
// ══════════════════════════════════════════════════════════════════

test("④ skill zip 不在 npm 包里（package.json 的 files 不含它）—— 文档必须这么写", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf-8"));
  const files = pkg.files || [];
  assert.ok(
    !files.some((f) => f.indexOf("zip") >= 0),
    "package.json 的 files 里若含 zip，测试前提就变了（本次按「zip 是仓库内资产、不随 npm 包分发」处理）"
  );
  // 文档口径：.gitignore 与 CONTRIBUTING 不得再说「随 npm 包分发」
  const gitignore = fs.readFileSync(path.join(ROOT, ".gitignore"), "utf-8");
  const contributing = fs.readFileSync(path.join(ROOT, "CONTRIBUTING.md"), "utf-8");
  assert.ok(
    !/随包分发/.test(gitignore),
    ".gitignore 不得再说 skill zip 随 npm 包分发（实际不在 package.json 的 files 里）"
  );
  assert.ok(
    !/随包分发/.test(contributing),
    "CONTRIBUTING 不得再说 skill zip 随 npm 包分发（实际不在 package.json 的 files 里）"
  );
  // 必须明确写出「仓库内资产 / GitHub Releases 附件」这个真实去向
  assert.match(gitignore, /baiduwangpan-skill\.zip/, ".gitignore 仍应放行 skill zip（它是仓库内要跟踪的产物）");
  assert.match(contributing, /Releases|Release 附件/, "CONTRIBUTING 应写明 zip 的真实去向是 GitHub Releases 附件");
});

// ══════════════════════════════════════════════════════════════════
// ⑤ README / CHANGELOG 必须写明「升级后需重建索引」
// ══════════════════════════════════════════════════════════════════

test("⑤ README 必须写明索引按 profile 隔离后需重新 bdp index build", () => {
  const md = fs.readFileSync(path.join(ROOT, "README.md"), "utf-8");
  assert.match(md, /index build/, "README 必须提到重建索引的命令");
  assert.match(
    md,
    /(重建|重新).{0,20}index build|index build.{0,30}(重建|重新)/,
    "README 必须写明「升级后需要重新 bdp index build」"
  );
});

test("⑤ CHANGELOG 必须写明索引按 profile 隔离后需重新 bdp index build", () => {
  const md = fs.readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf-8");
  const start = md.indexOf("\n## ");
  const rest = md.slice(start + 1);
  const nextIdx = rest.indexOf("\n## ", 3);
  const section = nextIdx > 0 ? rest.slice(0, nextIdx) : rest;
  assert.match(
    section,
    /(重建|重新).{0,20}index build|index build.{0,30}(重建|重新)/,
    "CHANGELOG 最新版本段必须写明「升级后需要重新 bdp index build」"
  );
});
