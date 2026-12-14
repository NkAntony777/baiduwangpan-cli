// lib/mcp.js — MCP (Model Context Protocol) 服务器（stdio 传输，JSON-RPC 2.0，换行分隔）
//
// 为什么要有它：CLI 的参数格式要靠 Agent 记住/猜测，而 MCP 客户端能自动发现
// 工具描述与参数 schema，参数类型由 schema 强约束。把 bdp 暴露成 MCP 之后，
// Agent 不再需要记忆"ls 的参数名是 path 还是 dir"。
//
// 协议要点（stdio 传输）：
//   - 每行一个 JSON-RPC 2.0 消息
//   - initialize           → 返回 protocolVersion / capabilities / serverInfo
//   - notifications/*      → 客户端通知，无需响应
//   - ping                 → 返回 {}
//   - tools/list           → 返回工具数组
//   - tools/call           → 执行工具，返回 { content:[{type:"text",text}], isError }

const { sanitizeControl, sanitizeUntrusted, sanitizeErrorMessage, capErrorMessage, redactEnvelopePaths } = require("./sanitize");
// 模式搜索的字面片段提取 —— 与 CLI（bin/bdp.js）**共用同一个实现**：
// 两边的拆分字符集一旦不一致，同一个模式在两个通道会得到不同的引擎关键词。
// 回归背景：MCP 侧曾把字符类里的 $（U+0024）写成 ¶（U+00B6），
// 于是 ^abc$ 被拆成 "abc$"，引擎搜的是字面量 "abc$"，锚定模式一条都搜不到。
const { firstLiteralRun } = require("./search-pattern");
const { withMeta } = require("./console");
// 安全护栏必须与 CLI **同一份**（lib/guard.js）：凭证外泄 / 覆盖凭证文件 / 删网盘根
// 这三类操作在 CLI 侧早有闸门，MCP 侧此前一处都没接 —— Agent 通过 MCP 可以
// bdp_put ~/.bdp/config.json（凭证上云）、bdp_remove "/"（清空网盘视图）。
const guard = require("./guard");

const PROTOCOL_VERSION = "2024-11-05";
const SERVER_NAME = "bdp";
const SERVER_VERSION = require("../package.json").version;

