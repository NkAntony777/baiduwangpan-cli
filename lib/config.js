const fs = require("fs");
const path = require("path");

// 目录布局的**唯一事实来源**在 lib/paths.js（第二批第 13 条：三个环境变量
// 此前各管一块、语义互相打架 —— BDP_HOME 只管索引、BDP_CONFIG_DIR 只管配置、
// BDP_CACHE_DIR 只管缓存，于是「指到 D 盘」并不能把全部数据带走）。
// 口径：BDP_CONFIG_DIR（配置）> BDP_HOME（数据根）> ~/.bdp；缓存落在数据根下。
const paths = require("./paths");

const CONFIG_DIR = paths.configDir();
const CONFIG_FILE = path.join(CONFIG_DIR, "config.json");

const PCS_BINARY_NAMES = ["BaiduPCS-Go.exe", "BaiduPCS-Go"];

// 认证相关字段：profile 只覆盖这些字段，pcsPath/ua/maxBytes 保持全局
const AUTH_KEYS = ["bduss", "stoken", "cookie", "webTransport", "browserProfile", "browserPort"];
// 凭证类字段：**不继承全局**（见 get() 的说明）。
// 单独列出来是因为「凭证」与「其它可覆盖字段」语义不同 ——
// webTransport 只是传输方式，profile 没写就用全局的；
// bduss/stoken 则是**账号身份**，profile 没写就是这个 profile 没登录。
const CREDENTIAL_KEYS = ["bduss", "stoken", "cookie"];

// ── profile 名白名单 ──────────────────────────────────────────────────
//
// 为什么这么严（三条都是审核实测过的真实故障）：
//   ① 危险名污染原型链：名为 __proto__ 的 profile 登录"成功"但凭证"丢失"
//      —— 写进普通对象时 __proto__ 走的是原型 setter，值根本没落到配置里。
//   ② profile 名会拼成引擎配置目录名 <config>/engine/<name>，
//      含路径分隔符会**逃逸出目录**（../）。
//   ③ 名字会进命令行与文档，空格/控制字符会让后续命令解析错位。
// 首字符必须是字母或数字 —— 这条同时挡掉了 __proto__ / _private 之类。
const PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// 语义上危险（会命中 Object.prototype 上的同名成员）的名字，显式拒绝。
const RESERVED_PROFILE_NAMES = new Set([
  "__proto__", "constructor", "prototype", "toString", "valueOf", "hasOwnProperty",
]);

// 引擎配置目录：**每个 profile 一个独立目录**。
//
// 为什么需要：BaiduPCS-Go 引擎只认**它自己的活动账号**（登录态存在引擎的
// pcs_config.json 里）。多个账号共用一个引擎配置目录时，后登录的会**覆盖**
// 前一个 —— 于是 `bdp --profile B rm` 实际删的是账号 A 的文件（写操作事故）。
// 给每个 profile 一个独立的 BAIDUPCS_GO_CONFIG_DIR，引擎账号就跟着 profile 隔离了。
//
// 无激活 profile 时返回**空串** —— 不注入该环境变量，沿用引擎自己的默认目录，
// 这样单账号用户的既有登录态不会因为升级而失效（兼容性考虑）。
const ENGINE_CONFIG_ROOT = path.join(CONFIG_DIR, "engine");

let lastLoadError = null;

// 读取配置。文件不存在 → 空配置（正常）。
// 文件存在但 JSON 解析失败 → 记录错误并返回空配置（不抛异常，否则用户连 bdp login 都跑不了），
// 但 save() 会拒绝写入 —— 防止一次无关的 --set 把用户的 BDUSS/STOKEN 覆盖抹掉且毫无告警。
function load() {
  try {
    const raw = fs.readFileSync(CONFIG_FILE, "utf-8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("根节点必须是 JSON 对象");
    }
    lastLoadError = null;
    return parsed;
  } catch (err) {
    if (err && err.code === "ENOENT") {
      lastLoadError = null;
      return {};
    }
    lastLoadError = err;
    return {};
  }
}

