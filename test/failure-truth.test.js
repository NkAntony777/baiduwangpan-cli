// 「失败不得被包装成成功」—— 真实端到端复跑暴露的缺陷的回归测试。
//
// 本文件逐条钉住（每条都能演示「修复前红、修复后绿」）：
//   A  index build 扫描全失败 ⇒ 曾报 ok=true / exit 0，且照样刷新 indexed_at
//   B  index build 部分失败 ⇒ partial 与 complete 必须可区分（ask/doctor 不得说成 complete）
//   B' 索引新鲜度**两套口径**（doctor 读行级 / ask 读 meta 级）⇒ 同一索引两个结论
//   C  du 扫描全失败 ⇒ 曾报 ok=true（size=0 被当成「目录是空的」）
//   D  get 远端路径不存在 ⇒ 曾报 ok=true（engine=pcs），且**没有 verified 字段**
//   E  ls 的 size 是估算值（引擎展示串反推）⇒ 调用方会拿它做预校验而误判
//   F  put 输出的保存路径与实际落盘不一致（引擎少报一层目录）⇒ 照提示去 get 会扑空
//
// 纪律：全程**不登录账号、不碰真实网盘、不触真实网络** —— 引擎与 lib/http 都是假实现。
// 临时目录一律落仓内 .tmp/（makeTempDir + 已登记前缀）。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { makeTempDir, removeTree } = require("./tmp-helper");

const BDP_JS = path.join(__dirname, "..", "bin", "bdp.js");
const PRELOAD = path.join(__dirname, "fixtures", "fake-truth-preload.js");

// ── 隔离配置（绝不碰用户的 ~/.bdp）────────────────────────────────────
const TMP_CFG = makeTempDir("bdp-truth-cfg-", { scope: "file" });
process.env.BDP_CONFIG_DIR = TMP_CFG;
process.env.BDP_HOME = TMP_CFG;
process.env.BDP_CACHE_DIR = path.join(TMP_CFG, "cache");
fs.writeFileSync(
  path.join(TMP_CFG, "config.json"),
  JSON.stringify({ ua: "test-ua", pcsPath: "BaiduPCS-Go", bduss: "fake-bduss", stoken: "fake-stoken" }),
  "utf-8"
);
test.after(() => removeTree(TMP_CFG));

const store = require("../lib/index-store");

/** 跑一条 bdp 命令（引擎与 web API 都是假实现）。 */
function runCli(args, opts = {}) {
  const env = Object.assign({}, process.env, {
    BDP_CONFIG_DIR: opts.cfgDir || TMP_CFG,
    BDP_HOME: opts.home || TMP_CFG,
    BDP_CACHE_DIR: path.join(opts.home || TMP_CFG, "cache"),
  });
  Object.assign(env, opts.env || {});
  const nodeArgs = opts.noPreload ? [] : ["--require", PRELOAD];
  const r = spawnSync(process.execPath, nodeArgs.concat([BDP_JS]).concat(args), {
    encoding: "utf-8",
    timeout: 60000,
    env,
  });
  return { status: r.status, stdout: r.stdout || "", stderr: r.stderr || "" };
}

function runCliJson(args, opts = {}) {
  const r = runCli(args, opts);
  let out = null;
  try {
    out = JSON.parse(r.stdout.replace(/^\uFEFF/, ""));
  } catch {
    assert.fail(
      "命令 " + args.join(" ") + " 的 stdout 不是合法 JSON\nstdout: " + r.stdout.slice(0, 400) +
      "\nstderr: " + r.stderr.slice(0, 400)
    );
  }
  return { ...r, out };
}

const DAY = 24 * 60 * 60 * 1000;

/** 造一个「30 天前建的旧索引」（有文件 + meta indexed_at）。 */
function seedOldIndex(dbPath, ageMs = 30 * DAY) {
  const h = store.openIndex(dbPath);
  store.upsertFile(h, {
    path: "/x/old.txt",
    name: "old.txt",
    dir: "/x",
    size: 10,
    mtime: 0,
    md5: "d",
    ext: "txt",
    content: "量子力学",
  });
  h.db.prepare("UPDATE files SET indexed_at = ?").run(Date.now() - ageMs);
  store.writeMeta(h, "indexed_at", String(Date.now() - ageMs));
  store.writeMeta(h, "index_state", "complete");
  h.close();
}

const OFFLINE = { BDP_FAKE_WEB_MODE: "offline", BDP_FAKE_ENGINE_LOCATE: "" };