// 工具定义（tools/list 返回值）——描述写给 Agent 看，务必说清参数语义
function toolDefs() {
  return [
    {
      name: "bdp_ls",
      description: "列出百度网盘目录内容。返回结构化条目（name/path/isDir/size/mtime）。path 为网盘绝对路径，默认根目录 /。",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "网盘目录绝对路径，如 /中医、/玄学" },
        },
      },
    },
    {
      name: "bdp_search",
      description: "按文件名递归搜索网盘。默认子串匹配；mode 可选 exact/regex/glob/any。返回分页结果（limit 默认 50）。",
      inputSchema: {
        type: "object",
        properties: {
          keyword: { type: "string", description: "搜索关键词（必填）" },
          path: { type: "string", description: "限定搜索目录，默认 /" },
          mode: { type: "string", enum: ["substring", "exact", "regex", "glob", "any"], description: "匹配模式，默认 substring" },
          limit: { type: "number", description: "单页返回条数，默认 50" },
          page: { type: "number", description: "页码，默认 1" },
        },
        required: ["keyword"],
      },
    },
    {
      name: "bdp_read",
      description: "读取网盘文本文件的前 N 行（免下载）。自动处理 UTF-8/GBK 编码；二进制文件会报错而不是返回乱码。",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "网盘文件绝对路径（必填）" },
          lines: { type: "number", description: "行数，默认 20" },
        },
        required: ["path"],
      },
    },
    {
      name: "bdp_preview",
      description: "多类型内容预览（尽量不下载整个文件）：PDF 抽取文本层（中文 CID 字体经 ToUnicode 还原）、ZIP 只读中央目录列成员、DOCX/XLSX/EPUB 抽正文、图片给尺寸。扫描件 PDF 会明确说明无文本层。",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "网盘文件绝对路径（必填）" },
          maxBytes: { type: "number", description: "文本读取字节上限，默认 65536" },
          maxPages: { type: "number", description: "PDF 最多解析页数，默认 200" },
        },
        required: ["path"],
      },
    },
    {
      name: "bdp_dedup",
      description: "扫描网盘重复文件。先按 size 粗筛，再按反混淆后的真实 md5 精算（百度的 md5 经混淆，同内容在不同路径返回值不同）。返回重复簇与可释放空间；不会自动删除。",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "扫描起始目录，默认 /" },
          depth: { type: "number", description: "扫描深度，默认 12" },
          top: { type: "number", description: "最多返回多少组，默认 20" },
          concurrency: {
            type: "number",
            description: "内部并发 worker 数，默认 4（上限 16）。会按该值占用并发闸门槽位——调大等于更快但更容易触发百度风控。",
          },
        },
      },
    },
    {
      name: "bdp_move",
      description: "移动/重命名网盘文件或目录（等价于 bdp mv）。dst 若是已存在的目录则移入其中，否则视为新路径。整理内容时用它把文件归位。必须传 confirm=true —— 移动会让源路径消失。",
      inputSchema: {
        type: "object",
        properties: {
          src: { type: "string", description: "源路径（必填）" },
          dst: { type: "string", description: "目标路径（必填）" },
          confirm: { type: "boolean", description: "必须显式传 true 才会执行移动（源路径会消失）" },
        },
        required: ["src", "dst", "confirm"],
      },
    },
    {
      name: "bdp_copy",
      description: "拷贝网盘文件或目录（等价于 bdp cp）。用于整理前的备份。",
      inputSchema: {
        type: "object",
        properties: {
          src: { type: "string", description: "源路径（必填）" },
          dst: { type: "string", description: "目标路径（必填）" },
        },
        required: ["src", "dst"],
      },
    },
    {
      name: "bdp_remove",
      description: "删除网盘文件/目录（等价于 bdp rm）。**走百度回收站，可恢复**。高危操作，建议先用 bdp_dedup / bdp_organize 评估影响范围。",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "要删除的路径（必填）" },
          confirm: { type: "boolean", description: "必须显式传 true 才会执行删除（防误删）" },
        },
        required: ["path", "confirm"],
      },
    },
    {
      name: "bdp_rename",
      description:
        "批量重命名网盘文件。files 为 [{from, to}] 数组：from 是要改的完整路径，to 是**仅新文件名**" +
        "（不能含 / 或 \\，不能是 . 或 ..，不能含控制字符或不可见格式字符）。只改文件名，**不能跨目录**；" +
        "跨目录移动请用 bdp_move。默认 dryRun=true 只预览，确认后传 dryRun=false。",
      inputSchema: {
        type: "object",
        properties: {
          files: {
            type: "array",
            description:
              "重命名清单，每项 {from: 完整路径, to: 仅新文件名}。to 不能含 / 或 \\、不能是 . 或 ..、" +
              "不能含控制字符；跨目录移动用 bdp_move。",
            items: {
              type: "object",
              properties: {
                from: { type: "string" },
                to: { type: "string" },
              },
              required: ["from", "to"],
            },
          },
          dryRun: { type: "boolean", description: "只预览不执行，默认 true" },
        },
        required: ["files"],
      },
    },
    {
      name: "bdp_organize",
      description: "网盘内容整理：按类型/年份/来源生成归类方案。默认只返回计划（不移动任何文件）；本工具不会执行移动，需要用户确认后另行用 bdp organize --apply --yes。同名目标会自动加序号去重。",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "扫描起始目录，默认 /" },
          byType: { type: "boolean", description: "按文件类型归类（文档/图片/视频/压缩包/代码/数据…）" },
          byYear: { type: "boolean", description: "按修改年份归类" },
          bySource: { type: "boolean", description: "按来源目录归类" },
          target: { type: "string", description: "目标根目录，默认 /归档" },
          layout: { type: "string", enum: ["type-year", "year-type", "type-source", "source-type", "year-source", "source-year"], description: "层级顺序，默认 type-year" },
          depth: { type: "number", description: "扫描深度，默认 12（与 CLI 一致）" },
          limit: { type: "number", description: "返回计划条数，默认 50" },
          concurrency: {
            type: "number",
            description: "内部并发 worker 数，默认 4（上限 16）。会按该值占用并发闸门槽位。",
          },
        },
      },
    },
    {
      name: "bdp_ask",
      description: "基于本地全文索引检索网盘内容（需先运行 bdp index build）。中文用二元分词，命中返回文件路径与正文片段。",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "自然语言查询（必填）" },
          limit: { type: "number", description: "返回条数，默认 20" },
          path: { type: "string", description: "只在该目录前缀下搜" },
        },
        required: ["query"],
      },
    },
    {
      name: "bdp_peek",
      description: "查看网盘文件元信息：大小、md5、修改时间、类型（text/pdf/zip/image…）、编码，以及前 10 行预览。",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string", description: "网盘文件绝对路径（必填）" } },
        required: ["path"],
      },
    },
    {
      name: "bdp_quota",
      description: "查询网盘配额：总空间/已用/剩余/使用率。",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "bdp_error",
      description:
        "解释百度网盘/接口错误码。返回结构化结果：code（数值）/name/description/severity/retryable/action。" +
        "severity 取值 retryable（退避重试可能成功）|fatal（必须用户介入）|user-error（请求本身有问题）|unknown。" +
        "Agent 据此决定是否重试；action 是建议的下一步动作（不要当成命令直接执行）。" +
        "默认只返回结论；需要实测记录/实现坑这类内部细节时传 verbose:true（会多占上下文，按需取）。" +
        "与 CLI 的 `bdp error <code> --json` 返回同一份结构。",
      inputSchema: {
        type: "object",
        properties: {
          code: { type: "string", description: "错误码，如 -3 / 31066 / 31326（不填则默认 -3）" },
          list: { type: "boolean", description: "列出全部已知错误码" },
          verbose: { type: "boolean", description: "附带 internalDetail（内部实现细节/实测记录），默认不下发" },
        },
      },
    },
    {
      name: "bdp_get",
      description: "下载网盘文件到本地（分块并发 + size 校验 + 断点续传）。",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "网盘文件路径（必填）" },
          outDir: { type: "string", description: "本地保存目录，默认当前目录" },
        },
        required: ["path"],
      },
    },
    {
      name: "bdp_put",
      description: "上传本地文件到网盘。",
      inputSchema: {
        type: "object",
        properties: {
          local: { type: "string", description: "本地文件路径（必填）" },
          remote: { type: "string", description: "网盘目标路径（必填）" },
        },
        required: ["local", "remote"],
      },
    },
    {
      name: "bdp_mkdir",
      description: "创建网盘目录（幂等：已存在不算失败）。",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string", description: "要创建的网盘目录路径（必填）" } },
        required: ["path"],
      },
    },
    {
      name: "bdp_groups",
      description: "列出所有百度网盘群组（gid + 群名）。",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "bdp_gsearch",
      description: "在网盘群组的分享库里搜索文件名（全量遍历，带缓存）。",
      inputSchema: {
        type: "object",
        properties: {
          gid: { type: "string", description: "群组 gid（必填）" },
          keyword: { type: "string", description: "搜索关键词（必填）" },
          limit: { type: "number", description: "返回条数，默认 50" },
        },
        required: ["gid", "keyword"],
      },
    },
    {
      name: "bdp_gshares",
      description: "列出某个百度网盘群的顶层分享库（拿 fsId，再交给 bdp_gls）。",
      inputSchema: {
        type: "object",
        properties: {
          gid: { type: "string", description: "群组 gid（必填）" },
          noCache: { type: "boolean", description: "禁用会话缓存" },
        },
        required: ["gid"],
      },
    },
    {
      name: "bdp_gls",
      description: "浏览群分享里的文件。fsId 来自 bdp_gshares 或上一级目录。",
      inputSchema: {
        type: "object",
        properties: {
          gid: { type: "string", description: "群组 gid（必填）" },
          fsId: { type: "string", description: "分享或目录的 fsId（必填）" },
          page: { type: "number", description: "页码，默认 1" },
          pageSize: { type: "number", description: "每页条数，默认 50，最大 100" },
          noCache: { type: "boolean", description: "禁用会话缓存" },
        },
        required: ["gid", "fsId"],
      },
    },
    {
      name: "bdp_gtree",
      description: "构建群目录树（广度优先）。depth 默认 2，最大 5。",
      inputSchema: {
        type: "object",
        properties: {
          gid: { type: "string", description: "群组 gid（必填）" },
          depth: { type: "number", description: "递归深度，默认 2，最大 5" },
          noCache: { type: "boolean", description: "禁用会话缓存" },
        },
        required: ["gid"],
      },
    },
    {
      name: "bdp_gdownload",
      description: "把群文件直接下载到本地（免转存）。必须传 confirm=true。这一步会写本地磁盘。",
      inputSchema: {
        type: "object",
        properties: {
          gid: { type: "string", description: "群组 gid（必填）" },
          fsId: { type: "string", description: "文件 fsId（必填）" },
          outDir: { type: "string", description: "本地保存目录，默认当前目录" },
          confirm: { type: "boolean", description: "必须显式传 true 才会下载" },
        },
        required: ["gid", "fsId", "confirm"],
      },
    },
  ];
}

// 执行一个工具 → 返回可 JSON 序列化的结果对象
//
// 返回值里的字符串全部来自网盘（文件名 / 正文 / 命中片段），属于**不可信数据**：
//   - 统一剔除控制字符与 Unicode 格式字符（防终端注入、扩展名伪装）
//   - 正文类字段额外包上 <untrusted_file>…</untrusted_file> 边界标记（防间接提示注入）
async function callTool(name, args = {}) {
  const result = await executeTool(name, args);
  return sanitizeToolResult(name, result);
}

// 深层清洗：所有字符串都过一遍 sanitizeControl
function sanitizeDeep(value) {
  if (typeof value === "string") return sanitizeControl(value);
  if (Array.isArray(value)) return value.map(sanitizeDeep);
  if (value && typeof value === "object") {
    // 用无原型对象：JSON 里带 __proto__ 键时，直接赋值会把它当成原型设置
    const out = Object.create(null);
    for (const k of Object.keys(value)) {
      if (k === "__proto__") continue;
      out[k] = sanitizeDeep(value[k]);
    }
    return out;
  }
  return value;
}

// 承载「来自网盘的散文」的字段：额外加边界标记。
// 引擎原文（raw）里混着网盘文件名与任意路径文本，同样必须标记。
const UNTRUSTED_TEXT_FIELDS = {
  bdp_read: ["content"],
  bdp_preview: ["text", "note"],
  bdp_peek: ["preview"],
  bdp_move: ["raw", "warning"],
  bdp_copy: ["raw", "warning"],
  bdp_quota: ["raw", "username"],
  bdp_put: ["raw"],
};

// 说明：`name` / `path` 这类**标识符**字段只做字符净化（sanitizeControl），不加边界标记 ——
// 加了之后 Agent 就无法把该路径原样传回下一条命令去寻址。
// 「文件名里写着祈使句」这个注入面，靠 SKILL.md 的明确约定（文件名同样是不可信数据）来约束。

