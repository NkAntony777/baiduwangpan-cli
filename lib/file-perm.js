/**
 * lib/file-perm.js — 把敏感文件收紧到「仅当前用户可读写」
 *
 * 为什么需要它：
 *   Node 的 `fs.writeFileSync(path, data, { mode: 0o600 })` 在 **Windows 上不收紧 ACL** ——
 *   mode 只映射到「只读位」，同机其他用户照样能读。于是 config.json（BDUSS/STOKEN）、
 *   MCP 令牌文件、`--json-file` 产物（可能带令牌）在 Windows 上等于明文裸奔。
 *
 * 做法：
 *   - POSIX：chmod 0600（普通用户即可，失败吞掉）
 *   - Windows：`icacls <file> /inheritance:r /grant:r <user>:F`
 *     —— 断开继承、只保留当前用户一条 ACE。
 *
 * 全部是**尽力而为**：权限收紧失败绝不能让主流程失败（只读介质、域策略、
 * 非 NTFS 文件系统上都可能失败）。失败时返回 { ok:false, reason } 供调用方决定是否告警。
 */
const fs = require("fs");
const os = require("os");
const { spawnSync } = require("child_process");

// 同一路径只收紧一次：config.save() 在测试里可能被反复调用，
// 每次 spawn 一个 icacls（几十毫秒）没必要。
//
// ⚠️ 但缓存必须**感知文件被换掉**：config.save() 的写法是
// 「写 <file>.tmp-<pid> → rename 成 <file>」。rename 出来的新文件
// **没有**之前收紧过的 ACL（ACL 跟着 inode 走，不跟着路径走）——
// 于是同一进程里第二次 config.save() 之后，config.json 的 ACL 退回继承态，
// 出现 `Authenticated Users:(I)(M)`（可读可改，实测）。
// 而 README 的标准登录命令 `bdp --profile svip login --bduss … --stoken …`
// 恰好在一次进程里保存两次（useProfile + setAuth）—— 刚写入的凭证就是这种状态。
//
// 所以缓存里记下「收紧时这个文件是谁」（inode + mtime + size），
// 下次调用先核对文件还是不是同一个 —— 不是就**重新收紧**。
const hardenedPaths = new Map();
// 已经告警过的路径（收紧失败时每个路径只提示一次）
const warnedPaths = new Set();

/**
 * 取文件身份：inode + mtime + size。
 * 任何一项变了都说明「文件被换过了」→ 之前的 ACL 加固不再作数。
 * （Windows 上 fs.statSync 也给 ino（文件索引），rename 前后会变。）
 */
function fileIdentity(filePath) {
  try {
    const st = fs.statSync(filePath);
    return st.ino + ":" + st.mtimeMs + ":" + st.size;
  } catch {
    return null;
  }
}

/** 当前用户名（Windows ACL 用）。取不到就返回空串 → 调用方跳过 Windows 分支。 */
function currentUsername() {
  try {
    if (process.env.USERNAME) return process.env.USERNAME;
    const info = os.userInfo();
    return (info && info.username) || "";
  } catch {
    return "";
  }
}

/**
 * 收紧一个已存在文件的权限。
 * @param {string} filePath
 * @param {object} [options] { force?: boolean } force=true 时忽略「已收紧过」缓存
 * @returns {{ok: boolean, skipped?: boolean, reason?: string}}
 */
function hardenFileMode(filePath, options = {}) {
  if (!filePath) return { ok: false, skipped: true, reason: "empty path" };
  const key = String(filePath);
  // 缓存命中前必须核对「还是不是同一个文件」——
  // 原子写（写临时文件 + rename）会换掉 inode，之前的 ACL 加固随之失效。
  if (!options.force && hardenedPaths.has(key)) {
    const cached = hardenedPaths.get(key);
    const now = fileIdentity(key);
    if (now && now === cached) {
      return { ok: true, skipped: true, reason: "already hardened" };
    }
    // 文件被换过（原子写的 rename）→ 缓存作废，重新收紧
    hardenedPaths.delete(key);
  }

  const platform = os.platform();

  if (platform !== "win32") {
    try {
      fs.chmodSync(key, 0o600);
      hardenedPaths.set(key, fileIdentity(key));
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: (e && e.code) || String(e) };
    }
  }

  // Windows：icacls 收紧 ACL（不经 shell，用户名/路径都是独立 argv）
  const user = currentUsername();
  if (!user) return { ok: false, skipped: true, reason: "no username" };
  if (!fs.existsSync(key)) return { ok: false, skipped: true, reason: "missing file" };
  let reason = "";
  try {
    const r = spawnSync(
      "icacls",
      [key, "/inheritance:r", "/grant:r", user + ":F"],
      { stdio: "ignore", timeout: 10000, windowsHide: true }
    );
    if (r && r.status === 0) {
      hardenedPaths.set(key, fileIdentity(key));
      return { ok: true };
    }
    reason = "icacls exit " + (r && r.status);
  } catch (e) {
    reason = (e && e.code) || String(e);
  }
  // 收紧失败 → 明确告警（每个路径只提示一次，不刷屏）。
  // 用户必须知道「当前这份文件是按目录 ACL 可读的」，而不是以为 0600 生效了。
  if (!warnedPaths.has(key)) {
    warnedPaths.add(key);
    try {
      process.stderr.write(
        "[WARN] 无法收紧文件 ACL（" + (reason || "unknown") + "）：" + key + "\n" +
        "       同机其他用户可能读到该文件内容（Windows 上 mode:0o600 不收紧 ACL）。\n" +
        "       建议手动执行：icacls \"" + key + "\" /inheritance:r /grant:r \"" + user + ":F\"\n"
      );
    } catch {}
  }
  return { ok: false, reason };
}

module.exports = { hardenFileMode, currentUsername };
