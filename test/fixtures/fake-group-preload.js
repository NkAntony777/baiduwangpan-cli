// 测试专用 preload：把 lib/group 换成记录型假实现。
// bdp gdownload 的 CLI 级测试据此断言「--filename 的值有没有被当成第二个 fs_id」
// 与「--force 有没有被当成未知选项拒掉」。
//
// 调用记录写到 BDP_FAKE_GROUP_LOG 指定的文件（进程退出时落盘）。
const Module = require("module");
const fs = require("fs");
const realRequire = Module.prototype.require;

const calls = [];

const fakeGroup = {
  downloadFile: async (gid, fsId, opts) => {
    calls.push({ kind: "file", gid: gid, fsId: fsId, opts: opts || {} });
    return {
      path: "C:\\fake\\out.bin",
      name: (opts && opts.filename) || "a.bin",
      size: 5,
      count: 1,
      fromUk: opts && opts.fromUk,
      msgId: opts && opts.msgId,
    };
  },
  downloadFiles: async (gid, fsIds, opts) => {
    calls.push({ kind: "files", gid: gid, fsIds: fsIds, opts: opts || {} });
    return {
      path: "C:\\fake\\out.zip",
      name: (opts && opts.filename) || "b.zip",
      size: 5,
      count: (fsIds || []).length,
      fromUk: opts && opts.fromUk,
      msgId: opts && opts.msgId,
    };
  },
  listGroups: async () => [],
  listShares: async () => [],
  listFiles: async () => [],
  treeFiles: async () => [],
  searchFiles: async () => [],
  getShareDlink: async () => ({}),
  safeDownloadName: (n, f) => n || f,
  clearGroupCache: () => {},
};

Module.prototype.require = function (id) {
  if (id === "../lib/group" || id === "./group") return fakeGroup;
  return realRequire.apply(this, arguments);
};

if (process.env.BDP_FAKE_GROUP_LOG) {
  process.on("exit", () => {
    try {
      fs.writeFileSync(process.env.BDP_FAKE_GROUP_LOG, JSON.stringify(calls, null, 2));
    } catch {}
  });
}
