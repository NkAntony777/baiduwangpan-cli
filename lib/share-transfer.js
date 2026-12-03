// BaiduPCS-Go v4.0.2 transfers a whole personal share into its current
// remote working directory. Do not change that persisted directory implicitly.
const { runPCSResultAsync, detectEngineError } = require("./pan");

// 引擎最低版本：**必须 >= v4.0.2**。
//
// 上游缺陷 #534（https://github.com/qjfoidnh/BaiduPCS-Go/issues/534）：
// v4.0.1 的 AccessSharePage 用 Chrome/76 UA 请求分享页，百度反爬会把这种
// 请求弹到一个**不含 loginstate** 的登录页，上游的正则
// `(\{.+?loginstate.+?\});` 于是匹配不到 —— 但上游把这种情况一律报成
// 「请确认登录参数中已经包含了网盘STOKEN」，于是用户以为是自己 STOKEN 过期，
// 实际上 STOKEN 完全正常。v4.0.2 改用 NetdiskUA 并放宽正则终结符才修好。
//
// 实测（同一账号、同一分享链接、同一目标目录）：
//   引擎 v4.0.1 -> 分享链接转存到网盘失败: 请确认登录参数中已经包含了网盘STOKEN
//   引擎 v4.0.2 -> 分享链接转存到网盘成功, 保存了<文件名>到当前目录
//
// 所以在跑转存之前先核对引擎版本：旧引擎会**必然失败**，而且错误信息
// 极具误导性。与其让用户去查自己的 STOKEN，不如直接告诉他升级引擎。
const MIN_ENGINE_VERSION = "4.0.2";

// 上游 BaiduPCS-Go v4.0.2（internal/pcscommand/transfer.go）的转存状态行：
//   失败 → "分享链接转存到网盘失败: <原因>"
//   成功 → "分享链接转存到网盘成功, 保存了<文件名>到当前目录"
// 逗号/冒号均为 ASCII 半角（已逐码点核对上游源码）。
// 成功行是 stdout 的**最后**一行：上游打印成功行后即结束（只有 --download
// 才会继续输出，本命令不启用该开关）。因此成功判定必须锚定到 stdout 末尾，
// 只匹配"任意一行"会把成功行前后的噪声误判为成功。
const TRANSFER_SUCCESS_RE = /分享链接转存到网盘成功, 保存了([\s\S]*)到当前目录$/;
// 成功行（逐行用）：转存一个分享可能落多个文件，引擎会连着打多行"保存了X到当前目录"。
const TRANSFER_SUCCESS_LINE_RE = /分享链接转存到网盘成功,\s*保存了(.*?)到当前目录/;
// 失败原因可能被服务端塞进换行，只取第一行作为主因。
const TRANSFER_FAILURE_RE = /^分享链接转存到网盘失败:\s*([^\r\n]*)/m;

// 表示"只转存子目录 / 部分文件"的查询参数（大小写不敏感）。
// 见 planTransfer 里的判断依据说明。
const FILE_SELECTION_PARAMS = new Set([
  "path", "dir", "directory", "folder", "file", "filename", "fname",
  "fid", "fsid", "fs_id", "fsids", "fs_ids", "root", "uk", "shareid",
  "share_id", "shorturl", "pagenum", "page",
]);

