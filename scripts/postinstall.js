#!/usr/bin/env node

/**
 * postinstall.js — 自动下载 BaiduPCS-Go 二进制
 *
 * 跨平台支持: Windows / macOS / Linux (x64, arm64, 386)
 * 下载加速:   镜像(ghfast/ghproxy...) 优先 → GitHub 兜底（大陆网络 GitHub 常 DNS 污染）
 * 解压方式:   纯 Node（首选，全程不经 shell）→ unzip / python3 / PowerShell 兜底
 *
 * 1.1.0 已知问题修复:
 *  - 镜像顺序: 国内网络优先用 ghfast/ghproxy，GitHub 放最后
 *  - download() 补 file stream error 处理：第一个镜像部分下载失败时不再直接崩溃，
 *    确保 5 个源按顺序 fallback（此前"只跑 1 行就抛出"）
 *  - 全部失败时打印每个源的完整下载地址，便于手动下载
 *  - 发现版本子目录(BaiduPCS-Go-vX/)里的二进制时提升到固定路径（修复后无需手改 config）
 *
 * v1.15.0 安全修复:
 *  - **下载产物必须通过 sha256 校验才允许解压/落地**。镜像只是「下载加速渠道」，
 *    不是信任根 —— 信任根是 EXPECTED_SHA256 里写死的期望值（可用环境变量覆盖）。
 *  - **期望值缺失 = 拒绝安装**（安全默认）：无法证明完整性就不装，
 *    宁可让用户手动放置二进制，也不把一个来路不明的可执行文件放进包根。
 *  - 校验不通过 → 立刻删除已下载文件并中止，**绝不**复制到包根。
 *  - 解压全程 spawnSync + argv 数组，**不经 shell**：修掉「安装路径插进 shell 命令」
 *    导致的 PowerShell/cmd 注入（路径含单引号时闭合引号后剩余部分被当代码解析）。
 */

const https = require("https");
const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { spawnSync } = require("child_process");

const PKG_ROOT = path.join(__dirname, "..");
const REPO = "qjfoidnh/BaiduPCS-Go";
const VERSION = "v4.0.2";

// GitHub 下载加速镜像（按优先级排列）：大陆网络优先镜像，GitHub 放最后兜底
const MIRRORS = [
  (asset) => `https://ghfast.top/https://github.com/${REPO}/releases/download/${VERSION}/${asset}`,
  (asset) => `https://ghproxy.net/https://github.com/${REPO}/releases/download/${VERSION}/${asset}`,
  (asset) => `https://mirror.ghproxy.com/https://github.com/${REPO}/releases/download/${VERSION}/${asset}`,
  (asset) => `https://gh-proxy.com/https://github.com/${REPO}/releases/download/${VERSION}/${asset}`,
  (asset) => `https://github.com/${REPO}/releases/download/${VERSION}/${asset}`,
];

