const { spawn, execSync, execFile } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");
const http = require("http");
const net = require("net");
const crypto = require("crypto");

const config = require("./config");

const PAN_HOME = "https://pan.baidu.com/disk/main";
const APP_ID = "250528";

// ── 浏览器 profile 目录（**每个账号一个，互不共享**）────────────────────
//
// 为什么必须按账号隔离（2026-12-03 第二批审计第 19 条）：
//   Chrome 的 cookie / 登录态就落在 user-data-dir 里。此前**所有 profile 共用**
//   同一个 user-data-dir（~/.bdp/browser-profile）—— 于是第二个账号登录时读到的
//   是第一个账号的 cookie（**账号串味**）。这不是体验问题，是凭证隔离缺陷。
//
// 目录布局（落在**既有的数据根**里，与 config.json 同级）：
//   <data-root>/browser-profiles/<profile 名>   ← 每个 profile 一个
//   <data-root>/browser-profiles/default       ← 无激活 profile（全局账号）
//
// data-root 与 lib/config.js 同源（BDP_CONFIG_DIR || ~/.bdp）。
// 绝不写到用户主目录之外的散落位置 —— 那些地方既不受控、也不受清理钩子管。
const BROWSER_PROFILE_ROOT_NAME = "browser-profiles";
const GLOBAL_PROFILE_DIR_NAME = "default";

// 调试端口重试上限：端口被占用就换一个端口重试（不是试一次就放弃）
const MAX_PORT_ATTEMPTS = 5;

// 危险名（会命中 Object.prototype 上的同名成员）—— 与 lib/config.js 的
// RESERVED_PROFILE_NAMES 同口径（config.js 未导出该集合，这里镜像一份）。
const RESERVED_PROFILE_NAMES = new Set([
  "__proto__", "constructor", "prototype", "toString", "valueOf", "hasOwnProperty",
]);

let activeSession = null;
let disconnectTimer = null;
let foreignDirWarned = false;

function findBrowser() {
  const candidates = [];

  if (os.platform() === "win32") {
    const programFiles = [
      process.env.PROGRAMFILES || "C:\\Program Files",
      process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)",
      process.env.LOCALAPPDATA || "",
    ];
    for (const pf of programFiles) {
      candidates.push(path.join(pf, "Google\\Chrome\\Application\\chrome.exe"));
      candidates.push(path.join(pf, "Microsoft\\Edge\\Application\\msedge.exe"));
    }
  }

  if (os.platform() === "darwin") {
    candidates.push("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
    candidates.push("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge");
  }

  for (const name of [
    "google-chrome", "chromium", "chromium-browser",
    "microsoft-edge", "microsoft-edge-stable", "microsoft-edge-beta", "microsoft-edge-dev",
    "chrome",
  ]) {
    try {
      const out = execSync(`command -v ${name}`, { stdio: "pipe" }).toString().trim();
      if (out) candidates.push(out);
    } catch {}
  }

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function httpRequest(url, method = "GET") {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method }, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => resolve(data));
    });
    req.setTimeout(2000, () => req.destroy(new Error("DevTools request timed out")));
    req.on("error", reject);
    req.end();
  });
}

async function getDevToolsVersion(port) {
  const raw = await httpRequest(`http://127.0.0.1:${port}/json/version`);
  const version = JSON.parse(raw);
  if (!version.webSocketDebuggerUrl || !/Chrome|Chromium|Edg/i.test(version.Browser || "")) {
    throw new Error("The configured DevTools port is not a Chromium browser");
  }
  return version;
}

async function waitForDevTools(port, timeoutMs, proc) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      return await getDevToolsVersion(port);
    } catch (e) {
      // 浏览器进程已经退出 —— 分两种情况，**不能混为一谈**：
      //   code=0  Windows 上 chrome.exe 启动器在「该 user-data-dir 已被占用」时
      //           会把命令行**交棒**给已有实例并立刻以 0 退出 ⇒ 浏览器其实活着
      //           （监听在**它自己的**端口上），这不是「起不来」。
      //   code≠0  真的崩了 → 立刻失败，别空等 15 秒。
      if (proc && proc.exitCode !== null && proc.exitCode !== undefined) {
        if (proc.exitCode === 0) {
          const err = new Error(
            `浏览器启动器已退出（code=0）—— 同一 profile 的浏览器可能已在运行（Windows 交棒）`
          );
          err.handoff = true;
          throw err;
        }
        throw new Error(`浏览器进程已退出（code=${proc.exitCode}），DevTools 未就绪`);
      }
    }
    await delay(300);
  }
  throw new Error("DevTools 启动超时");
}

