// test/node-engine-floor.test.js — Node 版本下限闸门
//
// 为什么这道闸门必须存在：
//   v1.15.0 的 engines 写的是 >=22.13，CI 也跑 22.13 —— 但 Node 内置 SQLite
//   **从 22.16.0 起才带 FTS5**（实测：22.13~22.15 建 FTS5 表报 no such module: fts5）。
//   于是「装得上、跑不起来」：CI 上 30 条索引相关用例全红，release 却已经发出去了。
//   写错下限的代价由用户承担，所以必须由**自动闸门**钉死，不靠人肉记忆。
//
// 这道闸门钉住四件事：
//   ① package.json 的 engines.node **下限** ≥ 带 FTS5 的最低 Node 版本；
//   ② engines 必须**放行**所有真正带 FTS5 的 Node（22.16+ / 24+ / 25+），
//      且**拒绝**没有 FTS5 的 Node（22.13~22.15 与整个 23.x）；
//   ③ CI 的 node-version 与 engines 一致，且矩阵里**必须包含下限本身**
//      （只跑新版本 ⇒「只有新版本才过」的回归 CI 抓不到）；
//   ④ README / CONTRIBUTING / skill 文档里的版本说明与下限一致。
//
// **把 engines 调低 → 本文件立刻红**（这就是它的判据）。
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const pkg = require("../package.json");
const store = require("../lib/index-store");

// 实测结论：带 FTS5 的最低 Node 版本（npx node@<ver> 实跑 node:sqlite + 建 FTS5 表）。
// 完整实测清单见 lib/index-store.js 里 FTS5_MIN_NODE 上方的注释。
const FTS5_FLOOR = "22.16.0";

// ── 极简 semver 区间求值（不引第三方依赖）──────────────────────────────
function parseVersion(v) {
  const m = String(v).trim().match(/^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2] || 0), Number(m[3] || 0)];
}

