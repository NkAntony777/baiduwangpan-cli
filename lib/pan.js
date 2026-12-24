const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const config = require("./config");
const http = require("./http");
const { sanitizeControl } = require("./sanitize");
const { parseLsTable, parseSearchTable } = require("./table");
const { detectFileType } = require("./file-type");
const { safeDownloadName } = require("./safe-name");
// 引擎超时策略与 lib/pcs-extra.js 共用同一份（单一事实来源）
const { engineTimeoutMs, SLOW_ENGINE_COMMANDS } = require("./engine-timeout");

// child_process 延迟加载：测试可整体替换 require.cache["child_process"] 注入 mock
function childProc() {
  return require("child_process");
}

// BaiduPCS-Go 操作类命令出错时**退出码仍为 0**，错误只体现在输出文本里
// （"遇到错误, 远端服务器返回错误, 代码: N"）。不解析输出就会把失败当成功
// —— 实测 bdp ls/get/put 失败时退出码为 0，Agent 会把失败误判为成功。
const ENGINE_ERROR_RE = /遇到错误,\s*远端服务器返回错误,\s*代码:\s*(-?\d+),\s*消息:\s*([^\r\n]*)/;

// 从引擎输出里识别失败信号 → { errno, message, raw }；无失败信号返回 null
function detectEngineError(output) {
  if (!output) return null;
  const text = String(output);
  const m = text.match(ENGINE_ERROR_RE);
  if (m) {
    return { errno: parseInt(m[1], 10), message: m[2].trim(), raw: text.trim() };
  }
  if (/未检测到上传的文件/.test(text)) {
    return { errno: null, message: "引擎未检测到可上传的文件", raw: text.trim() };
  }
  // 上传失败统计（上游 uploadFailureError）：失败表在 stdout、计数在 stderr。
  // 此前这条**没人认**，于是上传失败被当成成功。
  const uploadFail = text.match(/上传失败文件数[:：]\s*(\d+)/);
  if (uploadFail) {
    return {
      errno: null,
      message: "引擎报告 " + uploadFail[1] + " 个文件上传失败",
      raw: text.trim(),
    };
  }
  if (/遍历错误/.test(text)) {
    return { errno: null, message: "引擎遍历本地文件出错", raw: text.trim() };
  }
  if (/操作失败, 以下文件\/目录删除失败/.test(text)) {
    return { errno: null, message: "引擎报告删除失败", raw: text.trim() };
  }
  if (/创建分享失败/.test(text)) {
    return { errno: null, message: "引擎报告分享创建失败", raw: text.trim() };
  }
  return null;
}

// 引擎输出上限 —— stdout 与 stderr **同上限**。
// 同步版 spawnSync 的 maxBuffer 对 stdout/stderr 都生效；异步版必须保持同样的对称性，
// 否则 stderr 就是一个无界的内存增长点（实测 60MB stderr 全保留，RSS +121MB）。
const ENGINE_MAX_BUFFER = 20 * 1024 * 1024;

// ── 引擎调用超时（v1.10.1 / T-02）────────────────────────────────
//
// 为什么必须有：异步 spawn 没有 timeout 时，引擎挂死 → Promise 永不 settle
// → lib/mcp.js 的并发闸门槽位**永不释放** → 4 个挂死即整个 MCP 服务器**永久不可用**
// （实测：1 个挂死后 6 个后续请求全部 pending，再发请求直接 BLOCKED）。
//
// 同步版 spawnSync 挂死的是整个进程，不留「占着槽位」的僵尸状态 ——
// 所以这是 v1.10.0 把 spawnSync 换成 spawn 之后引入的回归。
//
// 默认值：读操作 120s、写操作 600s。读操作实测 0.4–0.6s，120s 留了 200 倍余量。
// 超时错误：severity=retryable —— 引擎挂死是**环境问题**，不是「永久失败」，
// Agent 退避后重试是有意义的（否则它会把一次网络抖动当成不可恢复的结论）。
function engineTimeoutError(timeoutMs, args) {
  const cmd = args && args[0] ? String(args[0]) : "";
  // 提示必须指向**当前生效的那个**变量 —— 写操作走的是 SLOW 档，
  // 让用户去调另一个变量对它是完全无效的。
  const envVar = SLOW_ENGINE_COMMANDS.has(cmd)
    ? "BDP_ENGINE_TIMEOUT_SLOW_MS"
    : "BDP_ENGINE_TIMEOUT_MS";
  // 小于 1s 时显示毫秒 —— 否则会出现「超时（0s）」这种自相矛盾的文案
  const shown = timeoutMs < 1000 ? `${timeoutMs}ms` : `${Math.round(timeoutMs / 1000)}s`;
  const e = new Error(
    `引擎调用超时（${shown}）：${cmd || "?"} 没有在时限内返回，已终止该进程。` +
      `请缩小操作范围后重试，或用环境变量 ${envVar} 调整时限。`
  );
  e.errno = null;
  e.timeout = true;
  e.retryable = true;
  e.action =
    "引擎超时属于可重试的暂时性失败：请缩小目录范围/分页读取后重试；若持续超时，请检查 BaiduPCS-Go 引擎与网络连通性。";
  return e;
}

// 输出超限错误（v1.10.1 / T-01）
//
// 为什么必须是**错误**而不是「空成功」：
//   超限时 stdout 被丢弃，若上层拿到空串 + isError:false，Agent 会得出
//   「这个目录是空的」这个**确定性错误结论** —— 而且无从察觉。
//   同步版 spawnSync 超 maxBuffer 会抛 ENOBUFS（会报错）；
//   异步版曾静默返回空 —— 两条路径必须一致。
function engineTruncationError(channel) {
  const what = channel === "stderr" ? "stderr" : "stdout";
  const e = new Error(
    `引擎 ${what} 输出超过 20MB 上限，已丢弃；请缩小目录范围（分页/限定子目录），或改用 --json-file 分页读取。`
  );
  e.errno = null;
  e.truncated = true;
  e.retryable = false;
  e.action = "缩小查询范围后重试（限定子目录或分页读取）；本次引擎输出已超过 20MB 被丢弃，结果不完整。";
  return e;
}

// 异步版引擎执行：**spawn 而不是 spawnSync** —— 不冻结事件循环。
//
// 为什么必须有：spawnSync 会把整个 Node 进程卡住。实测引擎一次 `ls /` 耗时 594ms，
// 期间 setInterval(5ms) **一次都没能触发** —— 事件循环被完整冻结。
// MCP 服务器是单进程跑所有工具调用的，一旦某次调用走了引擎路径，
// **所有并发请求全部排队**：实测 8 个并发 bdp_ls 耗时 4047ms，而串行 8 次是 3488ms
// —— 并发比串行还慢，加速比 1.0×（等于没有并发）。
//
// 改成 spawn 后引擎进程各自独立并行跑，stdout/stderr 逐字节不变，
// 因此 `bdp ls` 的人类可读输出（直接打印引擎原文）也完全不变。
function runPCSResultAsync(args, options = {}) {
  const cfg = config.get();
  const { spawn } = childProc();
  const timeoutMs = options.timeoutMs || engineTimeoutMs(args);
  return new Promise((resolve, reject) => {
    let child;
    let settled = false;
    let timer = null;
    // settle 只生效一次，并负责清定时器
    // （**必须清**，否则定时器挂着会拖住进程退出）
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      fn(value);
    };
    // 引擎配置目录按 profile 隔离（A2）。
    //
    // 引擎（BaiduPCS-Go）只认**它自己的活动账号** —— 登录态存在引擎的
    // pcs_config.json 里。多个账号共用一个目录时，后登录的会**覆盖**前一个，
    // 于是 `bdp --profile B rm` 实际删的是账号 A 的文件（写操作事故）。
    // 激活 profile 时注入该 profile 专属的 BAIDUPCS_GO_CONFIG_DIR；
    // 没有激活 profile 时**不注入**，沿用引擎自己的默认目录
    // （单账号用户的既有登录态不会因为升级而失效）。
    const env = Object.assign({}, process.env);
    if (cfg.engineConfigDir) {
      env.BAIDUPCS_GO_CONFIG_DIR = cfg.engineConfigDir;
      try { fs.mkdirSync(cfg.engineConfigDir, { recursive: true }); } catch {}
    }
    try {
      child = spawn(cfg.pcsPath, args, { windowsHide: true, env });
    } catch (e) {
      const nf = new Error(
        `未找到 BaiduPCS-Go 可执行文件: ${cfg.pcsPath}。请在 config 中设置 pcsPath，或设置环境变量 BAIDUPCS_CMD。`
      );
      // engineNotFound 标记：让调用方能可靠区分「引擎不可用」与其他错误
      // （lib/pcs-extra.js 用它保留自己的历史文案）。
      nf.engineNotFound = true;
      nf.errno = null;
      settle(reject, nf);
      return;
    }
    const outChunks = [];
    const errChunks = [];
    let outLen = 0;
    let errLen = 0;
    let truncatedStdout = false;
    let truncatedStderr = false;
    // stdout 与 stderr **同上限**（同步版 spawnSync 的 maxBuffer 对两者都生效）
    child.stdout.on("data", (d) => {
      if (truncatedStdout) return;
      outLen += d.length;
      if (outLen > ENGINE_MAX_BUFFER) {
        truncatedStdout = true;
        // 已收的部分也丢掉 —— 半个输出比没有更容易误导上层
        outChunks.length = 0;
        return;
      }
      outChunks.push(d);
    });
    child.stderr.on("data", (d) => {
      if (truncatedStderr) return;
      errLen += d.length;
      if (errLen > ENGINE_MAX_BUFFER) {
        truncatedStderr = true;
        errChunks.length = 0;
        return;
      }
      errChunks.push(d);
    });
    // 超时兜底：引擎挂死时 kill 子进程并 reject。
    // 不 kill 的话子进程会一直活着，且 Promise 永不 settle（闸门槽位也就永不释放）。
    timer = setTimeout(() => {
      try {
        if (typeof child.kill === "function") child.kill("SIGKILL");
      } catch {
        // kill 失败也必须继续 reject —— 绝不能把 Promise 留成 pending
      }
      settle(reject, engineTimeoutError(timeoutMs, args));
    }, timeoutMs);
    child.on("error", () => {
      const nf = new Error(
        `未找到 BaiduPCS-Go 可执行文件: ${cfg.pcsPath}。请在 config 中设置 pcsPath，或设置环境变量 BAIDUPCS_CMD。`
      );
      nf.engineNotFound = true;
      nf.errno = null;
      settle(reject, nf);
    });
    child.on("close", (code) => {
      // ⚠️ 截断必须在这里就**抛错**：直接返回结果对象的调用方
      // （mkdir / remove / pcs-extra 的 runPCS）不会去看 truncated 标志，
      // 于是 25MB 的引擎输出会被当成「无输出」，报出「无法解析输出」这种误导性结论。
      // 统一在**唯一**的出口抛错，两条路径的诊断才一致。
      if (truncatedStdout) {
        settle(reject, engineTruncationError("stdout"));
        return;
      }
      if (truncatedStderr) {
        settle(reject, engineTruncationError("stderr"));
        return;
      }
      settle(resolve, {
        output: Buffer.concat(outChunks).toString("utf-8"),
        status: code === null ? null : code,
        stderr: Buffer.concat(errChunks).toString("utf-8"),
        truncated: false,
        truncatedStdout: false,
        truncatedStderr: false,
      });
    });
  });
}

// 异步版 runPCS：失败判定语义与同步版**完全一致**（成功与否只看输出文本，不看退出码）
async function runPCSAsync(args, options = {}) {
  const r = await runPCSResultAsync(args, options);
  // 输出超限 → **明确错误**（v1.10.1 / T-01）
  //
  // 绝不能把「被丢弃的输出」当成「空结果」返回：上层会据此得出
  // 「这个目录是空的」这个**确定性错误结论**，而 isError 仍是 false —— 无从察觉。
  //
  // 这个 throw 发生在解析之前，所以不会被下面「解析不到条目」的分支吞掉。
  if (r.truncatedStdout) throw engineTruncationError("stdout");
  if (r.truncatedStderr) throw engineTruncationError("stderr");
  const output = r.output;
  if (options.check) {
    const err = detectEngineError(output);
    if (err) {
      const e = new Error(err.message);
      if (err.errno !== null) e.errno = err.errno;
      e.engineRaw = err.raw;
      throw e;
    }
  }
  if (options.checkExit && r.status !== null && r.status !== 0) {
    const e = new Error(
      `BaiduPCS-Go ${args[0] || ""} 退出码 ${r.status}: ` +
      (output.trim() || r.stderr.trim() || "(无输出)")
    );
    e.exitCode = r.status;
    e.engineRaw = output;
    throw e;
  }
  return output;
}