// ── 完整性校验（sha256）────────────────────────────────────
//
// 为什么必须校验：
//   镜像站（ghfast/ghproxy/gh-proxy）都是**无认证的公开 CORS 代理**，任何人都能
//   挂一个同名路径返回任意内容。下载到的 zip 会被解压成一个可执行文件，
//   随后由 lib/pan.js spawn 并携带用户的 BDUSS/STOKEN ——
//   也就是说，一个被投毒的二进制能直接偷走网盘会话。
//
// 信任模型：
//   信任根 = EXPECTED_SHA256 里写死的官方 sha256（可用环境变量临时覆盖）。
//   镜像 = 只是「省流量的下载加速渠道」，它的产物同样要过同一个 sha256 校验。
//   校验不通过的镜像产物一律不落地。
//
// 补值指引（无法联网核对官方 release 时请照此补）：
//   1) 打开官方 release 页下载对应 zip
//        https://github.com/qjfoidnh/BaiduPCS-Go/releases/tag/${VERSION}
//   2) 算校验值（任选其一）
//        sha256sum <asset>.zip                              # Linux / macOS
//        certutil -hashfile <asset>.zip SHA256             # Windows
//   3) 把 64 位 hex 填进下面表的同名 key
//   4) 不想改代码时，临时注入（安装这一次生效）
//        BDP_PCS_SHA256=<64位hex> npm install
//        （或按平台精确注入：BDP_PCS_SHA256_BAIDUPCS_GO_V4_0_2_WINDOWS_X64_ZIP=<hex>）
//
// 注意：**不要**把哈希值填成镜像站算出来的值 —— 那样等于把信任根交给了镜像。
// 必须是官方 release 原始产物的 sha256。
const EXPECTED_SHA256 = {
  // ── 官方 release v4.0.2 的 8 个平台资产哈希（信任根）─────────────
  //
  // 来源（三个来源互相独立，结论一致）：
  //   ① 从官方 release 下载 zip 后本地实算 sha256：
  //      https://github.com/qjfoidnh/BaiduPCS-Go/releases/download/v4.0.2/<资产名>
  //   ② 同址**二次独立下载**重算 —— 8/8 与第一次逐位相同（排除传输偶然损坏）。
  //   ③ 官方 release 页自己公示的 digest（GitHub 计算）—— 8/8 与 ① 完全一致：
  //      https://github.com/qjfoidnh/BaiduPCS-Go/releases/tag/v4.0.2
  //
  // 资产名必须与 getAssetName() 生成的名字**逐字相同**（含大小写与连字符），
  // 否则下面的表就是死表。test/postinstall-assets.test.js 会把这条不变量钉住。
  "BaiduPCS-Go-v4.0.2-windows-x64.zip": "ce72b3155a710b7c4a2b15611c3aebd11a057d7cccf0529e7703bdde04f0aa30",
  "BaiduPCS-Go-v4.0.2-windows-x86.zip": "cd9eae3d3251a211382a199b0ad98855fe749a987558a6e7650bd7c536c9ee42",
  "BaiduPCS-Go-v4.0.2-darwin-osx-amd64.zip": "0f002388aa944f18eeb0e2285f35463429070c78459c32b34210d59fd17be58c",
  "BaiduPCS-Go-v4.0.2-darwin-osx-arm64.zip": "1d9b6f9f05c264a1345c198d12d612837838cea13640d3a10d1bed077068fef6",
  "BaiduPCS-Go-v4.0.2-linux-amd64.zip": "b5f51388b510433668ca22fa5a1cb8840fb4d9725c5edc830554645010a62339",
  "BaiduPCS-Go-v4.0.2-linux-arm64.zip": "d3568749f6475f9409b2d395466fa495133ca97f0582dbb15649a7074ed0b7fc",
  "BaiduPCS-Go-v4.0.2-linux-386.zip": "e7013d513ef9f83a0e685eb2238f2cb58c539f08b9f7c68e3e80370a42999f1b",
  "BaiduPCS-Go-v4.0.2-freebsd-amd64.zip": "43e410585118f60e43fa6d4769c8cdc272969d0a7c5e6a8f16712e65c87d6ee1",
};

/** 资产名 → 环境变量 key（精确到平台，避免一个值盖掉所有平台） */
function assetEnvKey(assetName) {
  return "BDP_PCS_SHA256_" + String(assetName).toUpperCase().replace(/[^0-9A-Z]+/g, "_");
}

/** 归一化 sha256：只接受 64 位 hex（小写）。非法值一律当作「没有」 */
function normalizeSha256(value) {
  const s = String(value == null ? "" : value).trim().toLowerCase();
  if (!s) return "";
  if (!/^[0-9a-f]{64}$/.test(s)) return "";
  return s;
}

/**
 * 解析某个资产应当使用的期望 sha256。
 * 优先级：平台精确环境变量 > 通用环境变量 > EXPECTED_SHA256 硬编码表。
 * @returns {{sha256: string, source: string}} sha256 为空表示缺失（必须拒绝安装）
 */
function expectedSha256For(assetName, env = process.env) {
  const e = env || {};
  const key = assetEnvKey(assetName);
  const specific = normalizeSha256(e[key]);
  if (specific) return { sha256: specific, source: "env:" + key };
  const generic = normalizeSha256(e.BDP_PCS_SHA256);
  if (generic) return { sha256: generic, source: "env:BDP_PCS_SHA256" };
  const hard = normalizeSha256(EXPECTED_SHA256[assetName]);
  if (hard) return { sha256: hard, source: "EXPECTED_SHA256" };
  return { sha256: "", source: "missing" };
}

