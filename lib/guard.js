// lib/guard.js — 安全护栏（第二批第 20 条）
//
// 为什么需要：
//   bdp 有三类「破坏性」操作此前没有任何护栏：
//     (1) bdp rm /（删网盘根目录）—— 一条命令抹掉整个网盘的文件视图；
//     (2) bdp put ~/.bdp/config.json /x（把凭证文件传上云端）——
//         以及 bdp get /x -o ~/.bdp/config.json（下载覆盖本地凭证文件）；
//     (3) 用户自带正则直接交给 RegExp —— 灾难性回溯（ReDoS）能把 CLI 卡死。
//   这些都不是「用户手滑」能解释的：Agent 拼路径、脚本批量处理时最容易踩到。
//
// 护栏口径：**宁可拒绝并说清原因**，不做「猜测用户意图」。

"use strict";

const path = require("path");
const { Worker } = require("node:worker_threads");
const paths = require("./paths");

// ── 本地敏感文件名 ──────────────────────────────────────────────
//
// 这些文件里装的是**凭证或身份**：BDUSS/STOKEN、npm token、SSH 私钥、
// 云凭据。一旦被上传到网盘（可被分享）或被下载覆盖到本地，等于凭证外泄。
const SENSITIVE_BASENAMES = new Set([
  "config.json",           // bdp 自己的配置（bduss/stoken/cookie）
  ".env",
  ".env.local",
  ".npmrc",
  ".netrc",
  ".git-credentials",
  "credentials",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  ".bash_history",
  ".zsh_history",
]);

// 护栏拒绝原因的全集（每个 e.reason 都必须登记在这里 —— test/audit-r3.test.js 会扫源码核对）。
// MCP 侧（lib/mcp.js 的 buildToolError）据此把拒绝映射成结构化的 user-error，而不是 -32000 未知错误。
const GUARD_REASONS = Object.freeze([
  "root-path",
  "sensitive-local-upload",
  "sensitive-local-write",
  "regex-too-long",
  "regex-redos",
  "regex-syntax",
  "regex-timeout",
  "regex-runtime",
]);

/** 绝对化一个本地路径（不要求它存在）。 */
function absLocal(p) {
  try {
    return path.resolve(String(p == null ? "" : p));
  } catch {
    return String(p == null ? "" : p);
  }
}

/** 路径是否位于 base 之下（含 base 本身）——Windows 下大小写不敏感。 */
function isUnder(base, target) {
  if (!base || !target) return false;
  const norm = (s) => (process.platform === "win32" ? s.toLowerCase() : s);
  const b = norm(path.resolve(base));
  const t = norm(path.resolve(target));
  if (t === b) return true;
  return t.startsWith(b + path.sep);
}

// bdp 数据根下的**子目录**里，有两个装的是凭证/身份，不能被写：
//   engine/         —— 引擎自己的账号态（pcs_config.json，含登录态）
//   browser-profiles/ —— Chrome 的 cookie 库（浏览器登录的会话）
// 其余（downloads / index / cache）都是普通数据目录，允许写入 ——
// 默认下载落点 `<数据根>/downloads` 就在其中（此前把整个配置目录判成敏感，
// 结果连默认下载目录都被自己拒掉了）。
const SENSITIVE_SUBDIRS = ["engine", "browser-profiles"];

/**
 * 这个本地路径是不是「敏感文件」？
 * 判定：(1) 文件名在敏感名单里（如 config.json / .env / id_rsa）；
 *       (2) 落在 bdp 的凭证子目录里（engine/ 与 browser-profiles/）。
 * @param {string} p 本地路径
 * @param {object} [env] 环境变量（供测试注入）
 * @returns {{sensitive:boolean, reason:string}}
 */
function classifyLocalPath(p, env) {
  const target = absLocal(p);
  if (!target) return { sensitive: false, reason: "" };
  const base = path.basename(target).toLowerCase();
  if (SENSITIVE_BASENAMES.has(base)) {
    return { sensitive: true, reason: "文件名属于凭证/身份类敏感文件（" + path.basename(target) + "）" };
  }
  const cfgDir = paths.configDir(env);
  for (const sub of SENSITIVE_SUBDIRS) {
    const dir = path.join(cfgDir, sub);
    if (isUnder(dir, target)) {
      return { sensitive: true, reason: "位于 bdp 的凭证目录内（" + dir + "）" };
    }
  }
  return { sensitive: false, reason: "" };
}