// 命中列表里的正文片段字段
const UNTRUSTED_HIT_FIELDS = {
  bdp_ask: ["snippet"],
};

function sanitizeToolResult(name, result) {
  if (result === null || result === undefined) return result;
  // 本地绝对路径脱敏 —— MCP 侧的统一出口，与 CLI 的 redactEnvelopePaths 是**同一实现**。
  // 为什么必须：bdp_get / bdp_put 会回传落盘位置（localPath / local），
  // 那是**本机绝对路径**（Windows 上带用户名），原样进 Agent 上下文 / 上游 LLM 日志
  // 等于把服务端目录布局泄出去。
  // 为什么按键名白名单：信封里的 path 是**网盘路径**，脱敏它等于毁数据 ——
  // 远端路径（/文档/报告.pdf）必须原样保留。
  const out = redactEnvelopePaths(sanitizeDeep(result));
  const fields = UNTRUSTED_TEXT_FIELDS[name];
  if (fields && out && typeof out === "object") {
    for (const f of fields) {
      if (typeof out[f] === "string") {
        out[f] = sanitizeUntrusted(out[f], "file");
      } else if (Array.isArray(out[f])) {
        out[f] = out[f].map((v) => (typeof v === "string" ? sanitizeUntrusted(v, "file") : v));
      }
    }
  }
  const hitFields = UNTRUSTED_HIT_FIELDS[name];
  if (hitFields && out && Array.isArray(out.hits)) {
    out.hits = out.hits.map((h) => {
      if (!h || typeof h !== "object") return h;
      const c = { ...h };
      for (const f of hitFields) {
        if (typeof c[f] === "string") c[f] = sanitizeUntrusted(c[f], "file");
      }
      return c;
    });
  }
  return out;
}