async function listTabs(port) {
  return JSON.parse(await httpRequest(`http://127.0.0.1:${port}/json/list`));
}

async function openTab(port, url) {
  const encoded = encodeURIComponent(url);
  return JSON.parse(await httpRequest(`http://127.0.0.1:${port}/json/new?${encoded}`, "PUT"));
}

function getWebSocketImpl() {
  if (typeof WebSocket !== "undefined") return WebSocket;
  try {
    return require("ws");
  } catch {
    throw new Error("Browser login requires Node.js 22.16+ or the optional 'ws' package");
  }
}

class CDPClient {
  constructor(wsUrl) {
    const WebSocketImpl = getWebSocketImpl();
    this.ws = new WebSocketImpl(wsUrl);
    this.id = 0;
    this.pending = new Map();
  }

  connect() {
    return new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = () => reject(new Error("WebSocket 连接失败"));
      this.ws.onclose = () => {
        for (const pending of this.pending.values()) {
          pending.reject(new Error("DevTools connection closed"));
        }
        this.pending.clear();
      };
      this.ws.onmessage = (event) => {
        const raw = typeof event.data === "string" ? event.data : event.data.toString();
        const msg = JSON.parse(raw);
        if (msg.id && this.pending.has(msg.id)) {
          const pending = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) pending.reject(new Error(msg.error.message));
          else pending.resolve(msg.result);
        }
      };
    });
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    try { this.ws.close(); } catch {}
  }
}

function randomPort() {
  return 9000 + Math.floor(Math.random() * 2000);
}

// ── 浏览器 profile 目录解析（每个账号一个）────────────────────────────

/**
 * 数据根：与 lib/config.js 同源 —— config.json 所在目录
 * （BDP_CONFIG_DIR || ~/.bdp）。浏览器 profile 目录必须与它同级，
 * 不能写到用户主目录之外的散落位置。
 */
function dataRoot() {
  if (config && typeof config.CONFIG_DIR === "string" && config.CONFIG_DIR.trim()) {
    return config.CONFIG_DIR;
  }
  const env = process.env.BDP_CONFIG_DIR;
  if (typeof env === "string" && env.trim()) return env;
  return path.join(os.homedir(), ".bdp");
}

/** 所有账号的浏览器 profile 目录的根（<data-root>/browser-profiles）。 */
function browserProfileRoot() {
  return path.join(dataRoot(), BROWSER_PROFILE_ROOT_NAME);
}

/**
 * profile 名能否安全用作目录名 —— 与 lib/config.js 同口径的严格性：
 *   · 复用 config.js 的 PROFILE_NAME_RE（首字符必须是字母/数字，长度 1-64，
 *     不含路径分隔符 → 天然挡掉 ../ 与 ..\）；
 *   · 额外拒绝危险名（__proto__ / constructor / …）。
 */
function isSafeProfileName(name) {
  const n = String(name === null || name === undefined ? "" : name).trim();
  if (!n) return false;
  if (RESERVED_PROFILE_NAMES.has(n)) return false;
  if (!config.PROFILE_NAME_RE.test(n)) return false;
  // 兜底：目录名里不得出现路径分隔符或父目录引用
  if (n.includes("/") || n.includes("\\")) return false;
  if (n === "." || n === "..") return false;
  return true;
}

/**
 * profile 名 → 该账号**自己的**浏览器 profile 目录。
 *
 * · 同一个 profile 永远映射到同一个目录 → 重复登录复用登录态（不会新建目录冲掉 cookie）；
 * · 不同 profile 一定落在不同目录 → 账号之间 cookie 不串味；
 * · 非法名（../、路径分隔符、控制字符…）**绝不**拼进路径：改用不可逆摘要做目录名，
 *   并且最后再兜底校验一次「结果必须在根目录内」。
 */
