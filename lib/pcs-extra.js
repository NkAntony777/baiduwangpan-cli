// lib/pcs-extra.js — BaiduPCS-Go 附加子命令封装: mv / cp / quota / offlinedl / share
//
// 风格对齐 lib/pan.js：
//   - 引擎调用**统一走 lib/pan.js 的异步 runner**（runPCSResultAsync）—— 不冻结事件循环
//   - 成功返回解析后的对象（含 raw 原文）；失败抛中文 Error
//
// 重要（BaiduPCS-Go v4.0.2 实测/源码确认）：
//   操作类命令（mv/cp/share/offlinedl）出错时**退出码仍为 0**，错误只体现在
//   输出文本里（"失败"/"遇到错误, ..., 代码: N"），因此每个函数都必须检查输出。

const config = require("./config");
const http = require("./http");
// 表格解析（CJK 显示宽对齐）与尺寸换算统一到 lib/table.js，与 pan.js 共用
const { parseSizeText, dispWidth, sliceByDisplay, parseTable } = require("./table");
// 回收站返回的 md5 与 /api/list 一样是混淆值，需反混淆才是真实 md5
const { decryptMD5 } = require("./md5");
// 引擎调用走 lib/pan.js 的**异步** runner（单一事实来源：超时 / 输出上限 / 截断通道都在那里）。
// v1.11.0 起本文件不再有同步 spawnSync 路径 —— 引擎挂死不会冻结整个 Node 进程。
const { runPCSResultAsync, detectEngineError } = require("./pan");


// 离线下载任务状态（BaiduPCS-Go baidupcs.CloudDlTaskInfo.Status 源码确认）
const OFFLINE_STATUS = {
  0: "下载成功",
  1: "下载进行中",
  2: "系统错误",
  3: "资源不存在",
  4: "下载超时",
  5: "资源存在但下载失败",
  6: "存储空间不足",
  7: "任务取消",
};
const OFFLINE_STATUS_TO_CODE = {};
for (const [code, text] of Object.entries(OFFLINE_STATUS)) OFFLINE_STATUS_TO_CODE[text] = Number(code);

// 解析 ConvertFileSize 输出（"1.234567GB" / "100MB" / "0B"）→ 字节数；无法解析返回 null

async function runPCS(args) {
  const cfg = config.get();
  let r;
  try {
    r = await runPCSResultAsync(args);
  } catch (e) {
    // 引擎不可用：保留本模块自己的历史文案（不与其它模块混）
    if (e && e.engineNotFound) {
      throw new Error(`BaiduPCS-Go not found at: ${cfg.pcsPath}. Set pcsPath in config or BAIDUPCS_CMD env.`);
    }
    throw e;
  }
  if (r.status != null && r.status !== 0) {
    throw new Error(`BaiduPCS-Go ${args[0] || ""} 退出码 ${r.status}: ${(r.output || "").trim() || "(无输出)"}`);
  }
  return r.output || "";
}

// ── mv / cp ─────────────────────────────────────────────

// 移动/重命名。dst 为已存在目录 → 移动；否则按重命名处理（引擎行为）。
// 成功: { src, dst, op: "mv"|"rename"|"cp", renamed, raw }
async function mv(srcPath, dstPath) {
  return cpMvOp("mv", "移动", srcPath, dstPath);
}

// 拷贝。成功: { src, dst, op: "cp", renamed: false, raw }
async function cp(srcPath, dstPath) {
  return cpMvOp("cp", "拷贝", srcPath, dstPath);
}

async function cpMvOp(cmd, opName, srcPath, dstPath) {
  const output = await runPCS([cmd, srcPath, dstPath]);
  if (!output.trim()) throw new Error(`${opName}失败: BaiduPCS-Go 无输出`);
  const verdict = classifyCpMvOutput(output);
  if (!verdict.ok) {
    const error = new Error(`${opName}失败: ${verdict.reason}`);
    if (verdict.errno !== null && verdict.errno !== undefined) error.errno = verdict.errno;
    throw error;
  }
  const renamed = /重命名成功/.test(output);
  const op = cmd === "mv" ? (renamed ? "rename" : "move") : "cp";
  return { src: srcPath, dst: dstPath, op, renamed, raw: output };
}