// 真正的工具实现（原 callTool 主体）
async function executeTool(name, args = {}) {
  args = args || {};
  const pan = require("./pan");
  const group = require("./group");
  const pcsExtra = require("./pcs-extra");

  switch (name) {
    case "bdp_ls": {
      const lsPath = args.path === undefined ? "/" : assertPanPathArg(args.path, "path");
      const info = await pan.lsEntries(lsPath);
      return { path: info.path, total: info.entries.length, entries: info.entries };
    }
    case "bdp_search": {
      const keyword = assertStringArg(args.keyword, "keyword", { maxLength: 512 });
      const searchPath = args.path === undefined ? "/" : assertPanPathArg(args.path, "path");
      const mode = args.mode || "substring";
      let engineKeyword = keyword;
      if (mode === "regex" || mode === "glob") {
        // 引擎只搜**字面片段**（BaiduPCS-Go 的 search 会自己做 glob 展开，
        // 所以模式模式必须先用宽词召回，再用完整模式在客户端精确过滤）。
        // 字面片段的提取与 CLI 走同一个实现 —— 字符集不一致会让两个通道结果不同。
        engineKeyword = firstLiteralRun(keyword) || keyword;
      } else if (mode === "any") {
        engineKeyword = String(keyword).split(/\s+/)[0];
      }
      const info = await pan.searchEntries(keyword, searchPath, { mode, engineKeyword });
      const limit = args.limit > 0 ? args.limit : 50;
      const page = args.page > 0 ? args.page : 1;
      const startIdx = (page - 1) * limit;
      const sliced = info.entries.slice(startIdx, startIdx + limit);
      return {
        keyword: info.keyword,
        mode: info.mode,
        total: info.matched,
        returned: sliced.length,
        page,
        pageSize: limit,
        hasMore: startIdx + sliced.length < info.matched,
        nextPage: startIdx + sliced.length < info.matched ? page + 1 : null,
        entries: sliced,
      };
    }
    case "bdp_read": {
      const readPath = assertPanPathArg(args.path, "path");
      // lines 必须是整数：此前 {lines:"abc"} 会静默回落 20（调用方以为参数生效了）
      const nLines = assertIntArg(args.lines, "lines", { fallback: 20, min: 1, max: 10000 });
      const lines = await pan.head(readPath, nLines);
      return { path: readPath, lines: lines.length, content: lines.join("\n") };
    }
    case "bdp_preview": {
      const previewPath = assertPanPathArg(args.path, "path");
      const preview = require("./preview");
      // maxBytes 必须按 MAX_PREVIEW_BYTES 封顶：此前只校验 > 0，
      // {maxBytes: 200000000} 会把 200MB 整块拉进内存（4 个并发 = 800MB）。
      const maxBytes =
        args.maxBytes > 0 ? Math.min(args.maxBytes, preview.MAX_PREVIEW_BYTES) : undefined;
      const r = await preview.preview(previewPath, {
        maxBytes,
        maxPages: args.maxPages > 0 ? args.maxPages : undefined,
      });
      if (r.error) throw new Error(r.error);
      return r;
    }
    case "bdp_dedup": {
      const dedup = require("./dedup");
      // depth 必须有上限：否则一次 MCP 调用就能触发近乎全树的遍历（DoS 面）
      const depth = Math.min(Math.max(1, args.depth > 0 ? args.depth : 12), 32);
      // 并发**显式**传下去，且与闸门计费口径一致（toolSlotCost 用同一个默认/上限）：
      // 闸门按扇出系数占槽位，内部实际并发必须等于那个系数，否则计费就失真了。
      const concurrency = toolSlotCost("bdp_dedup", args);
      const r = await dedup.scanDuplicates(args.path || "/", { maxDepth: depth, concurrency });
      const top = args.top > 0 ? args.top : 20;
      const clusters = dedup.pickKeepers(r.clusters, { keep: "shortest" });
      return {
        root: r.root,
        scannedFiles: r.scannedFiles,
        // 扫描完整性：扫描失败/截断时必须让调用方看见，否则会以为「已经扫干净了」
        scanPartial: r.partial,
        scanPagedOut: r.pagedOut,
        scanDepthCapped: r.depthCapped,
        scanFailedDirCount: r.failedDirs,
        scanFailedDirs: (r.failedDirPaths || []).slice(0, 20),
        scanIncompleteDirCount: (r.incompleteDirPaths || []).length,
        scanIncompleteDirs: (r.incompleteDirPaths || []).slice(0, 20),
        scanBadEntries: r.badEntries,
        scanDepthLimit: r.depthLimit,
        clusterCount: clusters.length,
        duplicateFiles: clusters.reduce((s, c) => s + c.files.length - 1, 0),
        wastedBytes: r.wastedBytes,
        clusters: clusters.slice(0, top).map((c) => ({
          size: c.size,
          md5: c.md5,
          wasted: c.wasted,
          keep: c.keep,
          removable: c.removable,
        })),
      };
    }
    case "bdp_move": {
      assertArg(args.src, "src");
      assertArg(args.dst, "dst");
      // **先校验参数，再要确认** —— 参数错误优先报给调用方，
      // 否则「src 传了数字」这种问题会被「没确认」盖住，调用方拿到的是误导性结论。
      const moveSrc = assertPanPathArg(args.src, "src");
      const moveDst = assertPanPathArg(args.dst, "dst");
      // 移动是**破坏性**操作：源路径会消失（不等同于拷贝）。
      // 与 bdp_remove 同口径：必须是**布尔 true**（字符串 "true" 也拒绝 ——
      // 布尔与字符串混用会让这道闸门形同虚设）。
      if (args.confirm !== true) {
        throw argumentError(
          "移动需要显式确认：请传 confirm=true（布尔值，不是字符串）。移动会让源路径消失。"
        );
      }
      return await pcsExtra.mv(moveSrc, moveDst);
    }
    case "bdp_copy": {
      assertArg(args.src, "src");
      assertArg(args.dst, "dst");
      return await pcsExtra.cp(assertPanPathArg(args.src, "src"), assertPanPathArg(args.dst, "dst"));
    }
    case "bdp_remove": {
      const rmPath = assertPanPathArg(args.path, "path");
      // 护栏(3)：拒绝删网盘根目录 —— CLI 的 bdp rm 早有此闸门，MCP 侧此前没有，
      // 于是 {path:"/", confirm:true} 就能把整个网盘的文件视图清掉。
      guard.assertNotRootRemotePath(rmPath);
      if (args.confirm !== true) {
        // 必须是**布尔 true** —— 字符串 "true" 也拒绝：
        // 布尔与字符串混用会让这道闸门形同虚设（而且是参数错误，不是服务端错误）。
        throw argumentError(
          "删除需要显式确认：请传 confirm=true（布尔值，不是字符串）。删除走百度回收站，可恢复。"
        );
      }
      const results = await pan.remove([rmPath]);
      const r = results[0];
      if (!r || !r.ok) {
        throw new Error("删除失败: " + ((r && r.error) || "未知错误"));
      }
      return {
        removed: rmPath,
        recoverable: true,
        note: "已移入百度回收站，可用 bdp recycle list 查看 / bdp recycle restore 恢复",
      };
    }
    case "bdp_rename": {
      if (!Array.isArray(args.files) || !args.files.length) {
        throw argumentError("files 不能为空");
      }
      // 上限：10000 条 dry-run 的返回体就是 678KB，100000 条是 7MB ——
      // 一次工具调用就能把 Agent 上下文塞满（其它工具都有 limit，唯独这里没有）。
      const MAX_RENAME_ITEMS = 500;
      if (args.files.length > MAX_RENAME_ITEMS) {
        throw argumentError(
          "files 最多 " + MAX_RENAME_ITEMS + " 条（收到 " + args.files.length + "），请分批调用"
        );
      }
      // 逐项校验：{to: 123} 曾被 String() 成 "/123"、{to: {}} 成 "/[object Object]"、
      // {from: 123} 成 "/123" —— dryRun:false 时那是**真的改名**，
      // 与 v1.11.2 修的 bdp_mkdir {path:123} 属于同一类（非字符串被静默强转成真实操作）。
      const renameList = args.files.map((f, i) => {
        if (!f || typeof f !== "object" || Array.isArray(f)) {
          throw argumentError("files[" + i + "] 必须是 {from, to} 对象");
        }
        return {
          from: assertPanPathArg(f.from, "files[" + i + "].from"),
          // to 是**文件名**：类型/长度在边界挡，语义（分隔符 / . / .. / 控制字符）
          // 交给 renameFiles 逐条拒绝（批量接口不该因为一条坏名字就整批中止）
          to: assertStringArg(f.to, "files[" + i + "].to", {
            maxLength: 512,
            allowControl: true,
          }),
        };
      });
      return await require("./rename").renameFiles(renameList, { dryRun: args.dryRun !== false });
    }
    case "bdp_organize": {
      const organize = require("./organize");
      const dedup = require("./dedup");
      const root = args.path === undefined ? "/" : assertPanPathArg(args.path, "path");
      // target 同样是网盘路径：此前不校验类型，{target: 123} 会把数字当成目标根目录；
      // 也不校验 .. —— {target:"../../x"} 的计划项 to 就是 "../../x/文档/x.pdf"，
      // 而 organize --apply 会用这个 target 直接 mkdir + mv。
      let targetRoot = "/归档";
      if (args.target !== undefined && args.target !== null) {
        assertPanPathArg(args.target, "target"); // 类型/长度/控制字符
        const norm = require("./rename").normalizeDirArg(args.target, "target");
        if (!norm.ok) throw argumentError(norm.error);
        targetRoot = norm.value;
      }
      const rules = {
        byType: !!args.byType,
        byYear: !!args.byYear,
        bySource: !!args.bySource,
        sourceRoot: root,
        targetRoot,
        layout: args.layout || "type-year",
      };
      if (!rules.byType && !rules.byYear && !rules.bySource) {
        throw argumentError("必须至少指定一个归类维度：byType / byYear / bySource");
      }
      if (rules.layout && !organize.LAYOUTS.includes(rules.layout)) {
        throw argumentError(
          "layout 取值非法: " + rules.layout + "（可选：" + organize.LAYOUTS.join(" | ") + "）"
        );
      }
      // 深度必须与 CLI 一致（此前硬编码 6，CLI 是 12 —— 同一目录两个通道文件数差 41%）
      const depth = Math.min(Math.max(1, args.depth > 0 ? args.depth : 12), 32);
      // 与闸门计费口径一致（见 bdp_dedup 注释）
      const concurrency = toolSlotCost("bdp_organize", args);
      const scan = await dedup.scanFiles(root, { maxDepth: depth, concurrency });
      const result = organize.buildPlan(scan.files, rules);
      const limit = args.limit > 0 ? args.limit : 50;
      return {
        root,
        rules: { byType: rules.byType, byYear: rules.byYear, bySource: rules.bySource, targetRoot: rules.targetRoot, layout: rules.layout },
        scannedFiles: scan.files.length,
        // 扫描完整性：否则「计划只覆盖了一部分」这件事对调用方是不可见的
        scanPartial: scan.partial,
        scanPagedOut: scan.pagedOut,
        scanDepthCapped: scan.depthCapped,
        scanFailedDirCount: scan.failed,
        scanFailedDirs: (scan.failedDirs || []).slice(0, 20),
        scanIncompleteDirCount: (scan.incompleteDirs || []).length,
        scanIncompleteDirs: (scan.incompleteDirs || []).slice(0, 20),
        scanDepthLimit: scan.depthLimit,
        summary: result.summary,
        plan: result.plan.slice(0, limit),
        planTruncated: result.plan.length > limit,
        note: scan.partial
          ? "这是计划，尚未移动任何文件。执行需用户确认后运行 bdp organize --apply --yes。注意：扫描不完整（计划只覆盖已扫到的文件）"
          : "这是计划，尚未移动任何文件。执行需用户确认后运行 bdp organize --apply --yes",
      };
    }
    case "bdp_ask": {
      const query = assertStringArg(args.query, "query", { maxLength: 512 });
      if (args.db !== undefined && args.db !== null) assertStringArg(args.db, "db", { maxLength: 4096 });
      const dirPrefix = args.path === undefined ? undefined : assertPanPathArg(args.path, "path");
      const store = require("./index-store");
      const h = store.openIndex(args.db);
      try {
        // 索引健康状态与查询结果**分开**建模（与 CLI 的 bdp ask 同一口径）：
        //   missing / empty → 没得查（输入降级），不是「查了没有」
        //   stale          → 查得了，但来源已降级 —— 结果照给，必须标出来
        const health = store.indexHealth(h);
        if (health.state === "missing" || health.state === "empty") {
          const msg = health.state === "missing"
            ? "索引尚未建立，请先运行 bdp index build"
            : "索引已建立但没有可检索的内容（网盘为空或全部被过滤），请先运行 bdp index build";
          const err = new Error(msg);
          // 程序化可读的状态：Agent 能区分「没得查」与「查了没有」。
          err.indexState = health.state;
          err.indexFiles = health.files;
          throw err;
        }
        const hits = store.search(h, query, {
          limit: args.limit > 0 ? args.limit : 20,
          dirPrefix,
        });
        const result = {
          query,
          indexFiles: health.files,
          indexState: health.state,
          indexAgeHours: health.ageHours,
          total: hits.length,
          hits,
        };
        // 降级说明（stale / partial）：结论仍然成立，但必须说明来源已降级 ——
        // 不能把旧索引的结果说成「当前网盘的完整答案」，也不能把**残缺**索引
        // 说成完整的。**与 CLI 侧同一份文案**（store.healthNote）。
        const note = store.healthNote(health);
        if (note) result.note = note;
        return result;
      } finally {
        h.close();
      }
    }
    case "bdp_peek": {
      const peekPath = assertPanPathArg(args.path, "path");
      return await pan.peek(peekPath);
    }
    case "bdp_quota": {
      return await pcsExtra.quota();
    }
    case "bdp_error": {
      const errorCodes = require("./error-codes");
      const { parseBool } = require("./flags");
      // 布尔参数**严格**解析：无法识别的值报错，而不是静默降级
      // （此前 {"list":"1"} 会被当成「不列清单」、{"verbose":"1"} 会静默失效 —— Agent 以为参数生效了）
      const wantList = parseBool(args.list, "list");
      const verbose = parseBool(args.verbose, "verbose");
      if (wantList) {
        const list = errorCodes.listErrors({ verbose });
        return { count: list.length, errors: list };
      }
      const raw = args.code === undefined || args.code === null ? "-3" : args.code;
      return errorCodes.describeError(raw, { verbose });
    }
    case "bdp_get": {
      const getPath = assertPanPathArg(args.path, "path");
      // outDir 是**本地**路径：此前完全没校验（类型、敏感路径都没有），
      // {outDir:"~/.bdp"} 就能让下载覆盖凭证目录 —— 与 CLI 的护栏(2) 同一口径。
      const getOutDir =
        args.outDir === undefined || args.outDir === null
          ? undefined
          : assertStringArg(args.outDir, "outDir", { maxLength: 4096 });
      if (getOutDir) guard.assertSafeLocalWrite(getOutDir);
      return await pan.download(getPath, getOutDir, {});
    }
    case "bdp_put": {
      // local 是**本地**路径 —— 不能套网盘路径的规则，只做字符串/长度校验
      const putLocal = assertStringArg(args.local, "local", { maxLength: 4096 });
      const putRemote = assertPanPathArg(args.remote, "remote");
      // 护栏(1)：拒绝把凭证/身份类本地文件传上网盘（CLI 的 bdp put 早有此闸门）。
      guard.assertSafeLocalUpload(putLocal);
      const raw = await pan.upload(putLocal, putRemote);
      return { local: putLocal, remote: putRemote, ok: true, raw };
    }
    case "bdp_mkdir": {
      // ⚠️ 必须校验**类型**：此前 {path: 123} 会把数字拼进引擎参数，
      // 于是在网盘根目录**真的建出一个名为 "123" 的目录**（审核实测）。
      const mkPath = assertPanPathArg(args.path, "path");
      return await pan.mkdir(mkPath);
    }
    case "bdp_groups": {
      return await group.listGroups();
    }
    case "bdp_gsearch": {
      // 此前缺参会先走到网络层，报「无法获取 bdstoken: Web 会话未认证」(-32000) ——
      // 那是**参数错误**被误报成服务端错误，而且白打了一次网络请求。
      const gid = assertGroupTokenArg(args.gid, "gid");
      const keyword = assertStringArg(args.keyword, "keyword", { maxLength: 512 });
      const limit = assertIntArg(args.limit, "limit", { fallback: 50, min: 1, max: 200 });
      return await group.searchFiles(gid, keyword, { limit });
    }
    case "bdp_gshares": {
      const gid = assertGroupTokenArg(args.gid, "gid");
      return await group.listShares(gid, { cache: args.noCache !== true });
    }
    case "bdp_gls": {
      const gid = assertGroupTokenArg(args.gid, "gid");
      const fsId = assertStringArg(args.fsId, "fsId", { maxLength: 64 });
      const page = assertIntArg(args.page, "page", { fallback: 1, min: 1, max: 100000 });
      const pageSize = assertIntArg(args.pageSize, "pageSize", { fallback: 50, min: 1, max: 100 });
      return await group.listFiles(gid, fsId, { page, pageSize, cache: args.noCache !== true });
    }
    case "bdp_gtree": {
      const gid = assertGroupTokenArg(args.gid, "gid");
      const depth = assertIntArg(args.depth, "depth", { fallback: 2, min: 1, max: 5 });
      return await group.treeFiles(gid, { depth, cache: args.noCache !== true });
    }
    case "bdp_gdownload": {
      const gid = assertGroupTokenArg(args.gid, "gid");
      const fsId = assertStringArg(args.fsId, "fsId", { maxLength: 64 });
      if (args.confirm !== true) {
        throw argumentError("下载群文件到本地需要显式确认：请传 confirm=true（布尔值，不是字符串）");
      }
      if (args.outDir !== undefined && args.outDir !== null) {
        assertStringArg(args.outDir, "outDir", { maxLength: 4096 });
      }
      const saved = await group.downloadFile(gid, fsId, { outDir: args.outDir });
      // 不回传本地绝对路径和带签名的 dlink：两者都会进 Agent 上下文。
      return { ok: true, name: saved.name, size: saved.size, gid, fsId };
    }
    default:
      throw new Error("未知工具: " + name);
  }
}