async function getDlink(remotePath) {
  const output = await runPCSAsync(["locate", remotePath]);
  const urls = output.match(/https?:\/\/[^\s]+/g);
  if (urls && urls.length > 0) {
    return urls[0].replace(/[,\s]+$/, "");
  }
  return null;
}

// 通过 web 前端同款 /api/list 获取文件元信息（size/md5/isdir/ctime 一次拿全）。
// 实测 (2026-08): /api/filemetas 与 xpan filemetas 均返回 errno=2 不可用，
// 而 /api/list（父目录列表 + bdstoken）可用，md5 与 dlink URL 前缀一致，比
// BaiduPCS-Go meta 文本输出（"md5 (可能不正确)"）更可靠。
// 失败（未登录/接口异常/文件不在前 2000 条）返回 null，由调用方回退文本解析。
// /api/list 分页大小。服务端实测按 num 返回（num=500 时该目录返回 20 条、page2 为空），
// 延迟随实际返回条数走。⚠️ page 与 num 耦合（偏移 =(page−1)×num）：
// 同一处分页的「请求 num」与「翻页结束判断」必须用同一个值，否则会静默跳条目。
const API_LIST_PAGE_SIZE = (http && http.API_LIST_PAGE_SIZE) || 500;

async function getFileMetaWeb(remotePath) {
  const bdstoken = await http.getBdstoken();
  const trimmed = remotePath.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  const parent = idx <= 0 ? "/" : trimmed.slice(0, idx);
  const base = idx === -1 ? trimmed : trimmed.slice(idx + 1);

  for (let page = 1; page <= 20; page++) {
    const url =
      `https://pan.baidu.com/api/list?order=name&desc=0&showempty=0&web=1` +
      `&page=${page}&num=${API_LIST_PAGE_SIZE}&dir=${encodeURIComponent(parent)}` +
      `&channel=chunlei&app_id=${http.APP_ID}&bdstoken=${encodeURIComponent(bdstoken)}`;
    const data = await http.webJson(url);
    if (!data || data.errno !== 0 || !Array.isArray(data.list)) return null;
    const item = data.list.find((f) => f.server_filename === base);
    if (item) {
      return {
        size: typeof item.size === "number" ? item.size : parseInt(item.size, 10) || null,
        md5: item.md5 || null,
        isDir: item.isdir === 1 || item.isdir === "1",
        serverCtime: item.server_ctime != null ? item.server_ctime : null,
        localCtime: item.local_ctime != null ? item.local_ctime : null,
      };
    }
    if (data.list.length < API_LIST_PAGE_SIZE) return null; // 翻页结束仍未找到
  }
  return null;
}

async function getFileMeta(remotePath) {
  const output = await runPCSAsync(["meta", remotePath]);
  let size = null;

  // BaiduPCS-Go v4.0.2 实测输出: "文件大小          7297727, 6.959655MB"
  // （首个数字为精确字节数；旧正则要求 "大小:" 冒号，实际是空格，永远匹配不到）
  let m = output.match(/文件大小\s*[:：]?\s*(\d[\d,]*)/);
  if (m) size = parseInt(m[1].replace(/,/g, ""), 10);
  if (!size) {
    m = output.match(/size[":\s]+(\d+)/i);
    if (m) size = parseInt(m[1], 10);
  }
  if (!size) {
    m = output.match(/(\d[\d,]*)\s*B\b/);
    if (m) size = parseInt(m[1].replace(/,/g, ""), 10);
  }

  // md5（BaiduPCS-Go meta 输出 "md5 (可能不正确)  xxxx"，仅作文本回退参考）
  let md5 = null;
  m = output.match(/md5[^0-9a-fA-F]*([0-9a-fA-F]{32})/);
  if (m) md5 = m[1].toLowerCase();

  // 只看 "类型" 行，避免文件名含"目录"字样时误判（旧正则 /目录/ 会误伤）
  const isDir = /类型\s*[:：]?\s*目录/.test(output) || /isdir.*1|is_dir.*true/i.test(output);

  return { size, isDir, md5, raw: output };
}

/**
 * 通过 Range 读取文件的 [start, end] 字节。
 *
 * ⚠️ 此前**无论什么传输模式**都走 `http.curlRange`（内部是 spawnSync）——
 * 于是默认的 native 传输下，cat/head/tail/grep 每次都会**同步 fork curl**，
 * 把整个事件循环冻住（四路审核实测：默认配置下 cat/head/grep 仍产生 spawnSync("curl")）。
 *
 * 现在按传输模式分流（与 lib/preview.js 的 readRange 同一套写法）：
 *   native → http.fetchRange（异步 fetch，真并发 + keep-alive）
 *   curl   → http.curlRange（异步 spawn，不再冻住事件循环）
 */
async function fetchRangeBuf(url, start, end) {
  const cfg = config.get();
  if (cfg.webTransport === "native") {
    return http.fetchRange(url, start, end, cfg.ua);
  }
  const buf = await http.curlRange(url, start, end, cfg.ua);
  return Buffer.isBuffer(buf) ? buf : Buffer.from(buf || "");
}

async function fetchRangeText(url, start, end) {
  const buf = await fetchRangeBuf(url, start, end);
  return decodeText(buf);
}

// ── 编码检测 ──────────────────────────────────────────────
//
// 背景：用户的网盘里有大量 GB2312/GBK 编码的中文古籍 TXT。
// 旧实现用 Buffer.toString("utf-8") 逐个编码尝试 —— 但 toString("utf-8")
// 遇到非法字节**永不抛错**（替换成 U+FFFD），所以 gbk/gb2312 分支永远走不到，
// 结果是 75% 字符变乱码，且 grep 在这类文件上静默返回空（比乱码更糟）。
//
// 修正方案：
//   1) UTF-8 用 TextDecoder(fatal:true) 严格检测 —— 非法字节序列会抛错，可靠。
//   2) GBK / Big5 **不能用 fatal**：Node 的 "gbk" 实际是 gb18030，其 4 字节
//      序列规则会把合法 GBK 中文误判为非法（实测"台湾土地制度考查报告书"整篇
//      在 fatal 模式下抛错）。改用"替换字符比例"择优：分别宽松解码，取 U+FFFD
//      最少的那个。
//   3) 都没有明显更优解时，回退宽松 UTF-8。
//
// Node 13+ 官方二进制自带 full-icu，gbk/big5 标签开箱可用，无需额外依赖。

let UTF8_STRICT = null;
try {
  UTF8_STRICT = new TextDecoder("utf-8", { fatal: true });
} catch {
  UTF8_STRICT = null;
}

const CANDIDATE_ENCODINGS = ["gbk", "big5"]
  .map((label) => {
    try {
      return { label, decoder: new TextDecoder(label) };
    } catch {
      return null;
    }
  })
  .filter(Boolean);

// U+FFFD（替换字符）占比 —— 用来评估某种编码解码结果的"无损程度"
function replacementRatio(text) {
  if (!text || !text.length) return 0;
  const bad = (text.match(/\uFFFD/g) || []).length;
  return bad / text.length;
}

// 解码为文本；返回 { text, encoding }
/**
 * 裁掉缓冲区末尾可能不完整的多字节字符。
 * Range 读取会在任意字节位置截断，GBK/Big5 的汉字占 2 字节、
 * UTF-8 的中文占 3 字节、emoji 占 4 字节 —— 截断点落在字符中间时，
 * 解码会产生一个 U+FFFD 替换字符，还可能把整个文件的编码判定带偏。
 * 策略：从末尾最多回退 3 字节，找到最后一个合法的字符边界。
 * @param {Buffer} buf
 * @returns {Buffer} 裁剪后的缓冲
 */
/**
 * 裁掉缓冲区末尾可能不完整的多字节字符。
 * Range 读取会在任意字节位置截断，GBK/Big5 的汉字占 2 字节、
 * UTF-8 的中文占 3 字节、emoji 占 4 字节 —— 截断点落在字符中间时，
 * 解码会产生 U+FFFD 替换字符，还可能把整个文件的编码判定带偏。
 *
 * 策略：看最后一个字节是否为 UTF-8 续字节(10xxxxxx)。
 *   - 是 → 该字符被截断，回退到它的起始字节之前
 *   - 否 → 末尾是完整的单字节字符，不动
 * GBK/Big5 的双字节字符：若末尾是 0x80-0xFE 的高位字节，
 * 它后面没有跟上来，同样视为被截断。
 * @param {Buffer} buf
 * @returns {Buffer} 裁剪后的缓冲
 */
/**
 * 裁掉缓冲区末尾可能不完整的多字节字符。
 * Range 读取会在任意字节位置截断，截断点落在字符中间时，
 * 解码会产生 U+FFFD 替换字符，还可能把整个文件的编码判定带偏。
 *
 * 关键：GBK/Big5 是**定长双字节**（每字节都可能是字的首/次字节），
 * 不能像 UTF-8 那样靠续字节判断边界。
 * 正确做法：先试严格 UTF-8；不是合法 UTF-8 时，
 * 若字节数为奇数 → 末尾必然是半个双字节字符，裁掉 1 字节。
 * @param {Buffer} buf
 * @returns {Buffer} 裁剪后的缓冲
 */
function trimTrailingPartialChar(buf) {
  if (!buf || buf.length < 2) return buf;

  // 1) 合法 UTF-8 → 不动（UTF-8 的字符边界由续字节规则自洽，无需裁剪）
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return buf;
  } catch {
    // 不是合法 UTF-8，继续
  }

  // 1.5) UTF-8 末尾被截断的多字节序列 → 按 UTF-8 规则裁掉不完整的尾巴。
  //      这一步**必须**在 GBK 分支之前：中文 UTF-8 文件按字节数截断时，末尾常落在
  //      3 字节字符中间，而此时总字节数**可能是偶数** —— 只按奇偶判断会直接掉进
  //      下面的 GBK 分支被误判成 GBK，结果是中文乱码、grep 中文静默返回空
  //      （正是 v1.7.0 声称已修复、v1.8.4 又复现的症状）。
  const trimmedUtf8 = trimIncompleteUtf8Tail(buf);
  if (trimmedUtf8) {
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(trimmedUtf8);
      return trimmedUtf8;
    } catch {
      // 裁完仍不是合法 UTF-8 → 说明本来就不是 UTF-8，继续下面的分支
    }
  }

  // 2) 非 UTF-8 → 按 GBK/Big5 定长双字节处理
  //    奇数长度 = 末尾是半个字符
  if (buf.length % 2 === 1) {
    const trimmed = buf.slice(0, buf.length - 1);
    // 裁掉后若能按 GBK 严格解码，说明确实裁对了
    try {
      new TextDecoder('gbk', { fatal: true }).decode(trimmed);
      return trimmed;
    } catch {
      // 裁掉后仍不合法 → 原样返回，交给上层编码判定
      return buf;
    }
  }

  // 3) 偶数长度：GBK 双字节是定长，长度正确；但可能是 Big5 或别的编码 → 原样返回
  return buf;
}

/**
 * 裁掉 UTF-8 末尾被截断的不完整多字节序列。
 * 不是「被截断的 UTF-8」时返回 null。
 * 调用方必须再用严格 UTF-8 解码校验一遍 —— 裁错也能被兜住。
 */