/** 流式计算文件 sha256（不把整个文件读进内存） */
function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

/** 缺失校验值时的补值指引（打印给用户看） */function printMissingChecksumGuidance(assetName) {
  const key = assetEnvKey(assetName);
  console.warn("");
  console.warn("  bdp: ⛔ 拒绝安装引擎：缺少该平台的 sha256 期望值（安全默认）。");
  console.warn(`  bdp:   资产: ${assetName}`);
  console.warn("  bdp:   下载到的二进制会被 spawn 并携带你的 BDUSS/STOKEN，");
  console.warn("  bdp:   无法证明完整性就不能装（镜像站是无认证的公开代理，不能当信任根）。");
  console.warn("");
  console.warn("  bdp: 补值方式（三选一）：");
  console.warn("  bdp:   1) 打开官方 release 下载该 zip，算出 sha256 后填进");
  console.warn(`  bdp:      scripts/postinstall.js 的 EXPECTED_SHA256["${assetName}"]`);
  console.warn(`  bdp:   2) 安装这一次用环境变量注入：BDP_PCS_SHA256=<64位hex> npm install`);
  console.warn(`  bdp:   3) 精确注入（只影响本平台）：${key}=<64位hex> npm install`);
  console.warn("");
  console.warn("  bdp: 算 sha256：");
  console.warn(`  bdp:   sha256sum ${assetName}          # Linux / macOS`);
  console.warn(`  bdp:   certutil -hashfile ${assetName} SHA256   # Windows`);
  console.warn("");
  console.warn("  bdp: 官方 release：");
  console.warn(`  bdp:   https://github.com/${REPO}/releases/tag/${VERSION}`);
  console.warn("");
  console.warn("  bdp: 也可以完全跳过自动安装，手动把 BaiduPCS-Go 放到包根：");
  console.warn(`  bdp:   ${PKG_ROOT}`);
  console.warn("  bdp:   （或版本子目录，如 BaiduPCS-Go-v4.0.2-windows-x64/，CLI 会自动发现）");
  console.warn("");
}

/**
 * 校验已下载的 zip，**不通过即删除**（绝不留下未经验证的可执行文件来源）。
 *
 * 抽成独立函数是为了让「校验失败必须删文件」这条不变量可被单测直接钉住 ——
 * 它原先内联在 main() 里，只能靠读代码保证。
 *
 * @returns {Promise<{ok:boolean, actual:string, reason:null|"read-error"|"mismatch", error?:Error}>}
 */
async function verifyZipIntegrity(zipPath, expectedSha256) {
  let actual = "";
  try {
    actual = await sha256File(zipPath);
  } catch (e) {
    try { fs.unlinkSync(zipPath); } catch {}
    return { ok: false, actual: "", reason: "read-error", error: e };
  }
  if (!expectedSha256 || actual !== String(expectedSha256).toLowerCase()) {
    try { fs.unlinkSync(zipPath); } catch {}
    return { ok: false, actual, reason: "mismatch" };
  }
  return { ok: true, actual, reason: null };
}

// ── 平台检测 ────────────────────────────────────────────

/**
 * 受支持的 (platform, arch) → 官方资产名 —— **单一事实来源**。
 *
 * 为什么要有这张矩阵（而不是像以前那样 switch 拼字符串）：
 *   EXPECTED_SHA256 表里的 key 必须与实际下载的资产名**逐字相同**，
 *   否则表就是死表（下载成功 → 校验时找不到期望值 → 拒绝安装）。
 *   以前两处各写一份（switch 拼名字 vs 手工敲表里的 key），
 *   改版本号时很容易只改一处 ⇒ 静默变成「永远拒绝安装」。
 *   现在：矩阵是唯一出处，EXPECTED_SHA256 的 key 由它校验，
 *   getAssetName() 也只从它取名字 —— 三者不可能对不上。
 *
 * 覆盖范围 = 用户已拍板的 8 个平台资产（官方 release v4.0.2 全部 15 个资产里
 * 的这 8 个；其余如 linux-mips / windows-arm64 暂不纳管，
 * 因为它们没有列入 EXPECTED_SHA256 的信任根 ⇒ 属于「无法证明完整性」的平台，
 * 按安全默认拒绝自动安装，而不是下载一份无法校验的可执行文件）。
 */
