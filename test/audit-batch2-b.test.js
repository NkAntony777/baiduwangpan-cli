// 第二批审核缺陷（#9 / #14 / #18）的回归测试
//
//   #9  gtree --concurrency 算了没用：整层 Promise.all 一次并发所有子项，
//       同时在飞的任务数远超 --concurrency（上限 1 时也没串行）。
//   #14 bdp cache clear 递归删掉整个 BDP_CACHE_DIR：连带删除用户放在该目录里的
//       无关文件；且「自己的条目」只按 .json 后缀猜。
//   #18 gid / from_uk / msg_id 未编码直接拼 URL：可被 "/ ? &" 拆成别的查询参数，
//       换行还能截断请求；且没有字符集校验（静默通过）。
//
// 纪律：BDP_CONFIG_DIR / BDP_HOME / BDP_CACHE_DIR 全部指向仓内临时目录
// （makeTempDir + 已登记前缀 bdp-audit-cfg-），绝不碰用户的 ~/.bdp；
// 也不触网 —— lib/http 被 require.cache 注入假实现。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

// 装载临时目录清理钩子（afterEach / after / exit / 信号 四道钩子）
const { makeTempDir } = require("./tmp-helper");

// ── 隔离环境（必须在 require lib/group 之前设好）──
const TMP_ROOT = makeTempDir("bdp-audit-cfg-", { scope: "file" });
const CFG_DIR = path.join(TMP_ROOT, "cfg");
const HOME_DIR = path.join(TMP_ROOT, "home");
const CACHE_DIR = path.join(TMP_ROOT, "cache");
for (const d of [CFG_DIR, HOME_DIR, CACHE_DIR]) fs.mkdirSync(d, { recursive: true });
process.env.BDP_CONFIG_DIR = CFG_DIR;
process.env.BDP_HOME = HOME_DIR;
process.env.BDP_CACHE_DIR = CACHE_DIR;
fs.writeFileSync(
  path.join(CFG_DIR, "config.json"),
  JSON.stringify({ ua: "test-ua", pcsPath: "BaiduPCS-Go" }),
  "utf-8"
);

// ── 假 http：记录所有真实发出的 URL ────────────────────────────────
const httpPath = require.resolve("../lib/http");
const urls = [];
const mockHttp = {
  APP_ID: "250528",
  PAN_BASE: "https://pan.baidu.com",
  getBdstoken: async () => "mock-bdstoken",
  webJson: async (url) => {
    urls.push(url);
    return { errno: 0, has_more: 0, records: {} };
  },
};
require.cache[httpPath] = { id: httpPath, filename: httpPath, loaded: true, exports: mockHttp };

const group = require("../lib/group");

function share(fsId, name, extra = {}) {
  return {
    fs_id: fsId,
    isdir: "0",
    path: "/" + name,
    server_filename: name,
    size: "0",
    server_ctime: "1600000000",
    server_mtime: "1700000000",
    md5: "abc",
    category: "6",
    ...extra,
  };
}

/** 顶层分享列表响应（N 个目录分享） */
function listShareResponse(dirs) {
  return {
    errno: 0,
    has_more: 0,
    records: { msg_count: 1, msg_list: [{ msg_id: "m1", uk: 1, file_list: dirs }] },
  };
}

// ─────────────────────────────────────────────────────────────
// #9 gtree --concurrency 真正限流
// ─────────────────────────────────────────────────────────────

/**
 * 装一个「可控延迟」的假 shareinfo：记录同时在飞的请求数峰值。
 * @param {number} count 顶层目录分享数
 * @param {number} delayMs 每个 shareinfo 请求的耗时
 */
function installConcurrencyProbe(count, delayMs) {
  const dirs = Array.from({ length: count }, (_, i) =>
    share("dir" + i, "dir" + i, { isdir: "1", size: "0" })
  );
  const state = { inflight: 0, peak: 0, calls: 0 };
  mockHttp.webJson = async (url) => {
    if (url.includes("/mbox/group/listshare")) return listShareResponse(dirs);
    if (url.includes("/mbox/msg/shareinfo")) {
      state.calls++;
      state.inflight++;
      if (state.inflight > state.peak) state.peak = state.inflight;
      await new Promise((r) => setTimeout(r, delayMs));
      state.inflight--;
      const fsId = new URL(url).searchParams.get("fs_id");
      // 子项必须是文件（非目录）且 fs_id ≠ 请求的 fs_id（否则被判成限流 self-echo）
      return {
        errno: 0,
        has_more: 0,
        records: [share("child-" + fsId, "child-" + fsId, { size: "1" })],
      };
    }
    throw new Error("unexpected url " + url);
  };
  return state;
}

