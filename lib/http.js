const config = require("./config");

/**
 * 兜底 UA：config.get() 正常会给出 cfg.ua，但**不能依赖它恒为真** ——
 * 曾经这里是 `cfg.ua || DEFAULT_UA` 而 DEFAULT_UA 从未定义：一旦 cfg.ua 为空
 * （配置文件写了 ""、mock config、未来默认值被移除），webJsonAsync 会抛
 * ReferenceError 并被上层包成「网络请求失败」，看起来像网络问题，实际是代码缺陷。
 */
const DEFAULT_UA =
  "netdisk;P2SP;3.0.0.8;netdisk;11.12.3;ANG-AN00;android-android;10.0;JSbridge4.4.0;jointBridge;1.1.0;";

/**
 * 把 header 列表编码成 curl 的 config 文本（供 `curl --config -` 从 stdin 读）。
 *
 * 为什么不用 `-H "Cookie: BDUSS=…"`：那会把凭证明文放进**进程命令行**，
 * 同机任何能列进程的用户都能读到（windowsHide 只隐藏控制台窗口，不隐藏命令行），
 * 拿到 BDUSS/STOKEN 就等于劫持了网盘会话。curl 的 config 走 stdin，
 * 命令行里只剩下 `--config -`。
 */
function curlConfigFromHeaders(headers) {
  const lines = [];
  for (const [k, v] of Object.entries(headers || {})) {
    // header 值里的 CR/LF 会把 config 行拆开 → 先压成空格
    const value = `${k}: ${v}`.replace(/[\r\n]+/g, " ");
    // config 里用双引号包裹，内部 \ 与 " 需转义
    lines.push(`header = "${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`);
  }
  return lines.join("\n") + "\n";
}

/**
 * 异步收齐子进程输出。curl 传输与群文件下载都走这里，不再 spawnSync。
 * spawnSync 会冻住整个事件循环（MCP 服务器在下载期间整体无响应）。
 *
 * 不 reject：调用方按 error/status/stdout 自己判断，和旧的 spawnSync 返回值同一形状。
 * 超时与输出超限会杀掉子进程，并在 error 上带 code。
 *
 * options.input：写入子进程 stdin 的内容（curl --config - 用它传 header）。
 * 无论有没有 input 都会 end() stdin —— 否则 curl 会一直等 stdin 的 EOF。
 */
function spawnCollected(cmd, args, options = {}) {
  const encoding = options.encoding || null;
  // 归一化必须显式：旧写法 `Math.max(1, "abc")` 得到 NaN → setTimeout(NaN) 变 1ms
  // （每次调用都立刻超时，还往 stderr 吐 NaN 警告）；`0` 又被 `||` 吞成默认值。
  const num = (v, dflt) => {
    const n = typeof v === "number" ? v : Number(v);
    return Number.isFinite(n) && n > 0 ? n : dflt;
  };
  const maxBuffer = Math.min(num(options.maxBuffer, 20 * 1024 * 1024), 2147483647);
  // 下限 50ms：低于它的「超时」没有意义，只会把正常调用判成超时
  const timeoutMs = Math.min(2147483647, Math.max(50, num(options.timeoutMs, 35000)));
  return new Promise((resolve) => {
    const { spawn } = require("child_process");
    let child;
    let settled = false;
    let timer = null;
    const emptyOut = encoding === "utf-8" ? "" : Buffer.alloc(0);
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    try {
      child = spawn(cmd, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    } catch (e) {
      finish({ error: e, stdout: emptyOut, stderr: "", status: null });
      return;
    }
    // stdin：写入 input（可为空）后立即 end。
    // curl --config - 靠 stdin EOF 才会开始请求，所以这一步不能省。
    // 子进程已退出时写入会触发 EPIPE —— 必须挂 handler，否则是会冒到进程顶层的未捕获异常。
    try {
      child.stdin.on("error", () => {});
      if (options.input != null) child.stdin.end(options.input);
      else child.stdin.end();
    } catch {
      /* stdin 已关闭 / 子进程已退出 → 忽略 */
    }
    if (!child.stdout || !child.stderr) {
      const e = new Error("无法捕获子进程输出");
      e.code = "ENOSTDIO";
      finish({ error: e, stdout: emptyOut, stderr: "", status: null });
      return;
    }
    const outChunks = [];
    const errChunks = [];
    let outLen = 0;
    let errLen = 0;
    let overflow = false;
    const take = (chunks, d, which, getLen, setLen) => {
      if (overflow || settled) return;
      const next = getLen() + d.length;
      if (next > maxBuffer) {
        overflow = true;
        try { child.kill("SIGKILL"); } catch {}
        const e = new Error("子进程 " + which + " 输出超过上限");
        e.code = "ENOBUFS";
        finish({ error: e, stdout: emptyOut, stderr: "", status: null });
        return;
      }
      setLen(next);
      chunks.push(d);
    };
    child.stdout.on("data", (d) => take(outChunks, d, "stdout", () => outLen, (n) => { outLen = n; }));
    child.stderr.on("data", (d) => take(errChunks, d, "stderr", () => errLen, (n) => { errLen = n; }));
    timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      const e = new Error("子进程超时");
      e.code = "ETIMEDOUT";
      finish({ error: e, stdout: emptyOut, stderr: "", status: null });
    }, timeoutMs);
    child.on("error", (e) => {
      finish({ error: e, stdout: emptyOut, stderr: "", status: null });
    });
    child.on("close", (code) => {
      const stdoutBuf = Buffer.concat(outChunks);
      const stderrBuf = Buffer.concat(errChunks);
      finish({
        error: null,
        stdout: encoding === "utf-8" ? stdoutBuf.toString("utf-8") : stdoutBuf,
        stderr: encoding === "utf-8" ? stderrBuf.toString("utf-8") : stderrBuf,
        status: code === null ? null : code,
      });
    });
  });
}