const SUPPORTED_TARGETS = [
  { platform: "win32", arch: "x64", assetName: "BaiduPCS-Go-v4.0.2-windows-x64.zip" },
  { platform: "win32", arch: "ia32", assetName: "BaiduPCS-Go-v4.0.2-windows-x86.zip" },
  { platform: "darwin", arch: "x64", assetName: "BaiduPCS-Go-v4.0.2-darwin-osx-amd64.zip" },
  { platform: "darwin", arch: "arm64", assetName: "BaiduPCS-Go-v4.0.2-darwin-osx-arm64.zip" },
  { platform: "linux", arch: "x64", assetName: "BaiduPCS-Go-v4.0.2-linux-amd64.zip" },
  { platform: "linux", arch: "arm64", assetName: "BaiduPCS-Go-v4.0.2-linux-arm64.zip" },
  { platform: "linux", arch: "ia32", assetName: "BaiduPCS-Go-v4.0.2-linux-386.zip" },
  { platform: "freebsd", arch: "x64", assetName: "BaiduPCS-Go-v4.0.2-freebsd-amd64.zip" },
];

/** 把 os.arch() 归一到矩阵里用的 arch 口径（x32/arm → ia32；aarch64 → arm64）。 */
function normalizeArch(arch) {
  const a = String(arch || "").toLowerCase();
  if (a === "aarch64") return "arm64";
  if (a === "x32" || a === "arm") return "ia32";
  return a;
}

/**
 * 取当前（或指定）平台对应的官方资产名。
 * @param {{platform?:string, arch?:string}} [opts] 仅测试用；缺省取本机平台
 * @returns {{assetName:string, osName:string, archName:string, platform:string, arch:string}}
 */
function getAssetName(opts) {
  const o = opts || {};
  const platform = String(o.platform || os.platform()).toLowerCase();
  const arch = normalizeArch(o.arch || os.arch());

  const hit = SUPPORTED_TARGETS.find((t) => t.platform === platform && t.arch === arch);
  if (!hit) {
    throw new Error(
      `Unsupported platform/arch: ${platform}/${arch}` +
        `（bdp 支持的官方引擎资产：${SUPPORTED_TARGETS.map((t) => t.platform + "/" + t.arch).join(", ")}）`
    );
  }
  return {
    assetName: hit.assetName,
    osName: hit.platform,
    archName: hit.arch,
    platform: platform,
    arch: arch,
  };
}

function getBinaryName() {
  return os.platform() === "win32" ? "BaiduPCS-Go.exe" : "BaiduPCS-Go";
}

// ── 下载 ────────────────────────────────────────────────

function download(url, dest, timeout = 60000) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(dest);
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { file.close(); } catch {}
        fs.unlink(dest, () => {});
        reject(new Error("timeout"));
      }
    }, timeout);

    // 统一失败路径：清定时器 + 关流 + 删残留文件。file stream 的 error 也走这里，
    // 防止第一个镜像部分下载失败后 file 抛 EPIPE/ENOSPC 未捕获导致整个 postinstall 崩溃
    // （1.1.0 实测"只跑 1 行就抛出"，fallback 没机会执行）。
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { file.close(); } catch {}
      fs.unlink(dest, () => {});
      reject(err);
    };

    file.on("error", (e) => fail(e));

    const req = (url, redirects = 0) => {
      if (redirects > 5) {
        fail(new Error("too many redirects"));
        return;
      }

      const client = url.startsWith("https") ? https : http;
      let r;
      try {
        r = client.get(url, { timeout: 15000 }, (res) => {
          // 处理重定向
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            res.resume();
            req(res.headers.location, redirects + 1);
            return;
          }
          if (res.statusCode !== 200) {
            res.resume();
            fail(new Error(`HTTP ${res.statusCode}`));
            return;
          }
          res.pipe(file);
          file.on("finish", () => {
            file.close(() => {
              if (!settled) {
                settled = true;
                clearTimeout(timer);
                resolve();
              }
            });
          });
        });
      } catch (e) {
        fail(e);
        return;
      }

      r.on("error", (e) => fail(e));

      r.on("timeout", () => {
        if (!settled) {
          r.destroy();
          fail(new Error("connection timeout"));
        }
      });
    };

    req(url);
  });
}

