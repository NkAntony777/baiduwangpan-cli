// lib/safe-name.js — 远端文件名 → 本地安全文件名的**唯一**实现
//
// 为什么需要：网盘上的文件名是**远端可控**的数据，直接落到本地会出事：
//   - Windows 保留设备名（CON / PRN / AUX / NUL / COM1 / LPT1）：
//     `curl -o CON` 会把字节写到控制台而不是文件 —— 网盘里 "CON.txt" 很常见。
//     判定要看**主干名**，"CON.txt" 同样是设备名。
//   - NTFS ADS 流（x.txt:hidden）：带冒号的名字会写进备用数据流，不是普通文件。
//   - 路径穿越：名字里的 .. 与斜杠能把文件写到 outDir 外面。
//   - 控制字符：会污染终端输出与日志。
//
// 此前这套规则只存在于 lib/group.js（群文件下载用），主链路 bdp get 没做 ——
// 于是网盘里的 CON.txt 会让 bdp get 直接失败，而群文件下载却能正常落地。
// 现在两边共用同一份实现（单一事实来源）。
const WINDOWS_RESERVED_RE = /^(CON|PRN|AUX|NUL|COM\d|LPT\d)(\..*)?$/i;

/**
 * 取一个能安全落到本地的文件名。
 * @param {*} name 远端文件名（可能带路径）
 * @param {*} fallback 名字不可用时的兜底名
 * @returns {string}
 */
function safeDownloadName(name, fallback) {
  const parts = String(name || "").replace(/\\/g, "/").split("/");
  const leaf = parts.filter((s) => s && s !== "." && s !== "..").pop() || "";
  if (!leaf || /[\u0000-\u001F\u007F]/.test(leaf)) return fallback;
  // 兜底判断只看「主干名」：CON.txt 同样是设备名
  const stem = leaf.split(".")[0];
  if (WINDOWS_RESERVED_RE.test(leaf) || WINDOWS_RESERVED_RE.test(stem)) return fallback;
  if (leaf.includes(":")) return fallback; // ADS 流（x.txt:hidden）
  if (leaf.length > 255) return fallback;
  return leaf;
}

module.exports = { safeDownloadName, WINDOWS_RESERVED_RE };