/** 拒绝含控制字符/NUL 的路径 —— 否则引擎收到的路径与回报给 Agent 的不一致 */
function assertSafePanPath(p, label) {
  const s = String(p === undefined || p === null ? "" : p);
  if (/[\u0000-\u001F\u007F]/.test(s)) {
    throw new Error((label || "路径") + "含控制字符，已拒绝");
  }
  return s;
}

/**
 * 构造**结构化**的工具错误。
 * Agent 要能程序化判断「能不能重试」「下一步做什么」，而不是拿到一句中文散文。
 * error.code 永远是数值：有 errno 用 errno，没有则用 -32000（JSON-RPC 服务端错误保留段）。
 */
// 工具参数错误（Agent 用错了参数）——不是百度侧的错，也不该让 Agent 去提 Issue
const TOOL_ARGUMENT_ERROR = -32001;
// 安全护栏拒绝（lib/guard.js）：策略拒绝 ≠ 百度侧未知错误，单独一个稳定码让 Agent 能程序化区分。
const GUARD_DENIED_ERROR = -32002;

/**
 * 校验必填参数。缺参数时抛**参数错误**，绝不能把 undefined 递给引擎
 * （否则 bdp_mkdir {} 会在网盘根目录真的建出一个名为 "undefined" 的目录）。
 */
function assertArg(value, name) {
  if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) {
    throw argumentError("参数 " + name + " 不能为空");
  }
  return value;
}

/** 构造「参数错误」：统一打上 toolArgumentError → MCP 侧映射成 -32001（不是 -32000） */
function argumentError(msg) {
  const e = new Error(msg);
  e.toolArgumentError = true;
  return e;
}

/**
 * 校验字符串型参数（路径 / gid / keyword 等）。
 *
 * 为什么必须校验**类型**：`bdp_mkdir {path: 123}` 会把数字 123 拼成引擎参数，
 * 于是**真的在网盘根目录建出一个名为 "123" 的目录**（四路审核实测）。
 * 数字 / 对象 / 数组一律拒绝，而不是 String() 之后照用。
 */
function assertStringArg(value, name, opts = {}) {
  assertArg(value, name);
  if (typeof value !== "string") {
    const got = Array.isArray(value) ? "array" : typeof value;
    throw argumentError("参数 " + name + " 必须是字符串，收到 " + got);
  }
  // allowControl：该参数后面还有**逐条**语义校验（例如 bdp_rename 的目标文件名）——
  // 批量接口应当「这一条失败」，而不是整批中止，所以把控制字符留给下游逐条拒绝。
  if (!opts.allowControl && /[\u0000-\u001F\u007F]/.test(value)) {
    throw argumentError("参数 " + name + " 含控制字符，已拒绝");
  }
  const max = opts.maxLength || 4096;
  if (value.length > max) {
    throw argumentError("参数 " + name + " 过长（" + value.length + " 字符，上限 " + max + "）");
  }
  return value;
}

