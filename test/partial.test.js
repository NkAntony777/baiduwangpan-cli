const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { defaultPartialFile, buildPartialPayload, sanitizeGid } = require("../lib/partial");
require("./tmp-helper");

test("defaultPartialFile generates a safe filename in cwd", () => {
  const f = defaultPartialFile("539478953581833690", "玄空飞星", {
    cwd: "C:/tmp",
    date: new Date("2026-08-10T12:34:56.789Z"),
  });
  assert.equal(
    f,
    path.join("C:/tmp", "bdp-gsearch-539478953581833690-玄空飞星-partial-2026-08-10T12-34-56-789Z.json")
  );
});

test("defaultPartialFile sanitizes illegal filename characters", () => {
  const f = defaultPartialFile("gid", "a/b\\c:d*e?f\"g<h>i|j", { cwd: "C:/tmp", date: new Date(0) });
  const base = path.basename(f);
  assert.ok(!/[\\/:*?"<>|]/.test(base), "no illegal chars in: " + base);
  assert.ok(base.startsWith("bdp-gsearch-gid-a_b_c_d_e_f_g_h_i_j-partial-"));
});

// ── P0-2：gid 未净化 → 路径穿越任意文件写 ──────────────────

test("defaultPartialFile sanitizes gid like keyword (no path separators survive)", () => {
  const f = defaultPartialFile("x/../../evil", "kw", { cwd: "C:/tmp", date: new Date(0) });
  const base = path.basename(f);
  assert.ok(!/[\\/]/.test(base), "gid 不得把路径分隔符带进文件名: " + base);
  assert.ok(!base.includes(".."), "gid 不得带出 ..: " + base);
  assert.ok(/^bdp-gsearch-/.test(base), base);
});

test("defaultPartialFile keeps the result inside cwd for traversal payloads", () => {
  const cwd = path.resolve("C:/tmp");
  const payloads = [
    "x/../../evil",
    "../../../../Windows/Temp/evil",
    "..",
    "../..",
    "..\\..\\evil",
    "/abs/path",
    "C:\\Windows\\evil",
    "a/b\\c",
  ];
  for (const gid of payloads) {
    const f = defaultPartialFile(gid, "kw", { cwd, date: new Date(0) });
    const resolved = path.resolve(f);
    assert.ok(
      resolved.startsWith(cwd + path.sep),
      `gid=${JSON.stringify(gid)} 逃出了目标目录: ${resolved}`
    );
    // 文件名本体不得含分隔符/点（否则 path.join 后仍可能越界）
    const base = path.basename(f);
    assert.ok(!/[\\/]/.test(base), "文件名含分隔符: " + base);
  }
});

test("sanitizeGid only allows [0-9A-Za-z_-]", () => {
  assert.equal(sanitizeGid("539478953581833690"), "539478953581833690");
  assert.equal(sanitizeGid("abc-DEF_123"), "abc-DEF_123");
  assert.equal(sanitizeGid("x/../../evil"), "x_evil");
  assert.ok(!/[\\/.\s]/.test(sanitizeGid("a b.c/d\\e")));
  assert.equal(sanitizeGid(""), "gid");
  assert.equal(sanitizeGid(null), "gid");
  assert.ok(sanitizeGid("a".repeat(200)).length <= 40);
});

test("CLI: bdp gsearch 拒绝非纯数字 gid（不进 API、不落盘）", () => {
  const { spawnSync } = require("node:child_process");
  const fs = require("node:fs");
  const tmp = require("./tmp-helper");
  const BDP_JS = path.join(__dirname, "..", "bin", "bdp.js");
  const dir = tmp.makeTempDir("bdp-gid-guard-");
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const r = spawnSync(process.execPath, [BDP_JS, "gsearch", "x/../../evil", "kw", "--save-partial"], {
    encoding: "utf-8",
    timeout: 60000,
    cwd: work,
    env: Object.assign({}, process.env, { BDP_CONFIG_DIR: path.join(dir, "cfg") }),
  });
  assert.equal(r.status, 1, "非数字 gid 应报错退出，实际 " + r.status + "\n" + r.stdout + r.stderr);
  const out = (r.stdout || "") + (r.stderr || "");
  assert.ok(/gid/.test(out), "错误消息应提到 gid: " + out.slice(0, 200));
  // 不应在工作目录留下任何文件（更不能写到目录之外）
  assert.deepEqual(fs.readdirSync(work), [], "工作目录不应留下文件: " + fs.readdirSync(work).join(","));
});

test("buildPartialPayload marks saved:partial with diagnostics", () => {
  const result = {
    results: [{ name: "x" }, { name: "y" }],
    page: 1,
    pageSize: 50,
    timedOut: true,
    stoppedReason: "timeout",
    scannedShares: 12,
    totalShares: 73,
    failedShares: 1,
    throttledShares: 0,
    cachedDirs: 5,
    budgetUsed: 20,
    depth: 3,
    maxPages: 50,
  };
  const p = buildPartialPayload(result, { gid: "g", keyword: "kw" });
  assert.equal(p.saved, "partial");
  assert.equal(p.partial, true);
  assert.equal(p.complete, false);
  assert.equal(p.timedOut, true);
  assert.equal(p.stoppedReason, "timeout");
  assert.equal(p.total, 2);
  assert.deepEqual(p.results, [{ name: "x" }, { name: "y" }]);
  assert.equal(p.gid, "g");
  assert.equal(p.keyword, "kw");
  assert.equal(p.scannedShares, 12);
  assert.equal(p.budgetUsed, 20);
});