function planTransfer(shareUrl, password) {
  if (typeof shareUrl !== "string" || shareUrl.length > 2048 || /[\x00-\x20\x7f\\]/.test(shareUrl)) {
    throw new Error("分享链接必须是不含空白或控制字符的百度网盘 URL");
  }
  let url;
  try { url = new URL(shareUrl); } catch { throw new Error("分享链接必须是完整的百度网盘 URL"); }
  if (!["https:", "http:"].includes(url.protocol) || url.hostname !== "pan.baidu.com" ||
      url.port || url.username || url.password || url.hash) {
    throw new Error("仅支持 pan.baidu.com 的个人版完整分享链接，不支持企业版或文件选择片段");
  }
  let token;
  const short = url.pathname.match(/^\/s\/(1[A-Za-z0-9_-]{1,22})\/?$/);
  if (short) token = short[1];
  else if (url.pathname === "/share/init" && url.searchParams.getAll("surl").length === 1) {
    token = "1" + url.searchParams.get("surl");
  }
  if (!token || !/^1[A-Za-z0-9_-]{1,22}$/.test(token)) {
    throw new Error("分享链接格式无效：请使用 /s/1... 或 /share/init?surl=... 链接");
  }
  // 查询参数：**黑名单**而不是白名单。
  //
  // 为什么：真实分享链接普遍带 fromDevice / caninum / isappinstalled / bk /
  // bdstoken 这类埋点或一次性令牌参数 —— 早先"只允许 pwd"的实现会把这些链接
  // 全部拒掉（用户粘一个从网页复制来的链接就被拒，而链接本身完全正常）。
  //
  // 但真正表示"只转存子目录 / 部分文件"的参数必须继续拒绝：引擎的 transfer
  // 子命令**只支持转存整个分享**，悄悄忽略这些参数会让用户拿到与预期不符的
  // 转存结果（以为只转了子目录，实际转了全部）。
  // 判定依据：下面这些参数名在百度网盘网页与分享 API 里都是路径或文件选择器
  // 的载体（path/dir/folder/file/fid/fsid/root 与分享者标识 uk/shareid 等）。
  for (const key of url.searchParams.keys()) {
    if (FILE_SELECTION_PARAMS.has(String(key).toLowerCase())) {
      throw new Error("分享链接不支持子目录或文件选择参数，只能转存整个分享");
    }
  }
  if (url.searchParams.getAll("pwd").length > 1) throw new Error("分享链接不能包含多个 pwd 参数");
  // surl 只在 /share/init 形态下用于取 token（短链形态下它是多余信息，放行）。
  // 两种形态都最多只允许 1 个 —— 多个 surl 意味着链接指向不明确的分享。
  if (url.searchParams.getAll("surl").length > 1) throw new Error("分享链接不能包含多个 surl 参数");
  const pwd = password === undefined ? url.searchParams.get("pwd") : password;
  // 上游 v4.0.2 只校验提取码**长度**是否为 4（transfer.go: `len(extraCode) != 4`），
  // 并不校验字符集 —— 实测 `ab-d` 这类含符号的码同样能通过长度闸门。
  // 本命令额外收紧到 `[A-Za-z0-9]{4}`，属于 CLI 侧的**自加限制**：
  // 提取码会原样进入引擎 argv，限制字符集可避免空白/控制字符进入子进程参数。
  // 该限制比上游更严格，不等于"引擎要求字母数字"。
  if (typeof pwd !== "string" || !/^[A-Za-z0-9]{4}$/.test(pwd)) {
    throw new Error("提取码必须是四位字母数字（本 CLI 的安全限制；引擎本身只要求长度为 4）；请提供 --pwd，无提取码分享暂不支持");
  }
  return { url: `https://pan.baidu.com/s/${token}`, password: pwd };
}