/**
 * 群组 ID 类参数（gid / from_uk / msg_id）的校验：**字符串 + 长度 + 字符集**。
 *
 * 字符集规则与 lib/group.js 完全一致（group.assertSafeToken）—— 两侧口径不许分叉：
 * gid 会进 URL 查询串，含 "/ ? &" 的值能把请求拆成别的查询参数，含换行的值还能截断请求。
 * 参数错误统一走 argumentError → MCP 侧映射成 -32001（不是 -32000 服务端错误）。
 */
function assertGroupTokenArg(value, name, opts = {}) {
  const maxLength = opts.maxLength || 64;
  const s = assertStringArg(value, name, { maxLength });
  const group = require("./group");
  try {
    group.assertSafeToken(s, name, { maxLength });
  } catch (e) {
    throw argumentError(e.message);
  }
  return s;
}

/** 校验网盘路径参数：字符串 + 长度上限 + 无控制字符 */
function assertPanPathArg(value, name) {
  return assertSafePanPath(assertStringArg(value, name, { maxLength: 4096 }), name);
}

/** 校验可选的整数参数（缺省返回 fallback） */
function assertIntArg(value, name, opts = {}) {
  if (value === undefined || value === null) return opts.fallback;
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw argumentError(
      "参数 " + name + " 必须是整数，收到 " + typeof value + " " + String(value).slice(0, 40)
    );
  }
  const min = opts.min !== undefined ? opts.min : 0;
  const max = opts.max !== undefined ? opts.max : Number.MAX_SAFE_INTEGER;
  if (value < min || value > max) {
    throw argumentError("参数 " + name + " 超出范围（" + min + "–" + max + "），收到 " + value);
  }
  return value;
}

function buildToolError(e) {
  const errorCodes = require("./error-codes");
  const errno = e && typeof e.errno === "number" && Number.isFinite(e.errno) ? e.errno : null;
  const known = errno !== null ? errorCodes.lookup(errno) : null;
  // 消息恒为字符串；并剔除控制字符、中和边界标记、脱敏本地路径（成功路径做了净化，错误路径也必须做）。
  //
  // 统一走 lib/sanitize.js 的 sanitizeErrorMessage —— CLI 侧用**同一个实现**，
  // 否则同一错误在两侧会产出不同文本（审核实测：CLI 侧曾保留控制字符与伪闭合标记）。
  let message = e && e.message ? String(e.message) : String(e === undefined ? "" : e);
  message = sanitizeErrorMessage(message);
  // 纵深防御：错误消息会原样进 Agent 上下文 —— 任何来源都不该无界（引擎原文可能很长）。
  // 上限与 CLI 侧共用同一个常量，两侧文案才逐字一致。
  message = capErrorMessage(message);
  if (e && e.toolArgumentError) {
    return {
      error: {
        code: TOOL_ARGUMENT_ERROR,
        name: "TOOL_ARGUMENT_ERROR",
        message,
        severity: "user-error",
        retryable: false,
        action: "修正参数后重试（参数说明见该工具的 inputSchema）",
      },
    };
  }
  // 安全护栏拒绝（删网盘根 / 上传或覆盖凭证类本地文件 / 危险正则）：
  // 这是**策略拒绝**，发生在进入引擎与网络之前 —— 不是百度侧的错误，也不是服务端故障。
  // 此前落到 -32000 / TOOL_ERROR / severity:unknown：reason 丢失，action 还引导去提 Issue（审计 P2-1）。
  if (e && typeof e.reason === "string" && guard.GUARD_REASONS.includes(e.reason)) {
    const info = errorCodes.lookup(GUARD_DENIED_ERROR);
    return {
      error: {
        code: GUARD_DENIED_ERROR,
        name: info ? info.name : "BDP_GUARD_DENIED",
        message,
        severity: "user-error",
        retryable: false,
        reason: e.reason,
        action:
          (info && info.action) ||
          "这是 bdp 的安全护栏拒绝：按 message 调整请求（换具体路径 / 不要上传或覆盖凭证文件）；不要原样重试。",
      },
    };
  }
  // 未登记 errno 时，错误对象自己可以声明「可重试」与「下一步建议」——
  // 引擎超时（v1.10.1 / T-02）就属于这一类：它是环境问题，不是永久失败，
  // Agent 退避后重试是有意义的（否则一次网络抖动会被当成不可恢复的结论）。
  const selfRetryable = !!(e && e.retryable === true);
  const selfAction = e && typeof e.action === "string" && e.action ? e.action : null;
  return {
    error: {
      code: errno !== null ? errno : -32000,
      name: known ? known.name : "TOOL_ERROR",
      message,
      severity: known ? known.severity : selfRetryable ? "retryable" : "unknown",
      retryable: known ? known.severity === "retryable" : selfRetryable,
      action:
        selfAction ||
        (known
          ? known.action
          : "查看 bdp error <code> 了解已知错误码；如确认是百度侧的新错误码，请提交 Issue：" +
            "https://github.com/NkAntony777/baiduwangpan-cli/issues"),
    },
  };
}

/** 当前激活的账号 profile（信封要回答「哪个账号」，不能恒为 null） */
function currentProfileName() {
  try {
    return require("./config").getProfile() || null;
  } catch {
    return null;
  }
}

// JSON-RPC 响应
function reply(output, id, result) {
  output.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}
function replyError(output, id, code, message) {
  output.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n");
}

// MCP 的并发闸门：把突发并发压到可配置上限，
// 避免把百度 API 打爆触发风控（errno=-3「请求过于频繁」）。
// 归一化：非法值 → 默认 4；"0" → 1（此前 parseInt("0")=0 被 || 4 吃掉，
// 设 0 的用户拿到的是 4 而不是直觉上的「最小 1」）。
const MAX_CONCURRENT_TOOLS = Math.max(1, (() => {
  const n = parseInt(process.env.BDP_MCP_MAX_CONCURRENCY, 10);
  return Number.isFinite(n) ? n : 4;
})());

/**
 * 通用槽位闸门（按权重计费）。
 *
 * 为什么需要「权重」：闸门原先只按**工具调用数**计费，但一个工具调用内部
 * 可能再扇出 N 个并发 worker —— 4 个并发 bdp_dedup × 内部 8 worker = 最多 32
 * 个并发请求同时打向百度 API，闸门形同虚设（而这正是它要防的事）。
 * 现在扇出型工具按扇出系数占槽位，总并发被真正压在 MAX_CONCURRENT_TOOLS 以内。
 */