function buildCookieHeader(cfg) {
  if (cfg.cookie) return cfg.cookie;
  return `BDUSS=${cfg.bduss}; STOKEN=${cfg.stoken}`;
}

function assertCurlOk(result, what) {
  if (!result || result.error || (result.status != null && result.status !== 0)) {
    const why = result && result.status != null ? "（退出码 " + result.status + "）" : "";
    // 只说「失败」等于没说：超时 / 输出超限 / 起不来 三种情况的处理动作完全不同，
    // 而 e.code 往往被上层脱敏成一句散文，所以把原因写进消息里。
    const code = result && result.error && result.error.code;
    const hint =
      code === "ETIMEDOUT"
        ? "（超时：百度侧未在时限内响应）"
        : code === "ENOBUFS"
          ? "（输出超过上限，已终止）"
          : code
            ? "（" + code + "）"
            : "";
    const e = new Error((what || "curl") + " 失败" + why + hint);
    if (code) e.code = code;
    throw e;
  }
  return result;
}

async function curlGet(url, extraHeaders = {}) {
  const cfg = config.get();
  const headers = {
    Cookie: buildCookieHeader(cfg),
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    Referer: "https://pan.baidu.com/disk/main",
    ...extraHeaders,
  };

  // header 走 `--config -`（stdin），**不**放进 argv：
  // argv 里的 Cookie 对同机所有用户可见（windowsHide 不隐藏命令行）。
  const args = ["-s", "-L", "--max-time", "30", "--compressed", "--config", "-", url];

  const result = await spawnCollected("curl", args, {
    encoding: "utf-8",
    maxBuffer: 50 * 1024 * 1024,
    timeoutMs: 35000,
    input: curlConfigFromHeaders(headers),
  });
  assertCurlOk(result, "curl GET");
  return result.stdout || "";
}

async function curlPost(url, body = "", extraHeaders = {}) {
  const cfg = config.get();
  const headers = {
    Cookie: buildCookieHeader(cfg),
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    Referer: "https://pan.baidu.com/disk/main",
    "Content-Type": "application/x-www-form-urlencoded",
    ...extraHeaders,
  };

  // 同 curlGet：header（含 Cookie）走 stdin config，请求体仍在 argv（不是凭证）
  const args = ["-s", "-L", "-X", "POST", "--max-time", "30", "--compressed", "--config", "-"];
  if (body) args.push("-d", body);
  args.push(url);

  const result = await spawnCollected("curl", args, {
    encoding: "utf-8",
    maxBuffer: 50 * 1024 * 1024,
    timeoutMs: 35000,
    input: curlConfigFromHeaders(headers),
  });
  assertCurlOk(result, "curl POST");
  return result.stdout || "";
}

async function curlRange(url, start, end, ua) {
  const cfg = config.get();
  const rangeArg = end != null ? `${start}-${end}` : `${start}-`;
  const headers = {
    "User-Agent": ua,
    Range: `bytes=${rangeArg}`,
    // 百度 dlink 必须带 Cookie 才返回文件本体（实测：不带 → 403 / 返回错误 JSON），
    // UA + Referer 都不够，Cookie 是必需的。
    Cookie: buildCookieHeader(cfg),
    Referer: "https://pan.baidu.com/disk/main",
  };
  // Cookie 走 stdin config，不进 argv
  const args = ["-s", "-L", "-r", rangeArg, "--config", "-", "--max-time", "30", url];
  const result = await spawnCollected("curl", args, {
    maxBuffer: 60 * 1024 * 1024,
    timeoutMs: 35000,
    input: curlConfigFromHeaders(headers),
  });
  assertCurlOk(result, "curl Range");
  return result.stdout || Buffer.alloc(0);
}