function trimIncompleteUtf8Tail(buf) {
  // 从末尾往前扫：连续的续字节（10xxxxxx）最多 3 个
  let cont = 0;
  while (cont < 3 && cont < buf.length) {
    const b = buf[buf.length - 1 - cont];
    if ((b & 0xc0) !== 0x80) break;
    cont++;
  }
  // 末尾可能只剩起始字节（cont=0），也可能是「起始字节 + 若干续字节」
  const startIdx = buf.length - 1 - cont;
  if (startIdx < 0) return null; // 整段都是续字节 → 判不了，交给上层
  const lead = buf[startIdx];
  let need = 0;
  if ((lead & 0x80) === 0x00) return null;
  else if ((lead & 0xe0) === 0xc0) need = 2;
  else if ((lead & 0xf0) === 0xe0) need = 3;
  else if ((lead & 0xf8) === 0xf0) need = 4;
  else return null; // 非法起始字节
  const have = cont + 1; // 含起始字节
  if (have >= need) return null; // 序列本身是完整的 → 不是尾部截断
  return buf.slice(0, startIdx);
}



function decodeTextWithEncoding(buf) {
  if (typeof buf === "string") return { text: buf, encoding: "utf-8" };
  buf = trimTrailingPartialChar(buf);
  if (!buf || buf.length === 0) return { text: "", encoding: "utf-8" };

  // 1) 严格 UTF-8
  if (UTF8_STRICT) {
    try {
      return { text: UTF8_STRICT.decode(buf), encoding: "utf-8" };
    } catch {
      // 不是合法 UTF-8，继续试其他编码
    }
  }

  // 2) GBK / Big5 —— 取替换字符最少的
  let best = null;
  for (const { label, decoder } of CANDIDATE_ENCODINGS) {
    const text = decoder.decode(buf);
    const ratio = replacementRatio(text);
    if (!best || ratio < best.ratio) best = { label, text, ratio };
    if (ratio === 0) break; // 完全无损，直接采用
  }
  // 阈值 5%：超过则认为该编码也不匹配，回退宽松 UTF-8
  if (best && best.ratio < 0.05) return { text: best.text, encoding: best.label };

  // 3) 兜底
  return { text: buf.toString("utf-8"), encoding: "utf-8" };
}

// 解码为文本（只关心内容，不关心编码）
function decodeText(buf) {
  return decodeTextWithEncoding(buf).text;
}

// ── Pan Operations ─────────────────────────────────────

// 走**异步**引擎（不冻结事件循环）—— 见 runPCSResultAsync 的说明。
// 这两个是 MCP 侧最热的读路径（bdp_ls / bdp_search），同步版会让并发完全失效。
async function ls(dirPath = "/") {
  return runPCSAsync(["ls", dirPath]);
}

async function search(keyword, searchPath = "/") {
  return runPCSAsync(["search", "-path=" + searchPath, "-r", keyword]);
}

// 净化网盘返回的文件名/路径：剔除终端控制字符与方向控制符（RLO 可伪装扩展名）。
// 放在**数据源头**统一处理 —— 此前只有人读通道净化，CLI 的 --json 通道完全没做，
// 两条通道对同一份数据的处理不一致。
function sanitizeEntry(e) {
  if (!e || typeof e !== "object") return e;
  const out = Object.assign({}, e);
  if (typeof out.name === "string") out.name = sanitizeControl(out.name);
  if (typeof out.path === "string") out.path = sanitizeControl(out.path);
  return out;
}

// ── size 的来源口径 ──────────────────────────────────────────────────────
//
// 引擎的 ls / search 表格里的大小是**给人看的展示串**（"11.73MB"），
// 反推成字节数必然带误差（实测同一本 EPUB：ls 报 12299796，权威值 12294816，
// 差 4980 字节）⇒ 拿它做预校验会误判「文件被篡改」。
//
// 所以：**能用权威口径就用权威口径**（web /api/list 的 size，与 peek/get
// 同一口径），用不到就**显式标注为估算值** —— 调用方据此决定是严格校验还是仅参考。
const SIZE_SOURCE_WEB = "web-api";            // 权威字节数
const SIZE_SOURCE_ENGINE = "engine-display";  // 估算（引擎展示串反推）

/**
 * 取目录的权威字节数表（server_filename → size）。
 * 取不到（web API 不可用 / 未登录 / 目录不存在）返回 null ⇒ 全部按估算处理。
 */
async function fetchAuthoritativeSizes(dirPath, entries, options = {}) {
  if (options.authoritative === false) return null;
  if (!entries || !entries.length) return null;
  // 只在「web 通道**真的可用**」时才去取权威值 —— 否则一次 ls 会平白多一次
  // 网络往返（还可能把并发 ls 的耗时翻倍）。
  //   browser 传输：没有活跃会话就不取（要拉起 Chrome，实测拉不起来时要等 15s+）
  //   native/curl：没有凭证就不可能成功（白等一次往返毫无意义）
  try {
    const cfg = config.get();
    if (cfg.webTransport === "browser") {
      const { hasActiveSession } = require("./browser-login");
      if (!hasActiveSession()) return null;
    } else if (!cfg.bduss || !cfg.stoken) {
      return null;
    }
  } catch {
    return null;
  }
  const base = String(dirPath || "/").replace(/\/+$/, "") || "/";
  const map = new Map();
  try {
    for (let page = 1; page <= 20; page++) {
      const data = await getFileListPage(base, page);
      if (!data || data.errno !== 0 || !Array.isArray(data.list)) break;
      for (const item of data.list) {
        if (!item || !item.server_filename) continue;
        const size = typeof item.size === "number" ? item.size : parseInt(item.size, 10);
        if (Number.isFinite(size)) map.set(String(item.server_filename), size);
      }
      if (data.list.length < API_LIST_PAGE_SIZE) break;
    }
  } catch {
    return null;
  }
  return map.size ? map : null;
}

// 列出目录（结构化）。
// 引擎输出是定宽中文表格（tablewriter，按显示宽对齐），解析成 entries[]。
// 若解析不到任何条目且检测到引擎失败信号 → 抛错；否则"目录不存在"会被当成
// "空目录"返回且退出码仍是 0（静默失败，Agent 会误判）。
// 返回: { path, entries[], totalText, fileCount, dirCount, raw, warning,
//         sizeSource, sizeIsEstimate }
async function lsEntries(dirPath = "/", options = {}) {
  const raw = await ls(dirPath);
  const parsed = parseLsTable(raw, dirPath) || { entries: [], totalText: null, fileCount: null, dirCount: null };
  const err = detectEngineError(raw);
  if (err && parsed.entries.length === 0) {
    const e = new Error(err.message);
    if (err.errno !== null) e.errno = err.errno;
    e.engineRaw = err.raw;
    throw e;
  }
  const entries = parsed.entries.map(sanitizeEntry);
  // 权威字节数（能取到就用，取不到就**逐条标注**为估算）
  const exact = await fetchAuthoritativeSizes(dirPath, entries, options);
  for (const e of entries) {
    const hit = exact ? exact.get(e.name) : undefined;
    if (hit !== undefined && hit !== null) {
      e.size = hit;
      e.sizeIsEstimate = false;
      e.sizeSource = SIZE_SOURCE_WEB;
    } else {
      e.sizeIsEstimate = true;
      e.sizeSource = SIZE_SOURCE_ENGINE;
    }
  }
  const allExact = entries.length > 0 && entries.every((e) => !e.sizeIsEstimate);
  const anyEstimate = entries.some((e) => e.sizeIsEstimate);
  return {
    path: dirPath,
    entries,
    totalText: parsed.totalText,
    fileCount: parsed.fileCount,
    dirCount: parsed.dirCount,
    raw,
    warning: err ? err.message : null,
    // 顶层口径：sizeSource = 全部条目是否都是权威字节数；sizeIsEstimate = 是否存在估算值
    sizeSource: allExact ? SIZE_SOURCE_WEB : SIZE_SOURCE_ENGINE,
    sizeIsEstimate: anyEstimate,
  };
}

// 全盘搜索（结构化 + 客户端模式过滤）。
// mode: "substring"(默认) | "regex" | "glob" | "any" | "exact"
// engineKeyword: 模式搜索时引擎实际使用的字面片段（见 bdp.js 的 firstLiteralRun）
async function searchEntries(keyword, searchPath = "/", options = {}) {
  const mode = options.mode || "substring";
  const engineKeyword = options.engineKeyword || keyword;
  const raw = await search(engineKeyword, searchPath);
  const parsed = parseSearchTable(raw) || { entries: [], totalText: null, fileCount: null, dirCount: null };
  const err = detectEngineError(raw);
  if (err && parsed.entries.length === 0) {
    const e = new Error(err.message);
    if (err.errno !== null) e.errno = err.errno;
    e.engineRaw = err.raw;
    throw e;
  }
  let entries = parsed.entries.map(sanitizeEntry);
  // search 的 size 同样来自引擎展示串（逐文件查权威值代价太高）⇒ 显式标注为估算
  for (const e of entries) {
    e.sizeIsEstimate = true;
    e.sizeSource = SIZE_SOURCE_ENGINE;
  }
  if (mode !== "substring") {
    const { matchesName } = require("./name-match");
    if (mode === "regex") {
      // regex 模式：输入是**远端文件名**，用户正则 + 远端名字 = ReDoS 可达路径。
      // 走 guard 的超时兜底（worker 里匹配 + 硬超时）⇒ 慢正则只会报错，不会挂死进程。
      const guard = require("./guard");
      const re = guard.safeUserRegExp(keyword, "i");
      const paths = entries.map((en) => en.path);
      const hits = await guard.scanLinesWithTimeout(re, paths);
      const hitSet = new Set(hits);
      entries = entries.filter((_, i) => hitSet.has(i));
    } else {
      entries = entries.filter((en) => {
        if (mode === "glob") {
          return matchesName(keyword, en.path, { mode }) || matchesName(keyword, en.name, { mode });
        }
        return matchesName(keyword, en.path, { mode });
      });
    }
  }
  return {
    keyword,
    engineKeyword,
    path: searchPath,
    mode,
    entries,
    total: parsed.entries.length,
    matched: entries.length,
    totalText: parsed.totalText,
    fileCount: parsed.fileCount,
    dirCount: parsed.dirCount,
    raw,
    warning: err ? err.message : null,
    sizeSource: SIZE_SOURCE_ENGINE,
    sizeIsEstimate: entries.some((e) => e.sizeIsEstimate),
  };
}

// 二进制文件拒绝按文本读取/搜索：
// 否则会把乱码灌进 Agent 上下文，且 grep 在二进制上匹配到的全是噪声。
function assertTextFile(buf, remotePath) {
  const ft = detectFileType(buf, remotePath);
  if (ft.binary) {
    throw new Error(
      "文件是二进制内容（" + ft.type + "，" + ft.reason + "），无法按文本读取/搜索。\n" +
      "处理: 用 bdp get " + remotePath + " 下载到本地后处理；或用 bdp peek " + remotePath + " 查看元信息。"
    );
  }
  return ft;
}

// ── 截断标记（审计第 10 条）────────────────────────────────────────────
//
// 修前：cat/grep 超过 maxBytes 时**静默截断** —— 返回值与输出里没有任何标记，
// Agent 会把「读到的前 N 字节」当成「文件全文」，据此得出的结论全是错的。
// 现在：
//   · 文本通道 —— 正文末尾追加一行显式标记（[truncated] 共 N 字节，已读 M 字节）；
//   · JSON 通道 —— catDetailed / grepDetailed 返回 truncated / totalBytes / readBytes
//     三个字段（totalBytes 是**真实总大小**，来自文件元信息，不是猜的）。
const TRUNCATED_PREFIX = "[truncated]";

/** 截断标记行：[truncated] 共 N 字节，已读 M 字节（总大小未知时明说"未知"） */
function truncationMarker(totalBytes, readBytes) {
  const total = totalBytes == null ? "未知" : String(totalBytes);
  return TRUNCATED_PREFIX + " 共 " + total + " 字节，已读 " + readBytes + " 字节";
}

/** 在正文末尾追加一行标记（正文为空时只留标记行） */
function appendTruncationMarker(text, marker) {
  if (!text) return marker + "\n";
  return (text.endsWith("\n") ? text : text + "\n") + marker + "\n";
}

/**
 * 按行切分正文，**去掉末尾换行切出来的伪行**（"l1\nl2\n" → ["l1","l2"]）。
 *
 * 为什么：split("\n") 会把结尾的换行切出一个空串，那个空串**不是文件里的一行**。
 * tail -n N 若直接用它，就会多返回一个空行（"l1\nl2\nl3\n" 的 tail -n 2
 * 会得到 ["l3",""]）。
 * ⚠️ 文件末尾**本来就有空行**时（"l1\n\n"）那个空行是真实内容 —— 只去掉**一个**
 * 末尾空串，真实空行仍然保留。
 */