function createGate(limit) {
  const max = Math.max(1, Math.floor(Number(limit) || 1));
  let inflight = 0;
  const waiters = [];
  // 唤醒「装得下」的等待者。不用纯 FIFO：一个 cost=max 的请求若排在队首，
  // 后面 cost=1 的小请求会被它堵住（队首大请求永远等不到足够空位）。
  const pump = () => {
    for (let i = 0; i < waiters.length; ) {
      if (inflight + waiters[i].cost <= max) {
        const w = waiters.splice(i, 1)[0];
        inflight += w.cost;
        w.resolve();
      } else {
        i++;
      }
    }
  };
  return {
    limit: max,
    get inflight() { return inflight; },
    /** 申请 cost 个槽位；返回**实际占用**的槽位数（大于上限时会被夹到上限） */
    async acquire(cost = 1) {
      const c = Math.max(1, Math.min(Math.floor(Number(cost) || 1), max));
      if (inflight + c <= max) { inflight += c; return c; }
      await new Promise((resolve) => waiters.push({ cost: c, resolve }));
      return c;
    },
    /**
     * 非阻塞占位：成功返回 true（已计费），失败返回 false（不排队）。
     * HTTP 读取请求体用它 —— 排队等槽位只会把「N×8MB 并发缓冲」换成
     * 「N 个半开连接排队」，不如直接 503 让客户端重试。
     */
    tryAcquire(cost = 1) {
      const c = Math.max(1, Math.min(Math.floor(Number(cost) || 1), max));
      if (inflight + c > max) return false;
      inflight += c;
      return true;
    },
    release(cost = 1) {
      inflight = Math.max(0, inflight - Math.max(0, Math.floor(Number(cost) || 0)));
      pump();
    },
  };
}

const toolGate = createGate(MAX_CONCURRENT_TOOLS);

// 各工具默认的「扇出系数」= 一次调用内部会并发多少个 worker/请求。
// 只有走 web API 的扇出型工具需要折算；其余按 1 计。
const DEDUP_DEFAULT_CONCURRENCY = 4;
const DEDUP_MAX_CONCURRENCY = 16;
const FANOUT_TOOLS = new Set(["bdp_dedup", "bdp_organize"]);

/** 本次工具调用应占用的槽位数（与内部实际并发保持一致） */
function toolSlotCost(name, args) {
  if (!FANOUT_TOOLS.has(name)) return 1;
  const raw = Number(args && args.concurrency);
  if (Number.isFinite(raw) && raw > 0) {
    return Math.min(Math.max(1, Math.round(raw)), DEDUP_MAX_CONCURRENCY);
  }
  return DEDUP_DEFAULT_CONCURRENCY;
}

async function acquireToolSlot(cost = 1) {
  return await toolGate.acquire(cost);
}
function releaseToolSlot(cost = 1) {
  toolGate.release(cost);
}

// opts.compact：HTTP 传输用紧凑 JSON（载荷实测小 36%）；stdio 保持 pretty 便于人读
async function handleMessage(msg, output, opts = {}) {
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  switch (method) {
    case "initialize":
      reply(output, id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      });
      return;
    case "notifications/initialized":
    case "initialized":
      return; // 通知，无需响应
    case "ping":
      if (!isNotification) reply(output, id, {});
      return;
    case "tools/list":
      reply(output, id, { tools: toolDefs() });
      return;
    case "tools/call": {
      const name = params && params.name;
      const args = (params && params.arguments) || {};
      const startedAt = Date.now();
      // 并发闸门 —— **stdio 与 HTTP 走同一段逻辑**（v1.10.1 / T-04）。
      //
      // 为什么要放在这里而不是各自的传输层：stdio 路径此前完全没有闸门，
      // 实测 12 个并发 bdp_ls → 12 个同时存活的 BaiduPCS-Go.exe
      // （HTTP 侧被正确压到 4）。stdio 是 MCP 默认传输，也是 Agent 最常用的接法。
      //
      // 口径：按**扇出系数**计费 —— 普通工具 1 个槽位（≈1 个引擎进程），
      // 扇出型工具（dedup/organize）按内部并发 worker 数占槽位。
      // 否则「4 个并发 bdp_dedup × 内部 8 worker = 32」会绕开闸门。
      const slotCost = toolSlotCost(name, args);
      await acquireToolSlot(slotCost);
      try {
        try {
          const result = await callTool(name, args);
          const payload = withMeta(result, {
            command: name,
            startedAt,
            profile: currentProfileName(),
          });
          // JSON-RPC：通知（无 id）**不得**回包
          if (!isNotification) {
            reply(output, id, {
              content: [{ type: "text", text: opts.compact ? JSON.stringify(payload) : JSON.stringify(payload, null, 2) }],
              isError: false,
            });
          }
        } catch (e) {
          // 工具执行失败 → isError:true（而不是 JSON-RPC error），客户端仍能读到内容
          // 错误体是**结构化**的：{ error: { code, name, message, severity, retryable, action } }
          const errPayload = withMeta(buildToolError(e), {
            command: name,
            startedAt,
            profile: currentProfileName(),
          });
          // JSON-RPC：通知（无 id）**不得**回包
          if (!isNotification) {
            reply(output, id, {
              content: [{ type: "text", text: opts.compact ? JSON.stringify(errPayload) : JSON.stringify(errPayload, null, 2) }],
              isError: true,
            });
          }
        }
      } finally {
        // 所有出口都要释放 —— 成功 / 抛错 / 超时（引擎超时由 T-02 保证会 settle）
        releaseToolSlot(slotCost);
      }
      return;
    }
    default:
      if (!isNotification) {
        replyError(output, id, -32601, "Method not found: " + method);
      }
  }
}

/**
 * 启动 MCP 服务器（stdio）。
 * @param {{input?: NodeJS.ReadableStream, output?: NodeJS.WritableStream}} opts
 */
function startServer(opts = {}) {
  const input = opts.input || process.stdin;
  const output = opts.output || process.stdout;
  let buffer = "";

  input.setEncoding("utf-8");
  input.on("data", (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue; // 忽略非法行
      }
      Promise.resolve(handleMessage(msg, output)).catch((e) => {
        if (msg && msg.id !== undefined && msg.id !== null) {
          replyError(output, msg.id, -32603, e.message);
        }
      });
    }
  });
  input.on("end", () => {
    try { input.pause(); } catch {}
  });
  return { input, output };
}

/**
 * MCP over HTTP（POST /mcp）。
 *
 * 为什么需要：stdio 传输只能由本机子进程接入；
 * 独立运行的 agent（IDE 插件、远程 agent、脚本）需要网络端点。
 *
 * 安全设计（重要）：
 *   1. **只绑定 127.0.0.1** —— 默认不对外网暴露。
 *      想对外暴露必须显式 --host 0.0.0.0，且强烈建议配合反向代理。
 *   2. **令牌认证** —— 启动时生成随机令牌，客户端必须带
 *      `Authorization: Bearer <token>`。
 *      ⚠️ v1.15.0 起**不再支持 `?token=`**：URL 里的令牌会进反向代理 access log、
 *      浏览器历史、Referer 头与终端 history。Bearer 头天然触发 CORS 预检，
 *      等于自带一道 Origin 校验。
 *   3. **Origin 白名单** —— 带 Origin 头的请求必须命中白名单（默认空 = 拒绝一切跨源）。
 *   4. **Content-Type 强制 application/json** —— 挡掉「简单请求」
 *      （text/plain 不触发 CORS 预检）这种跨源调用面。
 *   5. **路由精确匹配** `/mcp` —— 不再 startsWith 放行 /mcpANYTHING。
 *   6. 令牌只打印一次，不落盘（除非用户显式指定 --token-file）。
 *   7. 不启用 CORS（默认同源），避免被恶意网页跨源调用。
 *
 * 端点：
 *   POST /mcp    JSON-RPC 2.0 请求体（标准 MCP HTTP 传输）
 *   GET  /health  健康检查（无需令牌）
 */
const http = require("http");
const crypto = require("crypto");