// ══ A：index build 扫描全失败 ═══════════════════════════════════════════
test("A: index build 扫描全失败 ⇒ ok=false + 非 0 退出码，且**不刷新 indexed_at**", () => {
  const db = path.join(makeTempDir("bdp-truth-db-"), "idx.db");
  seedOldIndex(db);

  const r = runCliJson(["index", "build", "/x", "--db", db, "--no-extract", "--json"], { env: OFFLINE });

  assert.notEqual(r.status, 0, "全失败必须以非 0 退出码结束（修复前是 exit 0）");
  assert.equal(r.out.ok, false, "全失败不得报 ok=true（修复前是 ok=true）");
  assert.equal(r.out.status, "failed");
  assert.match(r.out.error, /目录扫描均失败/);

  // 老索引**不能被失败构建刷新**（修复前 indexed_at 被写成 now ⇒ ageHours=0）
  const h = store.openIndex(db);
  const health = store.indexHealth(h);
  h.close();
  assert.equal(health.state, "stale", "30 天前的索引仍是 stale，不能被一次失败构建刷新成 complete");
  assert.ok(health.ageHours > 24 * 29, "indexed_at 必须保持原值，实际 ageHours=" + health.ageHours);
});

test("A2: index build 全失败（文本通道）⇒ stderr 报错 + 非 0 退出码", () => {
  const db = path.join(makeTempDir("bdp-truth-db-"), "idx.db");
  const r = runCli(["index", "build", "/x", "--db", db, "--no-extract"], { env: OFFLINE });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /索引构建失败/);
  assert.ok(!/✅ 索引完成/.test(r.stdout), "不得打印「索引完成」");
});

// ══ B：index build 部分失败 ⇒ partial 可区分 ════════════════════════════
const PARTIAL_WEB = {
  BDP_FAKE_WEB_MODE: "listing",
  BDP_FAKE_ENGINE_LOCATE: "",
  BDP_FAKE_WEB_LIST: JSON.stringify({
    "/x": [
      { server_filename: "a.txt", size: 10, isdir: 0, path: "/x/a.txt" },
      { server_filename: "sub", isdir: 1, path: "/x/sub" },
    ],
    "/x/sub": [{ server_filename: "b.txt", size: 20, isdir: 0, path: "/x/sub/b.txt" }],
  }),
  BDP_FAKE_WEB_FAIL_DIRS: "/x/sub",
};

test("B: index build 部分目录失败 ⇒ status=partial（不是 complete）", () => {
  const db = path.join(makeTempDir("bdp-truth-db-"), "idx.db");
  const r = runCliJson(["index", "build", "/x", "--db", db, "--no-extract", "--json"], { env: PARTIAL_WEB });
  assert.equal(r.status, 0, "部分失败仍然产出了可用索引");
  assert.equal(r.out.ok, true);
  assert.equal(r.out.status, "partial");
  assert.equal(r.out.partial, true);
  assert.ok(r.out.failedDirs >= 1, "必须报出失败的目录数");

  const h = store.openIndex(db);
  const health = store.indexHealth(h);
  h.close();
  assert.equal(health.state, "partial", "索引状态必须是 partial");
  assert.equal(health.fresh, false, "partial 不是 fresh");
});

test("B2: 部分失败时 indexed_at **不**刷新（否则半新半旧的索引会被说成全新）", () => {
  const db = path.join(makeTempDir("bdp-truth-db-"), "idx.db");
  seedOldIndex(db);
  const r = runCliJson(["index", "build", "/x", "--db", db, "--no-extract", "--json"], { env: PARTIAL_WEB });
  assert.equal(r.status, 0);
  const h = store.openIndex(db);
  const health = store.indexHealth(h);
  h.close();
  assert.equal(health.state, "partial");
  assert.ok(health.ageHours > 24 * 29, "indexed_at 必须仍是上次完整构建的时刻");
});

// ══ B'：新鲜度口径统一（doctor / ask / index status 同口径）══════════════
function buildDefaultIndex(env) {
  const r = runCliJson(["index", "build", "/x", "--no-extract", "--json"], { env });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return r.out;
}

function readAskState() {
  const r = runCliJson(["ask", "量子力学", "--json"]);
  return { state: r.out.indexState, note: r.out.note, status: r.status };
}

function readDoctorIndex() {
  const r = runCliJson(["doctor", "--json"]);
  return { state: r.out.index.state, fresh: r.out.index.fresh, detail: r.out.index.detail };
}

