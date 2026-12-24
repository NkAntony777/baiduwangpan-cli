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

const fs = require("fs");
const os = require("os");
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
  "id_ecdsa_sk",
  "id_ed25519_sk",
  "pcs_config.json",       // 引擎的登录态（账号列表含 BDUSS/STOKEN）
  "_netrc",
  ".pgpass",
  ".pypirc",
  ".credentials.json",
  "application_default_credentials.json",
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

// Windows 与 macOS 的默认文件系统大小写不敏感：~/.SSH 与 ~/.ssh 是同一个目录。
const CASE_INSENSITIVE = process.platform === "win32" || process.platform === "darwin";

/** 路径比较用的归一形式。 */
function foldPath(p) {
  const s = path.resolve(p);
  return CASE_INSENSITIVE ? s.toLowerCase() : s;
}

/** 路径是否位于 base 之下（含 base 本身）——Windows / macOS 下大小写不敏感。 */
function isUnder(base, target) {
  if (!base || !target) return false;
  const b = foldPath(base);
  const t = foldPath(target);
  if (t === b) return true;
  return t.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
}

/** 文件名归一：小写；Windows 上再去掉 ADS 后缀与结尾的点/空格（它们打开的是同一个文件）。 */
function foldName(name) {
  let s = String(name || "");
  if (process.platform === "win32") s = s.replace(/:.*$/, "").replace(/[. ]+$/, "");
  return s.toLowerCase();
}

/**
 * 解析真实路径（跟随符号链接），**不要求路径存在**：
 * 不存在的部分原样接在「最近的已存在祖先」的真实路径后面；
 * 悬空链接解析到它指向的位置（往悬空链接写入会在那里创建文件）。
 */