// 配置健康状态（供 bdp config 展示损坏告警）
function configHealth() {
  load();
  if (!lastLoadError) return { ok: true, file: CONFIG_FILE };
  return {
    ok: false,
    file: CONFIG_FILE,
    error: safeParseErrorText(lastLoadError),
  };
}

// JSON.parse 的报错会**带上原文片段**（Node 实测：
//   Unexpected token 'S', ...","stoken":SECRETSECR"... is not valid JSON）
// 而配置文件里装的就是 BDUSS/STOKEN —— 原样回显等于把凭证片段写进 stderr、
// `bdp config` 输出和 `bdp doctor --json` 信封。只保留错误类别，丢掉原文片段。
function safeParseErrorText(err) {
  const name = (err && err.name) || "Error";
  if (name === "SyntaxError") {
    return "配置文件不是合法的 JSON（" + name + "）；为避免泄露凭证，未回显解析器看到的原文片段";
  }
  return "配置文件读取失败（" + name + "）";
}

function save(cfg, opts = {}) {
  // 损坏的配置不能被静默覆盖：否则用户的凭证会被一次无关的 --set 抹掉。
  // opts.force 只给 bdp login 用（那是「我明确要重新登录」的场景）。
  if (!opts.force && fs.existsSync(CONFIG_FILE)) {
    const raw = fs.readFileSync(CONFIG_FILE, "utf-8");
    try {
      JSON.parse(raw);
    } catch (e) {
      const err = new Error(
        "配置文件已损坏（" + safeParseErrorText(e) +
        "），为避免覆盖你的凭证已拒绝写入：" + CONFIG_FILE +
        "。请先手动备份并修复该文件；若要强制重置，请先删除该文件再重试。"
      );
      err.code = "EBDP_CONFIG_CORRUPT";
      throw err;
    }
  }
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  // 原子写：先写同目录临时文件再 rename，避免写到一半掉电把配置写坏
  const tmp = CONFIG_FILE + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { encoding: "utf-8", mode: 0o600 });
  // ⚠️ 必须**在 rename 之前**收紧临时文件的 ACL：
  //   ① rename 不改 ACL —— 收紧临时文件等于收紧最终文件，一次 icacls 就够；
  //   ② 否则从写入临时文件到收紧最终文件之间有一个窗口，临时文件带着
  //      **继承来的弱 ACL**躺在磁盘上（内容是明文 BDUSS/STOKEN）。
  // Windows 上 mode:0o600 只影响只读位、**不收紧 ACL** —— 同机其他用户仍能读到
  // 明文 BDUSS/STOKEN。改用 icacls 显式去掉继承、只保留当前用户（尽力而为）。
  hardenOrWarn(tmp);
  try {
    fs.renameSync(tmp, CONFIG_FILE);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
  // 再收一次最终文件：覆盖「tmp 已被换掉」等边角情况。
  // 缓存按**文件身份**（inode+mtime+size）核对 —— rename 换了 inode 会自动重新收紧，
  // 不会再出现「同一进程第二次 save() 后 ACL 退回继承态」的回归。
  hardenOrWarn(CONFIG_FILE);
}

// ACL 收紧失败必须**可见**。
// 此前这里是 catch {} —— 静默吞掉：用户以为凭证已被保护，
// 实际上同机其他用户仍能读（Windows 上 mode:0o600 不收紧 ACL）。
// file-perm 内部对 icacls 失败已按路径告警一次；这里补的是
// 「调用本身就炸了」（例如模块缺失、权限异常）的情况。
function hardenOrWarn(target) {
  try {
    require("./file-perm").hardenFileMode(target);
  } catch (e) {
    try {
      process.stderr.write(
        "[WARN] ACL 收紧调用失败（" + ((e && e.message) || e) + "）：" + target +
        "\n       同机其他用户可能读到该文件内容（Windows 上 mode:0o600 不收紧 ACL）。\n"
      );
    } catch {}
  }
}