function cmp(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

function fmt(v) {
  return v[0] + "." + v[1] + "." + v[2];
}

/** 把 ">=22.16.0 <23.0.0 || >=24.0.0" 解析成若干「与」组，每组是一串比较器。 */
function parseRange(range) {
  return String(range)
    .split("||")
    .map((group) =>
      group
        .trim()
        .split(/\s+/)
.filter(Boolean)
.map((raw) => {
          const m = raw.match(/^([<>=]*)\s*v?(\d+)(?:\.(\d+|x))?(?:\.(\d+|x))?$/i);
          assert.ok(m, "无法解析区间片段: " + raw);
          const op = m[1] || "=";
          const major = Number(m[2]);
          const minorRaw = m[3];
          const patchRaw = m[4];
          if (minorRaw === "x" || patchRaw === "x") {
            // "24.x" / "24" → 整条版本线
            const lo = [major, minorRaw === "x" ? 0 : Number(minorRaw), 0];
            const hi = minorRaw === "x" ? [major + 1, 0, 0] : [major, Number(minorRaw) + 1, 0];
            return { op: "line", lo: lo, hi: hi };
          }
          return { op: op, version: [major, Number(minorRaw || 0), Number(patchRaw || 0)] };
        })
    );
}

function satisfiesOne(v, c) {
  if (c.op === "line") return cmp(v, c.lo) >= 0 && cmp(v, c.hi) < 0;
  const d = cmp(v, c.version);
  if (c.op === ">=") return d >= 0;
  if (c.op === ">") return d > 0;
  if (c.op === "<=") return d <= 0;
  if (c.op === "<") return d < 0;
  return d === 0;
}

/** 版本是否落在区间内。 */
function satisfies(version, range) {
  const v = parseVersion(version);
  if (!v) return false;
  return parseRange(range).some((group) => group.every((c) => satisfiesOne(v, c)));
}

/** 区间允许的**最低**版本（null = 区间为空）。 */
function minAllowed(range) {
  let best = null;
  for (const group of parseRange(range)) {
    let lower = null;
    let upper = null;
    let exact = null;
    for (const c of group) {
      if (c.op === "line") {
        lower = lower === null || cmp(c.lo, lower) > 0 ? c.lo : lower;
        upper = upper === null || cmp(c.hi, upper) < 0 ? c.hi : upper;
      } else if (c.op === "=") {
        exact = c.version;
      } else if (c.op === ">=" || c.op === ">") {
        lower = lower === null || cmp(c.version, lower) > 0 ? c.version : lower;
      } else {
        upper = upper === null || cmp(c.version, upper) < 0 ? c.version : upper;
      }
    }
    const cand = exact || lower || [0, 0, 0];
    if (upper && cmp(cand, upper) >= 0) continue; // 空区间
    if (best === null || cmp(cand, best) < 0) best = cand;
  }
  return best;
}

// ── 闸门 ───────────────────────────────────────────────────────────────

test("闸门: FTS5 下限常量不得被静默改动（实测值 22.16.0）", () => {
  assert.equal(store.FTS5_MIN_NODE, FTS5_FLOOR, "带 FTS5 的最低 Node 版本是实测结论，改动必须重新实测");
  assert.equal(store.FTS5_NODE_ENGINE_RANGE, ">=22.16.0 <23.0.0 || >=24.0.0");
});

test("闸门: engines.node 的下限 ≥ 带 FTS5 的最低 Node 版本", () => {
  const min = minAllowed(pkg.engines.node);
  assert.ok(min, "engines.node 解析不出下限: " + pkg.engines.node);
  assert.ok(
    cmp(min, parseVersion(FTS5_FLOOR)) >= 0,
    "engines.node 的下限 " + fmt(min) + " 低于 FTS5 可用下限 " + FTS5_FLOOR +
      "（低于它的 Node 内置 SQLite 没有 FTS5，bdp index / bdp ask 直接不可用）"
  );
});

test("闸门: engines 必须放行所有真正带 FTS5 的 Node（22.16+ / 24+ / 25+）", () => {
  for (const v of ["22.16.0", "22.20.0", "24.0.0", "24.20.0", "25.5.0"]) {
    assert.ok(satisfies(v, pkg.engines.node), "engines 应放行 " + v + "，实际 " + pkg.engines.node);
  }
});

test("闸门: engines 必须拒绝没有 FTS5 的 Node（22.13~22.15 与整个 23.x）", () => {
  for (const v of ["22.13.0", "22.14.0", "22.15.0", "22.15.1", "23.0.0", "23.4.0", "23.11.0"]) {
    assert.ok(
      !satisfies(v, pkg.engines.node),
      "engines 不该放行 " + v + "（该版本内置 SQLite 无 FTS5），实际 " + pkg.engines.node
    );
  }
});

test("闸门: CI 的 node-version 与 engines 一致，且矩阵里必须包含下限本身", () => {
  const ci = fs.readFileSync(path.join(ROOT, ".github", "workflows", "ci.yml"), "utf-8");
  const m = ci.match(/node:\s*\[([^\]]*)\]/);
  assert.ok(m, "ci.yml 的 matrix 里应列出 node 版本列表");
  const list = (m[1].match(/'[^']+'|"[^"]+"/g) || []).map((s) => s.replace(/['"]/g, ""));
  assert.ok(list.length >= 1, "CI 的 node 矩阵为空");
  assert.ok(
    list.some((v) => v === FTS5_FLOOR),
    "CI 的 node 矩阵必须包含下限 " + FTS5_FLOOR + "，否则「只有新版本才过」的回归 CI 抓不到，实际 " + JSON.stringify(list)
  );
  for (const spec of list) {
    if (/\d+\.x/.test(spec)) {
      const major = Number(spec.split(".")[0]);
      assert.ok(satisfies(major + ".0.0", pkg.engines.node), "engines 应放行 " + major + ".x 的下界");
      assert.ok(satisfies(major + ".999.999", pkg.engines.node), "engines 应放行 " + major + ".x 的上界");
    } else {
      assert.ok(
        satisfies(spec, pkg.engines.node),
        "CI 的 node 版本 " + spec + " 不在 engines 允许范围 " + pkg.engines.node + " 内"
      );
    }
  }
  assert.ok(
    /node-version:\s*\$\{\{\s*matrix\.node\s*\}\}/.test(ci),
    "setup-node 应使用 matrix.node（否则矩阵里的版本根本没被跑）"
  );
});

test("闸门: README / CONTRIBUTING / skill 文档的 Node 版本说明与下限一致", () => {
  const files = [
    "README.md",
    "CONTRIBUTING.md",
    path.join("skills", "baiduwangpan", "SKILL.md"),
    path.join("skills", "baiduwangpan", "reference", "authentication.md"),
    path.join("skills", "baiduwangpan", "reference", "commands.md"),
    path.join("skills", "baiduwangpan", "scripts", "setup.ps1"),
    path.join("skills", "baiduwangpan", "scripts", "setup.sh"),
  ];
  // 「旧下限」的各种写法（badge / 依赖行 / 版本表 / 安装脚本）——
  // 说明文字里**点名** 22.13 是「太老的版本」是允许的（那是解释，不是声明）。
  const OLD_FLOOR_MARKERS = [
    ">=22.13",
    ">= 22.13",
    "22.13+",
    "22.13 以上",
    "node-%3E%3D22.13",
    "Node.js 22.13",
  ];
  for (const rel of files) {
    const text = fs.readFileSync(path.join(ROOT, rel), "utf-8");
    assert.ok(text.indexOf("22.16") >= 0, rel + " 应写明 Node 下限 22.16");
    for (const marker of OLD_FLOOR_MARKERS) {
      assert.ok(
        text.indexOf(marker) < 0,
        rel + " 仍把 22.13 声明成 Node 下限（该版本的内置 SQLite 没有 FTS5）：命中 " + marker
      );
    }
  }
});

test("闸门: 当前运行时确实带 FTS5（否则整套索引用例本来就跑不了）", () => {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE VIRTUAL TABLE t USING fts5(a)");
  } finally {
    db.close();
  }
});