/**
 * 护栏(1)：拒绝把本地敏感文件**上传**（凭证外泄）。
 * @throws {Error} 说明拒绝原因
 */
function assertSafeLocalUpload(p) {
  const c = classifyLocalPath(p);
  if (!c.sensitive) return true;
  const e = new Error(
    "拒绝上传敏感本地文件：" + c.reason + "（" + p + "）。" +
    "上传会把它复制到网盘（可被分享/他人下载），等于凭证外泄。"
  );
  e.reason = "sensitive-local-upload";
  e.path = String(p);
  throw e;
}

/**
 * 护栏(2)：拒绝把下载内容**写入**本地敏感文件（覆盖凭证）。
 * @throws {Error} 说明拒绝原因
 */
function assertSafeLocalWrite(p) {
  const c = classifyLocalPath(p);
  if (!c.sensitive) return true;
  const e = new Error(
    "拒绝写入敏感本地路径：" + c.reason + "（" + p + "）。" +
    "下载会覆盖它，导致凭证/身份文件被网盘内容替换。"
  );
  e.reason = "sensitive-local-write";
  e.path = String(p);
  throw e;
}

/**
 * 护栏(3)：拒绝删除网盘根目录。
 * @param {string} remotePath 远端路径
 * @throws {Error} 说明拒绝原因
 */
function assertNotRootRemotePath(remotePath) {
  const raw = String(remotePath == null ? "" : remotePath).trim();
  const normalized = raw.replace(/\\/g, "/").replace(/\/+$/, "");
  // 空串 / "/" ⇒ 根目录
  if (normalized === "") {
    const e = new Error(
      "拒绝删除网盘根目录（/）。删根会清空整个网盘的文件视图，无法撤销。" +
        "请指定具体的文件或子目录路径。"
    );
    e.reason = "root-path";
    e.path = raw;
    throw e;
  }
  return true;
}

// ── 正则护栏（ReDoS）─────────────────────────────────────────────

/** 用户正则的长度上限 —— 超过基本不是「搜索」，而是攻击。 */
const MAX_USER_REGEX_LENGTH = 1000;

/**
 * 检测「灾难性回溯」特征 —— **两类**：
 *
 * A. 嵌套量词：被量词修饰的分组里**又含量词**。
 *    典型：(.+)+ / (a*)* / (a+)+
 *
 * B. 同层重叠交替 + 外层量词：分组里有 `|`，且**至少两个分支能匹配同一个串**，
 *    分组又被量词修饰（* / + / {n,}）。
 *    典型：(a|a)*b / (a|ab)*b / (a|)*b
 *
 *    为什么 B 必须单独查（复核实测）：旧实现只看「分组内含量词」，
 *    于是 `(a|a)*b` 被放行 —— 而它对 `'a'.repeat(50) + 'c'` 的匹配
 *    实测耗时 **87 秒**（进程被卡死）。可达路径真实存在：
 *    `bdp search --regex` 的客户端二次过滤，输入是**远端文件名**。
 *
 * 实现：把正则源码扫成一棵「分组 + 量词」的结构，再按上面两类判定。
 * @param {string} pattern 正则源码（不含分隔符）
 * @returns {boolean} true = 有回溯风险
 */