// 引擎 mv/cp 的结果是**结构化前缀**（上游 internal/pcscommand/cp_mv.go 的真实格式）：
//   成功 → "重命名成功: " / "文件/目录拷贝成功: " / "操作成功, 以下文件/目录移动成功: "
//   失败 → "重命名失败: " / "操作失败, 以下文件/目录移动失败: " /
//           "目标 xxx 不是一个目录, 操作失败" / "path error, …"
//
// 早期实现用「否定关键词扫全文」（/不存在/、/操作失败/ …）判成败，而引擎成功时
// 会把**路径原样回显** —— "/music/不存在的回忆.mp3"、"/reports/操作失败复盘.pdf"
// 改名成功后被判成"移动失败"。现在只看**行首前缀**：路径里出现任何关键词都不影响判定。
const CP_MV_SUCCESS_RE = /^(?:重命名成功|文件\/目录拷贝成功|操作成功,\s*以下文件\/目录(?:移动|拷贝)成功)\s*[:：]/;
const CP_MV_FAILURE_RE = /^(?:重命名失败|操作失败|拷贝失败|移动失败|path\s+error|目标\s+.*?不是一个目录|移动文件\/目录|拷贝文件\/目录)\s*[:：,]?/i;

// 判定 mv/cp 的引擎输出。独立成纯函数，便于在所有平台上直接测试。
function classifyCpMvOutput(output) {
  const text = String(output || "");
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  // 引擎错误（"遇到错误, 远端服务器返回错误, 代码: N"）——退出码仍是 0，只能看正文。
  const engineError = detectEngineError(text);
  if (engineError) {
    return { ok: false, reason: text.trim() || engineError.message, errno: engineError.errno };
  }
  for (const line of lines) {
    if (CP_MV_FAILURE_RE.test(line)) return { ok: false, reason: text.trim() || line, errno: null };
  }
  for (const line of lines) {
    if (CP_MV_SUCCESS_RE.test(line)) return { ok: true, reason: "", errno: null };
  }
  // 认不出来的输出不判失败（保持旧口径）：引擎换版本换文案时不该把成功判成失败。
  return { ok: true, reason: "", errno: null };
}

// ── quota ───────────────────────────────────────────────

// 获取网盘配额。实测输出（单行）:
//   用户名: , 总空间: 10.004883TB, 已用空间: 9.982749TB, 比率: 99.778767%
// 成功: { total, used, free, ratio, username, raw }（字节数 + 百分比）
async function quota() {
  const output = await runPCS(["quota"]);
  const m = output.match(
    /用户名:\s*([^,]*),\s*总空间:\s*(\d+(?:\.\d+)?(?:B|KB|MB|GB|TB|PB)?),\s*已用空间:\s*(\d+(?:\.\d+)?(?:B|KB|MB|GB|TB|PB)?),\s*比率:\s*([\d.]+)%/i
  );
  if (!m) throw new Error(`获取网盘配额失败: 无法解析输出\n${output.trim()}`);
  const total = parseSizeText(m[2]);
  const used = parseSizeText(m[3]);
  if (total === null || used === null) throw new Error(`获取网盘配额失败: 无法解析大小\n${output.trim()}`);
  return { total, used, free: total - used, ratio: parseFloat(m[4]), username: m[1].trim(), raw: output };
}

// ── offlinedl ───────────────────────────────────────────

// 添加离线下载任务（单 URL）。savePath 为目标目录（不传则用引擎工作目录）。
// 成功: { taskId, url, savePath, raw }
async function offlineAdd(url, savePath) {
  const args = ["offlinedl", "add"];
  if (savePath) args.push(`-path=${savePath}`);
  args.push(url);
  const output = await runPCS(args);
  // 成功: "[1] 添加离线任务成功, 任务ID(task_id): 8833, 源地址: ..., 保存路径: ..."
  const ok = output.match(/添加离线任务成功, 任务ID\(task_id\):\s*(\d+)/);
  if (ok) return { taskId: Number(ok[1]), url, savePath: savePath || null, raw: output };
  // 失败（引擎仍返回 0）: "[1] 添加离线下载任务: 遇到错误, ..., 代码: 31045, 消息: ..., 地址: ..."
  const fail = output.match(/\[\d+\]\s*(.+?),\s*地址:\s*\S+/);
  throw new Error(`添加离线下载任务失败: ${fail ? fail[1].trim() : (output.trim() || "(无输出)")}`);
}

