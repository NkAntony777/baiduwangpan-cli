// lib/table.js — BaiduPCS-Go pcstable 表格解析（共享模块）
//
// BaiduPCS-Go 用 tablewriter 渲染表格：无边框、无列分隔符、列按**显示宽度**对齐。
// 含 CJK 时各行的码元偏移并不一致（一个汉字占 2 列），必须先换算成显示宽度再切片。
//
// 本模块被 pan.js（ls/search 结构化）与 pcs-extra.js（share list 等）共用。

const SIZE_UNITS = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4, PB: 1024 ** 5 };

// 解析 "1.234567GB" / "129B" / "100 MB" → 字节数；无法解析返回 null
function parseSizeText(text) {
  const m = String(text || "").trim().match(/^(\d+(?:\.\d+)?)\s*(B|KB|MB|GB|TB|PB)?$/i);
  if (!m) return null;
  const unit = (m[2] || "B").toUpperCase();
  return Math.round(parseFloat(m[1]) * SIZE_UNITS[unit]);
}

// 东亚宽字符（CJK/全角等）显示宽度近似，对应 go-runewidth 的 East Asian Width W/F:
// 计 2 列，其余字符计 1 列。表头/数据行均按此规则渲染，切分即自洽。
const WIDE_CHAR_RE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/;

function dispWidth(str) {
  let w = 0;
  for (const ch of String(str)) w += WIDE_CHAR_RE.test(ch) ? 2 : 1;
  return w;
}

// 在 line 中取显示宽度 [startDisp, endDisp) 覆盖的码元区间
function sliceByDisplay(line, startDisp, endDisp) {
  const len = line.length;
  const dispAt = new Array(len + 1);
  let d = 0;
  for (let i = 0; i < len; i++) {
    dispAt[i] = d;
    d += dispWidth(line[i]);
  }
  dispAt[len] = d;
  let s = len;
  let e = len;
  for (let i = 0; i <= len; i++) {
    if (s === len && dispAt[i] >= startDisp) s = i;
    if (dispAt[i] >= endDisp) {
      e = i;
      break;
    }
  }
  return line.slice(s, e);
}

// ── 按「列语义」切数据行（不是按表头偏移）─────────────────────────────
//
// 为什么不能按表头偏移切数据行（历史实现的做法）：
//   go-olekukonko/tablewriter 渲染的表头是**居中**的，数据单元格按类型对齐
//   （数字右对齐、字符串左对齐），两者的列起始偏移并不一致 —— 实测 offline list
//   的表头「任务ID」在 disp 7，数据「6822928128」却在 disp 5。按表头偏移切会
//   **整行错位**：taskId 被切成 22928128、保存路径被截断、资源地址里混进日期。
//
// 现在改成按列语义对齐：
//   ① 用表头标题推出每一列的类型（ID / 日期 / 链接 / 密码 / 大小 / 路径 …）；
//   ② 把数据行按空白切成「原子」（最大非空白串）；
//   ③ 用动态规划把原子切进各列 —— 列与列之间至少隔 1 个空格（tablewriter
//      每列左右各留 1 空格），所以「间隔 ≥2 空格」的两段一定分属两列；
//      「间隔 =1 空格」的两段可能是同一列的值（例如日期 2026-12-03 10:58:08
//      中间就只有一个空格），是否合并由列类型决定。
//
// 之所以要按类型合并：单空格切分会把「2026-12-03 10:58:08」撕成两半，
// 而无脑按 2 空格切又会把「0 12345」这种只隔 1 空格的相邻列并成一格。

// 列类型（由表头标题推出）。顺序敏感：越具体的模式越靠前。
function columnKind(title) {
  const t = String(title || "");
  if (t === "#") return "index";
  if (/ID/i.test(t)) return "id";
  if (/密码|提取码|口令/.test(t)) return "code";
  if (/链接|地址|url/i.test(t)) return "url";
  if (/路径|目录/.test(t)) return "path";
  if (/大小|容量|体积/.test(t)) return "size";
  if (/日期|时间|到期|过期/.test(t)) return "datetime";
  if (/次数|数量|个数/.test(t)) return "number";
  return "text";
}