// 在目录内查找 BaiduPCS-Go 二进制：
//  1) 固定路径（postinstall 目标，如 node_modules/baiduwangpan-cli/BaiduPCS-Go.exe）
//  2) 版本子目录（如 BaiduPCS-Go-v4.0.2-windows-x64/BaiduPCS-Go.exe，
//     postinstall 失败后手动解压的常见位置）
function findPCSInDir(dir) {
  if (!dir) return null;
  for (const name of PCS_BINARY_NAMES) {
    const p = path.join(dir, name);
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
    } catch {}
  }
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.includes("BaiduPCS-Go")) continue;
    for (const name of PCS_BINARY_NAMES) {
      const p = path.join(dir, entry.name, name);
      try {
        if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
      } catch {}
    }
  }
  return null;
}

function findPCS() {
  // 1. 包根目录（postinstall 目标）：固定路径 + 版本子目录
  const pkgRoot = path.join(__dirname, "..");
  const found = findPCSInDir(pkgRoot);
  if (found) return found;
  // 2. 全局 node_modules 目录（含版本子目录）
  const nmGlobal = path.join(__dirname, "..", "..");
  const foundGlobal = findPCSInDir(nmGlobal);
  if (foundGlobal) return foundGlobal;
  // 3. Fallback to PATH
  return "BaiduPCS-Go";
}

function get() {
  const fileCfg = load();
  const profile = profileOf(fileCfg);
  const src = { ...fileCfg };
  // 是否有**激活的 profile** —— 注意用 activeProfileName 而不是 profileOf：
  // activeProfile 指向的条目缺失/畸形时，profileOf 返回 null，但**账号作用域**
  // 仍然是那个 profile（不能因此回落到全局账号）。
  const active = activeProfileName(fileCfg);
  if (profile) {
    // profile 只覆盖认证相关字段；pcsPath/ua/maxBytes 保持全局
    for (const key of AUTH_KEYS) {
      if (key in profile) src[key] = profile[key];
    }
  }
  // 凭证：激活 profile 时**只认 profile 自己的**，绝不继承全局。
  //
  // 为什么：profile 就是一个**独立的账号**。继承全局会造成两类假象 ——
  //   ① 空 profile（还没登录）却显示"已登录"，用户以为切好了账号；
  //   ② 只写了 bduss 的 profile 配上全局的 stoken → 两条凭证不配套，
  //      远端返回莫名其妙的鉴权错误，排查方向完全跑偏。
  const bduss = active
    ? (profile && profile.bduss) || ""
    : src.bduss || process.env.BDP_BDUSS || "";
  const stoken = active
    ? (profile && profile.stoken) || ""
    : src.stoken || process.env.BDP_STOKEN || "";
  const cookie = active
    ? (profile && profile.cookie) || ""
    : src.cookie || process.env.BDP_COOKIE || "";
  return {
    bduss: bduss,
    stoken: stoken,
    cookie: cookie,
    // 默认 native：Node 内置 fetch（异步真并发 + keep-alive）。
// curl 版用 spawnSync 同步阻塞事件循环，会让所有 --concurrency 失效
// （实测 8 worker 与 1 worker 耗时相同）。
// 两者业务语义经 7 个目录逐一比对确认 100% 一致。
webTransport: src.webTransport || "native",
    browserProfile: src.browserProfile || "",
    browserPort: parseInt(src.browserPort || "0", 10) || 0,
    pcsPath: resolvePcsPath(src),
    ua: src.ua || process.env.NETDISK_UA ||
      "netdisk;P2SP;3.0.0.8;netdisk;11.12.3;ANG-AN00;android-android;10.0;JSbridge4.4.0;jointBridge;1.1.0;",
    maxBytes: parseInt(src.maxBytes || process.env.BDP_MAX_CAT_BYTES || "1048576", 10),
    // 引擎配置目录（激活 profile 时 = <config>/engine/<profile>；否则空串 = 沿用引擎默认目录）
    engineConfigDir: engineConfigDir(active),
  };
}