function hasNestedQuantifier(pattern) {
  const src = String(pattern == null ? "" : pattern);
  // 栈帧记录：分组体起始位置、是否含量词、顶层交替（|）的位置
  const stack = [];
  let inClass = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === String.fromCharCode(92)) {
      i++; // 跳过被转义的字符
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      continue;
    }
    if (ch === "(") {
      stack.push({ start: i + 1, hasQuant: false, altPos: [] });
      continue;
    }
    if (ch === ")") {
      const g = stack.pop();
      if (!g) continue;
      const next = src[i + 1];
      const quantified = !!next && "*+{".indexOf(next) >= 0;
      // A 类：嵌套量词（分组内含量词 + 分组本身被量词修饰）
      if (g.hasQuant && quantified) return true;
      // B 类：同层重叠交替 + 外层量词
      if (quantified && g.altPos.length > 0) {
        const body = src.slice(g.start, i);
        const branches = splitTopLevelAlternation(body, g.altPos);
        if (hasOverlappingBranches(branches.parts)) return true;
      }
      if (stack.length) {
        // 内层分组含量词 ⇒ 外层分组也算含量词（嵌套量词的传播）
        if (g.hasQuant) stack[stack.length - 1].hasQuant = true;
        // 内层分组的顶层交替也可能是外层的候选分支（(a|(b|c))* 形态）
        if (g.altPos.length > 0) {
          const inner = splitTopLevelAlternation(src.slice(g.start, i), g.altPos);
          stack[stack.length - 1].altPos.push.apply(stack[stack.length - 1].altPos, inner.positions);
        }
      }
      continue;
    }
    if (ch === "|") {
      // 记录当前分组的一个顶层交替分隔点。
      // 下标必须是**相对分组体**的（分组体 = src.slice(g.start, i)），
      // 否则切分时会把分支边界算偏 —— `(a|b)*` 会被误判成「有空分支」而误杀，
      // 而 `(a|ab)*` 反而漏网。
      if (stack.length) {
        const g = stack[stack.length - 1];
        g.altPos.push(i - g.start);
      }
      continue;
    }
    if ("*+?".indexOf(ch) >= 0) {
      if (stack.length) stack[stack.length - 1].hasQuant = true;
      continue;
    }
    if (ch === "{") {
      const close = src.indexOf("}", i);
      if (close > 0 && /^\{\d+(,\d*)?\}$/.test(src.slice(i, close + 1))) {
        if (stack.length) stack[stack.length - 1].hasQuant = true;
        i = close;
      }
      continue;
    }
  }
  return false;
}

/**
 * 按已记录的顶层 `|` 位置切分分组体 ⇒ 各分支文本。
 * @param {string} body 分组体源码
 * @param {number[]} altPos `|` 在 body 里的下标
 * @returns {{parts:string[], positions:number[]}}
 */
function splitTopLevelAlternation(body, altPos) {
  const parts = [];
  const positions = [];
  let prev = 0;
  for (const pos of altPos) {
    parts.push(body.slice(prev, pos));
    positions.push(prev);
    prev = pos + 1;
  }
  parts.push(body.slice(prev));
  return { parts, positions };
}

/**
 * 判断一组分支里是否存在**可匹配同一个串**的分支（重叠）。
 *
 * 判定口径（保守但有界）：
 *   · 任一分支能匹配空串 ⇒ 与任何分支都重叠；
 *   · 两个分支的**字面前缀**相同（其中一个是另一个的前缀）⇒ 重叠；
 *     例如 (a|ab) —— 匹配 "ab" 时两条路都通 ⇒ 指数级回溯；
 *   · 两个分支的**首字符集**有交集 ⇒ 视为重叠（无法静态排除歧义）。
 *
 * 宁可误杀也不放过：(a|a)*b 这类形态实测能把匹配拖到 87 秒。
 * @param {string[]} branches 分支文本
 * @returns {boolean}
 */
function hasOverlappingBranches(branches) {
  const list = (branches || []).map((b) => String(b));
  if (list.length < 2) return false;
  if (list.some((b) => canMatchEmpty(b))) return true;
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i];
      const b = list[j];
      const pa = literalPrefix(a);
      const pb = literalPrefix(b);
      // 字面前缀互为前缀 ⇒ 歧义
      if (pa && pb && (pa === pb || pa.startsWith(pb) || pb.startsWith(pa))) return true;
      // 首字符集有交集 ⇒ 无法静态排除歧义（保守判重叠）
      const fa = firstCharSet(a);
      const fb = firstCharSet(b);
      if (fa === "*" || fb === "*") return true;
      if (fa && fb && intersects(fa, fb)) return true;
    }
  }
  return false;
}