function browserProfileDir(profileName) {
  const root = browserProfileRoot();
  const raw = profileName === null || profileName === undefined ? "" : String(profileName).trim();
  let segment;
  if (!raw) {
    segment = GLOBAL_PROFILE_DIR_NAME; // 全局账号（无激活 profile）
  } else if (isSafeProfileName(raw)) {
    segment = raw;
  } else {
    segment =
      "invalid-" + crypto.createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 16);
  }
  const dir = path.join(root, segment);
  const rel = path.relative(root, dir);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    const e = new Error("浏览器 profile 目录越界（profile 名非法）：" + JSON.stringify(raw));
    e.code = "EBDP_PROFILE_INVALID_NAME";
    throw e;
  }
  return dir;
}

/** 路径比较（Windows 大小写不敏感）。 */
function samePath(a, b) {
  if (!a || !b) return false;
  const x = path.resolve(String(a));
  const y = path.resolve(String(b));
  if (process.platform === "win32") return x.toLowerCase() === y.toLowerCase();
  return x === y;
}

/** 读配置快照（读盘失败 → 空对象，绝不抛）。 */
function readConfigSnapshot() {
  try {
    const cfg = config.load();
    return cfg && typeof cfg === "object" ? cfg : {};
  } catch {
    return {};
  }
}

/**
 * 当前账号**自己**记录的浏览器会话绑定（端口 + 目录）。
 *
 * ⚠ 激活 profile 时**只认这个 profile 自己条目里的**绑定 —— 绝不能回退到全局
 *   （config.get() 会回退）。否则一个刚建、还没登录的 profile 会去接管
 *   **全局账号**正在跑的浏览器 —— 又一次账号串味。
 */
function ownBrowserBinding(cfg, activeName) {
  const empty = { port: 0, profileDir: "" };
  if (!cfg || typeof cfg !== "object") return empty;
  if (!activeName) {
    return {
      port: Number(cfg.browserPort) || 0,
      profileDir: typeof cfg.browserProfile === "string" ? cfg.browserProfile : "",
    };
  }
  const profiles = cfg.profiles;
  if (!profiles || typeof profiles !== "object" || Array.isArray(profiles)) return empty;
  if (!Object.prototype.hasOwnProperty.call(profiles, activeName)) return empty;
  const p = profiles[activeName];
  if (!p || typeof p !== "object" || Array.isArray(p)) return empty;
  return {
    port: Number(p.browserPort) || 0,
    profileDir: typeof p.browserProfile === "string" ? p.browserProfile : "",
  };
}

/** 一次性的告警：调用方给的目录不属于当前账号，已忽略。 */
function warnForeignProfileDir(dir) {
  if (foreignDirWarned) return;
  foreignDirWarned = true;
  try {
    process.stderr.write(
      "[WARN] 已忽略不属于当前账号的浏览器 profile 目录（可能是别的账号的，用它会串 cookie）：" +
        dir + "\n"
    );
  } catch {}
}

/**
 * 解析「本次操作属于哪个账号、用哪个浏览器目录、能不能复用已开的浏览器」。
 *
 * @param {{profileName?:string|null, profileDir?:string, port?:number|string}} options
 * @returns {{name:string|null, dir:string, attachPort:number, binding:{port:number, profileDir:string}}}
 */