// 引擎配置目录（按 profile 隔离）。名字非法时返回空串 —— 宁可沿用引擎默认目录，
// 也不能拼出一个逃逸出 <config>/engine 的路径。
function engineConfigDir(profileName) {
  const n = profileName ? String(profileName).trim() : "";
  if (!n) return "";
  if (RESERVED_PROFILE_NAMES.has(n) || !PROFILE_NAME_RE.test(n)) return "";
  return path.join(ENGINE_CONFIG_ROOT, n);
}

// pcsPath 解析顺序：config 文件 → 环境变量 BAIDUPCS_CMD → 自动发现。
// 兼容 1.1.0 升级丢路径问题：若 config 里存的绝对路径已失效（升级后旧包被替换），
// 自动回退到自动发现（findPCS 会搜版本子目录），避免 search/cat/get/grep 全部报
// "BaiduPCS-Go not found at: BaiduPCS-Go"。
// 引擎文件名校验：pcsPath 只允许指向 BaiduPCS-Go 引擎。
// 否则 `bdp config --set pcsPath <任意 exe>` 就成了任意可执行文件启动器。
function looksLikeEngine(p) {
  try {
    const base = path.basename(String(p || ""));
    // 必须**精确匹配**引擎文件名（允许版本/平台后缀，如 BaiduPCS-Go-v4.0.2-windows-x64.exe）。
    // 不能用前缀匹配 —— `BaiduPCS-GoX.exe` / `BaiduPCS-Gonevil.exe` 会被前缀放行，
    // 等于重新打开「任意 exe 启动器」这条路。
    return /^BaiduPCS-Go(-v[\d.]+)?(-[a-z0-9]+)*(\.exe)?$/i.test(base);
  } catch {
    return false;
  }
}

// 控制字符检测（含 CR/LF）：既防 HTTP 头注入，也让配置投毒无法瘫痪传输层。
function hasControlChars(s) {
  return /[\u0000-\u001F\u007F]/.test(String(s === null || s === undefined ? "" : s));
}

function resolvePcsPath(fileCfg) {
  const stored = fileCfg.pcsPath || process.env.BAIDUPCS_CMD || "";
  const auto = findPCS();
  if (stored && path.isAbsolute(stored)) {
    try {
      // 存在还不够：还得确实是 BaiduPCS-Go 引擎，否则回退到自动发现
      if (fs.existsSync(stored) && looksLikeEngine(stored)) return stored;
    } catch {}
    return auto; // 绝对路径已失效 → 自动发现
  }
  return stored || auto;
}

function set(key, value) {
  const cfg = load();
  cfg[key] = value;
  save(cfg);
}

function update(values) {
  save({ ...load(), ...values });
}

function setAuth(values) {
  const cfg = load();
  const name = activeProfileName(cfg);
  const prof = profileOf(cfg);
  if (name && prof) {
    // 激活 profile：只重写该 profile 的认证字段，全局字段与其他 profile 不受影响
    const merged = { ...prof };
    for (const key of AUTH_KEYS) delete merged[key];
    cfg.profiles[name] = { ...merged, ...values };
    save(cfg, { force: true });
    registerAuthSecrets(cfg);
    return;
  }
  // 无激活 profile：保持原语义，认证字段写在全局
  for (const key of AUTH_KEYS) {
    delete cfg[key];
  }
  // setAuth 只替换认证相关字段，保留 pcsPath/ua/maxBytes 等自定义配置（升级不丢 pcsPath）
  const next = { ...cfg, ...values };
  save(next, { force: true });
  registerAuthSecrets(next);
}