/** 分支能否匹配空串？（全由可选/零次量词组成 ⇒ 可空） */
function canMatchEmpty(branch) {
  const s = String(branch);
  if (s === "") return true;
  // 去掉所有「零次/可选」的量词后若还剩下必需内容 ⇒ 不可空
  const rest = s.replace(/\*|\?|\{0(,\d*)?\}/g, "");
  return rest.trim() === "";
}

/** 分支的字面前缀（连续的普通字符），取不到返回 "" */
function literalPrefix(branch) {
  const m = String(branch).match(/^[A-Za-z0-9_]+/);
  return m ? m[0] : "";
}

/** 分支可能的首字符集合；无法判定时返回 "*"（任意） */
function firstCharSet(branch) {
  const s = String(branch);
  if (s === "") return "";
  const m = s.match(/^\[([^\]]*)\]/);
  if (m) return m[1];
  const lit = s.match(/^[A-Za-z0-9_]/);
  if (lit) return lit[0];
  // 以 . 或其它元字符开头 ⇒ 可能是任意字符
  return "*";
}

/** 两个字符集合是否有交集 */
function intersects(a, b) {
  for (const ch of a) {
    if (b.indexOf(ch) >= 0) return true;
  }
  return false;
}
/**
 * 护栏(4)：编译用户正则前先做安全检查。
 * @param {string} pattern 用户写的正则
 * @param {string} [flags] 正则标志
 * @returns {RegExp}
 * @throws {Error} 危险正则 / 超长 / 语法错误
 */
function safeUserRegExp(pattern, flags) {
  const raw = String(pattern == null ? "" : pattern);
  if (raw.length > MAX_USER_REGEX_LENGTH) {
    const e = new Error(
      "正则过长（" + raw.length + " 字符，上限 " + MAX_USER_REGEX_LENGTH + "）。"
    );
    e.reason = "regex-too-long";
    throw e;
  }
  if (hasNestedQuantifier(raw)) {
    const e = new Error(
      "正则存在灾难性回溯风险（嵌套量词，如 (.+)+ / (a*)*）—— 会让匹配耗时指数级增长。" +
        "请改写为无嵌套量词的等价形式。"
    );
    e.reason = "regex-redos";
    throw e;
  }
  try {
    return new RegExp(raw, flags || "");
  } catch (err) {
    // 语法错误必须继续以 **SyntaxError** 抛出 ——
    // 既有调用方（lib/name-match.js 的 regex 模式）靠 `instanceof SyntaxError`
    // 区分「正则写错了」与「别的问题」。换成普通 Error 会让那些断言失效。
    const e = new SyntaxError(
      "正则语法错误：" + (err && err.message ? err.message : String(err))
    );
    e.reason = "regex-syntax";
    throw e;
  }
}


// ── 正则执行的超时兜底 ────────────────────────────────────────────
//
// 为什么静态启发式不够：
//   启发式只能覆盖**已知形态**（嵌套量词 / 同层重叠交替）。
//   真实的 ReDoS 形态千变万化（(a|ab)*c、(x+x+)+y、多层嵌套…），
//   静态分析必然有漏网 —— 而漏网的代价是**进程被卡死**（实测 87 秒）。
//   复核实测：new RegExp("(a|a)*b").test("a".repeat(50)+"c") 耗时 87 秒。
//
// 所以再加一层**执行超时**：把正则匹配放进 worker 线程，主线程设硬性截止时间，
// 超时即 terminate worker 并抛明确错误 —— 进程不再被挂死，
// 代价只是一次 worker 创建（约几毫秒）。
//
// 只对**用户正则**启用：内部正则（引擎输出解析等）不受影响。

/** 用户正则的单次执行超时（毫秒）—— 可用 BDP_REGEX_TIMEOUT_MS 调整。 */
const REGEX_TIMEOUT_MS = (() => {
  const n = parseInt(process.env.BDP_REGEX_TIMEOUT_MS, 10);
  return Number.isFinite(n) && n > 0 ? n : 2000;
})();

// worker 里的匹配脚本（eval 内联，避免多一个文件进 npm 包）
const WORKER_SRC = [
  "const {parentPort,workerData}=require('node:worker_threads');",
  "try{const re=new RegExp(workerData.source,workerData.flags);",
  "parentPort.postMessage({ok:true,matched:re.test(workerData.input)});}",
  "catch(e){parentPort.postMessage({ok:false,error:String(e&&e.message||e)});}",
].join("");

