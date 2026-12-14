// lib/index-store.js — 本地全文索引（SQLite FTS5 + CJK 二元分词）
//
// 目标：让网盘里的内容可被检索。用户的中医知识图谱 CSV 有几百万条三元组，
// 但 bdp cat 只能读前 1MB；建索引后才能真正查。
//
// 为什么自己分词：SQLite FTS5 的 unicode61 分词器不切分中文
// （"倪海厦讲的风水古籍" 会被当成 1 个 token，"风水" 查不中），
// trigram 又要求查询词 ≥3 字（"风水" 2 字查不中）。
// 折中方案：建索引时把中文切成二元组（bigram），用空格连接后交给
// unicode61 —— 实测 "风水"/"倪海"/"配伍" 均可命中。
//
// 技术选型：Node 内置 node:sqlite（含 FTS5），零外部依赖。
// ⚠️ 但内置 SQLite **从 Node 22.16.0 起才带 FTS5** —— 22.13~22.15 与整个 23.x 都没有。
//    完整实测清单见下面 FTS5_MIN_NODE 的注释。

const fs = require("fs");
const path = require("path");
const paths = require("./paths");

// ── Node 运行时能力闸门（FTS5）──────────────────────────────────────────
//
// `bdp index` / `bdp ask` 依赖 Node 内置 SQLite 的 **FTS5** 扩展。
// 「Node 能跑」不等于「Node 能建 FTS5 索引」—— 实测（npx node@<ver> 实跑
// require('node:sqlite') + CREATE VIRTUAL TABLE ... USING fts5）：
//
//   Node 22.13.0 / 22.14.0 / 22.15.0 / 22.15.1 → ❌ "no such module: fts5"
//   Node 22.16.0 / 22.17.0 / 22.18.0 / 22.19.0 / 22.20.0 → ✅（SQLite 3.49.1 → 3.50.4）
//   Node 23.0.0  → ❌ 连 node:sqlite 模块都没有
//   Node 23.4.0 / 23.6.0 / 23.11.0 → ❌ 有模块但没有 FTS5（23.x 整条线都缺，该大版本已 EOL）
//   Node 24.0.0 / 24.20.0 → ✅
//   Node 25.0.0 / 25.5.0 → ✅
//
// 结论：**带 FTS5 的最低 Node 版本是 22.16.0**。
// 但 23.x 整条线都没有 ⇒ engines 不能写 ">=22.16.0"（那会放行 23.x），
// 必须写成「22.16+ 的 22.x」或「24+」。
const FTS5_MIN_NODE = "22.16.0";
const FTS5_NODE_ENGINE_RANGE = ">=22.16.0 <23.0.0 || >=24.0.0";
// 整条线都没有 FTS5 的大版本（Node 23.x，已停止维护）。
const FTS5_MISSING_MAJORS = [23];

// ── CJK 分词 ──────────────────────────────────────────────
const CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff\uac00-\ud7af]/;

/**
 * 把文本切成检索 token 串：
 *   - CJK 连续段 → 二元组（单字则保留单字）
 *   - 拉丁字母/数字 → 整词小写
 *   - 其余字符丢弃
 * @param {string} text
 * @returns {string} 空格分隔的 token 串
 */
/**
 * 把文本切成检索 token 串。
 *   - CJK 连续段 → 二元组（bigram）
 *   - 拉丁字母/数字 → 整词小写
 *   - 其余字符丢弃
 *
 * 为什么用二元组：FTS5 的 unicode61 不切分中文
 * （"风水" 查不中"倪海厦讲的风水古籍"），trigram 又要求查询词 ≥3 字。
 * 二元组是折中：两字查询能命中。
 *
 * 但二元组有固有盲区：原文"元气充足"切成 [元气,气充,充足]，
 * 单字查询"气"永远命中不了 —— 而中文单字查询（药/气/风/水）在
 * 中医知识库这类场景里非常常见。
 *
 * 解法：**索引侧同时补入单字 token**（tokenize 的结果 = 二元组 + 单字），
 * 查询侧对单字查询降级为 LIKE 兜底（避免索引体积翻倍到不可接受）。
 *
 * @param {string} text
 * @param {object} options { includeSingle: 是否补入单字（默认 true） }
 * @returns {string} 空格分隔的 token 串
 */
// 字符码级判定（与 CJK_RE / 拉丁词正则同一字符集）：避免逐字符构造字符串 +
// 逐字符跑正则 —— 512KB 正文入库时 tokenize 是索引构建的 CPU 热点。
function isCjkCode(c) {
  return (
    (c >= 0x4e00 && c <= 0x9fff) ||
    (c >= 0x3400 && c <= 0x4dbf) ||
    (c >= 0x3040 && c <= 0x30ff) ||
    (c >= 0xac00 && c <= 0xd7af)
  );
}

