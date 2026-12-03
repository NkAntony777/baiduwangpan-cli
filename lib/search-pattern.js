// lib/search-pattern.js — 模式搜索（正则 / glob）的「字面片段」提取
//
// 为什么需要独立成模块：CLI（bin/bdp.js）与 MCP（lib/mcp.js）都要把「用户写的模式」
// 拆成一段**普通字符**，交给引擎做宽词召回 —— 因为 BaiduPCS-Go 的 search 自己会做
// glob 展开（"*.pdf" 直接返回 0 结果），所以模式模式下必须先用字面片段搜引擎，
// 再用完整模式在客户端精确过滤（见 lib/pan.js 的 searchEntries）。
//
// 为什么必须是**同一个**实现：两边的拆分字符集一旦不一致，同一个模式在 CLI 与 MCP 下
// 会得到**不同的引擎关键词** → 同样的搜索在两个通道结果不同，Agent 会以为「有时能搜到、
// 有时搜不到」。
//
// 回归背景（审核报告 #10）：MCP 侧的正则字符类里把 `$`（U+0024，行尾锚点）写成了
// `¶`（U+00B6 pilcrow，字节 302 266）—— 长得像但完全不是一回事。
// 后果：MCP 侧用 `^abc$` 这种锚定模式时，开头的 `^` 被吃掉、结尾多出一个没被吃掉的
// `$`，引擎收到的宽词关键词变成 `abc$` → 搜的是字面量 "abc$"，本该命中的结果一条都搜不到。
// CLI 侧同一处的字符集是对的（真的含 `$`），所以只有 MCP 侧搜不到。
//
// ⚠️ 维护提醒：下面这个字符类必须与 bin/bdp.js 里的同名实现**逐字符等价**
// （test/audit-batch1-c.test.js 里有守门测试会比对两边的字符集合）。

// 正则 / glob 的元字符集合（与 bin/bdp.js 的 firstLiteralRun 里的字符类完全一致）。
// 包含 `^` 与 `$`：锚点也是元字符 —— 漏掉任何一个，拆出来的字面片段就会带上锚点残留。
const PATTERN_META_RE = /[.*+?^${}()|[\]\\*?]/;

/**
 * 从模式里取出第一段**普通字符**（≥2 字符优先），供引擎做宽词召回。
 *
 * @param {string} pattern 用户写的模式（正则 / glob）
 * @returns {string|null} 字面片段；整段都是元字符时返回 null
 */
function firstLiteralRun(pattern) {
  const runs = String(pattern === null || pattern === undefined ? "" : pattern)
    .split(PATTERN_META_RE)
    .filter(Boolean);
  return runs.find((r) => r.length >= 2) || runs[0] || null;
}

module.exports = { firstLiteralRun, PATTERN_META_RE };
