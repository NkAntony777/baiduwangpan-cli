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
const hardenedPaths = new Set();
// 已经告警过的路径（收紧失败时每个路径只提示一次）
const warnedPaths = new Set();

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
  if (!options.force && hardenedPaths.has(key)) return { ok: true, skipped: true, reason: "already hardened" };

  const platform = os.platform();

  if (platform !== "win32") {
    try {
      fs.chmodSync(key, 0o600);
      hardenedPaths.add(key);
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
      hardenedPaths.add(key);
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