test("#9 gtree: --concurrency 2 时同时在飞的请求数不得超过 2", async () => {
  const probe = installConcurrencyProbe(8, 25);
  const result = await group.treeFiles("123456", { depth: 2, concurrency: 2 });
  assert.ok(
    probe.peak <= 2,
    "同时在飞的请求数不得超过 concurrency=2，实际峰值 " + probe.peak
  );
  assert.equal(probe.calls, 8, "8 个目录都应被扫到（不能为了限流丢节点）");
  assert.equal(result.tree.length, 8, "结果里应保留全部 8 个子节点");
});

test("#9 gtree: --concurrency 1 必须严格串行（同时在飞 ≤ 1）", async () => {
  const probe = installConcurrencyProbe(6, 20);
  const result = await group.treeFiles("123456", { depth: 2, concurrency: 1 });
  assert.equal(probe.peak, 1, "concurrency=1 时同时在飞必须是 1，实际峰值 " + probe.peak);
  assert.equal(result.tree.length, 6, "串行也不许丢节点");
});

test("#9 gtree: --concurrency 4 时同时在飞不超过 4（且确实并行）", async () => {
  const probe = installConcurrencyProbe(12, 25);
  const result = await group.treeFiles("123456", { depth: 2, concurrency: 4 });
  assert.ok(probe.peak <= 4, "同时在飞不得超过 4，实际峰值 " + probe.peak);
  assert.ok(probe.peak >= 2, "concurrency=4 时应真的并行（峰值 " + probe.peak + "）");
  assert.equal(result.tree.length, 12);
});

// ─────────────────────────────────────────────────────────────
// #14 cache clear 只删本模块自己的条目
// ─────────────────────────────────────────────────────────────

test("#14 cache clear: 目录里的无关文件原样保留，本模块条目被清掉", async () => {
  mockHttp.webJson = async (url) => {
    if (url.includes("/mbox/group/listshare")) {
      return listShareResponse([share("1", "a.txt", { size: "1" })]);
    }
    throw new Error("unexpected url " + url);
  };
  // 走真实写盘路径 → 本模块自己的缓存条目
  await group.listShares("cache-gid", { cache: true });
  const ownFiles = fs.readdirSync(CACHE_DIR);
  assert.ok(ownFiles.length >= 1, "应写出一个缓存条目，实际: " + JSON.stringify(ownFiles));

  // 用户放在缓存目录里的无关文件 + 无关子目录
  const note = path.join(CACHE_DIR, "user-note.txt");
  const other = path.join(CACHE_DIR, "other.json");
  const sub = path.join(CACHE_DIR, "sub-dir");
  fs.writeFileSync(note, "我的笔记，不能被删", "utf-8");
  fs.writeFileSync(other, JSON.stringify({ keep: true }), "utf-8");
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, "keep.bin"), "keep", "utf-8");

  group.clearGroupCache();

  assert.ok(fs.existsSync(note), "无关文件 user-note.txt 必须原样保留");
  assert.ok(fs.existsSync(other), "无关文件 other.json 必须原样保留");
  assert.ok(fs.existsSync(path.join(sub, "keep.bin")), "无关子目录里的文件必须原样保留");
  assert.ok(fs.existsSync(CACHE_DIR), "缓存目录本身不得被删掉");
  for (const f of ownFiles) {
    assert.equal(fs.existsSync(path.join(CACHE_DIR, f)), false, "本模块自己的缓存条目应被清掉: " + f);
  }
});