/**
 * 逐个镜像下载。
 *
 * 完整性校验在**这里之外**做（main 里，下载成功之后）：
 * 镜像只是加速渠道，它返回的字节同样要过 sha256 校验才能用。
 */
async function downloadWithMirrors(assetName, dest, options) {
  const opts = options || {};
  const errors = [];
  const timeoutMs = opts.timeoutMs || downloadTimeoutMs(opts.env);
  for (let i = 0; i < MIRRORS.length; i++) {
    const url = MIRRORS[i](assetName);
    const label = i === MIRRORS.length - 1 ? "GitHub" : new URL(MIRRORS[i]("x")).hostname;
    process.stdout.write(`  bdp: trying ${label}...`);
    try {
      await download(url, dest, timeoutMs);
      console.log(" OK");
      return { ok: true, url, label };
    } catch (e) {
      const msg = e.message || String(e);
      errors.push(`${label}: ${msg}`);
      console.log(` failed (${msg})`);
      if (fs.existsSync(dest)) {
        try { fs.unlinkSync(dest); } catch {}
      }
      // GitHub DNS 污染提示
      if (/ENOTFOUND|EAI_AGAIN|ETIMEDOUT/i.test(msg) && label === "GitHub") {
        console.log("  bdp:   （GitHub 解析失败——大陆网络常见 DNS 污染，前面的镜像通常可用）");
      }
      // 超时要说清是「超时」而不是笼统的失败，并告诉用户怎么调（审计第 2 条）
      if (/^timeout$/i.test(msg)) {
        console.log(
          "  bdp:   （下载超时：本次上限 " + Math.round(timeoutMs / 1000) +
            "s。慢网络可用 BDP_PCS_DOWNLOAD_TIMEOUT_MS=180000 npm install 放宽）"
        );
      }
    }
  }
  return { ok: false, errors };
}

// ── 解压 ────────────────────────────────────────────────
//
// 全部走 spawnSync + argv 数组，**不经 shell**（shell: false 是默认）。
// 旧写法 `execSync(\`powershell ... -Path '${zipPath}' ...\`)` 把安装路径拼进了
// shell 命令串：路径含单引号（C:\Users\O'Brien\...）时引号提前闭合，
// 剩余部分被 PowerShell 当代码解析 —— 那是实打实的命令注入。
// 现在路径只作为独立 argv 传给子进程，shell 不参与解析。

/** ZIP 成员解压后的落盘路径必须留在 destDir 内（防 zip slip） */
function resolveInside(destDir, entryName) {
  const normalized = String(entryName).replace(/\\/g, "/");
  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) return null; // 绝对路径
  const target = path.resolve(destDir, normalized);
  const root = path.resolve(destDir);
  if (target !== root && !target.startsWith(root + path.sep)) return null;
  return target;
}

/**
 * 纯 Node 解压（首选路径，零 shell）。
 * 复用 lib/zip.js 的中央目录解析与 inflate（无新增依赖）。
 */
function extractZipPureNode(zipPath, destDir) {
  let zip;
  try {
    zip = require("../lib/zip");
  } catch {
    return false;
  }
  let buf;
  try {
    buf = fs.readFileSync(zipPath);
  } catch {
    return false;
  }
  if (!buf || buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b) return false; // 非 ZIP

  const tailLen = Math.min(buf.length, 66560);
  const tail = buf.slice(buf.length - tailLen);
  const parsed = zip.parseCentralDirectory(tail, buf.length - tailLen);
  if (!parsed) return false;

  let entries = parsed.entries;
  if (parsed.needCentralDirectory) {
    // 中央目录超出尾部窗口 → 按 EOCD 记录精确取目录区
    const cd = buf.slice(parsed.cdOffset, parsed.cdOffset + parsed.cdSize);
    entries = zip.parseCentralDirectoryEntries(cd, parsed.entryCount);
  }
  if (!entries || !entries.length) return false;

  try {
    fs.mkdirSync(destDir, { recursive: true });
  } catch {
    return false;
  }

  for (const entry of entries) {
    const target = resolveInside(destDir, entry.name);
    if (!target) continue; // 越界成员直接丢弃（不写盘）
    if (entry.isDir) {
      try { fs.mkdirSync(target, { recursive: true }); } catch {}
      continue;
    }
    let data;
    try {
      data = zip.readZipMember(buf, entry);
    } catch {
      return false;
    }
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data);
    } catch {
      return false;
    }
  }
  return true;
}