// 查询离线下载任务列表。输出为 pcstable 表格:
//   #  任务ID  任务名称  文件大小  创建日期  保存路径  资源地址  状态
// 成功: { tasks: [{ index, taskId, name, size, createTime, savePath, sourceUrl, status, statusCode }], count, raw }
async function offlineList() {
  const output = await runPCS(["offlinedl", "list"]);
  const rows = parseTable(output, ["#", "任务ID", "任务名称", "文件大小", "创建日期", "保存路径", "资源地址", "状态"]);
  if (rows === null) throw new Error(`查询离线下载任务列表失败: ${output.trim() || "(无输出)"}`);
  const tasks = rows.map((r) => ({
    index: parseInt(r[0], 10),
    taskId: parseInt(r[1], 10),
    name: r[2],
    size: parseSizeText(r[3]),
    createTime: r[4],
    savePath: r[5],
    sourceUrl: r[6],
    status: r[7],
    statusCode: OFFLINE_STATUS_TO_CODE[r[7]] != null ? OFFLINE_STATUS_TO_CODE[r[7]] : null,
  }));
  return { tasks, count: tasks.length, raw: output };
}

// ── share ───────────────────────────────────────────────

// 创建分享。password 可选（缺省为公开分享）；options.combined=true 时加 -f 输出
// "链接?pwd=密码" 合并格式。成功: { shareId, link, pwd, combined, raw }
async function shareSet(remotePath, password, options = {}) {
  const args = ["share", "set"];
  if (password) args.push("-p", password);
  if (options.combined) args.push("-f");
  args.push(remotePath);
  const output = await runPCS(args);
  // -f 合并格式: "shareID: 5, 链接: https://pan.baidu.com/s/x?pwd=abcd"
  let m = output.match(/shareID:\s*(\d+),\s*链接:\s*([^\s,]+?)\?pwd=([^\s,]*)/);
  if (m) return { shareId: Number(m[1]), link: m[2], pwd: m[3], combined: true, raw: output };
  // 普通格式: "shareID: 5, 链接: https://pan.baidu.com/s/x, 密码: abcd"（无密码时 密码 为空）
  m = output.match(/shareID:\s*(\d+),\s*链接:\s*([^\s,]+),\s*密码:\s*([^\s,]*)/);
  if (m) return { shareId: Number(m[1]), link: m[2], pwd: m[3], combined: false, raw: output };
  if (/创建分享链接失败/.test(output)) throw new Error(`创建分享失败: ${output.trim()}`);
  throw new Error(`创建分享失败: 无法解析输出\n${output.trim()}`);
}

// 取消分享。成功: { shareId, ok: true, raw }
async function shareCancel(shareId) {
  const output = await runPCS(["share", "cancel", String(shareId)]);
  if (/取消分享成功/.test(output)) return { shareId, ok: true, raw: output };
  const m = output.match(/取消分享失败:\s*(.*)/);
  throw new Error(`取消分享失败: ${m ? m[1].trim() : (output.trim() || "(无输出)")}`);
}