test("#14 cache clear: 目录不存在 / 空目录 / 无缓存都不报错", () => {
  const prev = process.env.BDP_CACHE_DIR;
  try {
    // 目录不存在
    process.env.BDP_CACHE_DIR = path.join(TMP_ROOT, "no-such-cache-dir");
    group.clearGroupCache();
    // 空目录
    const empty = makeTempDir("bdp-audit-cfg-");
    process.env.BDP_CACHE_DIR = empty;
    group.clearGroupCache();
    assert.ok(fs.existsSync(empty), "空目录不得被删掉");
    // 无缓存（目录里只有无关文件）
    const noCache = makeTempDir("bdp-audit-cfg-");
    fs.writeFileSync(path.join(noCache, "user-note.txt"), "x", "utf-8");
    process.env.BDP_CACHE_DIR = noCache;
    group.clearGroupCache();
    assert.ok(fs.existsSync(path.join(noCache, "user-note.txt")), "无关文件必须保留");
  } finally {
    process.env.BDP_CACHE_DIR = prev;
  }
});

// ─────────────────────────────────────────────────────────────
// #18 gid / from_uk / msg_id：字符集校验 + 编码
// ─────────────────────────────────────────────────────────────

const BAD_IDS = [
  ["123/456", "/"],
  ["123?x=1", "?"],
  ["123&evil=1", "&"],
  ["123 456", "空格"],
  ["123\n456", "换行"],
  ["123\r\n456", "CRLF"],
  ["123\t456", "制表符"],
  ["123#frag", "#"],
];

test("#18 gid 含非法字符 → 明确报错，且不发起任何请求", async () => {
  for (const [bad, label] of BAD_IDS) {
    urls.length = 0;
    await assert.rejects(
      () => group.listShares(bad, { cache: false }),
      (e) => {
        assert.match(e.message, /gid/, "错误消息要点名 gid：" + e.message);
        return true;
      },
      "应拒绝含「" + label + "」的 gid：" + JSON.stringify(bad)
    );
    assert.equal(urls.length, 0, "非法 gid 不得触发任何网络请求：" + JSON.stringify(bad));
  }
});

test("#18 from_uk / msg_id 含非法字符 → 明确报错，且不发起任何请求", async () => {
  urls.length = 0;
  await assert.rejects(
    () => group.listFiles("123456", "fs1", { fromUk: "1/2", msgId: "m1" }),
    /from_uk|fromUk/,
    "from_uk 含 '/' 必须被拒"
  );
  await assert.rejects(
    () => group.listFiles("123456", "fs1", { fromUk: "1", msgId: "m 1" }),
    /msg_id|msgId/,
    "msg_id 含空格必须被拒"
  );
  await assert.rejects(
    () => group.listFiles("123456", "fs1", { fromUk: "1", msgId: "m\n1" }),
    /msg_id|msgId/,
    "msg_id 含换行必须被拒"
  );
  assert.equal(urls.length, 0, "非法 from_uk/msg_id 不得触发任何网络请求");
});

test("#18 合法 gid 仍可用，且拼进 URL 前经过编码", async () => {
  urls.length = 0;
  mockHttp.webJson = async (url) => {
    urls.push(url);
    if (url.includes("/mbox/group/listshare")) return listShareResponse([]);
    throw new Error("unexpected url " + url);
  };
  await group.listShares("539478953581833690", { cache: false });
  assert.equal(urls.length, 1);
  const u = new URL(urls[0]);
  assert.equal(u.searchParams.get("gid"), "539478953581833690");
  // 编码助手：合法值原样通过，非法值抛错
  assert.equal(group.encodeQueryToken("abc-123_x.y~z", "gid"), "abc-123_x.y~z");
  assert.throws(() => group.encodeQueryToken("a b", "gid"), /gid/);
  assert.throws(() => group.encodeQueryToken("a/b", "gid"), /gid/);
});

test("#18 MCP: gid 含非法字符 → 参数错误（-32001），不触网", async () => {
  const mcp = require("../lib/mcp");
  urls.length = 0;
  let err = null;
  try {
    await mcp.callTool("bdp_gtree", { gid: "123/456" });
  } catch (e) {
    err = e;
  }
  assert.ok(err, "MCP 侧必须拒绝含非法字符的 gid");
  assert.equal(err.toolArgumentError, true, "必须是参数错误（-32001），实际: " + err.message);
  assert.match(err.message, /gid/);
  assert.equal(urls.length, 0, "MCP 侧非法 gid 不得触网");
});
