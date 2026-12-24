const http = require("./http");
const { getBdstoken } = http;
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { matchesName: matchName } = require("./name-match");
const paths = require("./paths");
const { sanitizeErrorMessage } = require("./sanitize");

// ── 常量（逆向实测结论）────────────────────────────────
const MAX_PAGE_SIZE = 100;         // shareinfo 服务端每页硬上限（num>100 不返回更多）
const MAX_LIST_SHARE_PAGES = 10;   // listshare 分页上限（10 页 × 50 条消息）
const DIR_CACHE_TTL = 1800000;     // 目录列表缓存 30 分钟（群文件树很少变动）
const EMPTY_DIR_CACHE_TTL = 60000; // 空目录缓存 1 分钟（限流时 API 可能返回空列表，短 TTL 防缓存投毒）
const SHARE_CACHE_TTL = 300000;    // 群分享列表缓存 5 分钟（新分享消息较频繁）
const DEFAULT_MAX_REQUESTS = 400;  // 单条命令 shareinfo 请求预算（防深扫失控触发限流）

// ── 会话级缓存（内存 L1 + 磁盘 L2，跨命令复用）──────────
const cacheStore = new Map();

// 本模块缓存条目的**专属文件名标识**。
//
// 缓存目录（默认 ~/.bdp/cache）是**共享目录**：用户可能把自己的文件放进去，
// 别的工具/模块也可能共用。因此「删缓存」必须只删本模块写进去的条目 ——
// 靠**专属前缀**识别，而不是靠 ".json 后缀"猜（旧实现就是这么做的，
// 于是 `bdp cache clear` 把用户放在缓存目录里的无关文件一起删了）。
const CACHE_FILE_PREFIX = "group-cache-";
// 本模块条目：group-cache-<sha1>.json
const CACHE_FILE_RE = /^group-cache-[0-9a-f]{40}\.json$/;
// 旧版本条目（无前缀）：<sha1>.json —— 文件名本身不足以证明是本模块写的，
// 还要看内容是不是本模块的缓存信封 {at, ttl, value}。
const LEGACY_CACHE_FILE_RE = /^[0-9a-f]{40}\.json$/;

function cacheDir() {
  // 目录口径统一走 lib/paths.js（BDP_CACHE_DIR > <数据根>/cache）。
  // 此前这里硬编码 ~/.bdp/cache —— 于是「把 BDP_HOME 指到 D 盘」并不能把缓存带走。
  return paths.cacheDir();
}

function cachePath(key) {
  return path.join(
    cacheDir(),
    CACHE_FILE_PREFIX + crypto.createHash("sha1").update(key).digest("hex") + ".json"
  );
}

/**
 * 这个文件是**本模块自己**的缓存条目吗？
 * @param {string} name 文件名
 * @param {string} full 完整路径（判旧版条目时要读内容）
 * @returns {boolean}
 */
function isOwnCacheFile(name, full) {
  if (CACHE_FILE_RE.test(name)) return true;
  if (!LEGACY_CACHE_FILE_RE.test(name)) return false;
  try {
    const raw = JSON.parse(fs.readFileSync(full, "utf-8"));
    return !!raw && typeof raw === "object" && typeof raw.at === "number" && typeof raw.ttl === "number";
  } catch {
    return false; // 读不了 / 不是本模块写的信封 → 不动它
  }
}

// ── 磁盘缓存清扫 ──────────────────────────────────────────
//
// 问题：cacheSet 每次写一个**新文件**，而 cacheGet 只在「被读到且已过期」时才删 ——
// 于是不再访问的 key 永远滞留，~/.bdp/cache 只增不减（只有手动 bdp cache clear 能清）。
//
// 修法（与 test/tmp-store.js 的 sweepStaleTempDirs 同构）：进程启动后第一次碰缓存时，
// 按 mtime 扫一遍目录，删掉超过 CACHE_MAX_AGE_MS 的文件。只做一次，成本可忽略。
const CACHE_MAX_AGE_MS = (() => {
  const n = parseInt(process.env.BDP_CACHE_MAX_AGE_HOURS, 10);
  const hours = Number.isFinite(n) && n > 0 ? n : 24 * 7; // 默认 7 天
  return hours * 3600 * 1000;
})();
let cacheSwept = false;

/**
 * 按 mtime 清扫过期缓存文件。
 *
 * @param {object} [options] { maxAgeMs, dir, ownOnly }
 *   ownOnly=true → 只处理**本模块自己的**缓存条目（专属前缀 / 旧版 sha1 名 + 缓存信封），
 *                  目录里的其它文件（用户的笔记、别的模块的产物）一律不碰。
 *   ownOnly 缺省为 false：保留旧契约（只按 .json 后缀扫）—— 既有回归测试 P2-10 依赖它；
 *                  **生产路径（sweepOncePerProcess）一律传 ownOnly:true**，绝不删用户文件。
 * @returns {{scanned:number, removed:number, failed:number, dir:string}}
 */
function sweepStaleCacheFiles(options = {}) {
  const dir = options.dir || cacheDir();
  const maxAgeMs = options.maxAgeMs != null ? options.maxAgeMs : CACHE_MAX_AGE_MS;
  const ownOnly = options.ownOnly === true;
  const cutoff = Date.now() - Math.max(0, maxAgeMs);
  const stats = { scanned: 0, removed: 0, failed: 0, dir };
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return stats; // 目录不存在 = 没东西可扫
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const full = path.join(dir, entry.name);
    if (ownOnly && !isOwnCacheFile(entry.name, full)) continue; // 不是自己的条目 → 不碰
    stats.scanned++;
    try {
      const st = fs.statSync(full);
      if (st.mtimeMs > cutoff) continue;
      fs.unlinkSync(full);
      stats.removed++;
    } catch {
      stats.failed++;
    }
  }
  return stats;
}

function sweepOncePerProcess() {
  if (cacheSwept) return;
  cacheSwept = true;
  // ownOnly:true —— 只清本模块自己的条目；用户放在缓存目录里的文件一律不碰
  try { sweepStaleCacheFiles({ ownOnly: true }); } catch {}
}

function cacheGet(key) {
  sweepOncePerProcess();
  const entry = cacheStore.get(key); // L1
  if (entry) {
    if (Date.now() - entry.at <= entry.ttl) return entry.value;
    cacheStore.delete(key);
  }
  try {
    // L2: 磁盘缓存（跨 CLI 进程复用，避免重复扫描触发限流）
    const disk = JSON.parse(fs.readFileSync(cachePath(key), "utf-8"));
    if (Date.now() - disk.at <= disk.ttl) {
      cacheStore.set(key, { at: disk.at, ttl: disk.ttl, value: disk.value });
      return disk.value;
    }
    fs.unlinkSync(cachePath(key));
  } catch {}
  return null;
}