function resolveAccountContext(options = {}) {
  const cfg = readConfigSnapshot();
  const activeName =
    typeof cfg.activeProfile === "string" && cfg.activeProfile.trim() ? cfg.activeProfile.trim() : null;
  const name =
    options.profileName !== undefined && options.profileName !== null
      ? String(options.profileName).trim()
      : activeName;

  const dir = browserProfileDir(name);
  // 绑定按**本次操作的账号**取（正常情况下 name === activeName）
  const binding = ownBrowserBinding(cfg, name);

  // 调用方传进来的目录：只认「就是本账号目录」的那一个。
  // 旧版本所有账号共用的那个目录一律忽略 —— 用它就是账号串味。
  const requestedDir = typeof options.profileDir === "string" ? options.profileDir.trim() : "";
  if (requestedDir && !samePath(requestedDir, dir)) warnForeignProfileDir(requestedDir);

  // 可复用的端口：必须是我们**自己**记录的（记录目录 == 本账号目录），
  // 否则那个端口上跑的可能是**别的账号**的浏览器 —— 不能接管。
  const bindingIsOurs = !!binding.profileDir && samePath(binding.profileDir, dir);
  const requestedPort = Number(options.port) || 0;
  let attachPort = 0;
  if (bindingIsOurs) {
    if (requestedPort) attachPort = requestedPort === binding.port ? requestedPort : 0;
    else attachPort = binding.port;
  }
  return { name: name || null, dir: dir, attachPort: attachPort, binding: binding };
}

function launchBrowser(browser, profileDir, port, { minimized = false } = {}) {
  fs.mkdirSync(profileDir, { recursive: true });
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-popup-blocking",
  ];
  if (minimized) args.push("--start-minimized");
  args.push("about:blank");

  const proc = spawn(browser, args, {
    stdio: "ignore",
    detached: true,
    windowsHide: minimized,
  });
  proc.unref();
  return proc;
}

/** 端口是否可绑定（127.0.0.1）。被占用 → false。 */
function isPortAvailable(port) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const server = net.createServer();
    server.once("error", () => done(false));
    server.once("listening", () => {
      try {
        server.close(() => done(true));
      } catch {
        done(false);
      }
    });
    try {
      server.listen(port, "127.0.0.1");
    } catch {
      done(false);
    }
  });
}

/**
 * 找出「正在使用这个 profile 目录」的浏览器实例的**调试端口**。
 *
 * 为什么需要（Windows 实测复现）：
 *   同一 user-data-dir 已经在跑一个 Chrome 时，再启动一个 chrome.exe 只会
 *   **立刻以 code=0 退出**（把命令行转交给已有实例），请求的新端口**从未打开**；
 *   而那个已有实例照常在**它自己的**端口上提供 DevTools。
 *   此前 bdp 把「启动器退出」一律当成「浏览器起不来」⇒ 白试 5 个端口后报
 *   「浏览器调试端口不可用」，而浏览器其实好好地开着。
 *
 * 实现：扫进程表找命令行里带**同一个 --user-data-dir** 的浏览器进程，
 * 从它的命令行里取 --remote-debugging-port。找不到返回 0。
 */
async function findExistingBrowserPort(profileDir, browserPath) {
  if (!profileDir) return 0;
  const wanted = normalizePathArg(profileDir);
  let out = "";
  try {
    // ⚠️ 必须**异步**：同步子进程调用会冻住整个事件循环，
    //    且被 test/doc-contract.test.js 的「契约 9」拦下（同步调用点必须为 0）。
    if (os.platform() === "win32") {
      const names = browserProcessNames(browserPath);
      const filter = names.map((n) => "Name='" + n + "'").join(" or ");
      out = await execFileAsync(
        "powershell",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          '(Get-CimInstance Win32_Process -Filter "' + filter + '").CommandLine -join "\n"',
        ],
        8000
      );
    } else {
      out = await execFileAsync("ps", ["-eo", "args="], 8000);
    }
  } catch {
    return 0;
  }
  return parseExistingBrowserPort(out, wanted);
}

/**
 * 从进程命令行列表里解析「使用该 profile 目录的浏览器实例的调试端口」。
 * **纯函数**（不碰系统）⇒ 可直接单测。
 */
function parseExistingBrowserPort(cmdlines, profileDir) {
  const wanted = normalizePathArg(profileDir);
  if (!wanted) return 0;
  for (const line of String(cmdlines || "").split(/\r?\n/)) {
    if (!line) continue;
    const dirMatch = line.match(/--user-data-dir=(?:"([^"]+)"|'([^']+)'|(\S+))/);
    if (!dirMatch) continue;
    const dir = dirMatch[1] || dirMatch[2] || dirMatch[3] || "";
    if (normalizePathArg(dir) !== wanted) continue;
    const portMatch = line.match(/--remote-debugging-port=(\d+)/);
    if (portMatch) {
      const port = parseInt(portMatch[1], 10);
      if (port > 0 && port < 65536) return port;
    }
  }
  return 0;
}