async function curlJson(url, options = {}) {
  const text = options.method === "POST"
    ? await curlPost(url, options.body || "", options.headers || {})
    : await curlGet(url, options.headers || {});
  const cleaned = String(text || "").replace(/^\s+/, "");
  try {
    return JSON.parse(cleaned);
  } catch {
    return { _raw: cleaned };
  }
}

async function webJson(url, options = {}) {
  const cfg = config.get();
  if (cfg.webTransport === "native") return webJsonAsync(url, options);
  if (cfg.webTransport !== "browser") return await curlJson(url, options);

  const { browserJson } = require("./browser-login");
  const headers = { ...(options.headers || {}) };
  if (options.method === "POST" && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
  }
  return browserJson(
    url,
    {
      method: options.method || "GET",
      ...(Object.prototype.hasOwnProperty.call(options, "body") ? { body: options.body } : {}),
      headers,
    },
    {
      profileDir: cfg.browserProfile,
      port: cfg.browserPort,
      onPort: (browserPort) => {
        if (browserPort !== cfg.browserPort) config.update({ browserPort });
      },
    }
  );
}

// bdstoken 短缓存：getFileMetaWeb 每次下载/peek 都要取一次 bdstoken（1 个 HTTP 往返），
// 而 token 实际有效期很长，缓存 10 分钟显著减少重复请求
let bdstokenCache = { token: null, expiresAt: 0 };

async function getBdstoken({ forceRefresh = false } = {}) {
  if (!forceRefresh && bdstokenCache.token && Date.now() < bdstokenCache.expiresAt) {
    return bdstokenCache.token;
  }
  const fields = encodeURIComponent('["bdstoken","token","uk","isdocuser","servertime"]');
  const data = await webJson(
    `https://pan.baidu.com/api/gettemplatevariable?clienttype=0&app_id=250528&web=1&fields=${fields}`
  );
  const token = data?.result?.bdstoken || null;
  if (!token) {
    const cfg = require("./config").get();
    throw new Error(
      `无法获取 bdstoken: Web 会话未认证。\n` +
      `  BDUSS: ${cfg.bduss ? "set" : "MISSING"}  STOKEN: ${cfg.stoken ? "set" : "MISSING"}\n` +
      `  Web API transport: ${cfg.webTransport}\n` +
      `  Run: bdp login, or bdp login --bduss <value> --stoken <value>`
    );
  }
  bdstokenCache = { token, expiresAt: Date.now() + 10 * 60 * 1000 };
  return token;
}

const APP_ID = "250528";
const PAN_BASE = "https://pan.baidu.com";

// /api/list 的分页大小。
// 实测（2026-11）：服务端**不限制** num —— 200/500/1000 全部 errno=0，
// 且延迟随「实际返回条数」走而非随 num 走（10 条目的目录 num=500 反而更快）。
// 典型网盘 75~89% 的目录 ≤20 条目，所以收益主要是省掉「大目录翻页」（实测 −2.5%~−5.7% 请求，
// 病理大目录 −75%）。
// ⚠️ page 与 num 耦合：偏移 = (page−1)×num。**同一处分页必须用同一个 num**，
//    否则会静默跳过条目。
const API_LIST_PAGE_SIZE = 500;

/**
 * 原生 fetch 实现（webTransport = "native"）。
 *
 * 为什么要它：curl 版用 spawnSync 同步起进程，**阻塞事件循环** ——
 * 于是所有 --concurrency 参数都是假的（实测 8 worker 与 1 worker 耗时相同）。
 * fetch 是异步的，真正并行；且 Node 内置 keep-alive，连接可复用，
 * 不必每次都新建 TCP+TLS 连接。
 *
 * 保留 curl 版作为默认，是为了不改变既有行为（百度的 UA/风控策略未验证过）。
 */