function isWordCode(c) {
  return (
    (c >= 0x30 && c <= 0x39) || // 0-9
    (c >= 0x41 && c <= 0x5a) || // A-Z
    (c >= 0x61 && c <= 0x7a) || // a-z
    c === 0x5f                  // _
  );
}

function tokenize(text, options = {}) {
  const includeSingle = options.includeSingle !== false;
  const s = String(text == null ? "" : text);
  const out = [];
  const singles = [];
  const len = s.length;
  let i = 0;
  while (i < len) {
    const code = s.charCodeAt(i);
    if (isCjkCode(code)) {
      let j = i + 1;
      while (j < len && isCjkCode(s.charCodeAt(j))) j++;
      const segLen = j - i;
      if (segLen === 1) {
        out.push(s[i]);
      } else {
        for (let k = i; k < j - 1; k++) out.push(s.slice(k, k + 2));
        if (includeSingle) {
          // 单字也入索引：让「气」「药」这类单字查询能命中
          for (let k = i; k < j; k++) singles.push(s[k]);
        }
      }
      i = j;
    } else if (isWordCode(code)) {
      let j = i + 1;
      while (j < len && isWordCode(s.charCodeAt(j))) j++;
      out.push(s.slice(i, j).toLowerCase());
      i = j;
    } else {
      i++;
    }
  }
  return out.concat(singles).join(" ");
}


/**
 * 把查询串转成 FTS5 MATCH 表达式。
 * 每个 token 加引号，避免 FTS5 语法字符（AND/OR/NEAR/* 等）引发解析错误。
 */
/**
 * 把查询串转成 FTS5 MATCH 表达式。
 *
 * 策略：每个 CJK 词按长度决定 token 形态 ——
 *   - 单字 → 单字 token（索引侧已补入）
 *   - 多字 → 二元组（更精确，多字全匹配才命中）
 * 若把单字也加进多字查询，会让结果集显著变宽（"风水" 命中所有含"风"或"水"的文档）。
 *
 * 所有 token 都用双引号包裹，避免 FTS5 语法字符（AND/OR/NEAR/* 等）引发解析错误。
 */