// ── share list：网页 API（首选）────────────────────────────────
//
// BaiduPCS-Go v4.0.2 的 `share list` 存在引擎 bug（nil pointer panic，实测复现；v4.0.1 同样如此），
// 但网页 API /share/record 完全可用（errno=0，返回 list + count + nextpage）。
// 因此列举"我的分享"优先走网页 API，失败才回退引擎。
//
// 成功: { shares: [{ index, shareId, link, pwd, typicalPath, ctime, expireTime,
//                    expireText, viewCount, fileCount, dirCount, fsIds }],
//         count, total, page, hasMore, source, raw }
async function shareListWeb(page = 1) {
  const bdstoken = await http.getBdstoken();
  const url =
    `${http.PAN_BASE}/share/record?page=${page}&desc=1&order=time&has_hd=1&web=1` +
    `&app_id=${http.APP_ID}&bdstoken=${encodeURIComponent(bdstoken)}&channel=chunlei`;
  const data = await http.webJson(url);
  if (!data || data.errno !== 0 || !Array.isArray(data.list)) {
    const msg = (data && (data.show_msg || `errno=${data && data.errno}`)) || "无响应";
    throw new Error(`网页 API 列出分享失败: ${msg}`);
  }
  const shares = data.list.map((s, i) => ({
    index: i + 1,
    shareId: s.shareId,
    link: s.shortlink || (s.shorturl ? `https://pan.baidu.com/s/${s.shorturl}` : ""),
    pwd: s.passwd || "",
    typicalDir: s.typicalCategory != null ? String(s.typicalCategory) : "",
    typicalPath: s.typicalPath || s.name || "",
    ctime: s.ctime || null,
    expireTime: s.expiredTime || 0,
    expireText: s.expiredTime
      ? new Date(s.expiredTime * 1000).toISOString().replace("T", " ").slice(0, 19)
      : "永久",
    viewCount: s.vCnt || 0,
    fileCount: s.tCnt || 0,
    dirCount: s.dCnt || 0,
    fsIds: Array.isArray(s.fsIds) ? s.fsIds : [],
    status: s.status,
  }));
  return {
    shares,
    count: shares.length,
    total: typeof data.count === "number" ? data.count : shares.length,
    page,
    hasMore: !!data.nextpage,
    source: "web-api",
    raw: null,
  };
}

// 列出已分享文件/目录（引擎版，保留兼容；网页 API 不可用时回退路径）。
// 输出为 pcstable 表格:
//   #  ShareID  分享链接  提取密码  特征目录  特征路径  过期时间  浏览次数
// 成功: { shares: [{ index, shareId, link, pwd, typicalDir, typicalPath, expireText, viewCount }], count, raw }
async function shareList(page = 1) {
  const args = ["share", "list"];
  if (page && page !== 1) args.push(`--page=${page}`);
  let output;
  try {
    output = await runPCS(args);
  } catch (e) {
    // BaiduPCS-Go v4.0.2 的 share list 存在引擎 bug（nil pointer panic，实测复现；v4.0.1 同样如此），
    // 无法从引擎侧修复，只列出友好的替代说明
    if (/panic|退出码/.test(e.message)) {
      throw new Error(
        `列出分享失败: BaiduPCS-Go v4.0.2 的 share list 存在引擎 bug（panic，实测复现）。\n` +
        `      处理: 用 bdp share cancel <shareId> 管理已知分享；或到 https://pan.baidu.com 网页端查看分享列表。`
      );
    }
    throw e;
  }
  const rows = parseTable(output, ["#", "ShareID", "分享链接", "提取密码", "特征目录", "特征路径", "过期时间", "浏览次数"]);
  if (rows === null) throw new Error(`列出分享失败: ${output.trim() || "(无输出)"}`);
  const shares = rows.map((r) => ({
    index: parseInt(r[0], 10),
    shareId: parseInt(r[1], 10),
    link: r[2],
    pwd: r[3] || "",
    typicalDir: r[4],
    typicalPath: r[5],
    expireText: r[6],
    viewCount: parseInt(r[7], 10) || 0,
  }));
  return { shares, count: shares.length, raw: output };
}

// 列举我的分享的统一入口：网页 API 优先，引擎回退。
// 两个来源都失败时给出可执行的替代方案（而不是裸栈）。
async function shareListSafe(page = 1) {
  let webError = null;
  try {
    return await shareListWeb(page);
  } catch (e) {
    webError = e.message;
  }
  try {
    const r = await shareList(page);
    return { ...r, source: "engine", webError };
  } catch (engineErr) {
    const isPanic = /panic|退出码/.test(engineErr.message);
    throw new Error(
      `列出分享失败: 网页 API 与 BaiduPCS-Go v4.0.2 引擎均不可用。\n` +
      `      网页 API: ${webError}\n` +
      (isPanic
        ? `      引擎: BaiduPCS-Go v4.0.2 的 share list 存在 panic bug（实测复现）。\n`
        : `      引擎: ${engineErr.message}\n`) +
      `      处理: 用 bdp share cancel <shareId> 管理已知分享；或到 https://pan.baidu.com 网页端查看分享列表。`
    );
  }
}

