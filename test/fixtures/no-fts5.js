// test/fixtures/no-fts5.js — 模拟「Node 内置 SQLite 没有 FTS5」
//
// 为什么需要这个夹具：
//   Node 从 22.16.0 起才把 FTS5 编进内置 SQLite（见 lib/index-store.js 的 FTS5_MIN_NODE）。
//   缺 FTS5 的机器上，CREATE VIRTUAL TABLE fts USING fts5(...) 会抛
//   "no such module: fts5" —— 但绝大多数机器都有 FTS5（Node 24/25/22.16+），
//   于是「FTS5 缺失」这条分支在正常开发机上永远测不到。
//
//   所以这里不改产品代码，而是**替换 node:sqlite 模块**：真库照常工作，
//   只在遇到建 FTS5 虚表的 SQL 时抛 "no such module: fts5" ——
//   与真机上缺 FTS5 的失败点完全一致。
//
// 两种用法：
//   1) 子进程（模拟整台机器缺 FTS5）：
//        node -r ./test/fixtures/no-fts5.js bin/bdp.js index status --json
//      并设置环境变量 BDP_NO_FTS5_AUTOLOAD=1（加载即安装补丁）。
//   2) 进程内（单测）：require 本文件 → install() → … → restore()。
"use strict";

const Module = require("node:module");

let installed = false;
let originalLoad = null;
let patched = null;

/**
 * 用真 node:sqlite 造一个「没有 FTS5」的替身。
 * 只拦建 FTS5 虚表的 exec —— 其余 SQL（建表、PRAGMA、读写）都走真库。
 */
function makeNoFts5Sqlite(realSqlite) {
  const real = realSqlite || require("node:sqlite");
  function DatabaseSync(file, options) {
    const db = options === undefined ? new real.DatabaseSync(file) : new real.DatabaseSync(file, options);
    const origExec = db.exec.bind(db);
    db.exec = function (sql) {
      if (/using\s+fts5/i.test(String(sql))) {
        throw new Error("no such module: fts5");
      }
      return origExec(sql);
    };
    return db;
  }
  return Object.assign({}, real, { DatabaseSync: DatabaseSync });
}

/** 安装补丁（幂等）。返回替身模块。 */
function install() {
  if (installed) return patched;
  patched = makeNoFts5Sqlite();
  originalLoad = Module._load;
  Module._load = function (request) {
    if (request === "node:sqlite") return patched;
    return originalLoad.apply(this, arguments);
  };
  installed = true;
  return patched;
}

/** 还原（幂等）。 */
function restore() {
  if (!installed) return;
  Module._load = originalLoad;
  installed = false;
  patched = null;
}

module.exports = { install: install, restore: restore, makeNoFts5Sqlite: makeNoFts5Sqlite };

// 作为 -r 预加载时：加载即安装（子进程用）。
if (process.env.BDP_NO_FTS5_AUTOLOAD === "1") install();