function splitLines(text) {
  const lines = String(text == null ? "" : text).split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * 读文本文件（按字节上限截断），返回**结构化**结果。
 * @returns {{path: string, content: string, truncated: boolean, totalBytes: number|null, readBytes: number, marker: string|null}}
 */
async function catDetailed(remotePath, maxBytes) {
  const cfg = config.get();
  const limit = maxBytes || cfg.maxBytes;
  const meta = await getFileMeta(remotePath);

  // 0 字节文件：**不发 Range**。
  // 修前这里会发 "Range: bytes=0-(limit-1)" → 远端对 0 字节文件回 416
  // （Range Not Satisfiable）→ 读空文件直接失败。
  if (meta.size === 0) {
    return {
      path: remotePath,
      content: "",
      truncated: false,
      totalBytes: 0,
      readBytes: 0,
      marker: null,
    };
  }

  if (meta.size && meta.size > 50 * 1024 * 1024) {
    process.stderr.write("[WARN] File is " + (meta.size / 1024 / 1024).toFixed(1) + "MB, truncating to " + (limit / 1024).toFixed(0) + "KB\n");
  }

  const dlink = await getDlink(remotePath);
  if (!dlink) throw new Error("无法获取 " + remotePath + " 的下载链接（dlink）。文件可能已删除/移动，或该路径不支持直链下载。");

  const totalBytes = meta.size == null ? null : meta.size;
  const end = Math.min(totalBytes == null ? limit : totalBytes, limit) - 1;
  const buf = await fetchRangeBuf(dlink, 0, end);
  assertTextFile(buf, remotePath);
  const readBytes = buf.length;
  // 总大小未知时：读满了上限就说明后面还有内容（保守判定为截断）
  const truncated = totalBytes == null ? readBytes >= limit : totalBytes > limit;
  const marker = truncated ? truncationMarker(totalBytes, readBytes) : null;
  const text = decodeText(buf);
  return {
    path: remotePath,
    content: marker ? appendTruncationMarker(text, marker) : text,
    truncated: !!truncated,
    totalBytes: totalBytes,
    readBytes: readBytes,
    marker: marker,
  };
}

/** cat：只返回正文（被截断时正文末尾带 [truncated] 标记行） */
async function cat(remotePath, maxBytes) {
  const r = await catDetailed(remotePath, maxBytes);
  return r.content;
}

async function head(remotePath, n = 20, maxBytes) {
  const cfg = config.get();
  const limit = maxBytes || cfg.maxBytes;
  const meta = await getFileMeta(remotePath);
  // 0 字节文件：**不发 Range**（远端对越界 Range 回 416 → 读空文件直接失败）
  if (meta.size === 0) return [];
  // 「取 0 行」是合法请求（bdp head -n 0），不是「取全部」：不发 Range，直接给空。
  // 放在 getFileMeta 之后 —— 路径不存在仍然要报错，不能被 0 行吞掉。
  if (!(n > 0)) return [];
  const dlink = await getDlink(remotePath);
  if (!dlink) throw new Error("无法获取 " + remotePath + " 的下载链接（dlink）。文件可能已删除/移动，或该路径不支持直链下载。");

  // chunkSize 也不能超过文件长度：否则会请求到 EOF 之外
  const chunkSize = Math.min(n * 4096 + 1024, limit, meta.size == null ? Infinity : meta.size);
  const buf = await fetchRangeBuf(dlink, 0, chunkSize - 1);
  assertTextFile(buf, remotePath);
  return splitLines(decodeText(buf)).slice(0, n);
}

async function tail(remotePath, n = 20, maxBytes) {
  const cfg = config.get();
  const limit = maxBytes || cfg.maxBytes;
  const meta = await getFileMeta(remotePath);
  // ⚠️ 修前写的是 `if (!meta.size)` —— 0 字节文件（size=0）会被当成"取不到大小"而报错。
  if (meta.size == null) throw new Error("无法获取 " + remotePath + " 的文件大小。");
  // 0 字节文件：**不发 Range**（远端对越界 Range 回 416）
  if (meta.size === 0) return [];
  // 「取 0 行」是合法请求（bdp tail -n 0），不是「取全部」：不发 Range，直接给空。
  // 放在 getFileMeta 之后 —— 路径不存在 / 取不到大小仍然要报错，不能被 0 行吞掉。
  if (!(n > 0)) return [];

  const dlink = await getDlink(remotePath);
  if (!dlink) throw new Error("无法获取 " + remotePath + " 的下载链接（dlink）。文件可能已删除/移动，或该路径不支持直链下载。");

  const chunkSize = Math.min(n * 4096 + 1024, limit, meta.size);
  const start = Math.max(0, meta.size - chunkSize);
  const buf = await fetchRangeBuf(dlink, start, meta.size - 1);
  assertTextFile(buf, remotePath);
  // 末尾换行切出来的伪行（""）不是文件里的一行 → 去掉。
  // 于是 tail -n N 返回的行数**恰好**等于 N（不够就少给），不会多出末尾空串；
  // 而文件末尾本来就是空行时（"l1\n\n"）那个空行是真实内容，仍然保留。
  //
  // ⚠️ 不能写 slice(-n)：n=0 时 -0 === 0，slice(-0) 等于 slice(0) ⇒ 「取 0 行」会返回
  // **全部行**（04a6a7f 审计 P1-1：JSON 报 lines:0，content 却是整个文件）。
  // 按「起点」口径切，并显式处理 n ≥ 行数的情况。
  const lines = splitLines(decodeText(buf));
  return n >= lines.length ? lines : lines.slice(lines.length - n);
}

async function grepDetailed(pattern, remotePath, options = {}) {
  const cfg = config.get();
  const limit = cfg.maxBytes;
  // 真实总大小 —— 判断"是不是被截断了"必须用它，不许猜（审计第 10 条）
  const meta = await getFileMeta(remotePath);
  // 0 字节文件：**不发 Range**（远端对越界 Range 回 416 → 读空文件直接失败）
  if (meta.size === 0) {
    return { path: remotePath, matches: [], truncated: false, totalBytes: 0, readBytes: 0, marker: null };
  }
  const dlink = await getDlink(remotePath);
  if (!dlink) throw new Error("无法获取 " + remotePath + " 的下载链接（dlink）。文件可能已删除/移动，或该路径不支持直链下载。");

  const buf = await fetchRangeBuf(dlink, 0, limit - 1);
  assertTextFile(buf, remotePath);
  const text = decodeText(buf);

  // grep 的 pattern 也是**用户正则** ⇒ 同样要过护栏 + 超时兜底。
  // 静态检查（safeUserRegExp）拦下已知危险形态；
  // 真正的匹配放到 worker 里跑（scanLinesWithTimeout）⇒ 漏网形态也不会挂死进程。
  const guard = require("./guard");
  let regex;
  try {
    regex = guard.safeUserRegExp(pattern, options.ignoreCase ? "i" : "");
  } catch (e) {
    // 语法错误 ⇒ 回退成字面量匹配（与修前一致：非法正则当普通字符串找）。
    // 但「危险正则」（reason = regex-redos / regex-too-long）必须**继续抛**，
    // 不能被字面量兜底悄悄吞掉 —— 那等于把攻击变成了静默的无结果。
    if (e.reason === "regex-syntax") {
      regex = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), options.ignoreCase ? "i" : "");
    } else {
      throw e;
    }
  }

  const matches = [];
  const lines = text.split("\n");
  const hitIdx = await guard.scanLinesWithTimeout(regex, lines);
  for (const i of hitIdx) {
    matches.push({ line: i + 1, content: lines[i] });
  }

  const totalBytes = meta.size == null ? null : meta.size;
  const readBytes = buf.length;
  // 总大小未知时：读满了上限就说明后面还有内容（保守判定为截断）
  const truncated = totalBytes == null ? readBytes >= limit : totalBytes > limit;
  const marker = truncated ? truncationMarker(totalBytes, readBytes) : null;
  return {
    path: remotePath,
    matches: matches,
    truncated: !!truncated,
    totalBytes: totalBytes,
    readBytes: readBytes,
    marker: marker,
  };
}

/**
 * grep：返回匹配行数组。
 *
 * ⚠️ 被截断时，数组末尾会追加一条**标记条目**
 * （{ line: 0, content: "[truncated] 共 N 字节，已读 M 字节", marker: true }）——
 * 这样文本通道（CLI 逐条打印 content）里也能看到截断提示，不再静默给出不完整结果。
 * 需要干净结构的调用方用 grepDetailed（truncated / totalBytes / readBytes）。
 */
async function grep(pattern, remotePath, options = {}) {
  const r = await grepDetailed(pattern, remotePath, options);
  const out = r.truncated
    ? r.matches.concat([{ line: 0, content: r.marker, truncated: true, marker: true }])
    : r.matches;
  // 截断元信息挂在**数组对象**上（不是索引元素）：
  //   · 数组的既有语义（遍历/长度/JSON 化成数组）完全不变；
  //   · JSON.stringify 只序列化索引元素 ⇒ 这些元信息不会混进 JSON 数组；
  //   · 调用方（CLI 的 JSON 通道）可以读到 truncated / totalBytes / readBytes。
  Object.defineProperty(out, "truncated", { value: !!r.truncated, enumerable: false });
  Object.defineProperty(out, "totalBytes", { value: r.totalBytes, enumerable: false });
  Object.defineProperty(out, "readBytes", { value: r.readBytes, enumerable: false });
  Object.defineProperty(out, "marker", { value: r.marker, enumerable: false });
  return out;
}

async function peek(remotePath) {
  // web 元信息优先（含权威 md5/ctime），失败回退 meta 文本解析
  let webMeta = null;
  try {
    webMeta = await getFileMetaWeb(remotePath);
  } catch {}
  const meta = webMeta || (await getFileMeta(remotePath));
  const dlink = await getDlink(remotePath);

  const result = {
    path: remotePath,
    size: meta.size,
    isDir: meta.isDir,
    dlink: !!dlink,
  };

  if (webMeta) {
    if (webMeta.md5) result.md5 = webMeta.md5;
    if (webMeta.serverCtime) result.serverCtime = webMeta.serverCtime;
    if (webMeta.localCtime) result.localCtime = webMeta.localCtime;
  }

  // 0 字节文件：**不发 Range**（远端对越界 Range 回 416 → 空文件 peek 直接失败）
  if (dlink && !meta.isDir && meta.size !== 0) {
    const previewBytes = Math.min(512, meta.size || 512) - 1;
    const buf = await fetchRangeBuf(dlink, 0, previewBytes);

    // 用魔数 + NUL 字节判定类型（旧的"控制字符"启发式会把 PDF 误判成 text）
    const ft = detectFileType(buf, remotePath);
    result.type = ft.type;
    result.binary = ft.binary;
    result.detectReason = ft.reason;
    if (!ft.binary) {
      const dec = decodeTextWithEncoding(buf);
      result.encoding = dec.encoding;
      result.preview = dec.text.split("\n").slice(0, 10);
    }
  }

  return result;
}

// ── 下载 ────────────────────────────────────────────────
//
// v1.2.0 起 bdp get 不再裸跑 BaiduPCS-Go（其 download 无断点续传，且自动跳过
// 重名文件导致中断后无法续）。改为：
//   filemetas 元信息（/api/list）→ locate dlink → curl 直链分块下载
// 分块原因（实测 2026-08）：部分 CDN 节点（*ct11.baidupcs.com）拒绝无界请求
// （HTTP 403, error_code 31326, hitcode 104），只允许 ≤~5MB 的有界 Range。
// 4MB 分块 + 每块失败换新 dlink 重试，同时天然支持断点续传与坏主机规避。
// 目录或无 dlink 的边界场景仍回退 BaiduPCS-Go 引擎（无校验/续传，保持原行为）。
//
// options: { resume, force, progress, verifySize }
//   硬校验：size 对比 + 0 字节检测（默认全开，失败保留文件供排查）
//   软校验：md5（百度 /api/list 的 md5 是混淆值，仅本地计算+标注，不阻断）