/** 跨源白名单：环境变量 BDP_MCP_ALLOWED_ORIGINS（逗号分隔）。默认空 = 不允许任何跨源 */
function allowedOrigins(env = process.env) {
  const raw = (env && env.BDP_MCP_ALLOWED_ORIGINS) || "";
  return String(raw)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Origin 校验。
 *  - 没有 Origin 头 → 非浏览器客户端（curl / SDK / 脚本），放行
 *  - 有 Origin 头 → 必须在白名单里（默认白名单为空 → 一切跨源都拒）
 */
function originAllowed(origin, allowList) {
  if (!origin) return true;
  if (!allowList || !allowList.length) return false;
  return allowList.some((o) => o === "*" || o === origin);
}

/**
 * Content-Type 校验：必须是 application/json（允许带 charset 等参数）。
 * 简单请求（text/plain / form-urlencoded）不触发 CORS 预检，是跨源调用的经典入口，
 * 所以这里直接拒。
 */
function isJsonContentType(value) {
  if (!value) return false;
  const mime = String(value).split(";")[0].trim().toLowerCase();
  return mime === "application/json";
}

/** Bearer 认证头：scheme 大小写不敏感（RFC 7235 §2.1） */
function extractBearer(authHeader) {
  const m = /^bearer\s+(.+)$/i.exec(String(authHeader || ""));
  return m ? m[1].trim() : "";
}

/**
 * 启动 HTTP MCP 服务器。
 * @param {object} opts { port, host, token, tokenFile, allowedOrigins }
 * @returns {Promise<{ server: http.Server, port: number, token: string, close: Function }>}
 */
async function startHttpServer(opts = {}) {
  const host = opts.host || "127.0.0.1";
  const port = opts.port || 0;
  const token = opts.token || crypto.randomBytes(24).toString("hex");
  const originAllowList = Array.isArray(opts.allowedOrigins) ? opts.allowedOrigins : allowedOrigins();

  // 请求体缓冲上限与超时：防止「已鉴权客户端并发上传 N×8MB」把内存吃光
  const MAX_BODY = 8 * 1024 * 1024;
  // 已鉴权但仍在并发上传的请求数上限（读 body 之前就要占槽位）
  const MAX_CONCURRENT_BODIES = Math.max(1, parseInt(process.env.BDP_MCP_MAX_CONCURRENT_BODIES, 10) || MAX_CONCURRENT_TOOLS);
  // 服务端超时：header 与整体请求的上限（毫秒）
  const REQUEST_TIMEOUT_MS = Math.max(1000, parseInt(process.env.BDP_MCP_REQUEST_TIMEOUT_MS, 10) || 120000);

  const bodyGate = createGate(MAX_CONCURRENT_BODIES);

  const server = http.createServer((req, res) => {
    // 健康检查：无需令牌，便于探活
    if (req.method === "GET" && (req.url === "/health" || req.url === "/healthz")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      // 不回显版本号/工具数：免令牌端点应尽量少泄露指纹。
      // （版本号只在**已鉴权**通道下发 —— 令牌持有者本来就从 initialize 拿到了它。）
      res.end(JSON.stringify({
        ok: true,
        server: SERVER_NAME,
        transport: "http",
      }));
      return;
    }

    // 路由：**精确**匹配 /mcp（允许带查询串，但路径必须是 /mcp）。
    // 旧实现 startsWith("/mcp") → /mcpANYTHING、/mcp/../x 都会被当成合法端点。
    let pathname = "";
    try {
      pathname = new URL(req.url, "http://localhost").pathname;
    } catch {
      pathname = "";
    }
    if (req.method !== "POST" || pathname !== "/mcp") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not Found（可用端点：POST /mcp, GET /health）" }));
      return;
    }

    // Origin 白名单：带 Origin 头的跨源请求直接拒（默认白名单为空）
    const origin = req.headers.origin || "";
    if (!originAllowed(origin, originAllowList)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "跨源请求被拒绝（Origin 不在白名单内）" }));
      return;
    }

    // Content-Type 强制 application/json
    if (!isJsonContentType(req.headers["content-type"])) {
      res.writeHead(415, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Content-Type 必须是 application/json" }));
      return;
    }

    // 令牌校验：**只认 Authorization: Bearer**（不再支持 ?token=）
    const bearer = extractBearer(req.headers.authorization);
    if (!bearer || !timingSafeEqualStr(bearer, token)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "未授权：缺少或错误的令牌" }));
      return;
    }

    // 读 body 之前先占一个 body 槽位：否则「已鉴权客户端」可以并发上传
    // N×8MB，把内存吃光（工具闸门只在 tools/call 里，body 缓冲在闸门之外）。
    // 占不到直接 503（不排队）—— 排队只会把内存压力换成半开连接堆积。
    if (!bodyGate.tryAcquire(1)) {
      req.resume(); // 把已到达的数据丢掉（不缓冲），再回 503
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "并发上传过多，请稍后重试" }));
      return;
    }
    let bodySlotHeld = true;
    const releaseBodySlot = () => {
      if (!bodySlotHeld) return;
      bodySlotHeld = false;
      bodyGate.release(1);
    };

    let body = "";
    let bytes = 0;
    let tooLarge = false;
    req.setEncoding("utf-8");
    req.on("data", (chunk) => {
      if (tooLarge) return; // 超限后不再累积
      bytes += Buffer.byteLength(chunk, "utf-8");
      body += chunk;
      if (bytes > MAX_BODY) {
        tooLarge = true;
        body = "";
        // 继续把剩余数据读完并丢弃，等请求正常结束后再回 413 ——
        // 在客户端还在上传时直接断连，客户端只会看到 ECONNRESET 而不是 413。
        req.resume();
      }
    });
    req.on("end", async () => {
      releaseBodySlot();
      if (tooLarge) {
        res.writeHead(413, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "请求体过大（上限 8MB）" }));
        return;
      }
      let msg;
      try {
        msg = JSON.parse(body);
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        }));
        return;
      }
      // 复用 stdio 的协议处理：把响应收集到一个缓冲
      const out = [];
      const sink = {
        write: (chunk) => { out.push(chunk); return true; },
      };
      try {
        // 并发闸门在 handleMessage 内部（tools/call 分支）—— stdio 与 HTTP 共用同一段逻辑，
        // 这里不要再包一层，否则会重复占用槽位。
        await handleMessage(msg, sink, { compact: true });
      } catch (e) {
        if (msg && msg.id !== undefined && msg.id !== null) {
          replyError(sink, msg.id, -32603, e.message);
        }
      }
      const payload = out.join("");
      if (!payload) {
        // 通知（无 id）→ 204
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
      });
      res.end(payload);
    });
    req.on("error", () => {
      releaseBodySlot();
    });
    req.on("aborted", () => {
      releaseBodySlot();
    });
    // 'close' 是最后一道兜底（end / aborted 之外的异常路径）。
    // releaseBodySlot 幂等，重复调用安全。
    req.on("close", () => {
      releaseBodySlot();
    });
  });

  // 服务端超时：避免半开连接无限占住 body 槽位
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.headersTimeout = Math.min(REQUEST_TIMEOUT_MS, 30000);
  server.keepAliveTimeout = 5000;

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });

  const actual = server.address();
  return {
    server,
    port: actual ? actual.port : port,
    host,
    token,
    allowedOrigins: originAllowList,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** 常量时间字符串比较，避免令牌被时序攻击逐字节猜出 */
function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) {
    // 长度不同也要走一次比较，避免长度泄漏
    crypto.timingSafeEqual(ba, ba);
    return false;
  }
  return crypto.timingSafeEqual(ba, bb);
}

module.exports = {
  startServer, startHttpServer, callTool, toolDefs,
  PROTOCOL_VERSION, SERVER_NAME, SERVER_VERSION,
  // 供测试/诊断：闸门与 HTTP 安全策略
  createGate, toolSlotCost, MAX_CONCURRENT_TOOLS,
  allowedOrigins, originAllowed, isJsonContentType, extractBearer,
};