test("B': 新鲜度只有一套口径 —— doctor 与 ask 对同一索引给出一致结论", () => {
  // ① 完整构建 ⇒ 两边都 say complete
  buildDefaultIndex({
    BDP_FAKE_WEB_MODE: "listing",
    BDP_FAKE_ENGINE_LOCATE: "",
    BDP_FAKE_WEB_LIST: JSON.stringify({ "*": [{ server_filename: "a.txt", size: 10, isdir: 0, path: "/x/a.txt" }] }),
  });
  let ask = readAskState();
  let doctor = readDoctorIndex();
  assert.equal(ask.state, "complete");
  assert.equal(doctor.state, "complete", "doctor 与 ask 结论必须一致");
  assert.equal(doctor.fresh, true);

  // ② 把 meta indexed_at 改成 30 天前 ⇒ 两边都 say stale
  const db = store.defaultIndexPath();
  const h = store.openIndex(db);
  store.writeMeta(h, "indexed_at", String(Date.now() - 30 * DAY));
  store.writeMeta(h, "index_state", "complete");
  h.close();
  ask = readAskState();
  doctor = readDoctorIndex();
  assert.equal(ask.state, "stale");
  assert.equal(doctor.state, "stale", "doctor 与 ask 结论必须一致（修复前 doctor 说「7 天内」、ask 说 stale）");
  assert.equal(doctor.fresh, false);
  assert.match(doctor.detail, /7 天/);

  // ③ 残缺构建 ⇒ 两边都 say partial
  buildDefaultIndex(PARTIAL_WEB);
  ask = readAskState();
  doctor = readDoctorIndex();
  assert.equal(ask.state, "partial");
  assert.equal(doctor.state, "partial", "doctor 与 ask 结论必须一致");
  assert.equal(doctor.fresh, false);
  assert.match(ask.note, /不完整/);
});

test("B'': index status 与 ask 同口径（不再各报各的）", () => {
  buildDefaultIndex(PARTIAL_WEB);
  const st = runCliJson(["index", "status", "--json"]);
  assert.equal(st.out.indexState, "partial");
  assert.equal(st.out.indexFresh, false);
  const ask = readAskState();
  assert.equal(st.out.indexState, ask.state);
});

// ══ C：du 扫描全失败 ════════════════════════════════════════════════════
test("C: du 扫描全失败 ⇒ ok=false + 非 0 退出码（不再拿 size=0 当成功）", () => {
  const r = runCliJson(["du", "/x", "--json"], { env: OFFLINE });
  assert.notEqual(r.status, 0, "全失败必须以非 0 退出码结束（修复前是 exit 0）");
  assert.equal(r.out.ok, false, "全失败不得报 ok=true（修复前是 ok=true）");
  assert.equal(r.out.allFailed, true);
  assert.match(r.out.error, /目录扫描均失败/);
});

test("C2: du 文本通道全失败 ⇒ stderr 报错，不打印 0 字节的「结论」", () => {
  const r = runCli(["du", "/x"], { env: OFFLINE });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /容量统计失败/);
  assert.ok(!/^0\s/.test(r.stdout.trim()), "不得把 0 字节当结论打印出来");
});

// ══ D：get 远端路径不存在 ═══════════════════════════════════════════════
test("D: get 远端路径不存在 ⇒ ok=false + errno 31066（不再报 engine=pcs 的成功）", () => {
  const r = runCliJson(["get", "/this-path-does-not-exist-zzz999.epub", "--json"], {
    env: Object.assign({}, OFFLINE, { BDP_FAKE_ENGINE_D: "下载完成, 数据总量: 0B\n" }),
  });
  assert.notEqual(r.status, 0, "没下到东西必须以非 0 退出码结束（修复前是 exit 0）");
  assert.equal(r.out.ok, false, "没下到不得报 ok=true（修复前是 ok=true）");
  assert.equal(r.out.errno, 31066, "必须带可判定的错误码");
  assert.match(r.out.error, /没有下载到任何数据/);
});