/** 异步跑一个子进程并取 stdout（失败返回 ""）。 */
function execFileAsync(file, args, timeoutMs) {
  return new Promise((resolve) => {
    try {
      execFile(
        file,
        args,
        {
          encoding: "utf8",
          timeout: timeoutMs,
          windowsHide: true,
          maxBuffer: 4 * 1024 * 1024,
        },
        (err, stdout) => resolve(err ? "" : String(stdout || ""))
      );
    } catch {
      resolve("");
    }
  });
}

/** 参与匹配的浏览器进程名（Windows 用 Name='chrome.exe' 这种精确匹配）。 */
function browserProcessNames(browserPath) {
  const names = new Set(["chrome.exe", "msedge.exe"]);
  if (browserPath) {
    const base = path.basename(String(browserPath)).toLowerCase();
    if (base.endsWith(".exe")) names.add(base);
  }
  return [...names];
}

/** 路径归一（比较用）：去引号、统一分隔符、忽略大小写与末尾分隔符。 */
function normalizePathArg(p) {
  let s = String(p || "").trim().replace(/^["']|["']$/g, "").toLowerCase();
  if (os.platform() === "win32") s = s.replace(/\//g, "\\");
  s = s.replace(/[\\/]+$/, "");
  return s;
}

/**
 * profile 目录是否**正在被使用**（Chrome 运行时会留下 lockfile / SingletonLock）。
 * 只是「可能有人在用」的提示 —— 最终仍以进程表扫描结果为准。
 */
function profileInUse(profileDir) {
  if (!profileDir) return false;
  for (const marker of ["lockfile", "SingletonLock", "SingletonCookie"]) {
    try {
      if (fs.existsSync(path.join(profileDir, marker))) return true;
    } catch {}
  }
  return false;
}

/** 端口冲突错误（带错误码，便于上层区分 / 测试断言）。 */
function portConflictError(port) {
  const e = new Error("浏览器调试端口 " + port + " 已被占用");
  e.code = "EBDP_PORT_CONFLICT";
  e.port = port;
  return e;
}

/** 默认依赖（生产实现）。 */
function defaultDeps() {
  return {
    getDevToolsVersion: getDevToolsVersion,
    isPortAvailable: isPortAvailable,
    launchBrowser: launchBrowser,
    waitForDevTools: waitForDevTools,
    randomPort: randomPort,
    // 「同一 profile 已经在跑」的实例探测（Windows 交棒场景必需）
    findExistingPort: findExistingBrowserPort,
  };
}

/**
 * 启动（或复用）浏览器会话 —— **端口被占用时换一个端口重试**。
 *
 * 为什么需要重试：调试端口是随机挑的（9000-10999），撞上别的进程 / 另一个账号
 * 正在跑的浏览器很常见。此前一次不成就整条失败，用户只能手动重来。
 *
 * 复用规则（防止接管别的账号的浏览器）：只有 **preferredPort**（本账号自己
 * 记录的端口）才允许「连上去复用」；其余端口一律自己起浏览器。
 *
 * @param {object} deps 依赖注入（测试用假实现，绝不拉起真实浏览器）：
 *        { getDevToolsVersion, isPortAvailable, launchBrowser, waitForDevTools, randomPort }
 * @param {object} opts { browser, profileDir, preferredPort, minimized, maxAttempts }
 */
async function launchOrReuse(deps, opts = {}) {
  const d = deps || defaultDeps();
  const maxAttempts = Math.max(1, Number(opts.maxAttempts) || MAX_PORT_ATTEMPTS);
  const tried = [];
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const port = attempt === 1 && opts.preferredPort ? opts.preferredPort : d.randomPort();
    tried.push(port);

    // ① 复用：本账号自己的浏览器可能已经在跑
    if (opts.preferredPort && port === opts.preferredPort) {
      try {
        await d.getDevToolsVersion(port);
        return { port: port, proc: null, attached: true };
      } catch {
        /* 没在跑 → 继续走启动流程 */
      }
    }

    // ② 端口被占用（别的进程 / 别的账号的浏览器）→ 换一个端口重试
    if (!(await d.isPortAvailable(port))) {
      lastError = portConflictError(port);
      continue;
    }

    // ③ **同一 profile 已有实例在跑**（Windows 交棒场景）：
    //    chrome.exe 启动器会把命令行交给已有实例并立刻 code=0 退出 ⇒ 新端口
    //    从未打开。先去接管那个已经在跑的实例（它就在监听自己的端口）。
    //    只在 profile 目录「看起来在被用」时才做这次进程表扫描（正常路径零开销）。
    if (profileInUse(opts.profileDir)) {
      const attached = await attachExisting(d, opts.profileDir, opts.browser);
      if (attached) return attached;
    }

    // ④ 自己起浏览器
    const proc = d.launchBrowser(opts.browser, opts.profileDir, port, {
      minimized: !!opts.minimized,
    });
    try {
      await d.waitForDevTools(port, 15000, proc);
      return { port: port, proc: proc, attached: false };
    } catch (err) {
      // 交棒（启动器 code=0 退出）⇒ 浏览器其实活着，去接管它
      if (err && err.handoff) {
        const attached = await attachExisting(d, opts.profileDir, opts.browser);
        if (attached) return attached;
      }
      killBrowser(proc);
      lastError = err;
      // 启动失败（端口在探测与启动之间被抢走等）→ 换一个端口再试
    }
  }

  const detail = lastError && lastError.message ? lastError.message : String(lastError);
  const e = new Error(
    "浏览器调试端口不可用：已尝试 " +
      tried.length +
      " 个端口（" +
      tried.join("、") +
      "），最后一次错误：" +
      detail +
      "。请关闭占用这些端口的进程后重试；若同一 profile 的浏览器已在运行" +
      "（Windows 上启动器会交棒退出），请先把它关掉，或改用其它 profile。"
  );
  e.code = "EBDP_PORT_UNAVAILABLE";
  e.tried = tried;
  throw e;
}

/**
 * 接管「同一 profile 已经在跑」的浏览器实例。
 * 找到且 DevTools 可达 ⇒ 返回 { port, proc: null, attached: true }；否则 null。
 */
async function attachExisting(d, profileDir, browserPath) {
  if (!profileDir) return null;
  const finder = typeof d.findExistingPort === "function" ? d.findExistingPort : findExistingBrowserPort;
  let port = 0;
  try {
    port = await finder(profileDir, browserPath);
  } catch {
    return null;
  }
  if (!port) return null;
  try {
    await d.getDevToolsVersion(port);
    return { port: port, proc: null, attached: true };
  } catch {
    return null;
  }
}

async function connectPanTab(port) {
  const tabs = await listTabs(port);
  let tab = tabs.find((item) => item.type === "page" && /^https:\/\/pan\.baidu\.com\//.test(item.url));
  if (!tab) tab = await openTab(port, PAN_HOME);

  const cdp = new CDPClient(tab.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send("Network.enable");
  await cdp.send("Runtime.enable");
  return { cdp, tab };
}

async function waitForPanPage(cdp, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const result = await cdp.send("Runtime.evaluate", {
        expression: "location.hostname === 'pan.baidu.com' && document.readyState !== 'loading'",
        returnByValue: true,
      });
      if (result.result?.value === true) return;
    } catch {}
    await delay(300);
  }
  throw new Error("百度网盘页面加载超时");
}

async function evaluateFetch(cdp, url, options = {}) {
  const request = {
    method: options.method || "GET",
    credentials: "include",
    headers: options.headers || {},
  };
  if (Object.prototype.hasOwnProperty.call(options, "body")) request.body = options.body;

  const expression = `fetch(${JSON.stringify(url)}, ${JSON.stringify(request)})
    .then(async response => ({
      ok: response.ok,
      status: response.status,
      url: response.url,
      text: await response.text()
    }))`;
  const evaluated = await cdp.send("Runtime.evaluate", {
    expression: expression,
    awaitPromise: true,
    returnByValue: true,
  });

  if (evaluated.exceptionDetails) {
    const message = evaluated.exceptionDetails.exception?.description ||
      evaluated.exceptionDetails.text || "Browser fetch failed";
    throw new Error(message);
  }
  const response = evaluated.result?.value;
  if (!response || typeof response.text !== "string") {
    throw new Error("Browser fetch returned no response");
  }
  return response;
}

async function openPersistentSession({ browser, profileDir, preferredPort, minimized, deps }) {
  const started = await launchOrReuse(deps || defaultDeps(), {
    browser: browser,
    profileDir: profileDir,
    preferredPort: preferredPort,
    minimized: minimized,
  });
  try {
    const { cdp, tab } = await connectPanTab(started.port);
    return {
      browser: browser,
      profileDir: profileDir,
      port: started.port,
      proc: started.proc,
      cdp: cdp,
      tab: tab,
    };
  } catch (e) {
    if (started.proc) killBrowser(started.proc);
    throw e;
  }
}

async function getBrowserSession(settings = {}) {
  // 每个账号用自己的浏览器目录（profile 之间不共享 cookie）
  const ctx = resolveAccountContext(settings);

  if (activeSession) {
    // 账号变了 → 旧会话不能复用（否则会拿别的账号的浏览器去请求）
    if (activeSession.profileDir !== ctx.dir) {
      activeSession.cdp.close();
      activeSession = null;
    } else {
      try {
        await activeSession.cdp.send("Runtime.evaluate", { expression: "1" });
        return activeSession;
      } catch {
        activeSession.cdp.close();
        activeSession = null;
      }
    }
  }

  const browser = settings.browser || findBrowser();
  if (!browser) throw new Error("未找到 Chrome/Edge，无法使用扫码登录会话调用网页 API");

  activeSession = await openPersistentSession({
    browser: browser,
    profileDir: ctx.dir,
    preferredPort: ctx.attachPort,
    minimized: true,
  });
  await waitForPanPage(activeSession.cdp);
  if (settings.onPort) settings.onPort(activeSession.port);
  return activeSession;
}

async function browserJson(url, options = {}, settings = {}) {
  const session = await getBrowserSession(settings);
  const response = await evaluateFetch(session.cdp, url, options);

  // 注意：fetch 错误（网络/API 断连）不关闭共享会话——并发批处理中一个请求失败会
  // 连带杀死同批其他在途请求（ws 关闭）。会话死活由下次调用前的 ping 自动检测重连。
  try {
    return JSON.parse(response.text.replace(/^\s+/, ""));
  } catch {
    return { _raw: response.text, _status: response.status, _url: response.url };
  } finally {
    scheduleDisconnect();
  }
}

function getTemplateVariableUrl() {
  const fields = encodeURIComponent('["bdstoken","token","uk","isdocuser","servertime"]');
  return `https://pan.baidu.com/api/gettemplatevariable?clienttype=0&app_id=${APP_ID}&web=1&fields=${fields}`;
}

async function browserLogin({
  timeoutMs = 180000,
  onStatus,
  profileDir,
  port,
  profileName,
} = {}) {
  const browser = findBrowser();
  if (!browser) {
    throw new Error("未找到 Chrome/Edge。请手动获取 BDUSS/STOKEN 后使用 bdp login --bduss --stoken");
  }

  // 每个账号用自己的浏览器 profile 目录 —— 否则第二个账号会读到第一个账号的 cookie
  const ctx = resolveAccountContext({ profileName: profileName, profileDir: profileDir, port: port });

  if (onStatus) onStatus("启动浏览器...");
  let proc = null;

  let cdp;
  try {
    const started = await launchOrReuse(defaultDeps(), {
      browser: browser,
      profileDir: ctx.dir,
      preferredPort: ctx.attachPort,
      minimized: false,
    });
    proc = started.proc;
    const usedPort = started.port;

    const tab = await openTab(usedPort, PAN_HOME);
    if (onStatus) onStatus("浏览器已打开，请登录百度网盘（扫码或账号密码均可）...");

    cdp = new CDPClient(tab.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send("Network.enable");
    await cdp.send("Runtime.enable");

    const deadline = Date.now() + timeoutMs;
    let lastStatus = "";
    let authRetries = 0;

    while (Date.now() < deadline) {
      try {
        const { cookies } = await cdp.send("Network.getCookies", {
          urls: ["https://pan.baidu.com/", "https://passport.baidu.com/"],
        });
        const bduss = cookies.find((cookie) => cookie.name === "BDUSS")?.value || "";
        const stoken = cookies.find((cookie) => cookie.name === "STOKEN")?.value || "";
        const status = bduss ? (stoken ? "both" : "bduss-only") : "none";

        if (status !== lastStatus) {
          lastStatus = status;
          if (status === "both" && onStatus) onStatus("检测到登录凭证，正在浏览器会话内验证...");
          if (status === "bduss-only" && onStatus) onStatus("已检测到 BDUSS，等待 STOKEN...");
        }

        if (bduss && stoken) {
          await waitForPanPage(cdp, 5000);
          const response = await evaluateFetch(cdp, getTemplateVariableUrl());
          const data = JSON.parse(response.text.replace(/^\s+/, ""));
          const bdstoken = data?.result?.bdstoken;
          if (data?.errno === 0 && bdstoken) {
            await minimizeWindow(cdp, tab.id);
            cdp.close();
            return {
              bduss: bduss,
              stoken: stoken,
              bdstoken: bdstoken,
              browserProfile: ctx.dir,
              browserPort: usedPort,
            };
          }

          authRetries++;
          if (onStatus && authRetries % 3 === 0) {
            onStatus("登录凭证尚未通过网页 API 验证，请等待页面完成跳转...");
          }
        }
      } catch {}
      await delay(1500);
    }

    throw new Error(`等待登录超时（${Math.round(timeoutMs / 1000)}秒）`);
  } catch (error) {
    if (cdp) cdp.close();
    killBrowser(proc);
    throw error;
  }
}

function scheduleDisconnect() {
  if (disconnectTimer) clearTimeout(disconnectTimer);
  // 空闲 90 秒后断开浏览器会话（并发批处理扫描中请求间隔可能较长，短超时会中途断连）
  disconnectTimer = setTimeout(disconnectBrowserSession, 90000);
  disconnectTimer.unref();
}

function disconnectBrowserSession() {
  if (disconnectTimer) {
    clearTimeout(disconnectTimer);
    disconnectTimer = null;
  }
  if (activeSession) {
    activeSession.cdp.close();
    activeSession = null;
  }
}

async function minimizeWindow(cdp, targetId) {
  try {
    const { windowId } = await cdp.send("Browser.getWindowForTarget", { targetId });
    await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } });
  } catch {}
}