async function transferShare(shareUrl, options = {}) {
  const plan = planTransfer(shareUrl, options.password);
  const info = { url: plan.url, destination: "engine-workdir", requiresLogin: true };
  if (options.dryRun === true) return { ...info, dryRun: true, requiresConfirmation: true };
  if (options.confirm !== true) throw new Error("分享转存会写入网盘，需要显式确认：请加 --yes");

  await assertEngineSupportsTransfer();
  // 先问工作目录再转存：转存的落点就是这个目录（顺序固定，探测结果与本次转存对应）。
  // 探测失败不致命 —— 拿不到就退回 "/" 并在结果里标明 workdirKnown=false。
  const probe = await readEngineWorkdir();
  const workdir = probe.workdir;
  const result = await runPCSResultAsync(["transfer", plan.url, plan.password]);
  if (result.status !== 0) {
    throw new Error(`分享转存失败：BaiduPCS-Go 退出码 ${result.status === null ? "signal" : result.status}`);
  }
  const output = result.output || "";
  const verdict = classifyTransferOutput(output);
  if (!verdict.ok) {
    const error = new Error("分享转存失败：" + verdict.reason);
    if (verdict.errno !== null && verdict.errno !== undefined) error.errno = verdict.errno;
    throw error;
  }
  // 转存后的网盘路径：workdir + 落地文件名（斜杠不重复）。
  // destination 保留原有的字面量 "engine-workdir"（兼容既有调用方），
  // 真实路径走新字段 savedPath / savedPaths。
  const savedNames = verdict.savedNames && verdict.savedNames.length
    ? verdict.savedNames
    : (verdict.savedName ? [verdict.savedName] : []);
  const savedPaths = savedNames.map((n) => joinRemotePath(workdir, n));
  return {
    ...info,
    success: true,
    savedName: savedNames[0] || "",
    savedNames,
    savedPath: savedPaths[0] || "",
    savedPaths,
    workdir,
    workdirKnown: probe.known,
    raw: output,
  };
}

// ── 引擎版本闸门（上游 #534）──────────────────────────────────────────────

