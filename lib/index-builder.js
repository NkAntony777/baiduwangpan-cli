// lib/index-builder.js — 从网盘构建本地全文索引
//
// 流程：遍历 → 过滤可索引类型 → 抽取文本 → 写入 SQLite FTS5
//
// 抽取策略（按类型选最省的路径）：
//   - 文本类（TXT/MD/CSV/JSON/XML/LOG…）：Range 读前 N KB → 自动识别 GBK/UTF-8
//   - PDF：读全文 → lib/pdf.js 抽取文本层
//   - DOCX/XLSX/PPTX/EPUB：读 ZIP 中央目录 → 抽正文
//   - 其他：只索引文件名与路径（轻量，永远可搜到）
//
// 增量：md5 + size 未变则跳过，重复 build 只更新变化的文件。

const http = require("./http");
const preview = require("./preview");
const { detectFileType, extOf } = require("./file-type");
const { decodeTextWithEncoding } = require("./pan");
const store = require("./index-store");

// 可做全文抽取的类型
const TEXT_EXTS = new Set([
  "txt", "md", "markdown", "csv", "tsv", "json", "jsonl", "xml", "html", "htm",
  "log", "ini", "cfg", "conf", "yaml", "yml", "toml", "js", "mjs", "ts", "jsx",
  "tsx", "py", "rb", "go", "rs", "java", "c", "cpp", "h", "hpp", "cs", "php",
  "sh", "bat", "ps1", "sql", "srt", "vtt", "tex", "rst", "org", "srt",
]);

const DOC_EXTS = new Set(["docx", "xlsx", "pptx", "epub"]);
const PDF_EXTS = new Set(["pdf"]);

const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024; // 单文件抽取上限 2MB
const DEFAULT_MAX_CONTENT = 512 * 1024;         // 入库文本上限 512KB

/**
 * 判断该文件是否值得做全文抽取。
 */
function isIndexable(file) {
  const ext = (file.ext || extOf(file.path)).toLowerCase();
  if (TEXT_EXTS.has(ext) || DOC_EXTS.has(ext) || PDF_EXTS.has(ext)) return true;
  return false;
}

/**
 * 抽取单个文件的文本内容。
 *
 * 返回语义（error 与 truncated 必须区分）：
 *   - truncated: true  正文被截断（超大文件只取头部）—— 正文仍然可用
 *   - error: 字符串     抽取失败（拿不到 dlink、无文本层等）—— 正文不可用
 *   - note: 字符串      仅作展示说明，不影响正文可用性
 *
 * @returns {Promise<{ text: string, kind: string, truncated?: boolean, error?: string, note?: string }>}
 */
async function extractContent(file, options = {}) {
  const maxBytes = options.maxFileBytes || DEFAULT_MAX_FILE_BYTES;
  const ext = (file.ext || extOf(file.path)).toLowerCase();

  try {
    if (TEXT_EXTS.has(ext)) {
      if (file.size > maxBytes) {
        // 太大：只取头部，正文仍入库（标记 truncated）
        const p = await preview.preview(file.path, {
          maxBytes: Math.min(maxBytes, 256 * 1024),
          size: file.size,
        });
        if (p.error) return { text: "", kind: "text", error: p.error };
        return {
          text: p.text || "",
          kind: "text",
          truncated: true,
          note: "文件过大，仅索引前部分",
        };
      }
      const p = await preview.preview(file.path, { maxBytes, size: file.size });
      if (p.error) return { text: "", kind: "text", error: p.error };
      return { text: p.text || "", kind: "text", encoding: p.encoding };
    }
    if (PDF_EXTS.has(ext)) {
      const p = await preview.preview(file.path, {
        maxPages: options.maxPages || 50,
        size: file.size,
      });
      if (p.error) return { text: "", kind: "pdf", error: p.error };
      if (!p.extracted) return { text: "", kind: "pdf", error: p.note || "无文本层" };
      return { text: p.text || "", kind: "pdf", pages: p.pages };
    }
    if (DOC_EXTS.has(ext)) {
      const p = await preview.preview(file.path, { size: file.size });
      if (p.error) return { text: "", kind: "doc", error: p.error };
      return { text: p.text || "", kind: "doc" };
    }
  } catch (e) {
    return { text: "", kind: "unknown", error: e.message };
  }
  return { text: "", kind: "skipped" };
}

/**
 * 构建索引。
 * @param {string} root 起始目录
 * @param {object} options
 *   - dbPath    索引文件路径
 *   - maxFiles  最多索引多少个文件（0 = 不限）
 *   - include   只索引路径包含这些关键词的文件
 *   - exclude   排除路径包含这些关键词的文件
 *   - extract   是否做全文抽取（false = 只索引文件名）
 *   - onProgress 进度回调
 * @returns {Promise<object>} 统计
 */