/** unzip 兜底（Unix 常见）：spawnSync 不经 shell */
function extractZipUnzip(zipPath, destDir) {
  try {
    const r = spawnSync("unzip", ["-o", "-q", zipPath, "-d", destDir], { stdio: "ignore", timeout: 60000 });
    return r.status === 0;
  } catch {
    return false;
  }
}

/** python3 / python 兜底：脚本与路径分离（argv），不经 shell */
function extractZipPython(zipPath, destDir) {
  const code = "import sys,zipfile;zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])";
  for (const bin of ["python3", "python"]) {
    try {
      const r = spawnSync(bin, ["-c", code, zipPath, destDir], { stdio: "ignore", timeout: 60000 });
      if (r.status === 0) return true;
    } catch {
      /* 该解释器不存在 → 试下一个 */
    }
  }
  return false;
}

/**
 * PowerShell 兜底（Windows）。
 *
 * 路径作为**独立参数**传给脚本块的 $args / $p，不拼进命令串：
 *   -Command "& { param($zip,$dest) Expand-Archive -LiteralPath $zip -DestinationPath $dest -Force }" <zip> <dest>
 * 单引号、$、; 等字符在路径里不会被解释。
 */
function extractZipPowerShell(zipPath, destDir) {
  const script = "& { param($zip,$dest) Expand-Archive -LiteralPath $zip -DestinationPath $dest -Force }";
  try {
    const r = spawnSync(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script, zipPath, destDir],
      { stdio: "ignore", timeout: 60000 }
    );
    return r.status === 0;
  } catch {
    return false;
  }
}

/**
 * 解压 zip 到 destDir。
 * 顺序：纯 Node → unzip → python → PowerShell。**任何一条都不经 shell。**
 */
function extractZip(zipPath, destDir) {
  if (extractZipPureNode(zipPath, destDir)) return true;
  if (extractZipUnzip(zipPath, destDir)) return true;
  if (extractZipPython(zipPath, destDir)) return true;
  if (os.platform() === "win32" && extractZipPowerShell(zipPath, destDir)) return true;
  return false;
}

// ── 主逻辑 ──────────────────────────────────────────────

function findExistingBinary(binName) {
  const binPath = path.join(PKG_ROOT, binName);
  if (fs.existsSync(binPath)) return { path: binPath, versioned: false };
  // 版本子目录（上次 postinstall 失败后手动解压的常见位置）
  try {
    for (const entry of fs.readdirSync(PKG_ROOT, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.includes("BaiduPCS-Go")) {
        const p = path.join(PKG_ROOT, entry.name, binName);
        if (fs.existsSync(p)) return { path: p, versioned: true };
      }
    }
  } catch {}
  return null;
}

/**
 * 读已安装引擎的版本号（跑一次 `--version`）。
 *
 * 为什么要读版本（审计第 2 条）：
 *   以前 postinstall 看到「已有 BaiduPCS-Go」就**无条件跳过** ——
 *   不管它是 v3.x 还是别的什么版本。CLI 侧按 v4.0.2 的行为写死
 *   （分享转存、离线下载等接口在老版本上会失败），于是用户拿到的是
 *   一个「装上了但用不了」的引擎，且没有任何提示。
 *
 * @returns {{ok:boolean, version:string|null, raw:string}} ok=false 表示读不到版本
 */