// 候选值与列类型的吻合度（整数分：便于做动态规划的最大值比较）。
// 正分=吻合，负分=冲突；空列在「提取密码」这类列上是合法的（公开分享没有密码）。
function scoreCell(kind, text) {
  const v = String(text == null ? "" : text).trim();
  switch (kind) {
    case "index":
    case "id":
    case "number":
      if (!v) return -30;
      return /^\d+$/.test(v) ? 30 : -40;
    case "datetime":
      if (!v) return -30;
      if (/^\d{4}[-/]\d{2}[-/]\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(v)) return 40;
      if (/^\d{4}[-/]\d{2}[-/]\d{2}$/.test(v)) return 20;
      if (/^(永久|永不过期|长期有效)$/.test(v)) return 20;
      return -40;
    case "size":
      if (!v) return -20;
      if (v === "-") return 10;
      return /^\d+(\.\d+)?\s*(B|KB|MB|GB|TB|PB)$/i.test(v) ? 30 : -40;
    case "url":
      if (!v) return -20;
      if (/^(https?:\/\/|magnet:\?)/i.test(v)) return 30;
      return 10; // 路径之类的弱吻合：不能因为不是 http 就判死
    case "path":
      if (!v) return -20;
      return v.startsWith("/") ? 30 : 10;
    case "code":
      if (!v) return 0; // 空提取码合法（公开分享没有密码）
      return /^[A-Za-z0-9]{4}$/.test(v) ? 30 : -20;
    default:
      if (!v) return -20;
      return 10;
  }
}

// 把一行拆成「原子」：最大非空白串 + 它前面的空格数。
function splitAtoms(line) {
  const text = String(line || "");
  const atoms = [];
  const re = /\S+/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    const prev = atoms[atoms.length - 1];
    atoms.push({ text: m[0], start, end, gapBefore: prev ? start - prev.end : 0 });
  }
  return atoms;
}

// 一组原子（同一列）的文本：取原串切片，内部空白归一成一个空格
function groupText(line, atoms, from, to) {
  if (to <= from) return "";
  const raw = line.slice(atoms[from].start, atoms[to - 1].end);
  return raw.replace(/\s+/g, " ").trim();
}

const NEG_INF = -1e9;

// 动态规划：把一行切成 kinds.length 个连续分组（允许空列），使总吻合度最大。
// 返回 null 表示这行切不动（调用方退回表头偏移兜底）。
function alignRow(line, kinds) {
  const atoms = splitAtoms(line);
  const m = atoms.length;
  const n = kinds.length;
  if (m === 0) return kinds.map(() => "");
  // limit[k]：从第 k 个原子起最多能连到第几个（组内不允许跨过 ≥2 空格的边界）
  const limit = new Array(m + 1);
  limit[m] = m;
  for (let k = m - 1; k >= 0; k--) {
    limit[k] = (k + 1 < m && atoms[k + 1].gapBefore <= 1) ? limit[k + 1] : k + 1;
  }
  const dp = [];
  const prev = [];
  for (let j = 0; j <= n; j++) {
    dp.push(new Array(m + 1).fill(NEG_INF));
    prev.push(new Array(m + 1).fill(-1));
  }
  dp[0][0] = 0;
  for (let j = 1; j <= n; j++) {
    for (let i = 0; i <= m; i++) {
      // 第 j-1 列（0 基）消费 atoms[k..i-1]
      for (let k = i; k >= 0; k--) {
        if (dp[j - 1][k] <= NEG_INF) continue;
        if (i > limit[k]) continue; // 组内跨过了 ≥2 空格的边界（那一定是两列）
        const size = i - k;
        const text = groupText(line, atoms, k, i);
        // 多合并一个原子扣 1 分：类型定不了胜负时，优先切得更碎
        const s = dp[j - 1][k] + scoreCell(kinds[j - 1], text) - (size > 1 ? size - 1 : 0);
        if (s > dp[j][i]) { dp[j][i] = s; prev[j][i] = k; }
      }
    }
  }
  if (dp[n][m] <= NEG_INF) return null;
  const cells = new Array(n);
  let i = m;
  for (let j = n; j >= 1; j--) {
    const k = prev[j][i];
    cells[j - 1] = groupText(line, atoms, k, i);
    i = k;
  }
  return cells;
}

// 一整行的类型吻合度（各列得分之和）
function scoreRow(kinds, cells) {
  let total = 0;
  for (let i = 0; i < kinds.length; i++) {
    total += scoreCell(kinds[i], cells[i] == null ? "" : cells[i]);
  }
  return total;
}

// 兜底：按表头显示偏移切一行（语义对齐不可行时才用）
function sliceByHeaderOffsets(line, offsets, count) {
  const cells = [];
  for (let c = 0; c < count; c++) {
    const start = offsets[c];
    const end = c + 1 < count ? offsets[c + 1] : dispWidth(line);
    cells.push(sliceByDisplay(line, start, end).trim());
  }
  return cells;
}