// 把刚写入的凭证登记到脱敏注册表 —— 写入后的凭证**立刻**能被
// sanitizeErrorMessage 打掉，不必等下一次读配置（惰性注册靠 mtime 失效，
// 但同一次进程内刚写完就出错时，惰性读到的可能是旧内容）。
function registerAuthSecrets(cfg) {
  try {
    const sanitize = require("./sanitize");
    if (!sanitize || typeof sanitize.registerSecret !== "function") return;
    for (const key of CREDENTIAL_KEYS) {
      if (cfg && typeof cfg[key] === "string") sanitize.registerSecret(cfg[key]);
    }
    const profiles = cfg && cfg.profiles;
    if (profiles && typeof profiles === "object" && !Array.isArray(profiles)) {
      for (const p of Object.values(profiles)) {
        if (!p || typeof p !== "object") continue;
        for (const key of CREDENTIAL_KEYS) {
          if (typeof p[key] === "string") sanitize.registerSecret(p[key]);
        }
      }
    }
  } catch {
    // 脱敏注册失败不得影响登录主流程
  }
}

function isLoggedIn() {
  const cfg = get();
  return !!(cfg.bduss && cfg.stoken);
}

// ---------- profile（多账号）----------
// 存储：config.json 内 "profiles": { "<name>": { 认证字段覆盖 } } + "activeProfile": "<name>"。
// 无 activeProfile 时一切行为与单账号完全一致（向后兼容）。

function activeProfileName(fileCfg = null) {
  const cfg = fileCfg || load();
  const name = cfg.activeProfile;
  return typeof name === "string" && name !== "" ? name : null;
}

// 返回激活 profile 的对象；activeProfile 未设置或对应条目缺失/畸形时返回 null
function profileOf(fileCfg) {
  const name = activeProfileName(fileCfg);
  if (!name) return null;
  const profiles = fileCfg.profiles;
  if (!profiles || typeof profiles !== "object" || Array.isArray(profiles)) return null;
  const p = profiles[name];
  if (!p || typeof p !== "object" || Array.isArray(p)) return null;
  return p;
}

// profile 名校验。非法名直接抛错 —— 不静默改名、不静默新建。
function assertProfileName(name) {
  const n = String(name === null || name === undefined ? "" : name).trim();
  if (!n) {
    const e = new Error("profile 名不能为空");
    e.code = "EBDP_PROFILE_INVALID_NAME";
    throw e;
  }
  if (RESERVED_PROFILE_NAMES.has(n) || !PROFILE_NAME_RE.test(n)) {
    const e = new Error(
      "profile 名非法：" + JSON.stringify(n) +
      "（只允许字母/数字/下划线/点/连字符，首字符必须是字母或数字，长度 1-64）"
    );
    e.code = "EBDP_PROFILE_INVALID_NAME";
    throw e;
  }
  return n;
}

// 切换当前 profile 并持久化；name 为空串/null/undefined 表示切回全局（等价 unsetProfile()）
//
// ⚠️ 语义变更（第一批缺陷修复）：**不存在的 profile 会报错**，不再"建一个空的并激活"。
// 此前 `bdp --profile 手误名` 会静默新建并激活一个空 profile —— 用户以为自己切到了
// 另一个账号，实际上所有命令都还在用全局账号（写操作打到**错误的账号**）。
// 现在要新建 profile 请走 ensureProfile（= bdp --profile <名> login）。
function useProfile(name) {
  if (name === undefined || name === null) return unsetProfile();
  const raw = String(name).trim();
  if (raw === "") return unsetProfile();
  const n = assertProfileName(raw);
  const cfg = load();
  const profiles =
    cfg.profiles && typeof cfg.profiles === "object" && !Array.isArray(cfg.profiles)
      ? cfg.profiles
      : {};
  // 必须用 hasOwnProperty 判断：`profiles["constructor"]` 会命中原型上的成员，
  // 用 `in`/直接取值会把"原型成员"误认成"用户建过这个 profile"。
  const existing = Object.prototype.hasOwnProperty.call(profiles, n) ? profiles[n] : undefined;
  if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
    const e = new Error(
      "profile 不存在：" + n +
      "（用 bdp profile list 查看已有的 profile；" +
      "要新建请用 bdp --profile " + n + " login --bduss <值> --stoken <值>）"
    );
    e.code = "EBDP_PROFILE_NOT_FOUND";
    throw e;
  }
  cfg.activeProfile = n;
  save(cfg);
  return n;
}