const DOWNLOAD_CHUNK = 4 * 1024 * 1024; // 4MB/块（CT11 节点 range 上限约 5MB）
const DEFAULT_CONCURRENCY = 3; // 并发分块路数（绕开单连接限速；仅大文件启用）
const CONCURRENT_THRESHOLD = 32 * 1024 * 1024; // 剩余 >32MB 才启用并发（小文件串行开销更小）

// 远端路径 → 本地安全文件名。
// 名字本身可用就用它；不可用（Windows 保留设备名 / ADS 流 / 控制字符）时，
// 用远端路径的哈希起一个**确定性**的名字（同一个远端路径永远得到同一个本地名，
// 便于重跑 --resume 时对上同一个文件）。
function safeLocalName(remotePath) {
  const raw = path.basename(String(remotePath || "").replace(/[\\/]+$/, ""));
  const safe = safeDownloadName(raw, null);
  if (safe) return safe;
  // 统一加下划线前缀并把非法字符换成 "_"，保留扩展名便于识别。
  // 下划线前缀同时保证 "_CON.txt" 不再是 Windows 保留设备名。
  // 注意**不要**用 "bdp-" 前缀：那个前缀族是「测试临时目录」的命名空间
  // （test/tmp-store.js 的 TMP_PREFIXES 闸门管着它），拿来当下载文件名会让闸门误判。
  const cleaned = raw.replace(/[^A-Za-z0-9._\u4e00-\u9fa5-]/g, "_").slice(0, 120);
  return "_" + (cleaned || "file");
}

// ── 分片文件（未完成的下载）─────────────────────────────
//
// 下载**从不**直接写目标文件：先写同目录的 `.bdp-part-<指纹>`，完整后再换名到目标。
// 为什么：此前目标文件「存在且更小」就被当成自己的半截下载，直接往后追加 ——
// 于是远端放一个同名文件，就能把内容接到用户已有的文件后面。
// 指纹绑定远端路径 + 大小 + 远端 md5（百度的混淆键，内容变了它也变），
// 所以只会续上同一个远端文件的分片。
function partPathFor(localPath, remotePath, size, remoteMd5) {
  const key = JSON.stringify([String(remotePath), path.basename(localPath), size == null ? null : size, remoteMd5 || null]);
  const id = crypto.createHash("sha256").update(key).digest("hex").slice(0, 24);
  return path.join(path.dirname(localPath), ".bdp-part-" + id);
}

/** lstat（不跟随链接）；不存在时返回 null。 */
function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch (e) {
    if (e && e.code === "ENOENT") return null;
    throw e;
  }
}

/** 已有分片的字节数；没有返回 0。分片位置上若不是普通文件则拒绝（不跟随链接写到别处）。 */
function partSize(partPath) {
  const st = lstatOrNull(partPath);
  if (!st) return 0;
  if (!st.isFile()) throw new Error(`分片文件的位置被占用（不是普通文件），已拒绝写入: ${partPath}`);
  return st.size;
}

function localExistsError(localPath, existingSize, remoteSize) {
  const e = new Error(
    `目标文件已存在且与远端大小不同，已拒绝改动: ${localPath}` +
    `（本地 ${existingSize} 字节，远端 ${remoteSize != null ? remoteSize + " 字节" : "大小未知"}）\n` +
    `      处理: 换输出目录 / 改名；--force 覆盖重下；` +
    `若它是旧版 bdp 留下的半截文件，用 --resume（会先核对已有内容）`
  );
  e.reason = "local-exists";
  return e;
}

/**
 * 把完整的分片换名到目标。
 * replace=false 时用「硬链接 + 删分片」：目标若在下载期间被别人创建，会 EEXIST 而不是被覆盖。
 * replace=true 时 rename 原子替换；目标是符号链接时换掉的是链接本身，不会写进它指向的文件。
 */
function publishPart(partPath, localPath, replace, size) {
  if (!replace) {
    try {
      fs.linkSync(partPath, localPath);
      try { fs.unlinkSync(partPath); } catch {} // 目标已就位，删不掉只是多一个名字
      return;
    } catch (e) {
      if (e && e.code === "EEXIST") throw localExistsError(localPath, fs.lstatSync(localPath).size, size);
      // 文件系统不支持硬链接（FAT/exFAT/部分网络盘）→ 检查后换名
      if (lstatOrNull(localPath)) throw localExistsError(localPath, fs.lstatSync(localPath).size, size);
    }
  }
  fs.renameSync(partPath, localPath);
}

/**
 * --resume 用在**已有目标文件**上时，先核对它确实是远端文件的前缀：
 * 取已有内容的最后一段（≤4MB）与远端同一区间逐字节比较。
 */