async function buildIndex(root, options = {}) {
  const { scanFiles } = require("./dedup");
  const handle = store.openIndex(options.dbPath);
  const startedAt = Date.now();

  try {
    const scan = await scanFiles(root, {
      concurrency: options.concurrency || 6,
      maxDepth: options.maxDepth || 12,
      onProgress: options.onProgress,
    });

    // ── 构建结果的两种「不完整」，必须分开处理 ──────────────────────────
    //
    //   allFailed 每一个目录都扫失败（例：浏览器传输挂了 ⇒ /api/list 全挂）
    //             ⇒ **这次构建什么也没拿到**，索引一个字都没更新。
    //             此时**绝不能**刷新 indexed_at —— 否则一个 749 小时没更新的
    //             老索引会被「刷新」成 0 小时，ask/doctor 以为它是新的。
    //   partial   扫到了一部分（有目录失败 / 分页截断 / 深度封顶 / 畸形条目）
    //             ⇒ 索引**可用但不完整**，必须与 complete 明确区分。
    const scannedDirs = scan.dirs;
    const failedDirs = scan.failed;
    const allFailed = scannedDirs > 0 && failedDirs >= scannedDirs;
    const scanPartial = !allFailed && !!scan.partial;


    // 并发处理文件：每个文件要取直链 + 下载正文，串行极慢。
    // 用 worker pool 让多个文件同时处理（lib/http 的 native 传输是真异步）。
    const workerCount = Math.min(Math.max(1, options.concurrency || 4), 16);
    const queue = scan.files.slice();
    let considered = 0;
    let indexed = 0;
    let skipped = 0;
    let failed = 0;
    let errors = 0;
    let truncated = 0;
    let contentBytes = 0;
    const maxFiles = options.maxFiles || 0;

    const includes = toArray(options.include);
    const excludes = toArray(options.exclude);

    async function processWorker() {
      for (;;) {
        const file = queue.shift();
        if (file === undefined) return;
        if (maxFiles && indexed >= maxFiles) return;

        if (includes.length && !includes.some((k) => file.path.includes(k))) continue;
        if (excludes.length && excludes.some((k) => file.path.includes(k))) continue;

        considered++;

        // 增量：内容未变则跳过
        if (options.incremental !== false && !store.needsReindex(handle, file)) {
          skipped++;
          continue;
        }

        let text = "";
        let kind = "name-only";
        // extractOk=false 表示「这一轮没抽到正文」—— 必须落库标记，
        // 否则一次瞬时抽取失败会被 md5 判成「内容未变」而永久跳过增量。
        let extractOk = true;
        if (options.extract !== false && isIndexable(file)) {
          const ex = await extractContent(file, options);
          text = ex.text || "";
          kind = ex.kind;
          // 只有「抽取失败」才丢弃正文；「截断」的正文仍要入库。
          if (ex.error) {
            text = "";
            kind = "name-only";
            extractOk = false;
            errors++;
          } else if (ex.truncated) {
            truncated++;
          }
          contentBytes += text.length;
        }

        // 路径 + 文件名 + 正文 一起入库：
        // 只存正文的话，bdp ask 搜文件名就搜不到该文件
        //（而命令承诺的是「全文 + 文件名」）。
        const indexable = (
          file.path + "\n" + (file.name || "") + "\n" + text
        ).slice(0, DEFAULT_MAX_CONTENT);

        try {
          store.upsertFile(handle, {
            path: file.path,
            name: file.name,
            dir: file.path.replace(/\/[^/]*$/, ""),
            size: file.size,
            mtime: file.mtime,
            md5: file.md5,
            ext: (file.ext || extOf(file.path)).toLowerCase(),
            content: indexable,
            extractOk: extractOk,
          });
          indexed++;
        } catch {
          failed++;
        }

        if (typeof options.onProgress === "function" && indexed % 20 === 0) {
          options.onProgress({
            indexed,
            considered,
            skipped,
            scanned: scan.files.length,
            elapsedMs: Date.now() - startedAt,
          });
        }
      }
    }

    await Promise.all(Array.from({ length: workerCount }, processWorker));

    // 写库失败（并发 build 抢锁 → SQLITE_BUSY、磁盘满等）同样算「不完整」：
    // 此前 partial 只看 scan.partial，于是**半写进去**的索引会被标成 complete
    // 并刷新 indexed_at —— ask/doctor 会把残缺索引当成全新索引用。
    const partial = scanPartial || failed > 0;

    // 写「建过索引」标记 —— 有了它，「建过但索引里一条都没有」（网盘是空的 /
    // 全被过滤 / 全被 prune）与「**从没建过**」才能区分开。
    // 只看文件数做不到：两者都是 0 条。
    //
    // ⚠️ **只有完整构建才写 indexed_at**：
    //   - 全失败：一个目录都没扫到 ⇒ 索引**没有任何更新** ⇒ 绝不能刷新时间戳；
    //   - 残缺构建：只更新了一部分 ⇒ 「这份索引有多旧」仍要按上次完整构建算。
    // meta 里另记 index_state，让 ask / doctor 能区分 partial 与 complete。
    if (allFailed) {
      // 全失败：**什么都不写**（索引与它的新鲜度都保持原样）
    } else if (partial) {
      store.writeMeta(handle, store.META_INDEX_STATE, store.INDEX_STATE_PARTIAL);
      store.writeMeta(handle, store.META_INDEX_PARTIAL_AT, String(Date.now()));
    } else {
      store.writeMeta(handle, store.META_INDEX_STATE, store.INDEX_STATE_COMPLETE);
      store.writeMeta(handle, store.META_INDEXED_AT, String(Date.now()));
    }

    const st = store.status(handle);
    return {
      root,
      scannedFiles: scan.files.length,
      scannedDirs: scan.dirs,
      failedDirs: scan.failed,
      considered,
      indexed,
      skipped,
      failed,
      contentBytes,
      indexPath: st.path,
      dbBytes: st.dbBytes,
      elapsedMs: Date.now() - startedAt,
      // 构建状态：**failed / partial / complete** —— 调用方据此决定成败与提示。
      //   failed   全部目录都扫失败 ⇒ 本次没有任何索引更新（调用方应报错退出）
      //   partial  扫到一部分 ⇒ 索引可用但不完整（必须与 complete 区分）
      //   complete 全部扫到
      status: allFailed ? "failed" : partial ? "partial" : "complete",
      partial,
      allFailed,
      failedDirPaths: (scan.failedDirs || []).slice(0, 20),
      incompleteDirPaths: (scan.incompleteDirs || []).slice(0, 20),
    };
  } finally {
    handle.close();
  }
}