function cacheSet(key, value, ttl) {
  sweepOncePerProcess();
  cacheStore.set(key, { at: Date.now(), ttl, value });
  try {
    fs.mkdirSync(cacheDir(), { recursive: true });
    // 0600：缓存里含群文件名/路径（POSIX 生效；Windows 上 mode 只影响只读位）
    fs.writeFileSync(cachePath(key), JSON.stringify({ at: Date.now(), ttl, value }), {
      encoding: "utf-8",
      mode: 0o600,
    });
  } catch {}
}

/**
 * 清掉**本模块自己**的群聊缓存（内存 L1 + 磁盘 L2）。
 *
 * 旧实现是 `fs.rmSync(cacheDir(), { recursive: true, force: true })` —— 整个缓存目录
 * 连根拔起：用户放在 ~/.bdp/cache 里的无关文件被连带删除，同目录下别的产物也一起没了。
 * 现在只删本模块写入的条目（专属前缀 group-cache-*.json，以及旧版 sha1 名且带缓存信封的
 * 遗留条目），目录本身与其它文件一律原样保留。
 * 目录不存在 / 空目录 / 无缓存都不报错。
 *
 * @returns {{removed:number, failed:number, kept:number, dir:string}}
 */
function clearGroupCache() {
  cacheStore.clear(); // L1 内存缓存
  const dir = cacheDir();
  const stats = { removed: 0, failed: 0, kept: 0, dir };
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return stats; // 目录不存在 → 无事可做，不报错
  }
  for (const entry of entries) {
    if (!entry.isFile()) {
      stats.kept++;
      continue; // 子目录不是本模块的缓存条目 → 不碰
    }
    const full = path.join(dir, entry.name);
    if (!isOwnCacheFile(entry.name, full)) {
      stats.kept++;
      continue; // 用户的无关文件 → 原样保留
    }
    try {
      fs.unlinkSync(full);
      stats.removed++;
    } catch {
      stats.failed++;
    }
  }
  return stats;
}

// ── 工具 ──────────────────────────────────────────────

function toStr(v) {
  if (v === null || v === undefined) return "";
  return String(v);
}

// ── ID 类参数的字符集校验（gid / from_uk / msg_id）────────────
//
// 这三个值会**原样**拼进 URL 查询串。不校验的后果：
//   · "123&evil=1" → 多出一个查询参数，请求被改成另一个语义；
//   · "123 456" / "123\n456" → 空格/换行直接进 URL（换行还能截断请求）；
//   · 静默通过 → Agent 传错参数时毫无提示。
//
// 白名单取 RFC 3986 的 unreserved 集合（字母/数字/.-_~）：百度侧的 gid、uk、msg_id
// 本来就全是数字（字母只出现在测试夹具里）；再宽就会给注入留口子。
const SAFE_TOKEN_RE = /^[A-Za-z0-9._~-]+$/;
const SAFE_TOKEN_MAX_LEN = 64;

/**
 * 校验 ID 类参数（gid / from_uk / msg_id）的字符集。
 * @param {*} value 待校验的值
 * @param {string} name 参数名（用于错误消息）
 * @param {object} [opts] { maxLength }
 * @returns {string} 校验通过的原值
 */
function assertSafeToken(value, name, opts = {}) {
  const label = name || "参数";
  if (value === undefined || value === null) throw new Error(`${label} 不能为空`);
  if (typeof value !== "string") throw new Error(`${label} 必须是字符串`);
  if (value.length === 0) throw new Error(`${label} 不能为空`);
  const max = opts.maxLength || SAFE_TOKEN_MAX_LEN;
  if (value.length > max) throw new Error(`${label} 过长（${value.length} 字符，上限 ${max}）`);
  if (!SAFE_TOKEN_RE.test(value)) {
    throw new Error(`${label} 含非法字符（只允许字母/数字/._~-）：${JSON.stringify(value)}`);
  }
  return value;
}

/**
 * 校验 + 编码：拼进 URL 查询串前必须过这一道。
 * 白名单里的字符 encodeURIComponent 是恒等变换，但**编码这一步不能省** ——
 * 白名单一旦放宽，这里就是唯一的防线。
 * @param {*} value
 * @param {string} name 参数名（用于错误消息）
 * @param {object} [opts] { maxLength }
 * @returns {string} 编码后的值
 */
function encodeQueryToken(value, name, opts = {}) {
  return encodeURIComponent(assertSafeToken(value, name, opts));
}