function realLocal(p) {
  // 先按**原样**解析：path.resolve 会把 "link/.." 按字面抵消，而系统打开它时
  // 走的是链接目标的上级 —— 两者可以是完全不同的位置。
  try { return fs.realpathSync.native(String(p)); } catch {}
  let cur = absLocal(p);
  let tail = [];
  for (let hops = 0; hops < 256; hops++) {
    try {
      return path.join(fs.realpathSync.native(cur), ...tail);
    } catch {}
    let link = null;
    try { link = fs.readlinkSync(cur); } catch {}
    if (link !== null) {
      cur = path.resolve(path.dirname(cur), link);
      continue;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail = [path.basename(cur), ...tail];
    cur = parent;
  }
  return absLocal(p);
}

// bdp 目录下装着凭证/身份的**子目录**：
//   engine/            —— 引擎自己的账号态（pcs_config.json，含登录态）
//   browser-profiles/  —— Chrome 的 cookie 库（浏览器登录的会话）
//   browser-profile/   —— 旧版本用的同一类目录
// 其余（downloads / index / cache）都是普通数据目录，允许读写 ——
// 默认下载落点 `<数据根>/downloads` 就在其中。
const SENSITIVE_SUBDIRS = ["engine", "browser-profiles", "browser-profile"];

// 这些目录名**出现在任何位置**都视为凭证目录（其他用户的主目录、备份副本同样算）。
// 只收不会在普通项目里出现的名字；.aws / .docker 之类只认主目录下的那一个。
const CREDENTIAL_DIR_NAMES = new Set([".ssh", ".gnupg", ".password-store"]);

// 主目录下的凭证目录（相对主目录；三个平台的位置都列出，不存在的不影响判断）
const HOME_CREDENTIAL_DIRS = [
  ".aws", ".azure", ".kube", ".docker",
  ".mozilla",
  ".local/share/keyrings", ".local/share/kwalletd",
  "Library/Keychains",
  "Library/Application Support/Firefox",
  "Library/Application Support/Google/Chrome",
  "Library/Application Support/Microsoft Edge",
];

// 配置根（~/.config、$XDG_CONFIG_HOME、%APPDATA%、%LOCALAPPDATA%）下的凭证目录
const CONFIG_CREDENTIAL_DIRS = [
  "BaiduPCS-Go", // 引擎默认配置目录：没有激活 profile 时登录态就在这里
  "gh", "GitHub CLI", "gcloud", "gnupg",
  "google-chrome", "chromium", "microsoft-edge", "BraveSoftware",
  "Google/Chrome/User Data", "Microsoft/Edge/User Data", "Mozilla/Firefox",
  "Microsoft/Credentials", "Microsoft/Protect", "Microsoft/Crypto", "Microsoft/Vault",
];

// 环境变量直接指定的凭证目录
const CREDENTIAL_DIR_ENV = ["BAIDUPCS_GO_CONFIG_DIR", "GNUPGHOME", "GH_CONFIG_DIR", "CLOUDSDK_CONFIG"];

// 主目录下的 shell 启动文件：常 export 着 token（不可上传），被写入则下次开终端就执行（不可写）
const HOME_SHELL_FILES = [
  ".bashrc", ".bash_profile", ".bash_login", ".bash_logout", ".bash_aliases", ".profile",
  ".zshrc", ".zshenv", ".zprofile", ".zlogin", ".zlogout",
  ".kshrc", ".cshrc", ".tcshrc", ".login",
];

// 只拦**写入**：内容不算凭证，但被替换后会自动执行命令或改变工具行为
const HOME_WRITE_FILES = [
  ".xprofile", ".xinitrc", ".xsession", ".xsessionrc", ".inputrc",
  ".gitconfig", ".vimrc", ".tmux.conf", ".curlrc", "_curlrc", ".wgetrc",
];
const HOME_WRITE_DIRS = [
  ".local/share/systemd", "Library/LaunchAgents",
  "Documents/PowerShell", "Documents/WindowsPowerShell",
];
const CONFIG_WRITE_DIRS = [
  "autostart", "systemd", "environment.d", "fish", "powershell", "git", "curlrc",
  "Microsoft/Windows/Start Menu/Programs/Startup",
];
const SYSTEM_WRITE_DIRS = process.platform === "win32"
  ? []
  : ["/etc", "/var/spool/cron", "/Library/LaunchAgents", "/Library/LaunchDaemons"];

/**
 * 当前环境下的受保护位置。每次调用都重新求值（环境变量可能在 require 之后才改）。
 * @param {object} [env]
 * @param {"upload"|"write"} [mode] write 额外包含启动/自启动位置
 * @returns {{path:string, real:string, reason:string}[]}
 */
function protectedLocations(env, mode) {
  const e = env || process.env;
  const home = os.homedir();
  const out = [];
  const add = (p, reason) => out.push({ path: path.resolve(p), real: realLocal(p), reason });

  const bdpDirs = new Set([paths.configDir(e), paths.homeDir(e), paths.defaultHomeDir()]);
  for (const dir of bdpDirs) {
    add(path.join(dir, "config.json"), "bdp 的配置文件（含 BDUSS/STOKEN）");
    for (const sub of SENSITIVE_SUBDIRS) add(path.join(dir, sub), "bdp 的凭证目录");
  }

  const configRoots = new Set([path.join(home, ".config")]);
  for (const k of ["XDG_CONFIG_HOME", "APPDATA", "LOCALAPPDATA"]) {
    const v = String(e[k] || "").trim();
    if (v && path.isAbsolute(v)) configRoots.add(path.resolve(v));
  }
  for (const name of CREDENTIAL_DIR_NAMES) add(path.join(home, name), "凭证目录");
  for (const d of HOME_CREDENTIAL_DIRS) add(path.join(home, d), "凭证目录");
  for (const root of configRoots) {
    for (const d of CONFIG_CREDENTIAL_DIRS) add(path.join(root, d), "凭证目录");
  }
  for (const k of CREDENTIAL_DIR_ENV) {
    const v = String(e[k] || "").trim();
    // 指到主目录或它的上级时不能整目录判敏感，否则什么文件都传不了；此时靠文件名拦
    if (v && path.isAbsolute(v) && !isUnder(v, home)) add(v, k + " 指定的凭证目录");
  }
  const shellDirs = new Set([home]);
  const zdot = String(e.ZDOTDIR || "").trim();
  if (zdot && path.isAbsolute(zdot)) shellDirs.add(path.resolve(zdot));
  for (const dir of shellDirs) {
    for (const f of HOME_SHELL_FILES) add(path.join(dir, f), "shell 启动文件");
  }

  if (mode === "write") {
    for (const f of HOME_WRITE_FILES) add(path.join(home, f), "启动/工具配置文件");
    for (const d of HOME_WRITE_DIRS) add(path.join(home, d), "自启动目录");
    for (const root of configRoots) {
      for (const d of CONFIG_WRITE_DIRS) add(path.join(root, d), "启动/工具配置目录");
    }
    const programData = String(e.ProgramData || e.PROGRAMDATA || "").trim();
    if (programData) add(path.join(programData, "Microsoft/Windows/Start Menu/Programs/Startup"), "自启动目录");
    for (const d of SYSTEM_WRITE_DIRS) add(d, "系统配置目录");
  }
  return out;
}

/** 路径里是否有一段是凭证目录名（.ssh / .gnupg …） */
function credentialDirSegment(p) {
  return path.resolve(p).split(/[\\/]+/).find((seg) => CREDENTIAL_DIR_NAMES.has(foldName(seg))) || "";
}

/** 目录、文件名规则之外的「位置」判定：给一个路径（原样 + 真实），返回命中原因或 ""。 */
function matchLocation(candidates, locations) {
  for (const c of candidates) {
    const seg = credentialDirSegment(c);
    if (seg) return "位于凭证目录内（" + seg + "）";
    for (const loc of locations) {
      if (isUnder(loc.path, c) || isUnder(loc.real, c)) return loc.reason + "（" + loc.path + "）";
    }
  }
  return "";
}

/**
 * 这个本地路径是不是「敏感路径」？路径**原样**与**解析符号链接之后**都要判。
 * 判定：(1) 文件名在敏感名单里（如 config.json / .env / id_rsa）；
 *       (2) 是凭证目录 / shell 启动文件，或位于其中；
 *       (3) mode="write" 时另外包括自启动目录与会改变工具行为的配置文件。
 * 只判这个路径本身；目录里装了什么由 assertSafeLocalUpload 扫描。
 * @param {string} p 本地路径
 * @param {object} [env] 环境变量（供测试注入）
 * @param {"upload"|"write"} [mode] 默认 upload
 * @returns {{sensitive:boolean, reason:string}}
 */
function classifyLocalPath(p, env, mode) {
  const target = absLocal(p);
  if (!target) return { sensitive: false, reason: "" };
  const candidates = [...new Set([target, realLocal(p == null ? "" : p)])];
  for (const c of candidates) {
    if (SENSITIVE_BASENAMES.has(foldName(path.basename(c)))) {
      return { sensitive: true, reason: "文件名属于凭证/身份类敏感文件（" + path.basename(c) + "）" };
    }
  }
  const reason = matchLocation(candidates, protectedLocations(env, mode));
  return { sensitive: !!reason, reason };
}

/** config.json 在普通项目里很常见：目录扫描时只有内容带网盘凭证字段才算敏感。 */
function configHoldsCredentials(file) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > 1024 * 1024) return false;
    return /"(bduss|stoken)"\s*:\s*"[^"]/i.test(fs.readFileSync(file, "utf-8"));
  } catch {
    return true; // 读不了就无法确认，按敏感处理
  }
}

