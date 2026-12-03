/**
 * lib/partial.js — gsearch --save-partial 的纯工具函数
 *
 * 用途：搜索未完整（超时/限流/预算耗尽/失败）时，自动把已搜到的部分结果
 * 落盘到 JSON 文件，避免"跑完了才发现只有 partial:true、结果却没保存"。
 */

const path = require("path");

// 非法文件名字符（Windows/Linux 通用）
const ILLEGAL = /[\\/:*?"<>|]/g;

/**
 * gid 的安全字符集：**只允许** ASCII 字母 / 数字 / 下划线 / 连字符。
 *
 * 为什么比 keyword 更严：
 *   keyword 只是拼在文件名中间，替换掉分隔符就够了；
 *   gid 同样是文件名的一段，但历史上**从未净化过** —— 而 gid 来自命令行 / MCP 参数
 *   （不可信输入）。gid="x/../../evil" 会让文件名变成
 *   `bdp-gsearch-x/../../evil-<kw>-partial-<ts>.json` → 逃出 cwd 写到任意路径
 *   （路径穿越 → 任意文件写）。连字符/下划线之外的字符一律替换掉，
 *   点（.）也不放行 —— ".." 只有在**整段**是 ".." 时才有穿越意义，
 *   这里直接禁掉最省事。
 */
const UNSAFE_GID = /[^0-9A-Za-z_-]+/g;

/**
 * 净化 gid，使它可以安全地作为文件名的一段。
 * 结果只含 [0-9A-Za-z_-]，长度有上限，且**不含任何路径分隔符或点**。
 */
function sanitizeGid(gid) {
  const s = String(gid == null ? "" : gid).replace(UNSAFE_GID, "_").slice(0, 40);
  return s || "gid";
}

/**
 * --save-partial 未指定 --json-file 时的默认保存路径：
 *   <cwd>/bdp-gsearch-<gid>-<keyword>-partial-<timestamp>.json
 */
function defaultPartialFile(gid, keyword, options = {}) {
  const cwd = options.cwd || process.cwd();
  const date = options.date || new Date();
  const safeGid = sanitizeGid(gid);
  const safeKw = String(keyword == null ? "" : keyword).replace(ILLEGAL, "_").slice(0, 40) || "search";
  const ts = date.toISOString().replace(/[:.]/g, "-");
  const file = `bdp-gsearch-${safeGid}-${safeKw}-partial-${ts}.json`;
  const target = path.join(cwd, file);
  // 纵深防御：即使上面的净化规则被改坏，落点也必须留在 cwd 内
  const root = path.resolve(cwd);
  const resolved = path.resolve(target);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error(`非法的部分结果落盘路径（逃出目标目录）: ${resolved}`);
  }
  return target;
}

/**
 * 部分结果落盘对象：results 为已搜到的全部匹配（不翻页切片），
 * 附带扫描诊断（scannedShares/totalShares/failedShares/stoppedReason 等），
 * 供 Agent / 用户超时后直接读取。
 */
function buildPartialPayload(result, meta = {}) {
  return {
    saved: "partial",
    partial: true,
    complete: false,
    timedOut: !!result.timedOut,
    stoppedReason: result.stoppedReason || null,
    gid: meta.gid,
    keyword: meta.keyword,
    page: result.page,
    pageSize: result.pageSize,
    total: result.results.length,
    results: result.results,
    scannedShares: result.scannedShares,
    totalShares: result.totalShares,
    failedShares: result.failedShares,
    throttledShares: result.throttledShares,
    cachedDirs: result.cachedDirs,
    budgetUsed: result.budgetUsed,
    depth: result.depth,
    maxPages: result.maxPages,
  };
}

module.exports = { defaultPartialFile, buildPartialPayload, sanitizeGid };