// 安全解码：部分群文件路径含非法百分号编码（裸 % 等），decodeURIComponent 会抛 URIError
// 导致整个目录扫描失败（实测 30/349 目录因此报废）。失败时回退原始字符串。
function safeDecode(s) {
  if (!s) return "";
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

class ShareApiError extends Error {
  constructor(errno, message) {
    super(message);
    this.errno = errno;
    this.name = "ShareApiError";
  }
}

// errno=2131 的详细说明（bdp error 2131 与 gls 报错共用）
function describeErrno2131(gidS, msgIdS) {
  return (
    `shareinfo 请求被拒: msg_id ${msgIdS} 不属于群 ${gidS} 的任何分享（errno=2131）。` +
    `群分享参数必须同源：gid 与 --from-uk/--msg-id/--parent-fs-id 应来自同一次 gshares/gsearch 结果。` +
    `处理：运行 bdp gshares ${gidS} 查看本群分享（或 bdp gsearch ${gidS} <关键词>），` +
    `取其中一行的 fsId/fromUk/msgId 重试；fsId 为子目录时保持同一行的 fromUk/msgId。`
  );
}

// 限流退化检测：shareinfo 被限流时 errno=0 但返回"目录自身"而非子项。
// 目录不可能包含自身，故返回列表里出现请求 fs_id 即可判定为退化响应。
function isSelfEcho(data, fsIdS) {
  const records = data.records;
  if (!Array.isArray(records) || records.length === 0) return false;
  return records.some((r) => toStr(r.fs_id) === toStr(fsIdS));
}

// ── 群组列表 ──────────────────────────────────────────

async function listGroups() {
  const bdstoken = await getBdstoken();
  if (!bdstoken) throw new Error("无法获取 bdstoken — 请检查 BDUSS/STOKEN 配置（或重新执行 bdp login）");

  const data = await http.webJson(
    `${http.PAN_BASE}/mbox/group/list?clienttype=0&app_id=${http.APP_ID}&web=1&bdstoken=${bdstoken}`
  );

  if (data.errno !== 0) throw new Error(`API 返回错误: errno=${data.errno}（可运行 bdp error ${data.errno} 查看含义）`);

  return (data.records || []).map((g) => ({
    gid: toStr(g.gid),
    name: g.name,
    gnum: toStr(g.gnum),
    description: g.gdesc || "",
    type: toStr(g.type),
    created: g.ctime,
  }));
}

// ── 群内分享库 ────────────────────────────────────────

async function listShares(gid, options = {}) {
  const gidS = assertSafeToken(toStr(gid), "gid");
  const cache = options.cache === true;
  const ttlMs = options.ttlMs || SHARE_CACHE_TTL;
  const key = `shares:${gidS}`;

  if (cache) {
    const hit = cacheGet(key);
    if (hit) return hit;
  }

  const bdstoken = await getBdstoken();
  const shares = [];
  const seenMsg = new Set();
  let cursor = "";
  let stop = false;

  // has_more=1 时用 last_msg_time 游标翻页（desc 序）；无新消息/无游标则停止
  for (let page = 0; page < MAX_LIST_SHARE_PAGES && !stop; page++) {
    const url =
      `${http.PAN_BASE}/mbox/group/listshare?clienttype=0&app_id=${http.APP_ID}&web=1&type=2&gid=${encodeQueryToken(gidS, "gid")}` +
      `&limit=50&desc=1${cursor ? `&last_msg_time=${cursor}` : ""}&bdstoken=${bdstoken}`;
    const data = await http.webJson(url, { method: "POST", body: "" });

    if (data.errno !== 0) throw new Error(`API 返回错误: errno=${data.errno}（可运行 bdp error ${data.errno} 查看含义）`);

    let added = 0;
    for (const msg of data.records?.msg_list || []) {
      const mid = toStr(msg.msg_id);
      if (seenMsg.has(mid)) continue; // 防重复页
      seenMsg.add(mid);
      added++;
      for (const f of msg.file_list || []) {
        shares.push({
          msgId: mid,
          fromUk: toStr(msg.uk),
          fromUser: msg.uname,
          name: safeDecode(f.path || f.server_filename || ""),
          fsId: toStr(f.fs_id),
          isDir: f.isdir === "1",
          size: parseInt(f.size || "0", 10),
        });
      }
    }

    if (data.has_more !== 1 || added === 0) stop = true;
    else cursor = toStr(data.last_msg_time || "");
    if (!cursor) stop = true;
  }

  if (cache) cacheSet(key, shares, ttlMs);
  return shares;
}

// ── 底层 shareinfo 请求 ───────────────────────────────

function mapShareInfoFile(f, parentFsId, fromUkS, msgIdS) {
  return {
    name: f.server_filename || "",
    path: safeDecode(f.path || ""),
    isDir: f.isdir === 1 || f.isdir === "1",
    size: parseInt(f.size || "0", 10),
    fsId: toStr(f.fs_id),
    md5: f.md5 || "",
    category: parseInt(f.category || "0", 10),
    ctime: toStr(f.server_ctime || ""),
    mtime: toStr(f.server_mtime || ""),
    parentFsId,
    fromUk: fromUkS,
    msgId: msgIdS,
  };
}

// 单页 shareinfo；errno!=0 抛 ShareApiError；限流退化（self-echo）标记 throttled
async function shareInfoRaw(gidS, fsIdS, fromUkS, msgIdS, page, pageSize) {
  const bdstoken = await getBdstoken();
  // gid / from_uk / msg_id 进 URL 前必须过字符集校验 + 百分号编码
  // （不校验就可能被 "?a=b" / "&c=d" 拆成别的查询参数，换行还能截断请求）
  const gidQ = encodeQueryToken(gidS, "gid");
  const fromUkQ = encodeQueryToken(fromUkS, "from_uk");
  const msgIdQ = encodeQueryToken(msgIdS, "msg_id");
  const fsIdQ = encodeURIComponent(toStr(fsIdS));
  const url =
    `${http.PAN_BASE}/mbox/msg/shareinfo?type=2&from_uk=${fromUkQ}&msg_id=${msgIdQ}` +
    `&to_uk=0&num=${pageSize}&page=${page}&fs_id=${fsIdQ}&gid=${gidQ}` +
    `&clienttype=0&app_id=${http.APP_ID}&web=1&bdstoken=${bdstoken}`;

  const data = await http.webJson(url, { method: "POST", body: "" });

  if (data.errno !== 0) {
    throw new ShareApiError(data.errno, `API 返回错误: errno=${data.errno}（可运行 bdp error ${data.errno} 查看含义）`);
  }
  if (isSelfEcho(data, fsIdS)) {
    const e = new ShareApiError(-3, `shareinfo 被限流（self-echo）: fs_id ${fsIdS}`);
    e.throttled = true;
    throw e;
  }
  return data;
}

// 限流/瞬时错误退避重试：2s → 4s → 2 次后放弃。
//  - 网络/连接错误（非 ShareApiError）：本地瞬时故障，重试（实测并发扫描中 API 会随机断连）
//  - self-echo 限流：重试，但受 throttleState 上限约束（consecutive≥3 停止扫描 / total≥5 不再重试）
//  - 硬 errno（-3/2131 等）：不重试（listFiles 有 page-size 降级链处理 -3）
// budget 为整条命令的请求预算，耗尽后拒绝新请求（防深扫失控）。
async function shareInfoRawWithRetry(gidS, fsIdS, fromUkS, msgIdS, page, pageSize, budget, throttleState) {
  if (budget) {
    if (budget.remaining <= 0) throw new ShareApiError(-3, "shareinfo 请求预算已耗尽，请增大 --max-requests 或稍后重跑");
    budget.remaining--;
  }
  let attempts = 0;
  for (;;) {
    try {
      const data = await shareInfoRaw(gidS, fsIdS, fromUkS, msgIdS, page, pageSize);
      if (throttleState) throttleState.consecutive = 0;
      return data;
    } catch (e) {
      const isThrottled = e instanceof ShareApiError && e.throttled;
      const isNetwork = !(e instanceof ShareApiError);
      if (!isThrottled && !isNetwork) throw e;
      if (isThrottled && throttleState) {
        throttleState.consecutive = (throttleState.consecutive || 0) + 1;
        throttleState.total = (throttleState.total || 0) + 1;
      }
      const maxRetries = isThrottled && throttleState && (throttleState.consecutive >= 3 || throttleState.total >= 5) ? 0 : 2;
      if (attempts >= maxRetries) throw e;
      attempts++;
      await delay(2000 * attempts);
    }
  }
}

// 单页 shareinfo（gls 用），带限流退避
async function shareInfoRequest(gidS, fsIdS, fromUkS, msgIdS, page, pageSize) {
  const data = await shareInfoRawWithRetry(gidS, fsIdS, fromUkS, msgIdS, page, pageSize);
  const files = (Array.isArray(data.records) ? data.records : []).map((f) =>
    mapShareInfoFile(f, fsIdS, fromUkS, msgIdS)
  );
  return { files, hasMore: data.has_more === 1, page, pageSize };
}

// 全量拉取目录内容（gsearch/gtree 用）：自动翻页 + 去重 + 缓存。
// 逆向实测：shareinfo 每页硬上限 100，has_more=1 时 page=N 可继续翻页；
// 旧实现只取 page=1，超过 100 子项的目录会漏数据。
async function fetchShareDir({ gidS, fsIdS, fromUkS, msgIdS, maxPages = 50, cache = false, ttlMs = DIR_CACHE_TTL, budget, throttleState }) {
  const key = `dir:${gidS}:${fsIdS}:${fromUkS}:${msgIdS}`;
  if (cache) {
    const hit = cacheGet(key);
    if (hit) return { ...hit, cached: true };
  }

  const files = [];
  const seenFs = new Set();
  let hasMore = false;
  let pages = 0;

  for (let page = 1; page <= maxPages; page++) {
    const data = await shareInfoRawWithRetry(gidS, fsIdS, fromUkS, msgIdS, page, MAX_PAGE_SIZE, budget, throttleState);
    const records = Array.isArray(data.records) ? data.records : [];
    for (const f of records) {
      const fsId = toStr(f.fs_id);
      if (seenFs.has(fsId)) continue;
      seenFs.add(fsId);
      files.push(mapShareInfoFile(f, fsIdS, fromUkS, msgIdS));
    }
    hasMore = data.has_more === 1;
    pages = page;
    if (!hasMore || records.length === 0) break;
  }

  const result = { files, hasMore, pages, truncated: pages >= maxPages };
  // 空目录用短 TTL 缓存：限流时 API 可能返回空列表（缓存投毒会导致静默丢数据）
  if (cache) cacheSet(key, result, files.length === 0 ? EMPTY_DIR_CACHE_TTL : ttlMs);
  return { ...result, cached: false };
}

// ── 列出分享库内容 (gls) ──────────────────────────────

async function listFiles(gid, fsId, options = {}) {
  const gidS = assertSafeToken(toStr(gid), "gid");
  const fsIdS = toStr(fsId);
  const parentFsId = toStr(options.parentFsId || "");
  // 与 pageSize 同口径地钳制：不带钳制时 page=-3 / 1e9 会被原样拼进 URL
  const page = Math.min(Math.max(1, Math.trunc(Number(options.page)) || 1), 100000);
  let pageSize = options.pageSize || 50;
  pageSize = Math.min(Math.max(1, pageSize), MAX_PAGE_SIZE);
  const cache = options.cache === true;

  // 来源解析：显式传入优先；否则仅在顶层分享中精确匹配（禁止"用第一个分享"兜底）
  let fromUkS = toStr(options.fromUk || "");
  let msgIdS = toStr(options.msgId || "");
  // 显式传入的 from_uk / msg_id 先校验字符集 —— 错参数要**立刻**报错，
  // 不能先打一次网络请求再失败（更不能把非法值拼进 URL）。
  if (fromUkS) fromUkS = assertSafeToken(fromUkS, "from_uk");
  if (msgIdS) msgIdS = assertSafeToken(msgIdS, "msg_id");

  if (!fromUkS || !msgIdS) {
    const shares = await listShares(gidS, { cache });
    const match = shares.find((s) => s.fsId === fsIdS);
    if (!match) {
      throw new Error(
        `无法确定 fsId ${fsIdS}（不是顶层分享）。` +
        `请显式传入 --from-uk 与 --msg-id。`
      );
    }
    fromUkS = match.fromUk;
    msgIdS = match.msgId;
  }

  // errno=-3 时依次降 page-size: 50 → 20 → 10
  const attempts = [...new Set([pageSize, 50, 20, 10].filter((n) => n <= pageSize))];
  let lastErrno = null;

  for (const size of attempts) {
    try {
      const result = await shareInfoRequest(gidS, fsIdS, fromUkS, msgIdS, page, size);
      return {
        files: result.files,
        hasMore: result.hasMore,
        nextPage: result.hasMore ? page + 1 : null,
        page,
        pageSize: size,
        fromUk: fromUkS,
        msgId: msgIdS,
        fallback: null,
      };
    } catch (e) {
      if (e instanceof ShareApiError && e.errno === -3) {
        lastErrno = -3;
        continue; // 尝试更小的 page-size
      }
      if (e instanceof ShareApiError && e.errno === 2131) {
        // msg_id 不属于该群（常见：gid 与参数来自不同群/分享库）。
        // 尝试按 fsId 从本群 gshares 自动解析纠正一次；失败则给出明确指引。
        try {
          const shares = await listShares(gidS, { cache });
          const match = shares.find((s) => s.fsId === fsIdS);
          if (match) {
            const result = await shareInfoRequest(gidS, fsIdS, match.fromUk, match.msgId, page, size);
            return {
              files: result.files,
              hasMore: result.hasMore,
              nextPage: result.hasMore ? page + 1 : null,
              page,
              pageSize: size,
              fromUk: match.fromUk,
              msgId: match.msgId,
              fallback: null,
              autoResolved: true,
            };
          }
        } catch {}
        throw new ShareApiError(2131, describeErrno2131(gidS, msgIdS));
      }
      throw e;
    }
  }

  // 全部 page-size 都失败（errno=-3）→ 回退
  if (parentFsId) {
    // 回退到父目录，展示兄弟内容帮助 Agent 换路径
    try {
      const parent = await shareInfoRequest(gidS, toStr(parentFsId), fromUkS, msgIdS, 1, 50);
      return {
        files: parent.files,
        hasMore: parent.hasMore,
        nextPage: parent.hasMore ? 2 : null,
        page: 1,
        pageSize: 50,
        fromUk: fromUkS,
        msgId: msgIdS,
        fallback: {
          reason: "errno=-3",
          requestedFsId: fsIdS,
          resolvedFsId: toStr(parentFsId),
          level: "parent",
        },
      };
    } catch (e) {
      throw new ShareApiError(
        -3,
        `shareinfo 请求被拒: fsId ${fsIdS}（errno=-3），且回退父目录也失败。` +
        `分享可能已过期，或目录过大超出接口限制。`
      );
    }
  }

  // 目标本身是顶层分享 → 退回 gshares 结果
  try {
    const shares = await listShares(gidS, { cache });
    const match = shares.find((s) => s.fsId === fsIdS);
    if (match) {
      return {
        files: [{
          name: match.name,
          path: match.name,
          isDir: match.isDir,
          size: match.size,
          fsId: match.fsId,
          md5: "",
          category: 0,
          ctime: "",
          mtime: "",
          parentFsId: "",
          fromUk: match.fromUk,
          msgId: match.msgId,
        }],
        hasMore: false,
        nextPage: null,
        page: 1,
        pageSize: 50,
        fromUk: fromUkS,
        msgId: msgIdS,
        fallback: {
          reason: "errno=-3",
          requestedFsId: fsIdS,
          resolvedFsId: fsIdS,
          level: "group-shares",
        },
      };
    }
  } catch {}

  throw new ShareApiError(
    -3,
    `shareinfo 请求被拒: fsId ${fsIdS}（errno=-3）。` +
    `群分享 API 拒绝请求：已观察到大目录、错误的 msgId/fromUk、过期分享、请求过于频繁都可能触发。` +
    `请减小 --page-size，稍后重试，或携带 gsearch 返回的 fromUk/msgId/parentFsId 信息重试。`
  );
}

// ── 群文件下载 (gdownload) ─────────────────────────────
//
// 逆向结论（2026-08-12）：
//   - /mbox/msg/transfer 转存已被百度拒绝（非空目录一律 errno=-10，UI 已移除保存按钮）
//   - 新版 IM 前端的下载链路是 POST /api/sharedownload?sign=&timestamp=
//     （sign/timestamp 留空即可），product=mbox 参数族，登录态直接返回可下载的 dlink
//   - dlink 有 8 小时有效期；只支持单文件（目录 fs_id 返回的 dlink 为空）

// 解析 fs_id 的来源（fromUk/msgId）：显式优先；顶层分享自动解析；否则报错提示
// 复用逻辑与 listFiles 一致，保证 gdownload 与 gls/gsearch 参数同源
async function resolveShareSource(gidS, fsIdS, options = {}, { cache }) {
  let fromUkS = toStr(options.fromUk || "");
  let msgIdS = toStr(options.msgId || "");
  // 显式传入的 from_uk / msg_id 先校验字符集（错参数立刻报错，不触网）
  if (fromUkS) fromUkS = assertSafeToken(fromUkS, "from_uk");
  if (msgIdS) msgIdS = assertSafeToken(msgIdS, "msg_id");
  if (!fromUkS || !msgIdS) {
    const shares = await listShares(gidS, { cache });
    const match = shares.find((s) => s.fsId === fsIdS);
    if (!match) {
      throw new Error(
        `无法确定 fsId ${fsIdS}（不是顶层分享）。` +
        `请显式传入 --from-uk 与 --msg-id（可用 bdp gsearch <gid> <关键词> --json 获取）。`
      );
    }
    fromUkS = match.fromUk;
    msgIdS = match.msgId;
  }
  return { fromUk: fromUkS, msgId: msgIdS };
}

// 获取群文件直链。返回 { dlink, name, size, isDir, md5, path, fsId, fromUk, msgId }
const SHAREDOWNLOAD_TRANSIENT_ERRNO = -20;
const SHAREDOWNLOAD_MAX_ATTEMPTS = 3;
const SHAREDOWNLOAD_RETRY_DELAY_MS = 150;

function sharedownloadError(data, attempts) {
  const rawMsg = typeof data.show_msg === "string"
    ? sanitizeErrorMessage(data.show_msg).replace(/\s+/g, " ").trim()
    : "";
  const msg = rawMsg.slice(0, 120);
  const retried = attempts > 1 ? `sharedownload 已尝试 ${attempts} 次` : "";
  const detail = [msg, retried].filter(Boolean).join("；");
  const err = new Error(`API 返回错误: errno=${data.errno}${detail ? `（${detail}）` : ""}`);
  if (typeof data.errno === "number" && Number.isFinite(data.errno)) err.errno = data.errno;
  return err;
}

// sharedownload 偶发 errno=-20（show_msg=验证码输入错误，请重试），
// 与 msg_id 归属或分享失效无关；同参数短延迟重试即可恢复，最多尝试 3 次。
async function postSharedownload(url, body) {
  for (let attempt = 1; attempt <= SHAREDOWNLOAD_MAX_ATTEMPTS; attempt++) {
    const data = await http.webJson(url, { method: "POST", body });
    if (data.errno !== SHAREDOWNLOAD_TRANSIENT_ERRNO || attempt === SHAREDOWNLOAD_MAX_ATTEMPTS) {
      return { data, attempts: attempt };
    }
    await new Promise((resolve) => setTimeout(resolve, SHAREDOWNLOAD_RETRY_DELAY_MS));
  }
}

async function getShareDlink(gid, fsId, options = {}) {
  const gidS = assertSafeToken(toStr(gid), "gid");
  const fsIdS = toStr(fsId);
  const cache = options.cache === true;

  const { fromUk, msgId } = await resolveShareSource(gidS, fsIdS, options, { cache });
  const bdstoken = await getBdstoken();
  const url = `${http.PAN_BASE}/api/sharedownload?sign=&timestamp=&clienttype=0&app_id=${http.APP_ID}&web=1&bdstoken=${bdstoken}`;
  const body = new URLSearchParams({
    uk: fromUk,
    product: "mbox",
    encrypt: "0",
    primaryid: msgId,
    fid_list: JSON.stringify([fsIdS]),
    extra: JSON.stringify({ type: "group", gid: gidS }),
  }).toString();

  const { data, attempts } = await postSharedownload(url, body);
  if (data.errno !== 0) throw sharedownloadError(data, attempts);
  const item = (data.list || [])[0];
  if (!item) throw new Error(`未能获取 fsId ${fsIdS} 的文件信息`);

  const result = {
    dlink: item.dlink || "",
    name: item.server_filename || "",
    size: parseInt(item.size || "0", 10),
    isDir: item.isdir === 1 || item.isdir === "1",
    md5: item.md5 || "",
    path: safeDecode(item.path || ""),
    fsId: toStr(item.fs_id),
    fromUk,
    msgId,
  };
  // 目录的 dlink 为无效串（实测 "&clienttype=0"），先于 dlink 判空检查
  if (result.isDir) {
    throw new Error(
      `fsId ${fsIdS} 是目录（${result.name}）。sharedownload 只支持单文件下载。` +
      `请用 bdp gls <gid> <fs_id> 或 bdp gsearch <gid> <关键词> 找到具体文件后下载。`
    );
  }
  if (!result.dlink) {
    throw new Error(`未能获取 fsId ${fsIdS} 的下载链接（分享可能已失效，或分享者禁止下载）`);
  }
  return result;
}

// 远端文件名 → 本地安全文件名的**唯一**实现放在 lib/safe-name.js：
// 群文件下载与 bdp get 共用同一份规则（Windows 保留设备名 / NTFS ADS 流 /
// 路径穿越 / 控制字符），避免两条链路口径不一致。
const { safeDownloadName, WINDOWS_RESERVED_RE } = require("./safe-name");

function assertCollectedOk(result, what) {
  if (!result || result.error || (result.status != null && result.status !== 0)) {
    const why = result && result.status != null ? "（退出码 " + result.status + "）" : "";
    // 只说「下载失败」等于没说：超时需要重试、输出超限要改参数、0 字节要换链接，
    // 三种情况的下一步动作完全不同。口径与 lib/http.js 的 assertCurlOk 保持一致。
    const code = result && result.error && result.error.code;
    const hint =
      code === "ETIMEDOUT"
        ? "（超时：下载未在时限内完成，可重试）"
        : code === "ENOBUFS"
          ? "（输出超过上限，已终止）"
          : code
            ? "（" + code + "）"
            : "";
    throw new Error((what || "下载") + "失败" + why + hint);
  }
}

// 下载群文件到本地。options: { outDir, filename, fromUk, msgId, ua }
// 返回 { path, name, size, dlink, fromUk, msgId }
async function downloadFile(gid, fsId, options = {}) {
  const info = await getShareDlink(gid, fsId, options);
  const fs = require("fs");
  const path = require("path");

  const outDir = options.outDir || process.cwd();
  const filename = safeDownloadName(options.filename || info.name, `fs_${info.fsId}`);
  const outPath = path.join(outDir, filename);

  fs.mkdirSync(outDir, { recursive: true });
  // 落盘保护：curl -o 会**无条件截断**同名文件 —— 默认拒绝覆盖已存在的文件
  // （等价于 fs flag "wx" 语义；--force 才允许覆盖）。
  // 群文件没有断点续传，所以「已存在」除了覆盖没有第二种合理动作。
  let alreadyExists = false;
  try { alreadyExists = fs.statSync(outPath).isFile(); } catch {}
  if (alreadyExists && options.force !== true) {
    throw new Error(
      `目标文件已存在，已拒绝覆盖: ${outPath}\n` +
      `      处理: 换输出目录 / 用 --filename 改名，或加 --force 覆盖`
    );
  }
  // dlink 校验 UA：netdisk 客户端 UA 会返回 118 字节错误页，浏览器 UA 正常（实测）
  const args = [
    "-s", "-L", "-f",
    "-H", `User-Agent: ${options.ua || "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"}`,
    "-o", outPath,
    "--max-time", String(options.timeoutSec || 3600),
    info.dlink,
  ];
  const result = await http.spawnCollected("curl", args, {
    encoding: "utf-8",
    maxBuffer: 10 * 1024 * 1024,
    timeoutMs: (options.timeoutSec || 3600) * 1000,
  });
  assertCollectedOk(result, "下载");

  let size = 0;
  try { size = fs.statSync(outPath).size; } catch {}
  if (size === 0) throw new Error("下载失败（0 字节）。dlink 可能已过期，请重试。");
  if (!(info.size > 0)) {
    throw new Error("接口没有给出文件大小，无法确认下载内容，已拒绝。");
  }
  if (size !== info.size) {
    throw new Error(
      `下载大小不匹配: 实际 ${size} 字节，预期 ${info.size} 字节。` +
      `dlink 可能已过期（有效期 8 小时），请重试。`
    );
  }
  return { path: outPath, name: filename, size, dlink: info.dlink, fromUk: info.fromUk, msgId: info.msgId };
}

// ── 群文件批量打包下载 (gdownload 多 fs_id → zip) ───────
//
// 逆向结论（2026-08-12 实测）：
//   - sharedownload 单文件 >~20MB 时返回加密 list（无法解密，key 未破解）
//   - type=batch 时返回明文 zip 打包链接（method=batchdownload&zipcontent=...），
//     小文件打包实测可用（10MB zip 完整下载）；超大文件报 error_code=31090 "package is too large"
//   - zip 打包按 msg_id 归组：所有 fs_id 必须属于同一条分享消息

// 获取多文件 zip 打包直链。options: { fromUk, msgId, cache }
async function getShareZipDlink(gid, fsIds, options = {}) {
  const gidS = assertSafeToken(toStr(gid), "gid");
  const fsIdList = fsIds.map(toStr);
  if (fsIdList.length < 2) throw new Error(`zip 打包下载需要至少 2 个 fs_id（当前传入 ${fsIdList.length} 个）`);

  // 来源以第一个 fs_id 为准（其余视为同一分享消息内的文件）
  const { fromUk, msgId } = await resolveShareSource(gidS, fsIdList[0], options, { cache: options.cache === true });
  const bdstoken = await getBdstoken();
  const url = `${http.PAN_BASE}/api/sharedownload?sign=&timestamp=&clienttype=0&app_id=${http.APP_ID}&web=1&bdstoken=${bdstoken}`;
  const body = new URLSearchParams({
    uk: fromUk,
    product: "mbox",
    encrypt: "0",
    type: "batch",
    primaryid: msgId,
    fid_list: JSON.stringify(fsIdList),
    extra: JSON.stringify({ type: "group", gid: gidS }),
  }).toString();

  const { data, attempts } = await postSharedownload(url, body);
  if (data.errno !== 0) throw sharedownloadError(data, attempts);
  if (!data.dlink) {
    throw new Error(`未能为 ${fsIdList.length} 个文件获取 zip 打包链接（分享可能已失效）`);
  }
  return { dlink: data.dlink, fromUk, msgId, count: fsIdList.length };
}

// 批量打包下载。options: { outDir, filename, fromUk, msgId, ua }
async function downloadFiles(gid, fsIds, options = {}) {
  const { dlink, fromUk, msgId, count } = await getShareZipDlink(gid, fsIds, options);
  const fs = require("fs");
  const path = require("path");

  const outDir = options.outDir || process.cwd();
  const filename = safeDownloadName(options.filename, `bdp-group-${count}files.zip`);
  const outPath = path.join(outDir, filename);

  fs.mkdirSync(outDir, { recursive: true });
  // 落盘保护：同 downloadFile —— curl -o 会无条件截断，默认拒绝覆盖
  let zipExists = false;
  try { zipExists = fs.statSync(outPath).isFile(); } catch {}
  if (zipExists && options.force !== true) {
    throw new Error(
      `目标文件已存在，已拒绝覆盖: ${outPath}\n` +
      `      处理: 换输出目录 / 用 --filename 改名，或加 --force 覆盖`
    );
  }
  const args = [
    "-s", "-L", "-f",
    "-H", `User-Agent: ${options.ua || "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"}`,
    "-o", outPath,
    "--max-time", String(options.timeoutSec || 7200),
    dlink,
  ];
  const result = await http.spawnCollected("curl", args, {
    encoding: "utf-8",
    maxBuffer: 10 * 1024 * 1024,
    timeoutMs: (options.timeoutSec || 7200) * 1000,
  });
  assertCollectedOk(result, "zip 下载");

  let size = 0;
  try { size = fs.statSync(outPath).size; } catch {}
  if (size === 0) {
    throw new Error(`zip 下载失败（0 字节）。dlink 可能已过期，或打包总大小超过上限（error_code 31090，可用 bdp error 31090 查询）`);
  }
  return { path: outPath, name: filename, size, dlink, fromUk, msgId, count };
}

// ── 目录树 (gtree) ────────────────────────────────────

async function treeFiles(gid, options = {}) {
  const gidS = assertSafeToken(toStr(gid), "gid");
  const maxDepth = Math.min(Math.max(1, options.depth || 2), 5);
  const concurrency = Math.min(Math.max(1, options.concurrency || 4), 8);
  const maxNodes = options.maxNodes || 2000;
  const maxPages = Math.min(Math.max(1, options.maxPages || 50), 200);
  const cache = options.cache === true;
  const budget = { remaining: Math.min(Math.max(1, options.maxRequests || DEFAULT_MAX_REQUESTS), 2000) };
  const throttleState = { consecutive: 0 };

  const shares = await listShares(gidS, { cache });
  const tree = [];
  const failed = [];

  // BFS: queue 元素 { node, depth, share }
  const queue = shares.map((s) => ({ node: { ...s, parentFsId: "" }, depth: 1, share: s }));
  let scanned = 0;

  // 逐层 BFS，层内**按 --concurrency 限流**（worker pool，与 lib/dedup.js、lib/pan.js 的 du 同构）
  for (let depth = 1; depth <= maxDepth; depth++) {
    const level = queue.filter((q) => q.depth === depth);
    if (level.length === 0) break;

    // ⚠️ 旧实现是 Promise.all(level.map(...)) —— 整层**一次性**并发所有子项，
    // --concurrency 算了等于没算（实测峰值 = 该层子项数，concurrency=1 也不串行）。
    // 现在改成固定数量的 worker 各自串行取活：同时在飞的任务数 ≤ concurrency，
    // concurrency=1 ⇒ 严格串行；结果按索引回填，顺序与旧实现一致。
    const results = new Array(level.length);
    let cursor = 0;
    const worker = async () => {
      for (;;) {
        const idx = cursor++;
        if (idx >= level.length) return;
        const { node, share } = level[idx];
        if (!node.isDir || node.size > 0) {
          results[idx] = null; // 非目录不进队列
          continue;
        }
        scanned++;
        try {
          const { files } = await fetchShareDir({
            gidS, fsIdS: node.fsId, fromUkS: share.fromUk, msgIdS: share.msgId,
            maxPages, cache, budget, throttleState,
          });
          results[idx] = files.map((f) => ({
            node: { ...f, fromUser: share.fromUser },
            depth: depth + 1,
            share,
          }));
        } catch {
          failed.push({ fsId: node.fsId, name: node.name });
          results[idx] = null;
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(concurrency, level.length) }, worker)
    );

    for (const list of results) {
      if (!list) continue;
      for (const item of list) {
        tree.push(item.node);
        if (tree.length >= maxNodes) break;
        if (item.depth <= maxDepth && item.node.isDir) queue.push({ node: item.node, depth: item.depth, share: item.share });
      }
      if (tree.length >= maxNodes) break;
    }
    if (tree.length >= maxNodes) break;

    // 检测到限流后自动放慢下一层
    if (throttleState.consecutive > 0) await delay(300);
    // 连续限流 ≥3 次：停止扫描，结果可续扫（磁盘缓存加速重跑）
    if (throttleState.consecutive >= 3) break;
  }

  return { tree, failed, scanned, maxDepth, truncated: tree.length >= maxNodes, throttled: throttleState.consecutive >= 3 };
}

// ── 群文件搜索 (gsearch) ──────────────────────────────

async function searchFiles(gid, keyword, options = {}) {
  const gidS = assertSafeToken(toStr(gid), "gid");

  // 关键词解析：空格分隔多关键词（委托 lib/name-match.js 实现，语义与旧内联逻辑一致）：
  //  - 默认（all）：每个词都要出现（AND，可换序）→ "玄空 飞星" 只命中同时含两者的名字（精确收窄）
  //  - --any-word：任一词出现即可（OR，更宽）→ "玄空 飞星" 命中含"玄空"或"飞星"的名字
  //  - --exact：整名精确相等（最严格）；单关键词默认仍是子串包含（兼容旧行为）
  const matchMode = options.exact ? "exact" : (options.anyWord ? "any" : "all");
  const matchesName = (name) => matchName(keyword, name, { mode: matchMode });

  const limit = options.limit || 50;
  const page = Math.min(Math.max(1, Math.trunc(Number(options.page)) || 1), 100000);
  const concurrency = Math.min(Math.max(1, options.concurrency || 4), 8);
  const unique = options.unique !== false;
  const fetchAll = options.all === true;
  const depth = Math.min(Math.max(1, options.depth || 1), 5); // 默认 1 层（兼容旧行为）
  const maxPages = Math.min(Math.max(1, options.maxPages || 50), 200); // 单目录最多拉取页数（100/页）
  const cache = options.cache === true;
  const maxRequests = Math.min(Math.max(1, options.maxRequests || DEFAULT_MAX_REQUESTS), 2000);
  const timeoutMs = options.timeoutMs > 0 ? options.timeoutMs : 0; // 0 = 不限时
  const budget = { remaining: maxRequests };
  const throttleState = { consecutive: 0 };
  const startIdx = (page - 1) * limit;
  const stopAt = fetchAll ? Infinity : startIdx + limit + 1; // +1 判断 hasMore

  const shares = await listShares(gidS, { cache });
  const totalShares = shares.length;

  const seen = new Set();
  const results = [];
  const failedDirs = [];
  let scannedShares = 0;
  let failedShares = 0;
  let throttledShares = 0;
  let cachedDirs = 0;
  let finished = false;
  let timedOut = false;
  let stoppedReason = null;

  // 超时控制：不中断当前批，批结束后停下并返回已拿到的部分结果
  // （complete:false, partial:true）。配合 CLI --json-file 的 onProgress 持续写盘，
  // 即使被外部超时/杀掉，部分结果也已提前落盘。
  let timeoutTimer = null;
  if (timeoutMs > 0) {
    timeoutTimer = setTimeout(() => { timedOut = true; }, timeoutMs);
    if (typeof timeoutTimer.unref === "function") timeoutTimer.unref();
  }

  const pushIfMatch = (item) => {
    if (finished) return;
    const key = unique ? toStr(item.fsId) : `${toStr(item.fsId)}|${toStr(item.msgId)}`;
    if (unique && seen.has(key)) return;
    seen.add(key);
    results.push(item);
    if (results.length >= stopAt) {
      finished = true;
      if (!stoppedReason) stoppedReason = "page-limit";
    }
  };

  // 阶段 1：顶层分享名称匹配（非目录分享在此完成扫描）
  for (const share of shares) {
    if (finished) break;
    if (!share.isDir) scannedShares++;
    if (matchesName(share.name)) {
      pushIfMatch({
        name: share.name,
        path: share.name,
        isDir: share.isDir,
        size: share.size,
        fsId: share.fsId,
        md5: "",
        category: 0,
        ctime: "",
        mtime: "",
        parentFsId: "",
        fromUk: share.fromUk,
        msgId: share.msgId,
        fromUser: share.fromUser,
        group: gidS,
      });
    }
  }

  // 阶段 2：BFS 递归扫描目录（每层并发，默认 depth=1 保持旧行为）
  const dirShares = shares.filter((s) => s.isDir);
  let queue = dirShares.map((s) => ({ fsId: s.fsId, fromUk: s.fromUk, msgId: s.msgId, depth: 1 }));

  for (let level = 1; level <= depth && queue.length > 0 && !finished; level++) {
    if (timedOut) { finished = true; stoppedReason = stoppedReason || "timeout"; break; }
    const current = queue;
    queue = [];

    for (let i = 0; i < current.length && !finished; i += concurrency) {
      if (timedOut) { finished = true; stoppedReason = stoppedReason || "timeout"; break; }
      const batch = current.slice(i, i + concurrency);
      const batchResults = await Promise.all(
        batch.map(async (share) => {
          scannedShares++;
          if (budget.remaining <= 0) {
            // 请求预算耗尽：剩余目录快速失败，避免失控触发限流
            failedShares++;
            if (!stoppedReason) stoppedReason = "budget";
            return { matches: [], subDirs: [] };
          }
          try {
            const { files, cached } = await fetchShareDir({
              gidS, fsIdS: share.fsId, fromUkS: share.fromUk, msgIdS: share.msgId,
              maxPages, cache, budget, throttleState,
            });
            if (cached) cachedDirs++;
            const matches = files.filter((f) => matchesName(f.name));
            const subDirs = files.filter((f) => f.isDir);
            return { matches, subDirs };
          } catch (e) {
            failedShares++;
            const errno = e instanceof ShareApiError ? e.errno : "?";
            if (e instanceof ShareApiError && e.throttled) throttledShares++;
            failedDirs.push({ fsId: share.fsId, name: share.name || "", errno, message: e.message });
            return { matches: [], subDirs: [] };
          }
        })
      );

      for (const { matches, subDirs } of batchResults) {
        if (finished) break;
        for (const f of matches) {
          pushIfMatch({ ...f, group: gidS });
          if (finished) break;
        }
        // 收集下一层待扫描目录
        if (level < depth && !finished) {
          for (const d of subDirs) {
            queue.push({ fsId: d.fsId, name: d.name, fromUk: d.fromUk, msgId: d.msgId, depth: level + 1 });
          }
        }
      }

      // 检测到限流后自动放慢（批间降速），缓解服务端压力
      if (throttleState.consecutive > 0) await delay(300);
      if (timedOut) { finished = true; stoppedReason = stoppedReason || "timeout"; break; }
      // 连续限流 ≥3 次：服务端已饱和，停止扫描快速失败。
      // 已成功扫描的目录已写入磁盘缓存，重跑命令只补扫缺失部分（续扫收敛）。
      if (throttleState.consecutive >= 3) {
        if (throttledShares < 3) throttledShares = 3;
        finished = true;
        stoppedReason = stoppedReason || "throttled";
        break;
      }

      // 每批扫描完主动上报部分结果（CLI 用于持续写 --json-file）
      if (typeof options.onProgress === "function") {
        options.onProgress({
          results,
          page,
          pageSize: limit,
          total: null,
          complete: false,
          partial: true,
          running: true,
          timedOut: false,
          stoppedReason,
          scannedShares,
          totalShares,
          failedShares,
          throttledShares,
          cachedDirs,
          budgetUsed: maxRequests - budget.remaining,
          depth,
          maxPages,
        });
      }
    }
  }

  if (timeoutTimer) clearTimeout(timeoutTimer);

  if (timedOut) {
    finished = true;
    stoppedReason = stoppedReason || "timeout";
  }

  // 完整度判定：BFS 自然结束（队列清空 / 达到 depth 上限）且未被分页/限流/超时/预算中断，
  // 且没有任何失败，才算 complete。之前"scannedShares >= totalShares"在 depth>1 或
  // 提前截断时会误报 complete:true。
  const scanDone = !finished && !timedOut;
  const complete = scanDone && failedShares === 0;
  const hasMore = !fetchAll && results.length > startIdx + limit;
  const pageSlice = fetchAll ? results : results.slice(startIdx, startIdx + limit);

  if (!stoppedReason) stoppedReason = complete ? "complete" : "stopped";

  const out = {
    results: pageSlice,
    page,
    pageSize: limit,
    returned: pageSlice.length,
    total: null,
    hasMore,
    nextPage: hasMore ? page + 1 : null,
    unique,
    complete,
    partial: !complete,
    timedOut,
    stoppedReason,
    throttled: throttleState.consecutive >= 3,
    failedDirs: failedShares > 0 ? failedDirs.slice(0, 50) : [],
    scannedShares,
    totalShares,
    failedShares,
    throttledShares,
    cachedDirs,
    budgetUsed: maxRequests - budget.remaining,
    depth,
    maxPages,
  };

  // 结束态上报（running:false），CLI 据此写最终 JSON
  if (typeof options.onProgress === "function") {
    options.onProgress({ ...out, results, running: false });
  }

  return out;
}

module.exports = {
  listGroups, listShares, listFiles, treeFiles, searchFiles,
  getShareDlink, downloadFile, getShareZipDlink, downloadFiles, safeDownloadName,
  assertCollectedOk,
  ShareApiError, describeErrno2131, clearGroupCache,
  // 缓存清扫（诊断/测试用）
  cacheDir, sweepStaleCacheFiles,
  // ID 类参数的字符集校验 / 编码（CLI 与 MCP 共用同一套口径）
  assertSafeToken, encodeQueryToken,
  // 本模块缓存条目的文件名标识（供诊断/测试识别"自己的条目"）
  CACHE_FILE_PREFIX,
};