/**
 * 扫描待上传目录，找出第一个敏感条目。
 * 引擎会递归上传并**跟随符号链接**，所以这里也跟随（按真实路径去重，不会死循环）。
 * @returns {string} 原因；没有敏感内容时返回 ""
 */
function findSensitiveInTree(root, env) {
  const locations = protectedLocations(env, "upload");
  const rootReal = realLocal(root);
  // 先看受保护位置是否就在这棵树里：上传整个主目录时不必扫完全盘
  for (const loc of locations) {
    if ((isUnder(rootReal, loc.real) || isUnder(root, loc.path)) && fs.existsSync(loc.path)) {
      return "目录内包含 " + loc.reason + "（" + loc.path + "）";
    }
  }
  const seen = new Set();
  const stack = [{ shown: absLocal(root), real: rootReal }];
  while (stack.length) {
    const dir = stack.pop();
    const key = foldPath(dir.real);
    if (seen.has(key)) continue;
    seen.add(key);
    // 顺着链接走出了这棵树：前面的「包含」检查管不到，这里逐项按位置再判
    const outside = !isUnder(rootReal, dir.real);
    let entries;
    try {
      entries = fs.readdirSync(dir.real, { withFileTypes: true });
    } catch (e) {
      return "无法检查子目录（" + dir.shown + "：" + (e.code || "读取失败") + "）";
    }
    for (const ent of entries) {
      const shown = path.join(dir.shown, ent.name);
      let real = path.join(dir.real, ent.name);
      let isDir = ent.isDirectory();
      const isLink = !isDir && !ent.isFile();
      if (isLink) {
        // 符号链接（或文件系统没给出类型）：看它最终指向什么
        real = realLocal(real);
        try { isDir = fs.statSync(real).isDirectory(); } catch { continue; } // 悬空链接，没有内容可传
      }
      if (isLink || outside) {
        const where = matchLocation([real], locations);
        if (where) return "目录内包含指向敏感位置的链接（" + shown + "）：" + where;
      }
      if (isDir) {
        if (CREDENTIAL_DIR_NAMES.has(foldName(ent.name))) return "目录内包含凭证目录（" + shown + "）";
        stack.push({ shown, real });
        continue;
      }
      for (const name of new Set([foldName(ent.name), foldName(path.basename(real))])) {
        if (!SENSITIVE_BASENAMES.has(name)) continue;
        if (name === "config.json" && !configHoldsCredentials(real)) continue;
        return "目录内包含凭证/身份类敏感文件（" + shown + "）";
      }
    }
  }
  return "";
}

