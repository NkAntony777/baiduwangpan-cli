// test/fts5-missing.test.js — 「内置 SQLite 没有 FTS5」这条路径的覆盖
//
// 覆盖三件事：
//   ① openIndex 失败时抛**可读**错误（结论 + 下一步），而不是裸的
//      "no such module: fts5"；
//   ② 失败时**句柄必须已关闭** —— 否则 Windows 上删临时目录必然 EBUSY
//      （v1.15.0 的 CI 就是这么红的：unlink ...\index\default.db → EBUSY）；
//   ③ CLI（bdp index / bdp ask / bdp doctor）与 MCP 给出**同一口径**的提示。
//
// 模拟方式：替换 node:sqlite 模块（见 test/fixtures/no-fts5.js），
// **不依赖任何特定 Node 版本** —— 本机（Node 24，自带 FTS5）也能测这条路径。
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { makeTempDir } = require("./tmp-helper");

const ROOT = path.join(__dirname, "..");
const CLI = path.join(ROOT, "bin", "bdp.js");
const FIXTURE = path.join(__dirname, "fixtures", "no-fts5.js");
const store = require("../lib/index-store");

/** 断言一段文本是「可读的 FTS5 提示」而不是裸 SQL 报错。 */
function assertFts5Message(msg, label) {
  assert.ok(msg, label + " 应有错误文本");
  assert.match(msg, /FTS5/, label + " 的提示应点明 FTS5: " + msg);
  assert.match(msg, /22\.16\.0/, label + " 的提示应写明需要的 Node 下限: " + msg);
  assert.ok(
    msg.indexOf("no such module: fts5") < 0,
    label + " 不应把裸 SQL 错误当结论给用户: " + msg
  );
}

// ── ① 库层：可读错误 + 句柄已关 ─────────────────────────────────────────

test("openIndex: 内置 SQLite 缺 FTS5 → 抛可读错误（带稳定 code 与升级指引）", () => {
  let closed = false;
  const fake = {
    DatabaseSync: function () {
      return {
        exec(sql) {
          if (/using\s+fts5/i.test(String(sql))) throw new Error("no such module: fts5");
        },
        close() {
          closed = true;
        },
        prepare() {
          throw new Error("缺 FTS5 时不该走到 prepare");
        },
      };
    },
  };
  const dir = makeTempDir("bdp-fts5-");
  assert.throws(
    () => store.openIndex(path.join(dir, "no-fts5.db"), { sqlite: fake }),
    (err) => {
      assert.equal(err.code, "FTS5_UNSUPPORTED", "错误码应稳定可判");
      assertFts5Message(err.message, "openIndex 的错误");
      return true;
    }
  );
  assert.equal(
    closed,
    true,
    "初始化失败时必须关闭 db 句柄 —— 否则 Windows 上这个 .db 删不掉（EBUSY）"
  );
});

test("openIndex: 真实 SQLite 模拟缺 FTS5 → 失败后临时目录仍可删除（Windows EBUSY 回归）", () => {
  const fx = require("./fixtures/no-fts5");
  fx.install();
  const dir = makeTempDir("bdp-fts5-");
  const db = path.join(dir, "real.db");
  try {
    assert.throws(
      () => store.openIndex(db),
      (err) => err.code === "FTS5_UNSUPPORTED"
    );
  } finally {
    fx.restore();
  }
  // 句柄没关的话，Windows 上这里必然 EBUSY/EPERM
  // （v1.15.0 的 CI 实测：unlink ...\index\default.db → EBUSY）。
  assert.doesNotThrow(
    () => fs.rmSync(dir, { recursive: true, force: true }),
    "删临时库目录失败 —— db 句柄泄漏了（Windows 上表现为 EBUSY/EPERM）"
  );
});

// ── ② CLI 层：同口径的可读提示 ───────────────────────────────────────

/** 在「缺 FTS5」的模拟环境里跑一次 CLI（子进程预加载夹具）。 */
function cliNoFts5(args) {
  const home = makeTempDir("bdp-fts5-");
  fs.writeFileSync(
    path.join(home, "config.json"),
    JSON.stringify({ ua: "t", pcsPath: path.join(home, "nope", "BaiduPCS-Go.exe") }),
    "utf8"
  );
  const r = spawnSync(process.execPath, ["-r", FIXTURE, CLI].concat(args), {
    encoding: "utf8",
    timeout: 60000,
    env: Object.assign({}, process.env, {
      BDP_NO_FTS5_AUTOLOAD: "1",
      BDP_CONFIG_DIR: home,
      BDP_HOME: home,
    }),
  });
  return r;
}

test("CLI bdp index status: 缺 FTS5 → 可读提示 + 退出码 1（不是整屏 SQL 报错）", () => {
  const r = cliNoFts5(["index", "status", "--json"]);
  assert.equal(r.status, 1, "失败必须非 0 退出码");
  const out = JSON.parse(String(r.stdout).replace(/^\uFEFF/, ""));
  assert.equal(out.ok, false);
  assertFts5Message(out.error, "bdp index status");
  assert.ok(
    String(r.stderr).indexOf("CREATE VIRTUAL TABLE") < 0,
    "stderr 不应出现 SQL 语句原文: " + r.stderr
  );
});

test("CLI bdp ask: 缺 FTS5 → 与 index status 同口径的提示", () => {
  const r = cliNoFts5(["ask", "量子力学", "--json"]);
  assert.equal(r.status, 1, "失败必须非 0 退出码");
  const out = JSON.parse(String(r.stdout).replace(/^\uFEFF/, ""));
  assertFts5Message(out.error, "bdp ask");
});

test("CLI bdp doctor: 缺 FTS5 → 诊断里点明是运行时能力不够", () => {
  const r = cliNoFts5(["doctor", "--json"]);
  // doctor 在「未登录 / 引擎缺失」时本来就退出 1（与本次改动无关），
  // 所以这里只断言**结论内容**，不断言退出码。
  const out = JSON.parse(String(r.stdout).replace(/^\uFEFF/, ""));
  const detail = String(out.index && out.index.detail);
  assert.match(detail, /FTS5/, "doctor 的索引诊断应点明 FTS5: " + detail);
  assert.match(detail, /22\.16\.0/);
});

// ── ③ MCP 层：同一份措辞 ─────────────────────────────────────────────

test("MCP bdp_ask: 缺 FTS5 → 同一份可读提示（不是裸 SQL 报错）", async () => {
  const fx = require("./fixtures/no-fts5");
  fx.install();
  try {
    const mcp = require("../lib/mcp");
    await assert.rejects(
      () => mcp.callTool("bdp_ask", { query: "量子力学" }),
      (err) => {
        assert.match(String(err && err.message), /FTS5/, "MCP 侧应给出可读提示: " + (err && err.message));
        return true;
      }
    );
  } finally {
    fx.restore();
  }
});