function buildMatchQuery(query) {
  const segments = String(query == null ? "" : query)
    .split(/\s+/)
    .filter(Boolean);
  const tokens = [];
  for (const seg of segments) {
    if (CJK_RE.test(seg[0])) {
      if (seg.length === 1) {
        tokens.push(seg);
      } else {
        for (let k = 0; k + 1 < seg.length; k++) tokens.push(seg.slice(k, k + 2));
      }
    } else {
      // 拉丁词：只保留字母/数字/下划线，纯标点不是有效 token
      const w = seg.toLowerCase().replace(/[^a-z0-9_]+/g, "");
      if (w) tokens.push(w);
    }
  }
  if (!tokens.length) return null;
  return tokens.map((t) => '"' + t.replace(/"/g, '""') + '"').join(" OR ");
}


// ── 索引库 ────────────────────────────────────────────────

/**
 * 转义 SQL LIKE 的通配符（% 和 _）。
 * 用 '~' 作转义字符而不是反斜杠 —— 反斜杠在 JS 字符串与 SQL 字面量两层里
 * 极易转义错位（实测导致匹配结果为空）。
 */
function escapeLike(s) {
  return String(s == null ? "" : s).replace(/[~%_]/g, (m) => "~" + m);
}

/**
 * 索引文件默认位置：~/.bdp/index/<profile>.db
 */
// 索引写入策略的版本号。
// 变更「入库内容构成」（例如把路径/文件名也写进 FTS）时必须 +1，
// 否则旧库会被增量逻辑跳过，新策略永远不生效。
const INDEX_FORMAT_VERSION = 2;

function defaultIndexPath(profile) {
  // 目录口径统一走 lib/paths.js（BDP_HOME > BDP_CONFIG_DIR > ~/.bdp）。
  const dir = paths.indexDir();
  fs.mkdirSync(dir, { recursive: true });
  // **按 profile 隔离**（第二批第 12 条）：
  //   索引里存的是「某个账号的网盘文件路径与正文」—— 两个账号共用一份索引，
  //   等于用 A 账号的目录回答 B 账号的查询（甚至把 A 的正文暴露给 B 的会话）。
  //   这与第一批「引擎配置目录按 profile 隔离」是同一类理由。
  //   未指定 profile 时用**当前激活的 profile**；没有激活 profile 则用 default。
  const name = profile || activeProfileName();
  return path.join(dir, (name || "default") + ".db");
}

/** 当前激活的 profile 名（无 → null）。延迟 require，避免模块加载期循环依赖。 */
function activeProfileName() {
  try {
    const config = require("./config");
    return config.getProfile ? config.getProfile() : null;
  } catch {
    return null;
  }
}

/**
 * 打开索引库（不存在则创建）。
 * @param {string} dbPath
 * @returns {{ db, path, close }}
 */
/**
 * 检查 FTS 表结构是否与当前版本一致。
 * v1.8.0 把 FTS 从「外部内容表(content='files')」改成「独立表 + body 列」，
 * 因为外部内容表下 snippet() 会报 SQL logic error。
 * 旧库的表结构不会被 CREATE ... IF NOT EXISTS 改写，
 * 因此必须显式检测并重建，否则 snippet(fts, 1) 会报 column index out of range。
 * @returns {{ ok: boolean, reason?: string }}
 */
function checkSchema(db) {
  let row;
  try {
    row = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'fts'").get();
  } catch {
    return { ok: false, reason: '无法读取 fts 表定义' };
  }
  if (!row || !row.sql) return { ok: false, reason: 'fts 表不存在' };
  const sql = String(row.sql);
  if (/content\s*=\s*'files'/i.test(sql)) {
    return { ok: false, reason: 'FTS 表是旧版外部内容表结构，需要重建' };
  }
  if (!/\bbody\b/i.test(sql)) {
    return { ok: false, reason: 'FTS 表缺少 body 列，需要重建' };
  }
  return { ok: true };
}

/**
 * 重建 FTS 表并从 files 表回填内容。
 * files 表仍保留正文，因此可以无损重建。
 */
function rebuildFts(db) {
  db.exec("DROP TABLE IF EXISTS fts");
  db.exec([
    "CREATE VIRTUAL TABLE fts USING fts5(",
    "  tokens,",
    "  body,",
    "  tokenize='unicode61'",
    ")",
  ].join("\n"));
  const rows = db.prepare("SELECT id, content FROM files").all();
  const ins = db.prepare("INSERT INTO fts(rowid, tokens, body) VALUES (?, ?, ?)");
  for (const r of rows) {
    ins.run(r.id, tokenize(r.content || ""), r.content || "");
  }
  return rows.length;
}
/**
 * 判断一个异常是不是「内置 SQLite 缺 FTS5」。
 * @param {Error} err
 * @returns {boolean}
 */
function isFts5MissingError(err) {
  if (!err) return false;
  // 我们自己抛的可读错误（消息里已不含裸 SQL 短语）也要认得出 ——
  // 否则 doctor / CLI 二次判断时会把「缺 FTS5」当成别的错。
  if (err.code === "FTS5_UNSUPPORTED" || err.fts5Unsupported === true) return true;
  const msg = String((err && err.message) || err);
  return (
    /no such module: fts5/i.test(msg) ||
    /No such built-in module: node:sqlite/i.test(msg)
  );
}

/**
 * FTS5 不可用时的**可读**提示（CLI / MCP / doctor 共用同一份措辞）。
 * @param {string} [nodeVersion] 当前 Node 版本（默认取 process.versions.node）
 * @returns {string}
 */
function fts5UnsupportedMessage(nodeVersion) {
  const v = String(nodeVersion || process.versions.node || "unknown");
  const major = parseInt(v.split(".")[0], 10);
  const majorNote =
    Number.isFinite(major) && FTS5_MISSING_MAJORS.indexOf(major) >= 0
      ? "Node " + major + ".x 整条线都从未内置 FTS5（该大版本已停止维护），请改用 22.16+ 或 24+。"
      : "";
  return (
    "[FTS5_UNSUPPORTED] 当前 Node.js v" + v + " 的内置 SQLite 不含 FTS5 模块，" +
    "无法建立或使用本地全文索引。需要 Node.js ≥ " + FTS5_MIN_NODE +
    "（22.16.0 起 22.x 内置 FTS5；24.0.0 起 24.x 内置 FTS5）。" +
    majorNote +
    "请升级 Node 后重试；bdp index / bdp ask 依赖 FTS5，其余命令不受影响。"
  );
}

/**
 * 造一个带稳定标记的 FTS5 不可用错误（code 供 CLI / MCP 识别）。
 * @param {Error} [cause] 原始异常
 * @param {string} [nodeVersion]
 * @returns {Error}
 */
function fts5UnsupportedError(cause, nodeVersion) {
  const err = new Error(fts5UnsupportedMessage(nodeVersion));
  err.code = "FTS5_UNSUPPORTED";
  err.fts5Unsupported = true;
  if (cause) err.cause = cause;
  return err;
}

/**
 * 打开索引库（不存在则创建）。
 *
 * @param {string} dbPath
 * @param {object} [options] options.sqlite —— 注入 node:sqlite 的替身
 *        （测试用：模拟「内置 SQLite 没有 FTS5」的机器，不依赖特定 Node 版本）
 * @returns {{ db, path, close }}
 */
function openIndex(dbPath, options = {}) {
  const opts = options || {};
  let DatabaseSync;
  try {
    ({ DatabaseSync } = opts.sqlite || require("node:sqlite"));
  } catch (e) {
    // 连 node:sqlite 模块都没有（Node < 22.5）⇒ 同样没有 FTS5
    throw fts5UnsupportedError(e);
  }
  const file = dbPath || defaultIndexPath();
  let db;
  try {
    db = new DatabaseSync(file);
  } catch (e) {
    // 建库失败（路径不可写、磁盘满等）与 FTS5 无关 —— 原样抛，
    // 别把「路径问题」误导成「升级 Node」。
    throw e;
  }
  try {
    return initIndex(db, file);
  } catch (e) {
    // **句柄必须在这里关掉** ——
    // 初始化失败（典型：内置 SQLite 没有 FTS5）时若不关，这个 .db 仍被本进程持有，
    // Windows 上之后删临时目录必然 EBUSY/EPERM
    // （CI 实测：unlink '...\\index\\default.db' → EBUSY: resource busy or locked）。
    try { db.close(); } catch {}
    if (isFts5MissingError(e)) throw fts5UnsupportedError(e);
    throw e;
  }
}

/**
 * 在已打开的连接上建表 + 做结构迁移（openIndex 的真正实现）。
 * @param {object} db DatabaseSync
 * @param {string} file 索引文件路径
 * @returns {{ db, path, close }}
 */
function initIndex(db, file) {
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  // 并发 build / 后台 ask 同时读写同一个库时，没有 busy_timeout 会立刻抛
  // SQLITE_BUSY（实测两个进程各 400 次 upsert：194/400 与 214/400 失败），
  // 失败被 index-builder 计入 failed ⇒ 索引半写。给它 10s 的锁等待。
  db.exec("PRAGMA busy_timeout = 10000");
  db.exec(`
    CREATE TABLE IF NOT EXISTS files (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      path         TEXT UNIQUE NOT NULL,
      name         TEXT,
      dir          TEXT,
      size         INTEGER,
      mtime        INTEGER,
      md5          TEXT,
      ext          TEXT,
      content      TEXT,
      indexed_at   INTEGER,
      content_len  INTEGER,
      -- extract_ok: 1 = 正文已成功抽取；0 = 抽取失败（只入了路径/文件名）。
      -- 用途：增量构建靠 md5 判「内容没变」⇒ 一次瞬时抽取失败会被永久记成
      -- 「已索引」，此后每次增量都跳过 ⇒ 该文件的正文**永远补不上**。
      -- 置 0 后 needsReindex 会强制重试，直到抽成功为止。
      extract_ok   INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS idx_files_dir ON files(dir);
    CREATE INDEX IF NOT EXISTS idx_files_md5 ON files(md5);
    CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
    -- 注意：不能用 content='files' 外部内容表 —— FTS5 的 snippet()
    -- 在外部内容表下会报 "SQL logic error"（实测 node:sqlite 3.53.4）。
    -- 因此正文直接存在 FTS 表自己的 body 列里，snippet 才能工作。
    CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(
      tokens,
      body,
      tokenize='unicode61'
    );
  `);
  // ── 升级分两步，顺序不能反 ──
  //
  // 第 1 步：schema 迁移（旧版 FTS 表结构 → 新结构）。
  //   旧版是外部内容表，snippet() 会报 column index out of range；
  //   但 files 表里正文还在，可以无损重建并回填 —— 不丢数据。
  // 第 1.5 步：extract_ok 列迁移。
  //   旧库（2026-12-03 之前建的）没有这一列 ⇒ 直接 SELECT extract_ok 会抛
  //   "no such column"。这里补一列并把历史行默认成 1（历史行都是建库时
  //   正常抽到的正文，不是抽取失败），**不清空索引**。
  try {
    const cols = db.prepare("PRAGMA table_info(files)").all();
    if (!cols.some((c) => c.name === "extract_ok")) {
      db.exec("ALTER TABLE files ADD COLUMN extract_ok INTEGER NOT NULL DEFAULT 1");
    }
  } catch {
    /* 老 SQLite 不支持 PRAGMA table_info 时忽略：本次查询会失败并被上层捕获 */
  }

  const schema = checkSchema(db);
  if (!schema.ok) {
    const n = rebuildFts(db);
    if (process.env.BDP_INDEX_VERBOSE) {
      process.stderr.write(
        '[bdp] 索引库结构升级：' + schema.reason + '，已重建 FTS 表（' + n + ' 行）' + String.fromCharCode(10)
      );
    }
  }

  // 第 2 步：写入策略版本检查。
  //   版本变化说明「入库内容构成」变了（如把路径/文件名也写进 FTS），
  //   旧条目的内容形态不对，必须清空强制全量重建，
  //   否则增量逻辑会把所有文件判为「未变」而跳过，新策略永远不生效。
  let storedVersion = null;
  try {
    const row = db.prepare("SELECT v FROM meta WHERE k = 'format_version'").get();
    storedVersion = row ? row.v : null;
  } catch {
    storedVersion = null;
  }
  if (storedVersion !== null && storedVersion !== String(INDEX_FORMAT_VERSION)) {
    // 只有「已有版本号且版本不同」才清空。
    // 存量库（storedVersion === null）无法区分旧 schema 与旧策略，
    // 此时不清空 —— 保留正文，下次 build 时按新策略增量更新即可。
    db.exec("DROP TABLE IF EXISTS fts");
    db.exec("DELETE FROM files");
    db.exec(
      "CREATE VIRTUAL TABLE fts USING fts5(" +
        "  tokens," +
        "  body," +
        "  tokenize='unicode61'" +
        ")"
    );
    if (process.env.BDP_INDEX_VERBOSE) {
      process.stderr.write(
        '[bdp] 索引写入策略版本变化（→ ' + INDEX_FORMAT_VERSION + '），已清空索引待重建' + String.fromCharCode(10)
      );
    }
  }
  if (storedVersion !== String(INDEX_FORMAT_VERSION)) {
    db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('format_version', ?)").run(
      String(INDEX_FORMAT_VERSION)
    );
  }
  return {
    db,
    path: file,
    close() {
      try { db.close(); } catch {}
    },
  };
}

/**
 * 写入/更新一个文件的索引条目。
 * @param {object} handle openIndex 的返回值
 * @param {object} item { path, name, dir, size, mtime, md5, ext, content }
 */
function upsertFile(handle, item) {
  const { db } = handle;
  const tokens = tokenize(item.content || "");
  // 预编译语句**只编译一次**并挂在 handle 上 ——
  // 原来每行都 db.prepare() 四次，等于每行重新编译一遍 SQL（实测 0.626ms/行 → 0.564ms/行）。
  if (!handle._stmt) {
    handle._stmt = {
      sel: db.prepare("SELECT id FROM files WHERE path = ?"),
      upd: db.prepare(
        `UPDATE files SET name=?, dir=?, size=?, mtime=?, md5=?, ext=?, content=?,
         indexed_at=?, content_len=?, extract_ok=? WHERE id=?`
      ),
      ins: db.prepare(
        `INSERT INTO files (path,name,dir,size,mtime,md5,ext,content,indexed_at,content_len,extract_ok)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`
      ),
      delFts: db.prepare("DELETE FROM fts WHERE rowid = ?"),
      insFts: db.prepare("INSERT INTO fts(rowid, tokens, body) VALUES (?, ?, ?)"),
    };
  }
  const st = handle._stmt;
  const existing = st.sel.get(item.path);
  let id;
  // extractOk=false 表示「正文抽取失败，只入了路径/文件名」——
  // 这种条目必须被标记出来，否则增量构建会把它当成「已索引且内容未变」而永久跳过。
  const extractOk = item.extractOk === false ? 0 : 1;
  if (existing) {
    id = existing.id;
    st.upd.run(
      item.name || null,
      item.dir || null,
      item.size || 0,
      item.mtime || 0,
      item.md5 || null,
      item.ext || null,
      item.content || "",
      Date.now(),
      (item.content || "").length,
      extractOk,
      id
    );
    // FTS5 外部内容表需要先删旧行再插新行
    // FTS 表是独立表（不是外部内容表），直接删旧行再插新行
    st.delFts.run(id);
  } else {
    const r = st.ins.run(
      item.path,
      item.name || null,
      item.dir || null,
      item.size || 0,
      item.mtime || 0,
      item.md5 || null,
      item.ext || null,
      item.content || "",
      Date.now(),
      (item.content || "").length,
      extractOk
    );
    id = Number(r.lastInsertRowid);
  }
  st.insFts.run(id, tokens, item.content || "");
  return id;
}

/**
 * 从索引中删除一个路径。
 */
function removeFile(handle, filePath) {
  const { db } = handle;
  const row = db.prepare("SELECT id FROM files WHERE path = ?").get(filePath);
  if (!row) return false;
  db.prepare("DELETE FROM fts WHERE rowid = ?").run(row.id);
  db.prepare("DELETE FROM files WHERE id = ?").run(row.id);
  return true;
}

/**
 * 检索。
 * @param {object} handle
 * @param {string} query 自然语言查询
 * @param {object} options { limit, dirPrefix, ext, pathPrefix }
 * @returns {Array} [{ path, name, size, mtime, ext, snippet, score }]
 */
function search(handle, query, options = {}) {
  const { db } = handle;
  const limit = Math.max(1, Math.min(options.limit || 20, 500));
  const match = buildMatchQuery(query);
  if (!match) return [];

  const where = [];
  const params = [];
  if (options.dirPrefix) {
    // LIKE 的通配符是 % 和 _，必须转义，否则目录过滤会比预期更宽。
    // SQL 侧同时加 ESCAPE '\\'。
    // **边界匹配**（第二批第 12 条）：目录前缀必须落在「路径分段边界」上，
    // 否则 `ask -p /med` 会把 `/medical/…`、`/mediation/…` 一并命中 ——
    // 用户以为在搜 /med 目录，实际拿到的是所有以 /med 开头的路径。
    // 口径：前缀本身（/med）或其下的子路径（/med/…）才算命中。
    where.push("(f.path = ? OR f.path LIKE ? ESCAPE '~')");
    const prefix = String(options.dirPrefix);
    params.push(prefix);
    params.push(escapeLike(prefix.endsWith("/") ? prefix : prefix + "/") + "%");
  }
  if (options.ext) {
    where.push("f.ext = ?");
    params.push(String(options.ext).toLowerCase());
  }
  const whereSql = where.length ? " AND " + where.join(" AND ") : "";

  const sql =
    `SELECT f.id, f.path, f.name, f.dir, f.size, f.mtime, f.ext,
        snippet(fts, 1, '\u3010', '\u3011', '…', 24) AS snip,
        bm25(fts) AS rank
     FROM fts JOIN files f ON f.id = fts.rowid
     WHERE fts MATCH ?${whereSql}
     ORDER BY rank LIMIT ?`;

  let rows;
  try {
    rows = db.prepare(sql).all(match, ...params, limit);
  } catch (e) {
    // MATCH 语法错误（例如全是停用词）→ 退化为全文 LIKE
    return fallbackSearch(handle, query, options);
  }
  return rows.map((r) => ({
    id: r.id,
    path: r.path,
    name: r.name,
    dir: r.dir,
    size: r.size,
    mtime: r.mtime,
    ext: r.ext,
    snippet: r.snip,
    score: -r.rank,
  }));
}

/** FTS 不可用时的 LIKE 兜底 */
function fallbackSearch(handle, query, options = {}) {
  const { db } = handle;
  const limit = Math.max(1, Math.min(options.limit || 20, 500));
  const terms = String(query || "").trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  // 转义 % 与 _（用户输入里的通配符不该被当成通配符）。
  // **必须显式声明 ESCAPE**：SQLite 默认没有转义字符，不写 ESCAPE 时反斜杠
  // 只是普通字符 —— 于是 "\%" 会变成「一个反斜杠 + 任意串」，转义形同虚设。
  const like = "%" + terms.map((t) => t.replace(/[%_]/g, "\\$&")).join("%") + "%";
  // LIKE 兜底与 FTS 主路径必须**同一套过滤语义**：否则 FTS 一旦抛错（例如索引
  // 结构异常），带 -p / --ext 的查询会静默搜出范围外的文件。
  const where = [];
  const params = [];
  if (options.dirPrefix) {
    where.push("(path = ? OR path LIKE ? ESCAPE '~')");
    const prefix = String(options.dirPrefix);
    params.push(prefix);
    params.push(escapeLike(prefix.endsWith("/") ? prefix : prefix + "/") + "%");
  }
  if (options.ext) {
    where.push("ext = ?");
    params.push(String(options.ext).toLowerCase());
  }
  const whereSql = where.length ? " AND " + where.join(" AND ") : "";
  const rows = db
    .prepare(
      `SELECT id, path, name, dir, size, mtime, ext,
          substr(content, 1, 200) AS snip, 0 AS rank
       FROM files WHERE content LIKE ? ESCAPE '\\'${whereSql}
       ORDER BY size DESC LIMIT ?`
    )
    .all(like, ...params, limit);
  return rows.map((r) => ({
    id: r.id,
    path: r.path,
    name: r.name,
    dir: r.dir,
    size: r.size,
    mtime: r.mtime,
    ext: r.ext,
    snippet: r.snip,
    score: 0,
  }));
}

/**
 * 索引的「新鲜度」常量 —— **单一事实来源**。
 * lib/doctor.js 也用它判定「索引是否在 7 天内」，两边不能各写一个 7。
 */
const INDEX_FRESH_MS = 7 * 24 * 60 * 60 * 1000;

// ── 索引构建状态（meta 表）────────────────────────────────────────────
//
//   indexed_at       最近一次**完整**构建的时刻（残缺构建**不**刷新它 ——
//                    否则「749 小时没更新的老索引」会被一次失败构建刷新成 0 小时）
//   index_state      最近一次构建的状态："complete" | "partial"
//   index_partial_at 最近一次残缺构建的时刻
//
// 为什么 indexed_at 只记完整构建：它回答的是「**这份索引有多旧**」。
// 残缺构建只刷新了部分目录 —— 拿它当「整体新鲜度」等于把没扫到的部分
// 也说成是新的（这正是本轮修掉的那个缺陷）。
const META_INDEXED_AT = "indexed_at";
const META_INDEX_STATE = "index_state";
const META_INDEX_PARTIAL_AT = "index_partial_at";
const INDEX_STATE_COMPLETE = "complete";
const INDEX_STATE_PARTIAL = "partial";

/** 读 meta 表里的数字（不存在 / 非法返回 null）。 */
function readMetaNumber(handle, key) {
  const raw = readMeta(handle, key);
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/** 读 meta 表里的一行（不存在返回 null）。 */
function readMeta(handle, key) {
  try {
    const row = handle.db.prepare("SELECT v FROM meta WHERE k = ?").get(String(key));
    return row ? row.v : null;
  } catch {
    return null;
  }
}

/** 写 meta 表的一行（upsert）。 */
function writeMeta(handle, key, value) {
  handle.db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)").run(String(key), String(value));
}

/**
 * 索引健康状态 —— 把「**输入降级**」与「**分析缺数据**」分成两件事。
 *
 * 之前 bdp ask / bdp_ask 只会说两种话：
 *   - 索引里一个文件都没有 → 报错「索引为空」
 *   - 查不到匹配            → total=0
 * 这把三件不同的事混成了一件：
 *   1. **missing**  从没建过索引（openIndex 会现场建一个空库，于是「没建过」
 *                   和「建过但空」在 status() 里长得一模一样）；
 *   2. **empty**    建过，但一条都没索引进去（网盘是空的 / 全被过滤掉 /
 *                   全被 prune 掉了）；
 *   3. **stale**    索引还在，但已经过期（>7 天），网盘后来变了 —— 此时
 *                   **查询结论仍然成立**（命中是真的），只是**输入已经降级**，
 *                   绝不能把「查到的旧结果」说成「当前网盘的完整答案」。
 *
 * 所以健康状态单独成档，查询结果照旧返回，两件事互不牵连：
 *   complete  索引新鲜 → 结果可直接当作当前网盘的答案
 *   stale     索引过期 → **结果照给**，但必须标出来源已降级
 *   empty     建过但是空的 → 没得查（不是「查了没有」）
 *   missing   压根没建过 → 没得查
 *
 * @returns {{state:string, files:number, lastIndexedAt:number|null,
 *            builtAt:number|null, ageMs:number|null, ageHours:number|null,
 *            fresh:boolean, maxAgeMs:number}}
 */
function indexHealth(handle, options = {}) {
  const maxAgeMs = Number.isFinite(options.maxAgeMs) ? options.maxAgeMs : INDEX_FRESH_MS;
  const st = status(handle);
  const metaBuiltAt = readMetaNumber(handle, "indexed_at");
  const last = typeof st.lastIndexedAt === "number" ? st.lastIndexedAt : null;
  // 新鲜度以「**最近一次建索引的时刻**」为准，不是行级 indexed_at 的最大值 ——
  // 行级时间戳会被 upsertFile 刷成「现在」，于是「30 天前建的索引 + 今天补录了
  // 一个文件」会被误判成新鲜的。老版本建的库没有 meta 标记，退回行级时间戳。
  //
  // ⚠️ **单一事实来源**：ask / doctor / index status / MCP 全部走这一个函数。
  // 此前 doctor 读**行级** MAX(indexed_at)、ask 读 **meta 级** indexed_at ——
  // 同一个索引在两个命令下会得出「过期」与「新鲜」相反的结论。
  // 现在统一为 **meta 级（最近一次完整构建的时刻）**，行级只作老库兜底。
  const builtAt = metaBuiltAt !== null ? metaBuiltAt : last;
  const ageMs = builtAt === null ? null : Date.now() - builtAt;
  // 最近一次构建是完整的还是残缺的（写在 meta 表里）
  const buildState = readMeta(handle, META_INDEX_STATE);
  const partialAt = readMetaNumber(handle, META_INDEX_PARTIAL_AT);
  const stale = ageMs !== null && ageMs > maxAgeMs;
  let state;
  if (!st.files) {
    // 「建过吗」看标记，不看文件数 —— 文件数会被 prune 清空，
    // 用文件数判断会把「建过但空」说成「从没建过」。
    state = builtAt === null ? "missing" : "empty";
  } else if (buildState === INDEX_STATE_PARTIAL) {
    // 残缺构建：索引**可用但不完整** —— 绝不能说成 complete。
    state = "partial";
  } else if (ageMs === null || ageMs < 0 || stale) {
    state = "stale";
  } else {
    state = "complete";
  }
  return {
    state,
    files: st.files,
    lastIndexedAt: last,
    builtAt: builtAt === null ? null : builtAt,
    ageMs,
    ageHours: ageMs === null ? null : Math.round(ageMs / 3600000),
    fresh: state === "complete",
    stale,
    partial: state === "partial",
    buildState: buildState || null,
    partialAt,
    maxAgeMs,
  };
}

/**
 * 健康状态的**降级说明** —— CLI（bdp ask）与 MCP（bdp_ask）共用同一份文案。
 * 两侧各写一份是「口径漂移」的温床：同一个索引、同一个状态，两边说法不同。
 */
function healthNote(health) {
  if (!health) return undefined;
  if (health.state === "stale") {
    return "索引已超过 " + Math.round(health.maxAgeMs / 86400000) + " 天（最后索引于 " +
      (health.ageHours === null ? "未知时间" : health.ageHours + " 小时前") +
      "），结果来自过期索引，网盘此后的变动未包含在内；请重新运行 bdp index build。";
  }
  if (health.state === "partial") {
    return "最近一次索引构建不完整（部分目录扫描失败 / 分页截断 / 深度封顶）—— " +
      "索引只覆盖了网盘的一部分，未覆盖的条目仍是上一次构建的内容；" +
      "请修复访问问题后重新运行 bdp index build。";
  }
  return undefined;
}

/**
 * 索引状态统计。
 */
function status(handle) {
  const { db } = handle;
  const total = db.prepare("SELECT COUNT(*) c FROM files").get();
  const bytes = db.prepare("SELECT COALESCE(SUM(content_len),0) s FROM files").get();
  const latest = db.prepare("SELECT MAX(indexed_at) t FROM files").get();
  let dbSize = 0;
  try {
    dbSize = fs.statSync(handle.path).size;
  } catch {}
  return {
    path: handle.path,
    files: total.c,
    contentBytes: bytes.s,
    dbBytes: dbSize,
    lastIndexedAt: latest.t || null,
  };
}

/**
 * 列出已索引文件（可按前缀过滤）。
 */
function listFiles(handle, options = {}) {
  const { db } = handle;
  // noLimit 用于 prune 这类需要全量遍历的场景；
  // 硬上限 1000 会让 prune 只能看到前 1000 条，超出的失效条目永远清不掉。
  const limit = options.noLimit ? -1 : Math.max(1, Math.min(options.limit || 50, 1000));
  let sql = "SELECT path, name, size, mtime, ext, content_len FROM files";
  const params = [];
  if (options.dirPrefix) {
    sql += " WHERE path LIKE ? ESCAPE '~'";
    params.push(escapeLike(options.dirPrefix) + "%");
  }
  if (limit >= 0) {
    sql += " ORDER BY indexed_at DESC LIMIT ?";
    params.push(limit);
  } else {
    sql += " ORDER BY indexed_at DESC";
  }
  return db.prepare(sql).all(...params);
}

/**
 * 增量判断：文件是否需要重新索引。
 * 依据 md5（内容指纹）+ size；mtime 变化但内容不变时跳过。
 */
function needsReindex(handle, item) {
  const { db } = handle;
  const row = db
    .prepare("SELECT md5, size, mtime, content, extract_ok FROM files WHERE path = ?")
    .get(item.path);
  if (!row) return true;
  // 上一轮**正文抽取失败**（只入了路径/文件名）⇒ 必须重试。
  // 否则一次瞬时失败（网络抖动、临时 5xx、临时缺 dlink）会被 md5 判成「内容未变」
  // ⇒ 此后每次增量构建都跳过 ⇒ 该文件的正文**永远补不上**。
  if (row.extract_ok === 0) return true;
  if (item.md5 && row.md5) {
    // 两边都有 md5 → 以内容指纹为准
    if (item.md5 !== row.md5) return true;
    if (item.size != null && row.size != null && item.size !== row.size) return true;
    return false;
  }
  // 只有一边有 md5（首建时无 md5，本次拿到了）→ 视为变化，需要重建，
  // 否则此后同尺寸的内容变更会被漏掉。
  if ((item.md5 && !row.md5) || (!item.md5 && row.md5)) return true;
  // 内容形态检查：v1.8.0 之前入库的条目只存正文（不含路径/文件名），
  // 那些条目搜文件名搜不到 → 需要按新策略重写。
  if (typeof row.content === "string" && item.path) {
    if (!row.content.startsWith(item.path)) return true;
  }
  // md5 不可用（百度未返回）：退化为 size + mtime，
  // 否则「md5 为空 + size 未变」的内容变化会被永远漏掉。
  if (item.size != null && row.size != null && item.size !== row.size) return true;
  if (item.mtime != null && row.mtime != null && item.mtime !== row.mtime) return true;
  return false;
}

module.exports = {
  INDEX_FORMAT_VERSION,
  FTS5_MIN_NODE,
  FTS5_NODE_ENGINE_RANGE,
  FTS5_MISSING_MAJORS,
  isFts5MissingError,
  fts5UnsupportedMessage,
  fts5UnsupportedError,
  escapeLike,
  checkSchema,
  rebuildFts,
  tokenize,
  buildMatchQuery,
  defaultIndexPath,
  openIndex,
  upsertFile,
  removeFile,
  search,
  status,
  listFiles,
  needsReindex,
  readMeta,
  writeMeta,
  readMetaNumber,
  healthNote,
  META_INDEXED_AT,
  META_INDEX_STATE,
  META_INDEX_PARTIAL_AT,
  INDEX_STATE_COMPLETE,
  INDEX_STATE_PARTIAL,
  indexHealth,
  INDEX_FRESH_MS,
};;