test("D2: verified 在所有分支都有定义（pcs 回退 / dry-run / 群文件）", () => {
  // ① 引擎回退分支（拿不到 dlink，引擎确实下到了东西）
  const r1 = runCliJson(["get", "/x.bin", "--json"], {
    env: Object.assign({}, OFFLINE, { BDP_FAKE_ENGINE_D: "下载完成, 数据总量: 100B\n" }),
  });
  assert.equal(r1.status, 0, r1.stdout + r1.stderr);
  assert.equal(r1.out.engine, "pcs");
  assert.equal(r1.out.verified, false, "引擎回退分支不做校验 ⇒ verified 必须有定义且为 false");

  // ② dry-run 分支
  const r2 = runCliJson(["get", "/x.bin", "--dry-run", "--json"], { env: OFFLINE });
  assert.equal(r2.status, 0, r2.stdout + r2.stderr);
  assert.equal(r2.out.verified, false);

  // ③ 群文件分支（dry-run：免转存，无 size 校验）
  const r3 = runCliJson(["get", "123456:654321", "--dry-run", "--json"], { env: OFFLINE });
  assert.equal(r3.status, 0, r3.stdout + r3.stderr);
  assert.equal(r3.out.groupDownload, true);
  assert.equal(r3.out.verified, false);
});

// ══ E：ls 的 size 口径 ═══════════════════════════════════════════════════
const LS_TABLE = "   1  11.73MB  2026-12-03 10:00:00  book.epub\n";
const AUTHORITATIVE = 12294816; // 权威字节数（web /api/list）

test("E: ls 拿到权威字节数时用权威值，并标明不是估算", () => {
  const r = runCliJson(["ls", "/x", "--json"], {
    env: {
      BDP_FAKE_WEB_MODE: "listing",
      BDP_FAKE_ENGINE_LOCATE: "",
      BDP_FAKE_ENGINE_LS: LS_TABLE,
      BDP_FAKE_WEB_LIST: JSON.stringify({
        "*": [{ server_filename: "book.epub", size: AUTHORITATIVE, isdir: 0, path: "/x/book.epub" }],
      }),
    },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.out.entries[0].size, AUTHORITATIVE, "必须用权威字节数");
  assert.equal(r.out.entries[0].sizeIsEstimate, false);
  assert.equal(r.out.entries[0].sizeSource, "web-api");
  assert.equal(r.out.sizeSource, "web-api");
  assert.equal(r.out.sizeIsEstimate, false);
});

test("E2: 拿不到权威值时 size 显式标注为估算（调用方不会误用）", () => {
  const r = runCliJson(["ls", "/x", "--json"], {
    env: { BDP_FAKE_WEB_MODE: "offline", BDP_FAKE_ENGINE_LOCATE: "", BDP_FAKE_ENGINE_LS: LS_TABLE },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const e = r.out.entries[0];
  assert.equal(e.sizeIsEstimate, true, "估算值必须被显式标注（修复前没有任何标记）");
  assert.equal(e.sizeSource, "engine-display");
  assert.equal(r.out.sizeIsEstimate, true);
  assert.equal(r.out.sizeSource, "engine-display");
  assert.notEqual(e.size, AUTHORITATIVE, "引擎展示串反推出来的就是估算值（实测差 4980 字节）");
});

// ══ F：put 的落盘路径 ═══════════════════════════════════════════════════
test("F: put 输出的保存路径 = 实际落盘路径（引擎少报一层目录时）", () => {
  const dir = makeTempDir("bdp-truth-put-");
  const local = path.join(dir, "f.txt");
  fs.writeFileSync(local, "x", "utf-8");
  const r = runCliJson(["put", local, "/dir/sub/f.txt", "--json"], {
    env: { BDP_FAKE_ENGINE_U: "上传结束, 时间: 1, 总大小: 1B\n保存到网盘路径: /dir/f.txt\n" },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.out.savedPath, "/dir/sub/f.txt", "必须给真实落盘路径");
  assert.equal(r.out.remote, "/dir/sub/f.txt");
  assert.ok(
    !/保存到网盘路径:\s*\/dir\/f\.txt/.test(r.out.raw),
    "引擎那行少一层的错路径不得原样透出：" + r.out.raw
  );
  assert.match(r.out.raw, /保存到网盘路径:\s*\/dir\/sub\/f\.txt/);
});

test("F2: put 文本通道打印的也是真实落盘路径", () => {
  const dir = makeTempDir("bdp-truth-put-");
  const local = path.join(dir, "f.txt");
  fs.writeFileSync(local, "x", "utf-8");
  const r = runCli(["put", local, "/dir/sub/f.txt"], {
    env: { BDP_FAKE_ENGINE_U: "上传结束, 时间: 1, 总大小: 1B\n保存到网盘路径: /dir/f.txt\n" },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /已上传到网盘路径:\s*\/dir\/sub\/f\.txt/);
  assert.ok(!/保存到网盘路径:\s*\/dir\/f\.txt/.test(r.stdout), "不得打印错的落盘路径");
});