// 确保 profile 存在（不存在则新建）并激活。
// 只有"显式登录"才允许建号 —— `bdp --profile X login` 走这里。
function ensureProfile(name) {
  const n = assertProfileName(name);
  const cfg = load();
  if (!cfg.profiles || typeof cfg.profiles !== "object" || Array.isArray(cfg.profiles)) {
    cfg.profiles = {};
  }
  if (
    !Object.prototype.hasOwnProperty.call(cfg.profiles, n) ||
    !cfg.profiles[n] ||
    typeof cfg.profiles[n] !== "object" ||
    Array.isArray(cfg.profiles[n])
  ) {
    cfg.profiles[n] = {};
  }
  cfg.activeProfile = n;
  save(cfg);
  return n;
}

// 切回全局：删除 activeProfile；未激活时不做任何写操作
function unsetProfile() {
  const cfg = load();
  if (!("activeProfile" in cfg)) return null;
  delete cfg.activeProfile;
  save(cfg);
  return null;
}

// 当前 profile 名（无 → null）
function getProfile() {
  return activeProfileName();
}

// [{ name, bduss? }]，按配置文件中的存储顺序
//
// ⚠️ bduss 一律**掩码**输出（"***set***"）。BDUSS 就是完整的网盘会话凭据，
// 而 `bdp profile list --json` 是 SKILL.md 推荐 Agent 优先调用的接口 ——
// 此前这里吐明文，等于每次调用都把密钥写进 Agent 上下文 / 上游 LLM 日志。
// 口径与 whoami / login / config 一致。
function listProfiles() {
  const cfg = load();
  const profiles = cfg.profiles;
  if (!profiles || typeof profiles !== "object" || Array.isArray(profiles)) return [];
  const out = [];
  for (const [name, p] of Object.entries(profiles)) {
    if (!p || typeof p !== "object" || Array.isArray(p)) continue;
    const entry = { name };
    if (p.bduss) entry.bduss = "***set***";
    out.push(entry);
  }
  return out;
}

// ── config --set 可写入的键（白名单）────────────────────────────
// 凭证类（bduss/stoken/cookie）**不在此列**：它们必须走 bdp login，
// 以保证同时更新引擎登录态与配置；用 --set 写会绕过这套同步。
// browserProfile/browserPort 同理（与登录态绑定）。
const CONFIG_SETTABLE = {
  webTransport: {
    values: ["curl", "native", "browser"],
    describe: "Web API 传输模式：curl(同步,每次 fork curl) | native(异步 fetch,真并发) | browser(调试用)",
  },
  maxBytes: {
    type: "integer",
    min: 1024,
    max: 64 * 1024 * 1024,
    describe: "单次读取的最大字节数",
  },
  ua: {
    type: "string",
    describe: "User-Agent（百度 dlink 对 UA 敏感）",
  },
  pcsPath: {
    type: "path",
    describe: "BaiduPCS-Go 引擎路径（失效时自动回退到自动发现）",
  },
};

const CONFIG_SECRET_KEYS = ["bduss", "stoken", "cookie", "browserProfile", "browserPort"];

/**
 * 校验并转换 --set 的值。
 * @returns {{ ok: true, value: any } | { ok: false, error: string }}
 */
