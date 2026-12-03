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
 * 检测「灾难性回溯」特征：被量词修饰的分组里**又含量词**。
 * 典型：(.+)+ / (a*)* / (a+)+ —— 匹配失败时会指数级回溯。
 *
 * 实现：扫一遍源码，用栈记住每个分组内是否已出现过量词；
 * 遇到量词时检查它所修饰的分组是否已含量词。
 * @param {string} pattern 正则源码（不含分隔符）
 * @returns {boolean} true = 有回溯风险
 */
function hasNestedQuantifier(pattern) {
  const src = String(pattern == null ? "" : pattern);
  const stack = [];
  let inClass = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === "\\") {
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
      stack.push({ hasQuant: false });
      continue;
    }
    if (ch === ")") {
      const g = stack.pop();
      if (!g) continue;
      const next = src[i + 1];
      if (g.hasQuant && next && "*+?{".indexOf(next) >= 0) return true;
      if (stack.length && g.hasQuant) stack[stack.length - 1].hasQuant = true;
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

module.exports = {
  SENSITIVE_BASENAMES,
  MAX_USER_REGEX_LENGTH,
  absLocal,
  isUnder,
  classifyLocalPath,
  assertSafeLocalUpload,
  assertSafeLocalWrite,
  assertNotRootRemotePath,
  hasNestedQuantifier,
  safeUserRegExp,
};