// 解析 BaiduPCS-Go 的 pcstable 表格。
// 数据行按**列语义**对齐（见上方说明）；表头找不到返回 null。
function parseTable(output, titles) {
  const lines = String(output).split(/\r?\n/).filter((l) => l.trim() !== "");
  const headerIdx = lines.findIndex((l) => titles.every((t) => l.includes(t)));
  if (headerIdx === -1) return null;
  const header = lines[headerIdx];
  const offsets = [];
  let pos = 0;
  for (const t of titles) {
    const idx = header.indexOf(t, pos);
    if (idx === -1) return null;
    offsets.push(dispWidth(header.slice(0, idx)));
    pos = idx + t.length;
  }
  const kinds = titles.map(columnKind);
  const rows = [];
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    // 主路径：按列语义对齐。
    const semantic = alignRow(line, kinds);
    if (!semantic) {
      rows.push(sliceByHeaderOffsets(line, offsets, titles.length));
      continue;
    }
    // 兜底候选：按表头显示偏移切（**不是**主路径 —— 表头居中、数据按类型对齐，
    // 两者偏移本就不一致）。只在语义对齐的结果"类型吻合度更低"时才用：
    // 有些排版（列宽恰好等于内容宽度）会让相邻两列之间**一个空格都没有**，
    // 语义切分无法再劈开，只有表头偏移能还原。
    const byOffset = sliceByHeaderOffsets(line, offsets, titles.length);
    const semanticScore = scoreRow(kinds, semantic);
    const offsetScore = scoreRow(kinds, byOffset);
    rows.push(semanticScore >= offsetScore ? semantic : byOffset);
  }
  return rows;
}

// "2026-01-07 14:15:59" → 本地时区 epoch 毫秒；无法解析返回 null
function parseMtime(text) {
  const s = String(text || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$/.test(s)) return null;
  const t = new Date(s.replace(" ", "T")).getTime();
  return Number.isNaN(t) ? null : t;
}

// 引擎数据行的结构：<序号> <大小> <日期时间> <名称/路径>
//
// 关键：不能用"表头标题的显示偏移"来切列 —— go-olekukonko/tablewriter 的
// 表头是**居中**的，数据单元格按类型对齐（数字右对齐、字符串左对齐），
// 因此表头与数据的列偏移并不一致（实测 ls 表头"修改日期"在 disp 25，
// 数据日期在 disp 19），按偏移切会整体错位。
//
// 可靠锚点是日期列："YYYY-MM-DD HH:MM:SS" 格式唯一且固定宽度。
const ROW_RE = /^\s*(\d+)\s+(.*?)\s*(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2})\s+(.*?)\s*$/;

// 解析一行 → { index, sizeText, mtimeText, rest }；不是数据行返回 null
function parseEngineRow(line) {
  const m = String(line).match(ROW_RE);
  if (!m) return null;
  let sizeText = m[2].trim();
  if (sizeText === "-" || sizeText === "") sizeText = null;
  return {
    index: parseInt(m[1], 10),
    sizeText,
    mtimeText: m[3],
    rest: m[4],
  };
}

// ls / search 共用的行 → 结构化条目
function rowToEntry(row, { pathPrefix, isSearch }) {
  if (!row) return null;
  const isDir = row.rest.endsWith("/") || row.sizeText === null;
  const name = isSearch
    ? (row.rest.split("/").pop() || row.rest)
    : row.rest.replace(/\/+$/, "");
  const fullPath = isSearch ? row.rest : joinPath(pathPrefix, row.rest);
  return {
    index: row.index,
    name,
    path: fullPath,
    isDir,
    sizeText: row.sizeText,
    size: row.sizeText ? parseSizeText(row.sizeText) : null,
    mtimeText: row.mtimeText,
    mtime: parseMtime(row.mtimeText),
  };
}

function joinPath(prefix, name) {
  if (!prefix || prefix === "/") return "/" + name;
  return prefix.replace(/\/+$/, "") + "/" + name;
}

// 表尾汇总行： "总: 239.34MB   文件总数: 5, 目录总数: 19"
function parseFooter(output) {
  const m = String(output).match(/总:\s*([^\s]+)\s+文件总数:\s*(\d+),\s*目录总数:\s*(\d+)/);
  if (!m) return { totalText: null, fileCount: null, dirCount: null };
  return {
    totalText: m[1],
    fileCount: parseInt(m[2], 10),
    dirCount: parseInt(m[3], 10),
  };
}

// bdp ls 输出 → { entries, totalText, fileCount, dirCount }
function parseLsTable(output, pathPrefix = "/") {
  const lines = String(output).split(/\r?\n/);
  const entries = [];
  for (const line of lines) {
    const e = rowToEntry(parseEngineRow(line), { pathPrefix, isSearch: false });
    if (e) entries.push(e);
  }
  return { entries, ...parseFooter(output) };
}

// bdp search 输出 → { entries, totalText, fileCount, dirCount }
function parseSearchTable(output) {
  const lines = String(output).split(/\r?\n/);
  const entries = [];
  for (const line of lines) {
    const e = rowToEntry(parseEngineRow(line), { pathPrefix: null, isSearch: true });
    if (e) entries.push(e);
  }
  return { entries, ...parseFooter(output) };
}

module.exports = {
  dispWidth, sliceByDisplay, parseTable,
  parseSizeText, parseMtime, parseEngineRow,
  parseLsTable, parseSearchTable,
  // 列语义对齐的内部件（导出便于单测直接验证切列行为）
  columnKind, scoreCell, alignRow,
};