/**
 * 护栏(1)：拒绝把本地敏感文件**上传**（凭证外泄）。
 * 目录会递归检查：里面有任何一个凭证文件/凭证目录就整体拒绝。
 * @throws {Error} 说明拒绝原因
 */
function assertSafeLocalUpload(p) {
  let why = classifyLocalPath(p, undefined, "upload").reason;
  if (!why) {
    let isDir = false;
    try { isDir = fs.statSync(String(p)).isDirectory(); } catch {}
    if (isDir) why = findSensitiveInTree(p);
  }
  if (!why) return true;
  const e = new Error(
    "拒绝上传敏感本地文件：" + why + "（" + p + "）。" +
    "上传会把它复制到网盘（可被分享/他人下载），等于凭证外泄。"
  );
  e.reason = "sensitive-local-upload";
  e.path = String(p);
  throw e;
}

function throwSensitiveWrite(p, why) {
  const e = new Error(
    "拒绝写入敏感本地路径：" + why + "（" + p + "）。" +
    "下载会覆盖或新建它，导致凭证/身份/启动文件被网盘内容替换。"
  );
  e.reason = "sensitive-local-write";
  e.path = String(p);
  throw e;
}

/**
 * 护栏(2)：拒绝把下载内容**写入**本地敏感文件（覆盖凭证、植入启动脚本）。
 * @throws {Error} 说明拒绝原因
 */
function assertSafeLocalWrite(p) {
  const c = classifyLocalPath(p, undefined, "write");
  if (c.sensitive) throwSensitiveWrite(p, c.reason);
  return true;
}

/**
 * 护栏(2)的目录版：下载**整棵目录树**到 dir 时，树里的名字全由远端决定，
 * 所以 dir 不能是任何受保护位置的上级（把远端的 ".config" 下载到主目录
 * 就能写进 ~/.config/autostart）。位置存在与否都算 —— 下载会新建它。
 * @throws {Error} 说明拒绝原因
 */
function assertSafeLocalTreeWrite(dir) {
  assertSafeLocalWrite(dir);
  const real = realLocal(dir);
  for (const loc of protectedLocations(undefined, "write")) {
    if (isUnder(dir, loc.path) || isUnder(real, loc.real)) {
      throwSensitiveWrite(dir, "目录下载可能写到 " + loc.reason + "（" + loc.path + "）");
    }
  }
  return true;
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
  assertSafeLocalTreeWrite,
  assertNotRootRemotePath,
  hasNestedQuantifier,
  safeUserRegExp,
  testRegexWithTimeout,
  scanLinesWithTimeout,
  testUserRegExpSync,
};