async function assertLocalIsRemotePrefix(dlinkRef, remotePath, localPath, existingSize, metaSize, opts) {
  if (existingSize === 0) return;
  const start = Math.max(0, existingSize - DOWNLOAD_CHUNK);
  const remote = await fetchRangeChunk(dlinkRef, remotePath, localPath, start, existingSize - 1, metaSize, opts);
  const local = Buffer.alloc(existingSize - start);
  const fd = fs.openSync(localPath, "r");
  let got = 0;
  try {
    while (got < local.length) {
      const n = fs.readSync(fd, local, got, local.length - got, start + got);
      if (n === 0) break;
      got += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  if (got !== local.length || !local.equals(remote)) {
    const e = new Error(
      `无法续传: 已有文件的内容与远端不一致，不是这个文件的半截下载。文件未改动: ${localPath}\n` +
      `      处理: 换输出目录 / 改名，或 --force 覆盖重下`
    );
    e.reason = "local-exists";
    throw e;
  }
}

async function download(remotePath, saveTo, options = {}) {
  const cfg = config.get();
  const opts = { resume: false, force: false, progress: false, verifySize: true, dryRun: false, concurrency: DEFAULT_CONCURRENCY, ...options };

  // 1) 元信息：web /api/list 优先（size 权威）→ 失败回退 meta 文本解析。
  //    注：API 的 md5 为混淆键（非内容哈希，实测含非 hex 字符），仅作参考不参与硬校验
  let webMeta = null;
  try {
    webMeta = await getFileMetaWeb(remotePath);
  } catch {}
  const meta = webMeta || (await getFileMeta(remotePath));
  const remoteMd5 = webMeta ? webMeta.md5 || null : null;

  // 2) dlink（locate 每次返回新链接；分块失败时自动换新，规避过期/坏节点）
  const dlink = await getDlink(remotePath);
  let dlinkExpiry = null;
  if (dlink) {
    const sizeInDlink = dlink.match(/[?&]size=(\d+)/);
    if (sizeInDlink && !meta.size) meta.size = parseInt(sizeInDlink[1], 10);
    const exp = dlink.match(/[?&]expires=([^&]+)/);
    if (exp) dlinkExpiry = exp[1];
  }

  // 3) 本地目标路径 + --dry-run 预演
  //    ⚠️ 这一段必须在「目录/无 dlink → 回退引擎」**之前**：
  //    引擎的 `d` 命令是**真实下载**。若 dryRun 检查排在它之后，
  //    `bdp get <目录> --dry-run` 会把整个目录真的拉下来（实测 47MB）。
  // 本地文件名必须**净化** —— 远端名字是远端可控的。
  // Windows 保留设备名（CON.txt / PRN / NUL…）会让 curl 把字节写到控制台
  // 而不是文件（bdp get 直接失败）；带 : 的是 NTFS ADS 流；.. 与斜杠能逃出目录。
  // 规则与群文件下载共用同一份实现（lib/safe-name.js）。
  const baseName = safeLocalName(remotePath);
  const localPath = saveTo ? path.join(saveTo, baseName) : path.join(process.cwd(), baseName);
  // 护栏(2) 必须判**最终落点**，不能只判输出目录（CLI 侧只判了目录）：
  // `bdp get /config.json -o ~/.bdp` 的目录 ~/.bdp 不敏感，但落点 ~/.bdp/config.json
  // 是凭证文件 —— 远端放一个同名文件就能把本地凭证替换掉（--force 会先 unlink）。
  const guard = require("./guard");
  guard.assertSafeLocalWrite(localPath);
  const isDir = !!(meta && meta.isDir);
  if (isDir || !dlink) {
    // 走引擎：落点名是**未净化**的远端名，目录树里的名字也全由远端决定。
    // 名字为空（网盘根）或含通配符（引擎会展开）时，内容直接落在输出目录下。
    const rawName = path.basename(String(remotePath).replace(/[\\/]+$/, ""));
    const base = saveTo || process.cwd();
    const spread = !rawName || /[*?[\]\\]/.test(rawName);
    guard.assertSafeLocalTreeWrite(spread ? base : path.join(base, rawName));
  }

  // 已有文件决策。用 lstat：目标是符号链接时绝不能顺着它写到别处。
  const existing = isDir ? null : lstatOrNull(localPath);
  if (existing && existing.isDirectory()) {
    throw new Error(`目标位置是一个目录，无法写入文件: ${localPath}`);
  }
  let existingSize = null;
  if (existing) {
    existingSize = existing.size;
    if (existing.isSymbolicLink()) {
      try { existingSize = fs.statSync(localPath).size; } catch { existingSize = 0; }
    }
  }
  const sameSize = existing !== null && meta.size != null && existingSize === meta.size;
  const partPath = partPathFor(localPath, remotePath, meta.size, remoteMd5);

  // --dry-run：不落盘、不创建目录、不请求下载，仅报告将执行的动作
  if (opts.dryRun) {
    // conflict = 真跑会拒绝（目标已存在且不是同一份内容）
    let action = "download";
    let partialSize = 0;
    if (!isDir && !opts.force) {
      partialSize = meta.size > 0 ? partSize(partPath) : 0;
      if (sameSize) action = "skip";
      else if (existing) action = opts.resume && existing.isFile() && existingSize < meta.size ? "resume" : "conflict";
      else if (partialSize > 0) action = "resume";
    }
    const out = {
      path: remotePath,
      dryRun: true,
      engine: "dry-run",
      action,
      size: meta.size,
      localPath,
      existingSize,
      partialSize,
      dlinkExpiry,
      // dry-run 没有下载 ⇒ 没有做过任何校验 ⇒ verified 必须**有定义**且为 false
      verified: false,
      verifiedBy: null,
    };
    if (meta && meta.isDir) {
      out.warning = "目录下载将走 BaiduPCS-Go 引擎（无校验/断点续传）";
    }
    return out;
  }

  // 4) 目录或无 dlink → 回退 BaiduPCS-Go 引擎
  if ((meta && meta.isDir) || !dlink) {
    const args = ["d", remotePath];
    if (saveTo) args.push("--saveto", saveTo);
    const raw = await runPCSAsync(args);
    const err = detectEngineError(raw);
    if (err) {
      const e = new Error(err.message);
      if (err.errno !== null) e.errno = err.errno;
      e.engineRaw = err.raw;
      throw e;
    }
    // 引擎「下载成功」但**一个字节都没拿到** —— 这不是成功，是「没下到」。
    // 引擎此时**退出码仍是 0**（实测 raw 只有「数据总量: 0B」），此前 bdp 直接
    // 当成功返回（ok=true、且**没有 verified 字段**）⇒ 只看 ok 的调用方会把
    // 「没下到」当「下好了」。现在明确失败，并带上可判定的 errno。
    //
    // 例外：远端文件**确实是 0 字节**（meta.size === 0）时，0 字节就是正确结果。
    const totalZero = /数据总量\s*[:：]\s*0\s*B/i.test(raw);
    if (totalZero && !(meta && meta.size === 0)) {
      const e = new Error(
        "下载失败：引擎没有下载到任何数据（0 字节）" +
          (meta && meta.size > 0 ? "，但远端文件应为 " + meta.size + " 字节" : "") +
          "（" + remotePath + " 可能不存在或无访问权限）"
      );
      e.errno = 31066; // FILE_NOT_FOUND（已在 lib/error-codes.js 登记）
      e.reason = "not-found";
      e.engineRaw = raw;
      throw e;
    }
    return {
      path: remotePath,
      engine: "pcs",
      raw,
      // verified 在**所有分支**都有定义：引擎回退分支不做 size/md5 校验 ⇒ false
      verified: false,
      verifiedBy: null,
      size: meta ? meta.size : null,
      warning: meta && meta.isDir
        ? "目录下载走 BaiduPCS-Go 引擎（无校验/断点续传）"
        : "获取 dlink 失败，走 BaiduPCS-Go 引擎",
    };
  }

  if (saveTo) fs.mkdirSync(saveTo, { recursive: true });

  if (sameSize && !opts.force) {
    return await verifyAndBuild(remotePath, localPath, existingSize, remoteMd5, dlinkExpiry, {
      skipped: true, resumed: false,
    }, { verifySize: opts.verifySize, expectedSize: meta.size });
  }

  // dlink 放进**共享引用**而不是按值传下去：dlink 会过期，换新链之后必须
  // 让**后面的分块**也用新链 —— 此前每块失败都各自 locate 一条新链却只在本块用，
  // 于是 7 块里过期后 5 次多余失败、6 次 locate（实测；应为 1 次失败、2 次 locate）。
  const dlinkRef = { url: dlink };
  const chunked = meta.size != null && meta.size > 0;
  let replace = opts.force === true;
  let resumeFrom = 0;

  if (opts.force) {
    // 重下：丢弃旧分片。旧的目标文件**保留到新文件完整之后**才被替换。
    if (partSize(partPath) > 0) fs.unlinkSync(partPath);
  } else if (existing) {
    // 已有目标文件**从不自动续传**。只有显式 --resume、且核对过它确实是
    // 远端文件的前缀，才接管它（换名成分片继续下）。
    if (!opts.resume || !chunked || !existing.isFile() || existingSize > meta.size) {
      throw localExistsError(localPath, existingSize, meta.size);
    }
    await assertLocalIsRemotePrefix(dlinkRef, remotePath, localPath, existingSize, meta.size, opts);
    if (partSize(partPath) >= existingSize) replace = true; // 分片更完整：用分片，完成后替换
    else fs.renameSync(localPath, partPath);
  }
  if (chunked) {
    resumeFrom = partSize(partPath);
    if (resumeFrom > meta.size) {
      fs.unlinkSync(partPath);
      resumeFrom = 0;
    }
    if (resumeFrom > 0) {
      process.stderr.write(
        `[auto-resume] 检测到未完成的分片 ${resumeFrom}/${meta.size} 字节，自动断点续传（--force 可强制重下）\n`
      );
    }
  }

  // 6) 分块下载（有界 Range，天然续传）
  const startedAt = Date.now();
  if (chunked) {
    await curlChunkedDownload(dlinkRef, remotePath, partPath, meta.size, resumeFrom, opts);
  } else {
    // 拿不到远端大小（罕见）：单请求无界下载（部分节点会拒绝，但无更好的办法）。
    // 没有大小就无法判断分片属于哪个版本 ⇒ 每次从头下，失败即删分片。
    if (partSize(partPath) > 0) fs.unlinkSync(partPath);
    const exitCode = await spawnCurl(
      ["-s", "-L", "--connect-timeout", "30", "-H", `User-Agent: ${cfg.ua}`, "-o", partPath, dlink],
      opts.progress
    );
    if (exitCode !== 0) {
      try { fs.unlinkSync(partPath); } catch {}
      throw new Error(
        `curl 下载失败 (exit=${exitCode})，远端未给出大小，无法续传\n` +
        `      处理: 重跑 bdp get（会重新获取 dlink）`
      );
    }
  }
  const seconds = (Date.now() - startedAt) / 1000;

  // 7) 校验分片，通过后才换名到目标（失败保留分片，重跑可续传；目标文件不动）
  const stat = lstatOrNull(partPath);
  if (!stat) {
    throw new Error(`下载失败，分片文件缺失: ${partPath}\n      处理: 重跑 bdp get`);
  }
  if (opts.verifySize && meta.size != null && stat.size !== meta.size) {
    throw new Error(
      `大小校验失败: 远端 ${meta.size} 字节 vs 本地 ${stat.size} 字节\n` +
      `      已保留分片: ${partPath}\n      处理: 重跑 bdp get 续传，或 --force 重下`
    );
  }
  publishPart(partPath, localPath, replace, meta.size);

  return await verifyAndBuild(remotePath, localPath, stat.size, remoteMd5, dlinkExpiry, {
    skipped: false, resumed: resumeFrom > 0, seconds, avgSpeedBps: seconds > 0 ? Math.round(stat.size / seconds) : null,
  }, { verifySize: opts.verifySize, expectedSize: meta.size });
}

/** 从指定位置写完整个 buffer（writeSync 可能只写一部分）。 */
function writeFully(fd, data, position) {
  let done = 0;
  while (done < data.length) done += fs.writeSync(fd, data, done, data.length - done, position + done);
}

// 分块下载主循环：从 existingSize 开始，每块 ≤4MB 有界 Range，
// 按偏移写入分片文件；块失败重试（每次换新 dlink，天然规避过期/坏节点）。
// 大文件（剩余 >32MB）默认 3 路并发分块（绕开单连接限速），--concurrency 1 可回串行
async function curlChunkedDownload(dlinkRef, remotePath, localPath, metaSize, existingSize, opts) {
  // 清理同目录残留的陈旧分块临时文件（上次硬中断留下的 .bdp-chunk-*.tmp）
  cleanupStaleChunks(path.dirname(localPath));
  // 按偏移写而不是追加：两个进程同时下同一个文件时写的是相同字节，不会互相接在后面。
  // O_NOFOLLOW（Windows 没有，值为 0）：分片位置若被换成链接则打开失败。
  const { O_RDWR, O_CREAT, O_NOFOLLOW } = fs.constants;
  const fd = fs.openSync(localPath, O_RDWR | O_CREAT | (O_NOFOLLOW || 0), 0o666);
  const state = { downloaded: existingSize, lastProgress: 0, startedAt: Date.now() };
  try {
    const concurrency = Math.min(Math.max(1, opts.concurrency || DEFAULT_CONCURRENCY), 8);
    if (concurrency > 1 && metaSize - existingSize > CONCURRENT_THRESHOLD) {
      await concurrentChunkLoop(dlinkRef, remotePath, localPath, fd, metaSize, state, concurrency, opts);
    } else {
      // 串行（小文件 / --concurrency 1）
      while (state.downloaded < metaSize) {
        const end = Math.min(state.downloaded + DOWNLOAD_CHUNK - 1, metaSize - 1);
        const data = await fetchRangeChunk(dlinkRef, remotePath, localPath, state.downloaded, end, metaSize, opts);
        writeFully(fd, data, state.downloaded);
        state.downloaded += data.length;
        emitProgressIfDue(state, metaSize, opts);
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  if (opts.progress) process.stderr.write("\n");
  return (Date.now() - state.startedAt) / 1000;
}

// 并发分块主循环：固定窗口预取（每块独立有界 Range + 独立 tmp 文件），
// 按序落盘（fd 写入保持顺序，文件永远是完整前缀）；
// 任一块重试后仍失败 → 等待在途块结束、丢弃其结果，降级串行补齐剩余
async function concurrentChunkLoop(dlinkRef, remotePath, localPath, fd, metaSize, state, concurrency, opts) {
  let nextStart = state.downloaded;
  let nextWrite = state.downloaded;
  const active = new Map(); // start -> Promise<{start, data} | {start, error}>
  while (nextWrite < metaSize) {
    // 填充并发窗口
    while (active.size < concurrency && nextStart < metaSize) {
      const start = nextStart;
      const end = Math.min(start + DOWNLOAD_CHUNK - 1, metaSize - 1);
      active.set(
        start,
        fetchRangeChunk(dlinkRef, remotePath, localPath, start, end, metaSize, opts)
          .then((data) => ({ start, data }))
          .catch((e) => ({ start, error: e }))
      );
      nextStart = end + 1;
    }
    const result = await active.get(nextWrite);
    active.delete(nextWrite);
    if (result.error) {
      // 并发下块失败（已内部重试换 dlink）→ 丢弃在途结果，降级串行补齐剩余
      await Promise.allSettled([...active.values()]);
      active.clear();
      while (nextWrite < metaSize) {
        const end = Math.min(nextWrite + DOWNLOAD_CHUNK - 1, metaSize - 1);
        const data = await fetchRangeChunk(dlinkRef, remotePath, localPath, nextWrite, end, metaSize, opts);
        writeFully(fd, data, nextWrite);
        nextWrite += data.length;
        state.downloaded = nextWrite;
        emitProgressIfDue(state, metaSize, opts);
      }
      return;
    }
    writeFully(fd, result.data, nextWrite);
    nextWrite += result.data.length;
    state.downloaded = nextWrite;
    emitProgressIfDue(state, metaSize, opts);
  }
}

function emitProgressIfDue(state, metaSize, opts) {
  if (!opts.progress) return;
  const now = Date.now();
  if (now - state.lastProgress > 200 || state.downloaded >= metaSize) {
    state.lastProgress = now;
    emitProgress(state.downloaded, metaSize, state.startedAt);
  }
}

// 下载一个分块；失败重试 3 次，每次重新 locate 换新 dlink
//
// dlink 从**共享引用**里取（dlinkRef.url），换到新链后**回写**进去 ——
// 于是后面的分块直接用新链，不必各自再失败一次。
async function fetchRangeChunk(dlinkRef, remotePath, localPath, start, end, metaSize, opts, attempt = 0) {
  const cfg = config.get();
  const expected = end - start + 1;
  // 临时文件名必须**每次调用唯一**：此前只有 pid+start，同一进程里两个并发下载
  // （MCP 闸门允许 4 个 bdp_get）落到同一目录、同一分块偏移时会写**同一个**文件 ——
  // 轻则一方 unlink 掉另一方正在写的文件（ENOENT），重则双方字节混流：
  // 长度校验看的是 curl 自己的 %{size_download}，不是实际读到的字节，混流也能通过。
  const tmpPath = path.join(
    path.dirname(localPath),
    `.bdp-chunk-${process.pid}-${start}-${crypto.randomBytes(6).toString("hex")}.tmp`
  );
  const args = [
    "-s", "-L",
    "-r", `${start}-${end}`,
    "-o", tmpPath,
    "-w", "%{http_code} %{size_download}",
    "--connect-timeout", "30",
    "--speed-limit", "10240", "--speed-time", "30",
    "-H", `User-Agent: ${cfg.ua}`,
    dlinkRef.url,
  ];
  const { exitCode, stdout } = await spawnCurlCapture(args);
  if (exitCode === 0) {
    const m = (stdout || "").trim().match(/^(\d+) (\d+)$/);
    if (m && m[1] === "206" && parseInt(m[2], 10) === expected) {
      const data = fs.readFileSync(tmpPath);
      try { fs.unlinkSync(tmpPath); } catch {}
      return data;
    }
  }
  try { fs.unlinkSync(tmpPath); } catch {}

  if (attempt < 3) {
    process.stderr.write(`[retry] 分块 ${start}-${end} 失败 (exit=${exitCode} resp=${(stdout || "").trim() || "?"})，换新 dlink 重试...\n`);
    // ⚠️ 新链必须**回写**到共享引用里 —— 此前新链只在本块重试用一次，
    // 后面的分块还在用那条已过期的链，于是每块都要失败一次 + 重新 locate 一次。
    const freshDlink = await refreshDlink(dlinkRef, remotePath);
    if (freshDlink) return fetchRangeChunk(dlinkRef, remotePath, localPath, start, end, metaSize, opts, attempt + 1);
  }
  throw new Error(
    `下载中断于 ${start}/${metaSize} 字节: dlink 过期或网络中断或 CDN 拒绝（resp=${(stdout || "").trim() || "?"}）\n` +
    `      处理: 重跑同一条 bdp get（会重新获取 dlink；已下载的部分在 .bdp-part-* 分片里，自动续传）`
  );
}

// 换一条新 dlink 并**回写**到共享引用里。
//
// 并发分块可能同时失败 → 共享**同一次** locate，否则 N 个块同时坏掉会触发
// N 次 locate（每次 locate 都是一次引擎调用 + 一次网络往返）。
async function refreshDlink(dlinkRef, remotePath) {
  if (!dlinkRef._refresh) {
    dlinkRef._refresh = getDlink(remotePath)
      .then((fresh) => {
        if (fresh) dlinkRef.url = fresh;
        return fresh;
      })
      .finally(() => {
        dlinkRef._refresh = null;
      });
  }
  return dlinkRef._refresh;
}

// 清理下载目录中残留的陈旧分块临时文件（硬中断（SIGKILL/断电）留下的
// .bdp-chunk-<pid>-<start>.tmp）。判定：
//   1) 文件名 pid ≠ 当前进程 → 陈旧（并发下载的占用文件在 Windows 上删除会
//      EPERM 安全跳过；Unix 上 unlink 后 curl 继续写已打开 fd，仅浪费一块重试）
//   2) mtime 超 10 分钟 → 陈旧兜底
function cleanupStaleChunks(dir) {
  const myPid = process.pid;
  const cutoff = Date.now() - 10 * 60 * 1000;
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.startsWith(".bdp-chunk-") || !name.endsWith(".tmp")) continue;
    const m = name.match(/^\.bdp-chunk-(\d+)-/);
    try {
      const st = fs.statSync(path.join(dir, name));
      const staleByPid = m && parseInt(m[1], 10) !== myPid;
      const staleByAge = st.mtimeMs < cutoff;
      if (staleByPid || staleByAge) fs.unlinkSync(path.join(dir, name));
    } catch {}
  }
}

function emitProgress(downloaded, total, startedAt) {  const seconds = (Date.now() - startedAt) / 1000;
  const speed = seconds > 0 ? downloaded / seconds : 0;
  const pct = Math.round((downloaded / total) * 100);
  const units = ["B", "KB", "MB", "GB"];
  const fmt = (n) => {
    if (!n) return "0B";
    const i = Math.floor(Math.log(n) / Math.log(1024));
    return (n / Math.pow(1024, i)).toFixed(1) + units[i];
  };
  process.stderr.write(
    `\r[get] ${fmt(downloaded)}/${fmt(total)} (${pct}%)  ${fmt(speed)}/s  `
  );
}

// 最终校验并组装返回信息。
// md5 为软校验：实测百度 /api/list 返回的 md5 是混淆键（含 o/t 等非 hex 字符，
// 与真实内容不符，dlink URL 里也用它做文件键），无法作为完整性依据。
// 仅当远端 md5 是标准 32 位 hex 且与本地一致时才能确认（md5Match=true）；
// 混淆时标注 md5Obfuscated，从不硬失败。size 校验由调用方负责（精确）。
async function verifyAndBuild(remotePath, localPath, size, remoteMd5, dlinkExpiry, extra, verify) {
  const v = verify || {};
  // md5 走**流式**计算 —— 整文件 readFileSync 在 Node 24 上对 ≥2GiB 的文件
  // 直接抛 ERR_FS_FILE_TOO_LARGE（实测：2GiB−1 能算但 RSS 34MB→2082MB），
  // 于是「任何 ≥2GiB 的文件下载完必报错」。
  const localMd5 = await md5File(localPath);
  const remoteHex = typeof remoteMd5 === "string" && /^[0-9a-f]{32}$/i.test(remoteMd5);
  let md5Match = null;
  if (remoteMd5 && remoteHex) {
    md5Match = localMd5 === remoteMd5.toLowerCase();
  }
  // 「已验证」必须**名副其实**。此前这里是硬编码 verified:true ——
  // 哪怕用户用 --no-verify-size 关掉了校验、哪怕远端 md5 是百度的混淆值，
  // 返回值依然声称"已验证"，Agent 只能照单全收。
  // 现在只有真的做过一项校验且通过，才算 verified：
  //   size 校验：用户没关掉 --no-verify-size、远端给了大小、且大小一致；
  //   md5  校验：远端 md5 是真 hex（百度的混淆值不算）且与本地一致。
  const sizeVerified = v.verifySize !== false && v.expectedSize != null && size === v.expectedSize;
  const md5Verified = md5Match === true;
  const verified = sizeVerified || md5Verified;
  return {
    path: remotePath,
    localPath,
    size,
    md5: localMd5,
    remoteMd5,
    md5Match,
    md5Obfuscated: !!remoteMd5 && !remoteHex,
    dlinkExpiry,
    verified,
    verifiedBy:
      sizeVerified && md5Verified ? "size+md5" : sizeVerified ? "size" : md5Verified ? "md5" : null,
    ...extra,
  };
}

// 流式 md5：分块读，内存占用与文件大小**无关**。
function md5File(filePath) {
  const hash = crypto.createHash("md5");
  return new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function spawnCurl(args, forwardStderr) {
  return new Promise((resolve) => {
    const { spawn } = childProc();
    const child = spawn("curl", args, { stdio: ["ignore", "ignore", "pipe"] });
    child.stderr.on("data", (chunk) => {
      if (forwardStderr) process.stderr.write(chunk);
    });
    child.on("error", (err) => resolve("SPAWN:" + err.message));
    child.on("close", (code) => resolve(code === null ? "CLOSED" : code));
  });
}

// 捕获 curl 的 -w 输出（stdout）+ 退出码
function spawnCurlCapture(args) {
  return new Promise((resolve) => {
    const { spawn } = childProc();
    const child = spawn("curl", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => { stdout += c.toString(); });
    child.stderr.on("data", (c) => { stderr += c.toString(); });
    child.on("error", (err) => resolve({ exitCode: "SPAWN:" + err.message, stdout: "", stderr: "" }));
    child.on("close", (code) => resolve({ exitCode: code === null ? "CLOSED" : code, stdout, stderr }));
  });
}

// 上传。
//
// ⚠️ 引擎 upload 的**末参是目标目录**，不是远端文件路径
//   （上游 internal/pcscommand/upload.go: RunUpload(localPaths, savePath, opt)，
//   且 SavePath = path.Clean(savePath + "/" + subSavePath) —— subSavePath 是
//   **本地文件相对目录**，所以落点是 <savePath>/<本地文件名>）。
//   此前 bdp put 把远端文件路径整个当末参传进去，于是
//   `bdp put a.pdf /文档/b.pdf` 实际落在 `/文档/b.pdf/a.pdf`，
//   而返回的 remote 还写着 `/文档/b.pdf` —— 位置对不上，Agent 拿着它去 bdp get 会扑空。
//
// 失败判定（此前只在 stdout 里找几种固定文案、且**不看退出码**，三种失败全报成功）：
//   ① 同名跳过：引擎默认同名策略 u_policy=skip，命中上游 ErrUploadFileExists
//      （"文件已存在"）并打印「…已存在…跳过」，**退出码 0**
//   ② 上传失败：失败表在 stdout，"上传失败文件数: N" 在 stderr，退出码 1
//   ③ 本地文件不存在/不可遍历：错误在 stderr（"遍历本地路径 … 错误" 或
//      "未检测到上传的文件"），退出码 1
//
// 返回 { local, remote, renamed, raw }；失败时抛带 reason/skipped/action 的 Error。
async function upload(localPath, remotePath) {
  const remote = String(remotePath || "").trim();
  if (!remote) throw new Error("远端路径不能为空");
  if (!localPath) throw new Error("本地路径不能为空");

  // 远端路径拆成「目录 + 文件名」
  const cleaned = remote.replace(/\/+$/, "");
  const slash = cleaned.lastIndexOf("/");
  const remoteDir = slash <= 0 ? "/" : cleaned.slice(0, slash);
  const remoteName = slash >= 0 ? cleaned.slice(slash + 1) : cleaned;
  const localName = path.basename(String(localPath).replace(/[\\/]+$/, ""));
  // 引擎按**本地文件名**落到目标目录；请求的文件名不同就要上传后再改名。
  const needRename = !!remoteName && !!localName && remoteName !== localName;

  // 引擎子命令用 "u"（upload 的简写，与既有实现一致）
  const r = await runPCSResultAsync(["u", localPath, remoteDir]);
  const out = r.output || "";
  const errOut = r.stderr || "";
  const all = out + "\n" + errOut;

  // ① 退出码非 0 → 引擎明确失败（本地文件不存在 / 遍历出错 / 上传失败统计）
  if (r.status !== 0) {
    const failCount = parseUploadFailedCount(all);
    const reason = firstEngineErrorLine(errOut) || firstEngineErrorLine(out) || ("引擎退出码 " + r.status);
    const e = new Error("上传失败：" + reason);
    e.reason = failCount !== null && failCount > 0 ? "upload-failed" : "engine-error";
    e.failedCount = failCount;
    e.action = "确认本地文件存在且可读、远端目录已存在后重试";
    e.raw = all.trim();
    throw e;
  }
  // ② 同名跳过：退出码 0，但**根本没有上传**（引擎默认同名策略是 skip，不覆盖）
  if (isUploadSkipped(all)) {
    const e = new Error("上传被跳过：远端已存在同名文件，引擎的默认同名策略是 skip（不覆盖）");
    e.reason = "skipped-existing";
    e.skipped = true;
    e.action = "如需覆盖：先删除远端同名文件（bdp rm <远端路径>），再重新上传";
    e.raw = all.trim();
    throw e;
  }
  // ③ 上传失败统计（失败表在 stdout、计数在 stderr）
  const failCount = parseUploadFailedCount(all);
  if (failCount !== null && failCount > 0) {
    const e = new Error("上传失败：" + failCount + " 个文件上传失败");
    e.reason = "upload-failed";
    e.failedCount = failCount;
    e.action = "看引擎输出里的失败文件列表；常见原因是文件名含非法字符或远端目录不存在";
    e.raw = all.trim();
    throw e;
  }

  // 成功：落点是 <remoteDir>/<localName>
  const uploaded = joinRemotePath(remoteDir, localName);
  const actualPath = needRename ? joinRemotePath(remoteDir, remoteName) : uploaded;
  if (needRename) {
    // 引擎 upload 不支持改名 —— 上传后 mv 一次
    const mvRes = await runPCSResultAsync(["mv", uploaded, actualPath]);
    const mvErr = detectEngineError(mvRes.output || "");
    if (mvErr || mvRes.status !== 0) {
      const e = new Error("上传成功但重命名失败：文件已落在 " + uploaded + "，目标名是 " + actualPath);
      e.reason = "rename-failed";
      e.action = "手动重命名：bdp mv " + uploaded + " " + actualPath;
      e.raw = ((mvRes.output || "") + "\n" + (mvRes.stderr || "")).trim();
      throw e;
    }
  }
  return {
    local: localPath,
    remote: actualPath,
    // savedPath：**真实落盘路径** —— 引擎 stdout 里那行「保存到网盘路径: X」
    // 实测会漏掉一层目录（提示 /中医/a.txt，实际落在 /中医/子目录/a.txt），
    // 调用方照提示去 get 会扑空 ⇒ 输出必须给真实路径。
    savedPath: actualPath,
    renamed: needRename,
    raw: rewriteEngineSavedPath(all.trim(), actualPath),
  };
}

/** 拼远端路径（根目录不产生 "//"）。 */
function joinRemotePath(dir, name) {
  const d = !dir || dir === "/" ? "" : String(dir).replace(/\/+$/, "");
  return (d ? d + "/" : "/") + String(name || "");
}

/**
 * 把引擎输出里的「保存到网盘路径: X」改写成**真实落盘路径**。
 *
 * 为什么必须改写而不是原样透传：百度引擎这一行会**吞掉一层目录**
 * （实测：提示 /中医/边界探针.txt，实际落在 /中医/2025版药典X测试/边界探针.txt）。
 * 原样透传 ⇒ agent 照提示路径去 get 必然扑空。
 */
function rewriteEngineSavedPath(text, actualPath) {
  if (!actualPath) return String(text || "");
  return String(text || "").replace(
    /(保存到网盘路径\s*[:：]\s*)(\S+)/g,
    (m, prefix) => prefix + actualPath
  );
}

// 引擎输出的失败计数："上传失败文件数: N"（上游 uploadFailureError）
function parseUploadFailedCount(text) {
  const m = String(text || "").match(/上传失败文件数[:：]\s*(\d+)/);
  return m ? parseInt(m[1], 10) : null;
}

// 同名跳过：命中上游 ErrUploadFileExists（"文件已存在"），或引擎同时打印了
// 「已存在」与「跳过」两个标记（实测输出形如「目标文件， X，已存在， 跳过」）。
function isUploadSkipped(text) {
  const s = String(text || "");
  if (/文件已存在/.test(s)) return true;
  return /已存在/.test(s) && /跳过/.test(s);
}

// 取引擎输出里第一行有信息量的错误行
function firstEngineErrorLine(text) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (const l of lines) {
    if (/错误|失败|error|Error|不存在|为空|非法/.test(l)) return l;
  }
  return lines[0] || "";
}

// mkdir 幂等：目录已存在（errno=31061）不算失败，返回 exists=true。
// 返回 { path, created, exists, raw }
async function mkdir(remotePath) {
  const r = await runPCSResultAsync(["mkdir", remotePath]);
  const raw = r.output;
  const err = detectEngineError(raw);
  if (err) {
    if (err.errno === 31061) {
      return { path: remotePath, created: false, exists: true, raw };
    }
    const e = new Error(err.message);
    if (err.errno !== null) e.errno = err.errno;
    e.engineRaw = err.raw;
    throw e;
  }
  // 引擎成功时输出「创建目录成功: <path>」（源码 internal/pcscommand/rm_mkdir.go）。
  // 缺这句就说明引擎没真正建成 —— 绝不能谎报「已创建」。
  if (!/创建目录成功/.test(raw)) {
    const e = new Error(
      "引擎未确认目录创建成功: " + (raw.trim() || r.stderr.trim() || "(无输出)")
    );
    e.engineRaw = raw;
    throw e;
  }
  return { path: remotePath, created: true, exists: false, raw };
}

// 删除一个或多个路径。逐个执行并汇总结果（单个失败不影响其余）。
// 返回 [{ path, ok, error?, errno?, raw }]
async function remove(remotePaths) {
  const paths = Array.isArray(remotePaths) ? remotePaths : [remotePaths];
  const results = [];
  for (const p of paths) {
    let r;
    try {
      r = await runPCSResultAsync(["rm", p]);
    } catch (e) {
      results.push({ path: p, ok: false, error: e.message, raw: "" });
      continue;
    }
    const raw = r.output;
    const err = detectEngineError(raw);
    if (err) {
      results.push({ path: p, ok: false, error: err.message, errno: err.errno, raw });
      continue;
    }
    if (/操作失败/.test(raw)) {
      results.push({ path: p, ok: false, error: "引擎报告删除失败", raw });
      continue;
    }
    // 引擎成功时输出「操作成功, 以下文件/目录已删除, 可在网盘文件回收站找回:」
    // （源码 internal/pcscommand/rm_mkdir.go）。缺这句 → 引擎没真删，不能谎报成功。
    if (!/操作成功/.test(raw)) {
      results.push({
        path: p,
        ok: false,
        error:
          "引擎未确认删除成功" +
          (r.status !== null && r.status !== 0 ? "（退出码 " + r.status + "）" : "") +
          ": " + (raw.trim().slice(0, 200) || "(无输出)"),
        raw,
      });
      continue;
    }
    results.push({ path: p, ok: true, raw });
  }
  return results;
}

// ── 容量分析 (du) ──────────────────────────────────────
//
// 百度没有服务端目录大小接口，只能递归 /api/list 求和。
// 并发遍历 + 深度限制 + 失败容忍；目录过多时给出部分结果与 failed 计数。

const DU_DEFAULT_DEPTH = 3;
const DU_DEFAULT_TOP = 15;
const DU_DEFAULT_CONCURRENCY = 8;
const DU_MAX_DEPTH = 8; // 深度上限（超过会被静默钳制，这里显式声明并在返回值里告知）

// 递归统计目录大小。
// 返回 { path, size, files, dirs, failed, children[], truncated, partial,
//        depthRequested, depthLimit, depthCapped, depthBase, depthMode, elapsedMs }
//
// ⚠️ 深度口径（审计第 8 条，2026-12-03 改）：**相对扫描根**，不是相对网盘根 "/"。
//   depthBase = 相对深度的起点（= 传入的目录），depthMode = "relative"。
//   depth=1 → 扫扫描根 + 它的直接子目录；depth=2 → 再往下多一层。
//   修前用的是**相对网盘根的绝对深度**（dirDepth），于是同一个 --depth 在 du 与
//   lib/dedup.js 的扫描里含义不同（dedup 一直是相对深度），用户"从传入目录往下数几层"
//   的直觉也对不上（`du /a/b --depth 1` 的预算被路径前缀吃光 → 只统计 /a/b 这一层）。
//   扫描根是 "/" 时两种口径等价（无回归）。
//
// partial=true 表示"因深度封顶导致 size 不完整"——
// 此时 size 会明显小于 bdp quota 的已用空间（实测 depth=3 时 598GB vs 6.64TB）。
async function du(dirPath, options = {}) {
  const requestedDepth = options.depth || DU_DEFAULT_DEPTH;
  const depth = Math.min(Math.max(1, requestedDepth), DU_MAX_DEPTH);
  const concurrency = Math.min(Math.max(1, options.concurrency || DU_DEFAULT_CONCURRENCY), 16);
  const top = Math.max(1, options.top || DU_DEFAULT_TOP);
  const root = dirPath && dirPath !== "/" ? dirPath.replace(/\/+$/, "") : "/";

  const result = {
    path: root,
    size: 0,
    files: 0,
    dirs: 0,
    failed: 0,
    children: [], // { path, size, files, dirs, capped, partial }
    truncated: false,   // top-N 截断了 children 列表
    partial: false,     // 深度封顶导致 size 不完整
    depthRequested: requestedDepth,
    depthLimit: depth,
    depthCapped: requestedDepth > depth,
    // 深度口径自报：基准目录 + 口径类型（调用方不会再按绝对深度理解 depthLimit）
    depthBase: root,
    depthMode: "relative",
    elapsedMs: 0,
  };
  const startedAt = Date.now();

  // 目录 → { size, files, children: Map<name, child> }
  const nodeFor = (p) => {
    let node = tree.get(p);
    if (!node) {
      node = { size: 0, files: 0, dirs: 0, children: new Map(), capped: false, partial: false };
      tree.set(p, node);
    }
    return node;
  };

  const tree = new Map();
  const pending = [root];
  let completed = 0;
  const failedDirs = [];
  let seenFiles = 0;

  async function worker() {
    for (;;) {
      const dir = pending.pop();
      if (dir === undefined) return;
      const node = nodeFor(dir);
      let ok = false;
      try {
        for (let page = 1; page <= 50; page++) {
          const data = await getFileListPage(dir, page);
          if (!data || data.errno !== 0 || !Array.isArray(data.list)) break;
          ok = true;
          const list = data.list;
          for (const item of list) {
            const isDir = item.isdir === 1 || item.isdir === "1";
            const size = Number(item.size) || 0;
            node.size += size;
            if (isDir) {
              node.dirs++;
              const childPath = (dir === "/" ? "" : dir) + "/" + item.server_filename;
              const childNode = nodeFor(childPath);
              node.children.set(item.server_filename, childNode); // 登记父子关系
              if (relDepth(childPath) <= depth) {
                pending.push(childPath);
              } else {
                // 深度封顶：不再下钻，只记录该子目录为独立叶子
                childNode.capped = true;
                childNode.partial = true;
              }
            } else {
              node.files++;
              seenFiles++;
            }
          }
          if (list.length < API_LIST_PAGE_SIZE) break;
        }
      } catch {
        // 网络异常 → 计入失败
      }
      completed++;
      if (!ok) failedDirs.push(dir);
      if (typeof options.onProgress === "function" && completed % 20 === 0) {
        options.onProgress({
          scannedDirs: completed,
          pending: pending.length,
          files: seenFiles,
          elapsedMs: Date.now() - startedAt,
        });
      }
    }
  }

  // 绝对深度（相对网盘根 "/"）—— 只用于聚合排序（子节点必须先于父节点算完）
  function dirDepth(p) {
    if (p === "/") return 0;
    return p.split("/").filter(Boolean).length;
  }

  /**
   * 相对**扫描根**的深度（root=0，直接子目录=1）—— 与 lib/dedup.js 的 relDepth 同一口径。
   *
   * 修前这里用的是 dirDepth（相对网盘根 "/" 的**绝对深度**）：同一个 --depth 在 du 与
   * dedup/index 扫描里含义不同（dedup 一直是相对深度），"从传入的目录往下数几层"的直觉
   * 也对不上。现在预算从传入的扫描根起算。
   */
  function relDepth(p) {
    if (!p || p === root) return 0;
    const base = root && root !== "/" ? root.replace(/\/+$/, "") : "";
    // 前缀匹配必须带分隔符：否则 /medsub/x 会被当成 /med 的子目录（越界扫描）
    const tail = base && (p === base || p.startsWith(base + "/")) ? p.slice(base.length) : p;
    return tail.split("/").filter(Boolean).length;
  }

  const workers = Array.from({ length: concurrency }, worker);
  await Promise.all(workers);

  // 汇总：自底向上把 children 的聚合大小并入父节点（深度降序 → 子节点 total 先算好）
  const sortedPaths = [...tree.keys()].sort((a, b) => dirDepth(b) - dirDepth(a));
  for (const p of sortedPaths) {
    const node = tree.get(p);
    let childTotal = 0;
    let anyPartial = false;
    for (const child of node.children.values()) {
      childTotal += child.total;
      node.files += child.files; // 文件/目录数同样聚合到父节点
      node.dirs += child.dirs;
      if (child.capped || child.partial) anyPartial = true;
    }
    node.total = node.size + childTotal;
    // partial 沿路径向上传播：只要有一个后代被封顶，父目录的 size 就不完整
    node.partial = node.partial || anyPartial;
    node.childList = [...node.children.entries()]
      .map(([name, c]) => ({
        name,
        path: (p === "/" ? "" : p) + "/" + name,
        size: c.total,
        files: c.files,
        dirs: c.dirs,
        capped: !!c.capped,                    // 该节点自身未被扫描（深度封顶）
        partial: !!(c.capped || c.partial),    // 其子树被封顶 → size 不完整
      }))
      .sort((a, b) => b.size - a.size);
  }

  const rootNode = tree.get(root);
  result.size = rootNode ? rootNode.total : 0;
  result.files = rootNode ? rootNode.files : 0;
  result.dirs = rootNode ? rootNode.dirs : 0;
  result.children = rootNode ? rootNode.childList.slice(0, top) : [];
  result.truncated = rootNode ? rootNode.childList.length > top : false;
  result.partial = rootNode ? !!rootNode.partial : false;
  result.failed = failedDirs.length;
  // 扫了多少目录 / 是不是**全部**失败 —— 「全部失败」必须能被判定：
  // 否则 du 会把「一个字节都没扫到」（接口全挂）当成「这个目录是空的」返回 ok=true。
  result.scannedDirs = completed;
  result.allFailed = completed > 0 && failedDirs.length >= completed;
  result.scanStatus = result.allFailed ? "failed" : failedDirs.length > 0 ? "partial" : "complete";
  result.elapsedMs = Date.now() - startedAt;
  return result;
}

// /api/list 单页（含 bdstoken，复用 getFileMetaWeb 的链路）
async function getFileListPage(dir, page) {
  const bdstoken = await http.getBdstoken();
  const url =
    `https://pan.baidu.com/api/list?order=name&desc=0&showempty=0&web=1` +
    `&page=${page}&num=${API_LIST_PAGE_SIZE}&dir=${encodeURIComponent(dir)}` +
    `&channel=chunlei&app_id=${http.APP_ID}&bdstoken=${encodeURIComponent(bdstoken)}`;
  return http.webJson(url);
}

module.exports = {
  trimTrailingPartialChar,  ls, search, lsEntries, searchEntries, cat, catDetailed, head, tail, grep, grepDetailed, peek,
  SIZE_SOURCE_WEB, SIZE_SOURCE_ENGINE, rewriteEngineSavedPath, joinRemotePath,
  md5File,
  runPCSAsync, runPCSResultAsync,
  download, upload, mkdir, remove, du,
  getDlink, getFileMeta, getFileMetaWeb, fetchRangeText,
  detectEngineError, decodeText, decodeTextWithEncoding,
};