// ── 工具 ────────────────────────────────────────────────

// dispWidth / sliceByDisplay / parseTable 已移至 lib/table.js（与 pan.js 共用）

// ── 回收站 ─────────────────────────────────────────────

// 列出回收站。成功: { items: [{ index, fsId, size(字节|null), createTime, modifyTime, remainDays, path }], count, raw }
// 注：FS ID 列（15 位数字）比表头宽，显示宽度切分会错位，改用正则解析
async function recycleList(page = 1) {
  const args = ["recycle", "list"];
  if (page && page !== 1) args.push(`--page=${page}`);
  const output = await runPCS(args);
  // 引擎出错的退出码仍是 0，错误只体现在正文里 —— 不检查就会把"鉴权失败"
  // 报成"回收站为空"，Agent 会据此得出**确定性错误结论**（"回收站里什么都没有"），
  // 那比直接报错更危险。detectEngineError 已能识别"遇到错误, ..., 代码: N"。
  const engineError = detectEngineError(output);
  if (engineError) {
    const error = new Error(
      `列出回收站失败: 引擎返回错误${engineError.errno !== null && engineError.errno !== undefined ? `（errno ${engineError.errno}）` : ""}: ` +
      `${engineError.message || output.trim() || "(无输出)"}`
    );
    if (engineError.errno !== null && engineError.errno !== undefined) error.errno = engineError.errno;
    throw error;
  }
  const items = [];
  for (const line of output.split("\n")) {
    // md5 列必须是 32 位 [0-9a-zA-Z]：百度返回的 md5 是**混淆值**（第 10 位可能是 j/s/t 等非 hex 字符），
    // 只认 [0-9a-f]{32} 会让整行失配 → 文件条目被静默丢弃 → 「删除可恢复」的恢复路径对文件失效。
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})\s+(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})\s+(?:([0-9a-zA-Z]{32})\s+)?(\d+|-)\s+(.+)$/);
    if (!m) continue;
    const sizeText = m[3];
    items.push({
      index: parseInt(m[1], 10),
      fsId: parseInt(m[2], 10),
      size: sizeText && sizeText !== "-" ? parseSizeText(sizeText) : null,
      createTime: m[4],
      modifyTime: m[6],
      md5: m[8] ? decryptMD5(m[8]) : "",
      rawMd5: m[8] || "",
      remainDays: m[9] !== "-" ? parseInt(m[9], 10) : null,
      path: m[10].trim(),
    });
  }
  // 引擎输出为空 = 回收站确实是空的（不是错误）→ 返回空列表。
  // 引擎报错的情况上面已经用 detectEngineError 拦掉了。
  if (items.length === 0 && output.trim() !== "" && !/^\s*#/.test(output)) {
    throw new Error(`列出回收站失败: ${output.trim()}`);
  }
  return { items, count: items.length, raw: output };
}

// 还原回收站文件/目录。
//
// 上游 internal/pcscommand/recycle.go 的还原输出有**两种形态**：
//   全部成功 → "还原成功, 数量: N"
//   部分成功 → 先打错误行，再打 "以下的 fs_id 还原成功, 数量: N"，
//              然后**每个成功的 fs_id 一行**
// 早期实现只看"输出里含'成功'" → 引擎只还原了 1/2 项时，bdp 照样打印
// "✅ 已还原 2 项"并退出 0，调用方完全看不出少还原了一个文件。
//
// 成功: { fsIds, ok: true, restored, restoredIds, failed: [], partial: false, raw }
// 部分成功 → **抛错**（退出码非 0，与 bdp rm / share cancel 的口径一致），
//            错误对象上带 restored / restoredIds / failed / partial 供程序化判断。
async function recycleRestore(fsIds) {
  const output = await runPCS(["recycle", "restore", ...fsIds.map(String)]);
  const verdict = classifyRestoreOutput(output, fsIds);
  if (verdict.ok) {
    return {
      fsIds,
      ok: true,
      restored: verdict.restored,
      restoredIds: verdict.restoredIds,
      failed: verdict.failed,
      partial: verdict.partial,
      raw: output,
    };
  }
  if (verdict.partial) {
    const error = new Error(
      `还原部分失败: 成功 ${verdict.restored} 项` +
      (verdict.restoredIds.length ? `（${verdict.restoredIds.join(", ")}）` : "") +
      `，失败 ${verdict.failed.length} 项` +
      (verdict.failed.length ? `（${verdict.failed.join(", ")}）` : "") +
      (verdict.reason ? `: ${verdict.reason}` : "")
    );
    if (verdict.errno !== null && verdict.errno !== undefined) error.errno = verdict.errno;
    error.restored = verdict.restored;
    error.restoredIds = verdict.restoredIds;
    error.failed = verdict.failed;
    error.partial = true;
    throw error;
  }
  throw new Error(`还原失败: ${verdict.reason || "(无输出)"}`);
}