function detectEngineVersion(binPath, options) {
  const opts = options || {};
  const args = Array.isArray(opts.args) ? opts.args : ["--version"];
  try {
    const r = spawnSync(binPath, args, {
      encoding: "utf-8",
      timeout: opts.timeoutMs || 15000,
      windowsHide: true,
    });
    const raw = String((r && r.stdout) || "") + String((r && r.stderr) || "");
    // 形如 "BaiduPCS-Go version v4.0.2"
    const m = raw.match(/version\s+v?(\d+(?:\.\d+)*)/i);
    if (!m) return { ok: false, version: null, raw: raw.trim() };
    return { ok: true, version: m[1], raw: raw.trim() };
  } catch {
    return { ok: false, version: null, raw: "" };
  }
}

/**
 * 下载总超时（毫秒）—— **可配置**，默认 90s。
 *
 * 为什么可配置（审计第 2 条）：
 *   大陆网络下镜像站有时要 1-2 分钟才起效，固定 90s 会让慢网络用户
 *   直接失败，且提示只有一句 "timeout"，看不出是「超时」还是「源挂了」。
 *
 * 环境变量：BDP_PCS_DOWNLOAD_TIMEOUT_MS（正整数，毫秒）。
 */
function downloadTimeoutMs(env) {
  const e = env || process.env;
  const n = parseInt(e.BDP_PCS_DOWNLOAD_TIMEOUT_MS, 10);
  if (Number.isFinite(n) && n > 0) return n;
  return 90000;
}