/**
 * 用**硬超时**执行一次用户正则匹配。
 *
 * 实现：worker 线程里跑匹配，主线程设 timer；
 *   到点仍未返回 ⇒ terminate worker ⇒ 抛「正则匹配超时」错误。
 *
 * @param {RegExp} regex 已编译的正则（须由 safeUserRegExp 产出）
 * @param {string} input 待匹配的文本
 * @param {{timeoutMs?:number}} [options]
 * @returns {Promise<boolean>} 匹配结果
 * @throws {Error} 超时（reason = "regex-timeout"）
 */
function testRegexWithTimeout(regex, input, options) {
  const opts = options || {};
  const timeoutMs = opts.timeoutMs || REGEX_TIMEOUT_MS;
  const source = regex.source;
  const flags = regex.flags;
  let worker = null;
  let timer = null;
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (worker) { worker.terminate(); worker = null; }
    };
    timer = setTimeout(() => {
      cleanup();
      const e = new Error(
        "正则匹配超时（超过 " + timeoutMs + "ms）—— 该正则可能存在灾难性回溯，已中止本次匹配。"
      );
      e.reason = "regex-timeout";
      reject(e);
    }, timeoutMs);
    if (timer.unref) timer.unref();
    try {
      worker = new Worker(WORKER_SRC, {
        eval: true,
        workerData: { source, flags, input: String(input) },
      });
    } catch (err) {
      cleanup();
      reject(err);
      return;
    }
    worker.on("message", (msg) => {
      cleanup();
      if (msg && msg.ok) resolve(!!msg.matched);
      else {
        const e = new Error("正则匹配失败: " + ((msg && msg.error) || "未知错误"));
        e.reason = "regex-runtime";
        reject(e);
      }
    });
    worker.on("error", (err) => {
      cleanup();
      reject(err);
    });
  });
}

// worker 里的「整段扫描」脚本：一次匹配一整批行，只回传命中下标。
// （grep 的输入是远端文件正文，单行最长可达 1MB ⇒ 必须在 worker 里跑，
//  否则主线程会被卡住 —— 静态启发式总有漏网的形态。）
const SCAN_WORKER_SRC = [
  "const {parentPort,workerData}=require('node:worker_threads');",
  "try{const re=new RegExp(workerData.source,workerData.flags);",
  "const hits=[];",
  "for(let i=0;i<workerData.lines.length;i++){",
  "  re.lastIndex=0;",
  "  if(re.test(workerData.lines[i])) hits.push(i);",
  "}",
  "parentPort.postMessage({ok:true,hits});}",
  "catch(e){parentPort.postMessage({ok:false,error:String(e&&e.message||e)});}",
].join("");

/**
 * 用**硬超时**扫描一批文本，返回命中行下标。
 *
 * @param {RegExp} regex 已编译的正则（须由 safeUserRegExp 产出）
 * @param {string[]} lines 待扫描的文本行
 * @param {{timeoutMs?:number}} [options]
 * @returns {Promise<number[]>} 命中的行下标
 * @throws {Error} 超时（reason = "regex-timeout"）
 */
function scanLinesWithTimeout(regex, lines, options) {
  const opts = options || {};
  const timeoutMs = opts.timeoutMs || REGEX_TIMEOUT_MS;
  const source = regex.source;
  const flags = regex.flags;
  let worker = null;
  let timer = null;
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (worker) { worker.terminate(); worker = null; }
    };
    timer = setTimeout(() => {
      cleanup();
      const e = new Error(
        "正则匹配超时（超过 " + timeoutMs + "ms）—— 该正则可能存在灾难性回溯，已中止本次扫描。"
      );
      e.reason = "regex-timeout";
      reject(e);
    }, timeoutMs);
    if (timer.unref) timer.unref();
    try {
      worker = new Worker(SCAN_WORKER_SRC, {
        eval: true,
        workerData: { source, flags, lines: lines.map((l) => String(l)) },
      });
    } catch (err) {
      cleanup();
      reject(err);
      return;
    }
    worker.on("message", (msg) => {
      cleanup();
      if (msg && msg.ok) resolve(msg.hits || []);
      else {
        const e = new Error("正则扫描失败: " + ((msg && msg.error) || "未知错误"));
        e.reason = "regex-runtime";
        reject(e);
      }
    });
    worker.on("error", (err) => {
      cleanup();
      reject(err);
    });
  });
}