/**
 * 清理索引中已不存在于网盘的文件。
 * 需要传入当前网盘文件清单。
 */
async function pruneIndex(root, options = {}) {
  const { scanFiles } = require("./dedup");
  const handle = store.openIndex(options.dbPath);
  try {
    const scan = await scanFiles(root, {
      concurrency: options.concurrency || 6,
      maxDepth: options.maxDepth || 12,
    });
    const live = new Set(scan.files.map((f) => f.path));
    const rows = store.listFiles(handle, { noLimit: true });
    const removed = [];
    // 扫描不完整（partial）时**不能**把「没扫到」当成「已删除」。
    //   scan.partial 的成因：某目录列举失败 / 分页截断 / 深度封顶 / 畸形条目。
    //   这些情况下 live 里会缺一大片文件（它们其实还在网盘上），
    //   照着 live 删 ⇒ 索引里的有效条目被误删（内容从此搜不到，且重建前无法恢复）。
    // 处理：partial 时**跳过删除**，并把「本应删除但扫描不全无法判定」的条目原样保留，
    //      同时把原因写进返回值，让调用方能对用户说清楚「这次没删，不是没删干净」。
    const partial = !!scan.partial;
    const skipped = [];
    for (const row of rows) {
      if (live.has(row.path)) continue;
      if (partial) {
        skipped.push(row.path);
        continue;
      }
      store.removeFile(handle, row.path);
      removed.push(row.path);
    }
    const result = {
      removed: removed.length,
      paths: removed.slice(0, 50),
      indexPath: handle.path,
      partial: partial,
      incompleteDirPaths: (scan.incompleteDirs || []).slice(0, 20),
    };
    if (partial) {
      // partial 时跳过删除的原因必须对调用方可见（否则用户以为「清理干净了」）
      result.skipped = skipped.length;
      result.skippedSample = skipped.slice(0, 20);
      result.reason =
        "扫描不完整（部分目录列举失败 / 分页截断 / 深度封顶）—— 无法区分「已删除」与「没扫到」，" +
        "本次未删除任何条目；请修复访问问题后重跑。";
    }
    return result;
  } finally {
    handle.close();
  }
}

function toArray(v) {
  if (!v) return [];
  if (Array.isArray(v)) return v.filter(Boolean);
  return String(v)
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
}

module.exports = {
  buildIndex,
  pruneIndex,
  extractContent,
  isIndexable,
  TEXT_EXTS,
  DOC_EXTS,
  PDF_EXTS,
};