function killBrowser(proc) {
  if (!proc || proc.killed) return;
  try {
    if (os.platform() === "win32") {
      execSync(`taskkill /pid ${proc.pid} /T /F`, { stdio: "ignore" });
    } else {
      try { process.kill(-proc.pid, "SIGKILL"); } catch { proc.kill("SIGKILL"); }
    }
  } catch {}
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 默认（全局账号）浏览器 profile 目录 —— 现落在数据根下，与各 profile 目录同级
const DEFAULT_PROFILE_DIR = path.join(browserProfileRoot(), GLOBAL_PROFILE_DIR_NAME);

module.exports = {
  browserLogin,
  browserJson,
  findBrowser,
  DEFAULT_PROFILE_DIR,
  disconnectBrowserSession,
  /** 当前是否有**活跃**的浏览器会话（ls 取权威 size 时据此决定要不要拉起浏览器）。 */
  hasActiveSession: () => !!activeSession,
  _internals: {
    CDPClient,
    evaluateFetch,
    getTemplateVariableUrl,
    browserProfileDir,
    browserProfileRoot,
    dataRoot,
    resolveAccountContext,
    launchOrReuse,
    isPortAvailable,
    waitForDevTools,
    findExistingBrowserPort,
    parseExistingBrowserPort,
    profileInUse,
    normalizePathArg,
  },
};