// 请求超时。没有超时的话，一次 TCP 半开 / 百度侧不回包就会让扫描**永久挂起**；
// 配合 worker 的忙等还会把单核 CPU 打满（实测 3s 墙钟烧掉 3.05s CPU 且永不返回）。
// curl 版本来就有 --max-time 30，native 版必须等价补上。
// 可用 BDP_REQUEST_TIMEOUT_MS 覆盖（测试与运维调参用）
const REQUEST_TIMEOUT_MS = Math.max(100, parseInt(process.env.BDP_REQUEST_TIMEOUT_MS || "30000", 10) || 30000);
// 大文件分块下载走更长的超时，避免慢速连接被误杀
// 大文件分块下载的超时。这是**墙钟总时长**（不是空闲超时）：4MB 分块在 300s 内需要 >14KB/s。
// 弱网环境可用 BDP_DOWNLOAD_TIMEOUT_MS 放宽。
const DOWNLOAD_TIMEOUT_MS = Math.max(1000, parseInt(process.env.BDP_DOWNLOAD_TIMEOUT_MS || "300000", 10) || 300000);

function fetchWithTimeout(url, init, timeoutMs) {
  const opts = Object.assign({}, init);
  opts.signal = AbortSignal.timeout(timeoutMs || REQUEST_TIMEOUT_MS);
  return fetch(url, opts);
}

/**
 * 取响应正文。
 * init 可带 method / body —— **必须透传**，否则 POST 会被降级成无 body 的 GET。
 * （此前 webJsonAsync 构造了 init 却只传 headers，导致 native 传输下所有 POST 丢 body。）
 */
async function fetchText(url, headers, init) {
  const res = await fetchWithTimeout(
    url,
    Object.assign({ headers: headers, redirect: "follow" }, init || {}),
  );
  return await res.text();
}

async function fetchBuffer(url, headers) {
  const res = await fetchWithTimeout(url, { headers, redirect: "follow" });
  return Buffer.from(await res.arrayBuffer());
}

/**
 * 异步 HEAD 请求（取 Content-Range / Content-Length）。
 * 与其它 fetch 一样**必须带超时** —— 没有超时的 HEAD 会让调用方永久挂起。
 */
async function fetchHead(url, headers) {
  return await fetchWithTimeout(url, { method: "HEAD", headers, redirect: "follow" });
}

/**
 * 异步 Range 读取。返回 Buffer（与 curlRange 同语义）。
 */
async function fetchRange(url, start, end, ua, extraHeaders) {
  const cfg = config.get();
  const headers = {
    "User-Agent": ua || cfg.ua,
    // 百度 dlink 必须带 Cookie 才返回文件本体（实测：不带 → 403），
    // UA + Referer 都不够，Cookie 是必需的。
    Cookie: buildCookieHeader(cfg),
    Referer: "https://pan.baidu.com/disk/main",
    ...(extraHeaders || {}),
  };
  if (end != null) headers.Range = `bytes=${start}-${end}`;
  else headers.Range = `bytes=${start}-`;
  const res = await fetchWithTimeout(url, { headers, redirect: "follow" }, DOWNLOAD_TIMEOUT_MS);
  if (!res.ok && res.status !== 206) {
    throw new Error(`Range 请求失败: HTTP ${res.status}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

/**
 * 异步 web JSON 请求。
 */
async function webJsonAsync(url, options = {}) {
  const cfg = config.get();
  const headers = {
    Cookie: buildCookieHeader(cfg),
    // DEFAULT_UA 已定义（见文件头）：cfg.ua 为空时也不会变成 "undefined" 头
    "User-Agent": cfg.ua || DEFAULT_UA,
    Referer: "https://pan.baidu.com/disk/main",
    ...(options.headers || {}),
  };
  const init = { method: options.method || "GET", headers, redirect: "follow" };
  if (options.method === "POST") {
    if (!headers["Content-Type"]) headers["Content-Type"] = "application/x-www-form-urlencoded";
    init.body = options.body || "";
  }
  let text;
  try {
    // init 必须传下去：method 与 body 都在 init 里，漏传会让 POST 变成无 body 的 GET
    text = await fetchText(url, headers, init);
  } catch (e) {
    throw new Error(`网络请求失败: ${e.message}`);
  }
  const cleaned = text.replace(/^\s+/, "");
  try {
    return JSON.parse(cleaned);
  } catch {
    return { _raw: cleaned };
  }
}

module.exports = {
  spawnCollected, curlGet, curlPost, curlRange, curlJson, webJson, getBdstoken, APP_ID, PAN_BASE,
  fetchRange, webJsonAsync, fetchText, fetchBuffer, fetchHead,
  API_LIST_PAGE_SIZE,
  // header → curl config（--config -）编码器；凭证不进 argv
  curlConfigFromHeaders, buildCookieHeader, DEFAULT_UA,
};