async function main() {
  const binName = getBinaryName();
  const binPath = path.join(PKG_ROOT, binName);

  // 已存在则**先校验版本**（审计第 2 条）：老版本要升级，不能一律跳过。
  // 版本子目录里的二进制提升到固定路径（CLI 固定路径优先，且不依赖版本号）。
  const existing = findExistingBinary(binName);
  if (existing) {
    const ver = detectEngineVersion(existing.path);
    const wanted = String(VERSION).replace(/^v/, "");
    const current = ver.ok ? String(ver.version).replace(/^v/, "") : "";
    const upToDate = ver.ok && current === wanted;
    if (upToDate) {
      if (existing.versioned) {
        try {
          fs.copyFileSync(existing.path, binPath);
          if (os.platform() !== "win32") { try { fs.chmodSync(binPath, 0o755); } catch {} }
          console.log(`  bdp: ✅ BaiduPCS-Go promoted from ${path.basename(path.dirname(existing.path))} to fixed path.`);
        } catch (e) {
          console.log(`  bdp: ⚠️  版本子目录已发现但提升失败: ${e.message}`);
        }
      } else {
        console.log(`  bdp: BaiduPCS-Go already exists (v${current}), skipping.`);
      }
      return;
    }
    // 版本不对（或读不到版本）→ 继续往下走安装流程，覆盖升级。
    console.log(
      `  bdp: ⚠️  已安装的 BaiduPCS-Go 版本是 ${current || "未知"}（期望 v${wanted}），将升级。`
    );
    if (existing.versioned) {
      try {
        fs.copyFileSync(existing.path, binPath);
        if (os.platform() !== "win32") { try { fs.chmodSync(binPath, 0o755); } catch {} }
      } catch {
        /* 提升失败不致命：下面的解压会直接写到固定路径 */
      }
    }
  }

  const { assetName } = getAssetName();
  const zipPath = path.join(PKG_ROOT, assetName);

  console.log("");
  console.log("  bdp: Installing BaiduPCS-Go (百度网盘 CLI 引擎)...");

  // ── 完整性闸门（先于下载）────────────────────────────
  // 期望值缺失 → 直接拒绝安装，不下载任何东西。
  // （镜像站是无认证的公开代理，下载到的字节在没有期望值时无法证明是官方产物。）
  const expected = expectedSha256For(assetName);
  if (!expected.sha256) {
    printMissingChecksumGuidance(assetName);
    return;
  }

  // 下载（镜像优先 → GitHub 兜底）
  const result = await downloadWithMirrors(assetName, zipPath);
  if (!result.ok) {
    console.warn("  bdp: ⚠️  所有下载源失败（大陆网络常见：GitHub DNS 污染 / 镜像暂时抽风）。");
    console.warn(`  bdp: 请手动下载 ${assetName}（任一地址均可）:`);
    for (const m of MIRRORS) console.warn(`  bdp:   ${m(assetName)}`);
    console.warn(`  bdp: 解压后把 ${binName} 放到: ${PKG_ROOT}`);
    console.warn("  bdp:   （或版本子目录，如 BaiduPCS-Go-v4.0.2-windows-x64/，CLI 会自动发现）");
    console.warn("  bdp: 也可直接确保 BaiduPCS-Go 在 PATH 中（包仍可正常使用）。");
    console.warn("");
    process.exit(0); // 不阻断 npm install
  }

  // ── 完整性校验（先于解压）────────────────────────────
  // 不通过 → 删除已下载文件 + 中止，绝不复制到包根。
  const verdict = await verifyZipIntegrity(zipPath, expected.sha256);
  if (!verdict.ok && verdict.reason === "read-error") {
    console.warn(`  bdp: ⛔ 校验失败：无法读取下载文件（${verdict.error && verdict.error.message}），已删除，放弃安装。`);
    process.exit(0);
  }
  if (!verdict.ok) {
    console.warn("");
    console.warn("  bdp: ⛔ sha256 校验不通过 —— 已中止安装，下载文件已删除。");
    console.warn(`  bdp:   资产:     ${assetName}`);
    console.warn(`  bdp:   来源:     ${result.label}`);
    console.warn(`  bdp:   期望值:   ${expected.sha256}（${expected.source}）`);
    console.warn(`  bdp:   实际值:   ${verdict.actual}`);
    console.warn("  bdp: 该产物可能来自被投毒的镜像或传输损坏，**没有**复制到包根。");
    console.warn("  bdp: 请确认官方 release 的 sha256 后重试：");
    console.warn(`  bdp:   https://github.com/${REPO}/releases/tag/${VERSION}`);
    console.warn("");
    process.exit(0);
  }
  console.log(`  bdp: sha256 OK (${verdict.actual.slice(0, 12)}…)`);

  // 解压
  console.log("  bdp: Extracting...");
  if (!extractZip(zipPath, PKG_ROOT)) {
    console.warn(`  bdp: ⚠️  解压失败。请手动解压: ${zipPath}`);
    process.exit(0);
  }

  // 查找并移动二进制
  let found = false;
  function searchDir(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === binName) {
        const src = path.join(dir, entry.name);
        if (!found) {
          fs.copyFileSync(src, binPath);
          found = true;
        }
      }
      if (entry.isDirectory() && entry.name.includes("BaiduPCS-Go")) {
        searchDir(path.join(dir, entry.name));
      }
    }
  }
  searchDir(PKG_ROOT);

  if (found) {
    // Unix 设置可执行权限
    if (os.platform() !== "win32") {
      try { fs.chmodSync(binPath, 0o755); } catch {}
    }
    console.log(`  bdp: ✅ BaiduPCS-Go installed.`);
  } else {
    console.warn("  bdp: ⚠️  解压后未找到二进制。");
    console.warn(`  bdp: 请手动解压并把 ${binName} 放到: ${PKG_ROOT}`);
  }

  // 清理 zip 和解压目录
  try { fs.unlinkSync(zipPath); } catch {}
  for (const entry of fs.readdirSync(PKG_ROOT, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name.includes("BaiduPCS-Go-v")) {
      try { fs.rmSync(path.join(PKG_ROOT, entry.name), { recursive: true }); } catch {}
    }
  }

  console.log("");
}

module.exports = {
  EXPECTED_SHA256,
  MIRRORS,
  REPO,
  VERSION,
  SUPPORTED_TARGETS,
  assetEnvKey,
  expectedSha256For,
  normalizeSha256,
  sha256File,
  verifyZipIntegrity,
  getAssetName,
  getBinaryName,
  detectEngineVersion,
  downloadTimeoutMs,
  extractZip,
  extractZipPureNode,
  resolveInside,
  main,
};

if (require.main === module) {
  main().catch((e) => {
    console.warn(`  bdp: ⚠️  Post-install error: ${e.message}`);
    console.warn("  bdp: The package will still work if BaiduPCS-Go is in your PATH.");
    process.exit(0); // 永不阻断 npm install
  });
}