function validateConfigValue(key, raw) {
  // 用 Object.hasOwn 判定：直接 CONFIG_SETTABLE[key] 会命中 Object.prototype 的继承键
  // （如 __proto__ / toString / constructor），让白名单形同虚设。
  const spec = Object.hasOwn(CONFIG_SETTABLE, key) ? CONFIG_SETTABLE[key] : null;
  if (!spec) {
    return {
      ok: false,
      error:
        "未知配置项: " + key +
        "（可设置：" + Object.keys(CONFIG_SETTABLE).join(", ") + "）",
    };
  }
  if (spec.values) {
    if (!spec.values.includes(raw)) {
      return {
        ok: false,
        error:
          "取值非法: " + key + " = " + raw +
          "（可选：" + spec.values.join(" | ") + "）",
      };
    }
    return { ok: true, value: raw };
  }
  if (spec.type === "integer") {
    const n = parseInt(raw, 10);
    if (!Number.isFinite(n) || String(n) !== String(raw).trim()) {
      return { ok: false, error: "取值必须是整数: " + key + " = " + raw };
    }
    if (spec.min && n < spec.min) {
      return { ok: false, error: "取值过小（最小 " + spec.min + "）: " + key + " = " + raw };
    }
    if (spec.max && n > spec.max) {
      return { ok: false, error: "取值过大（最大 " + spec.max + "）: " + key + " = " + raw };
    }
    return { ok: true, value: n };
  }
  if (spec.type === "path") {
    if (!raw || !raw.trim()) {
      return { ok: false, error: "路径不能为空: " + key };
    }
    // pcsPath 只能指向 BaiduPCS-Go 引擎：否则 --set pcsPath 就成了任意可执行文件启动器。
    if (!looksLikeEngine(raw)) {
      return {
        ok: false,
        error:
          "引擎文件名必须以 BaiduPCS-Go 开头（拒绝指向任意可执行文件）: " + raw,
      };
    }
    return { ok: true, value: raw };
  }
  if (!raw || !raw.trim()) {
    return { ok: false, error: "取值不能为空: " + key };
  }
  // 拒绝控制字符：含 CR/LF 的 ua 会让 HTTP 头非法，导致整个传输层静默瘫痪。
  if (hasControlChars(raw)) {
    return { ok: false, error: "取值不能包含控制字符（如换行、回车）: " + key };
  }
  return { ok: true, value: raw };
}

/**
 * 设置一个配置项（带白名单与值校验）。
 * @param {string} key
 * @param {string} raw
 * @returns {{ ok: true, value: any, previous: any } | { ok: false, error: string }}
 */
function setConfig(key, raw) {
  const v = validateConfigValue(key, raw);
  if (!v.ok) return v;
  const cfg = load();
  // profile 激活时，认证类字段（webTransport 等）由 profile 覆盖 ——
  // 只写全局是**静默空操作**（命令报成功，但实际值纹丝不动）。
  // 因此这类键必须写进当前 profile。
  const name = activeProfileName(cfg);
  const prof = profileOf(cfg);
  if (name && prof && AUTH_KEYS.includes(key)) {
    cfg.profiles[name] = { ...prof, [key]: v.value };
    save(cfg);
    return { ok: true, value: v.value, previous: prof[key], scope: "profile:" + name };
  }
  const previous = cfg[key];
  cfg[key] = v.value;
  save(cfg);
  return { ok: true, value: v.value, previous, scope: "global" };
}

module.exports = { get, set, update, setConfig, validateConfigValue, CONFIG_SETTABLE, CONFIG_SECRET_KEYS, setAuth, load, save, isLoggedIn, useProfile, ensureProfile, unsetProfile, getProfile, listProfiles, findPCS, findPCSInDir, resolvePcsPath, configHealth, hasControlChars, looksLikeEngine, engineConfigDir, PROFILE_NAME_RE, CONFIG_DIR, CONFIG_FILE, ENGINE_CONFIG_ROOT };