// 从引擎 `--version` 的输出里解析版本号："BaiduPCS-Go version v4.0.2"
// → { major: 4, minor: 0, patch: 2 }。解析不出来返回 null。
function parseEngineVersion(text) {
  const m = String(text || "").match(/(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

// 版本是否支持分享转存。**无法判定时返回 true** —— 探测失败不该拦住用户，
// 让真正的转存去报错，错误信息里仍然有真实原因。
function engineSupportsTransfer(version) {
  if (!version) return true;
  const min = parseEngineVersion(MIN_ENGINE_VERSION);
  if (version.major !== min.major) return version.major > min.major;
  if (version.minor !== min.minor) return version.minor > min.minor;
  return version.patch >= min.patch;
}

// 跑一次引擎版本探测。引擎跑不起来（路径失效、权限问题）时返回 null，
// 不抛错 —— 探测是**辅助**检查，不能成为新的失败点。
async function readEngineVersion() {
  try {
    const result = await runPCSResultAsync(["--version"], { timeoutMs: 20000 });
    if (!result || result.status !== 0) return null;
    return parseEngineVersion(result.output || "");
  } catch {
    return null;
  }
}

// 版本过旧时给出**可执行**的提示，而不是让用户对着上游的误导性报错
// 去检查自己的 STOKEN。
async function assertEngineSupportsTransfer() {
  const version = await readEngineVersion();
  if (engineSupportsTransfer(version)) return;
  const text = `v${version.major}.${version.minor}.${version.patch}`;
  throw new Error(
    `当前 BaiduPCS-Go 引擎版本过旧（${text}）：上游缺陷 #534 会让分享转存误报` +
    `「请确认登录参数中已经包含了网盘STOKEN」（实际是分享页被百度反爬拦截，STOKEN 本身没问题）。` +
    `请升级引擎到 v${MIN_ENGINE_VERSION}+：重新执行 \`npm i -g baiduwangpan-cli\` 即可自动下载新版引擎。`
  );
}

// 从引擎 stdout 判定转存结果。独立成函数以便在**所有平台**上直接测试
// （引擎调用路径需要可执行假引擎，在 Windows 上会被 skip）。
//
// 判定顺序：
//   1) 失败行（引擎失败时退出码仍为 0，只能靠正文）
//   2) 通用引擎错误
//   3) 成功行必须**锚定 stdout 末尾**
function classifyTransferOutput(output) {
  const text = String(output || "");
  // 失败行优先于成功行 —— 引擎可能在失败前打出含"成功"字样的噪声行。
  const failure = text.match(TRANSFER_FAILURE_RE);
  const engineError = detectEngineError(text);
  // 失败分支里**仍要跑一次 detectEngineError**：引擎的失败行本身就带 errno
  // （"分享链接转存到网盘失败: 遇到错误, 远端服务器返回错误, 代码: 31066, 消息: ..."），
  // 之前这里固定返回 null —— Agent 拿不到可判定的错误码，只能盲目重试。
  if (failure) {
    return {
      ok: false,
      reason: failure[1] || "引擎未说明失败原因",
      errno: engineError ? engineError.errno : null,
      savedName: "",
      savedNames: [],
    };
  }
  if (engineError) {
    return { ok: false, reason: engineError.message, errno: engineError.errno, savedName: "", savedNames: [] };
  }
  // 成功必须锚定 stdout 末尾：上游打印成功行后即结束。
  // 早期实现用 `/^…$/m` 逐行匹配，任何一行命中即算成功 ——
  // 于是"引擎在成功行之后又打印了别的内容"也会被当成成功。
  if (!TRANSFER_SUCCESS_RE.test(text.replace(/\s+$/, ""))) {
    return {
      ok: false,
      reason: "引擎未返回明确的转存成功结果，请检查引擎登录态和分享链接",
      errno: null,
      savedName: "",
      savedNames: [],
    };
  }
  // 成功行的捕获组里就是**落地文件名**（上游 transfer.go 打印的是 resp["filename"]）。
  // 之前正则明明捕获了它却从不读出 —— 调用方拿不到转存后的文件名，只能自己猜。
  const savedNames = extractSavedNames(text);
  return { ok: true, reason: "", errno: null, savedName: savedNames[0] || "", savedNames };
}

// 取出成功行里保存的文件名。引擎一次转存可能落多个文件，会连着打多行
// "保存了X到当前目录" —— 从末尾往前收集连续的成功行（成功行必须在 stdout 末尾）。
function extractSavedNames(output) {
  const text = String(output || "").replace(/\s+$/, "");
  const lines = text.split(/\r?\n/);
  const names = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(TRANSFER_SUCCESS_LINE_RE);
    if (!m) break;
    names.unshift(m[1].trim());
  }
  return names;
}

// 问引擎"当前工作目录"：引擎自带 `pwd` 子命令，打印的就是工作目录（实测为 "/"）。
//
// 为什么要问：转存落点是引擎**自己的持久化工作目录**（上游 transfer.go 里的
// GetActiveUser().Workdir），bdp 之前只返回字面量 "engine-workdir"，
// 调用方拿不到网盘上的真实路径 → 转存之后没法接着用那个文件。
//
// 探测失败**不能**让整条转存失败：转存已经成功了，工作目录拿不到只是少一个信息；
// 拿不到就退回 "/" 并把 workdirKnown 标成 false（调用方据此知道路径是兜底值）。
async function readEngineWorkdir() {
  try {
    const result = await runPCSResultAsync(["pwd"], { timeoutMs: 20000 });
    if (!result || result.status !== 0) return { workdir: "/", known: false };
    const lines = String(result.output || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const dir = lines.find((l) => l.startsWith("/"));
    if (!dir) return { workdir: "/", known: false };
    return { workdir: dir, known: true };
  } catch {
    return { workdir: "/", known: false };
  }
}

// 网盘绝对路径拼接：workdir 为 "/" 时不能拼成 "//x"。
function joinRemotePath(dir, name) {
  const base = String(dir || "/").replace(/\/+$/, "");
  const leaf = String(name || "").replace(/^\/+/, "");
  if (!leaf) return base || "/";
  return base + "/" + leaf;
}

module.exports = {
  planTransfer, transferShare, parseEngineVersion, engineSupportsTransfer,
  MIN_ENGINE_VERSION, classifyTransferOutput,
  // 工作目录探测（导出便于单测直接验证"探测失败不致命"）
  readEngineWorkdir, joinRemotePath,
};