// 引擎还原输出的两种形态（上游 internal/pcscommand/recycle.go 的真实格式）
const RESTORE_PARTIAL_RE = /以下的\s*fs_id\s*还原成功[^\n]*数量[:：]\s*(\d+)/;
const RESTORE_COUNT_RE = /还原成功[^\n]*数量[:：]\s*(\d+)/;

// 判定还原结果。独立成纯函数，便于在所有平台上直接测试。
function classifyRestoreOutput(output, requestedIds) {
  const text = String(output || "");
  const requested = (requestedIds || []).map((x) => String(x));
  const engineError = detectEngineError(text);
  const partial = text.match(RESTORE_PARTIAL_RE);
  if (partial) {
    // 部分成功：数量取引擎给的（不能取请求条数）
    const count = parseInt(partial[1], 10);
    // 成功清单：标记行之后，每行一个成功的 fs_id
    const tail = text.slice(partial.index + partial[0].length);
    const restoredIds = [];
    for (const line of tail.split(/\r?\n/)) {
      const t = line.trim();
      if (/^\d+$/.test(t) && requested.includes(t)) restoredIds.push(t);
    }
    // 没出现在成功清单里的就是失败的
    let failed = requested.filter((id) => !restoredIds.includes(id));
    // 清单缺失但引擎报了数量：按数量兜底（取前 count 项当作成功）
    if (restoredIds.length === 0 && count > 0 && count < requested.length) {
      restoredIds.push(...requested.slice(0, count));
      failed = requested.slice(count);
    }
    const errorLines = text.slice(0, partial.index)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && /失败|错误|不存在/.test(l));
    return {
      ok: failed.length === 0,
      partial: true,
      restored: count,
      restoredIds,
      failed,
      reason: errorLines.join("; "),
      errno: engineError ? engineError.errno : null,
    };
  }
  if (/还原成功|还原完成/.test(text)) {
    const m = text.match(RESTORE_COUNT_RE);
    const count = m ? parseInt(m[1], 10) : requested.length;
    const failed = count < requested.length ? requested.slice(count) : [];
    return {
      ok: failed.length === 0,
      partial: failed.length > 0,
      restored: count,
      restoredIds: requested.filter((id) => !failed.includes(id)),
      failed,
      reason: "",
      errno: engineError ? engineError.errno : null,
    };
  }
  return {
    ok: false,
    partial: false,
    restored: 0,
    restoredIds: [],
    failed: requested,
    reason: text.trim() || "(无输出)",
    errno: engineError ? engineError.errno : null,
  };
}

// 清空回收站（⚠️ 不可恢复）。成功: { ok: true, raw }
async function recycleClean() {
  const output = await runPCS(["recycle", "delete", "-all"]);
  if (/清空成功|成功|完成/.test(output)) return { ok: true, raw: output };
  throw new Error(`清空回收站失败: ${output.trim() || "(无输出)"}`);
}

module.exports = {
  mv, cp, quota,
  offlineAdd, offlineList,
  shareSet, shareCancel, shareList, shareListWeb, shareListSafe,
  recycleList, recycleRestore, recycleClean,
  parseSizeText, parseTable, OFFLINE_STATUS,
  // 纯函数判定件（导出便于单测在所有平台上直接验证）
  classifyCpMvOutput, classifyRestoreOutput,
};