// worker 里的「同步匹配」脚本：结果写进 SharedArrayBuffer，主线程用
// Atomics.wait 等它 —— 这样**同步** API 也能有硬超时。
const SYNC_WORKER_SRC = [
  "const {parentPort,workerData}=require('node:worker_threads');",
  "const ia=new Int32Array(workerData.sab);",
  "try{const re=new RegExp(workerData.source,workerData.flags);",
  "const m=re.test(workerData.input);",
  "Atomics.store(ia,1,m?1:0);",
  "Atomics.store(ia,0,1);",
  "Atomics.notify(ia,0);",
  "parentPort.postMessage({ok:true});}",
  "catch(e){Atomics.store(ia,0,2);Atomics.notify(ia,0);parentPort.postMessage({ok:false,error:String(e&&e.message||e)});}",
].join("");

/**
 * **同步**执行一次用户正则匹配，带硬超时。
 *
 * 为什么需要同步版：lib/name-match.js 的 matchesName 是公开的**同步** API，
 * 外部调用方（或将来的同步调用点）拿不到异步的 testRegexWithTimeout。
 * 静态启发式总有漏网形态（实测 a{1,9}×12 不被拦但执行 77 秒）——
 * 没有这层兜底，同步调用方仍会被挂死。
 *
 * 实现：worker 里跑匹配 + SharedArrayBuffer 通知 + 主线程 Atomics.wait 等；
 *   超时则 terminate worker 并抛错。
 *   （Atomics.wait 会阻塞主线程 —— 但这是**同步** API 的固有语义，
 *   而现状是「永久挂死」，比阻塞 timeoutMs 严重得多。）
 *
 * @param {RegExp} regex 已编译的正则（须由 safeUserRegExp 产出）
 * @param {string} input 待匹配的文本
 * @param {{timeoutMs?:number}} [options]
 * @returns {boolean} 匹配结果
 * @throws {Error} 超时（reason = "regex-timeout"）
 */
function testUserRegExpSync(regex, input, options) {
  const opts = options || {};
  const timeoutMs = opts.timeoutMs || REGEX_TIMEOUT_MS;
  const sab = new SharedArrayBuffer(8);
  const ia = new Int32Array(sab);
  let worker = null;
  try {
    worker = new Worker(SYNC_WORKER_SRC, {
      eval: true,
      workerData: {
        source: regex.source,
        flags: regex.flags,
        input: String(input),
        sab: sab,
      },
    });
  } catch (err) {
    throw err;
  }
  // slot0: 0=未完成 1=完成 2=出错；slot1: 匹配结果
  const res = Atomics.wait(ia, 0, 0, timeoutMs);
  const state = Atomics.load(ia, 0);
  if (res === "timed-out" || state === 0) {
    try { worker.terminate(); } catch {}
    const e = new Error(
      "正则匹配超时（超过 " + timeoutMs + "ms）—— 该正则可能存在灾难性回溯，已中止本次匹配。"
    );
    e.reason = "regex-timeout";
    throw e;
  }
  try { worker.terminate(); } catch {}
  if (state === 2) {
    const e = new Error("正则匹配失败");
    e.reason = "regex-runtime";
    throw e;
  }
  return Atomics.load(ia, 1) === 1;
}
module.exports = {
  SENSITIVE_BASENAMES,
  GUARD_REASONS,
  MAX_USER_REGEX_LENGTH,
  REGEX_TIMEOUT_MS,
  absLocal,
  isUnder,
  classifyLocalPath,
  assertSafeLocalUpload,
  assertSafeLocalWrite,
  assertNotRootRemotePath,
  hasNestedQuantifier,
  safeUserRegExp,
  testRegexWithTimeout,
  scanLinesWithTimeout,
  testUserRegExpSync,
};