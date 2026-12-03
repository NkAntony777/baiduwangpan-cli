// test/audit-batch1-a.test.js —— 第一批审核缺陷 A 组（B1/B2/B3/B7/C6/C7/C8）的回归测试
//
// 纪律（与仓库既有测试一致）：
//   · 全部用**假引擎**（mock child_process / 把 node 当引擎），绝不调用真实
//     BaiduPCS-Go、绝不碰真实网盘数据；
//   · 配置目录走隔离的 BDP_CONFIG_DIR（仓内 .tmp/ 下的临时目录），
//     绝不读写真实 ~/.bdp；
//   · **不新增 skip**：平台差异在实现里分支处理，而不是把用例跳过。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { makeTempDir } = require("./tmp-helper");

// ── 隔离配置（写临时 BDP_CONFIG_DIR，不碰真实 ~/.bdp）──
const CFG_DIR = makeTempDir("bdp-audit-cfg-", { scope: "file" });
process.env.BDP_CONFIG_DIR = CFG_DIR;
fs.writeFileSync(
  path.join(CFG_DIR, "config.json"),
  JSON.stringify({ pcsPath: "BaiduPCS-Go", ua: "test-ua" }),
  "utf-8"
);

// ── 假引擎：mock child_process（惰性 require，注入时机在首次引擎调用之前）──
const cpPath = require.resolve("child_process");
const realCp = require("child_process");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");

let outputs = {}; // 各子命令的引擎输出
let calls = []; // 记录引擎实参
let forcedExit = null;

function fixtureKey(args) {
  // 子命令型命令按「主命令 + 子命令」分键（offlinedl list / share list / recycle list …）
  if (["offlinedl", "share", "recycle"].includes(args[0]) && args[1]) {
    return args[0] + " " + args[1];
  }
  return args[0];
}

function fakeSpawn(cmd, args, opts) {
  if (cmd !== "BaiduPCS-Go") return realCp.spawn(cmd, args, opts);
  calls.push(args.slice());
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => true;
  const key = fixtureKey(args);
  setTimeout(() => {
    if (outputs[key] !== undefined) child.stdout.write(outputs[key]);
    child.stdout.end();
    child.emit("close", forcedExit !== null ? forcedExit : 0);
  }, 0);
  return child;
}

require.cache[cpPath] = {
  id: cpPath,
  filename: cpPath,
  loaded: true,
  exports: { spawn: fakeSpawn, spawnSync: realCp.spawnSync },
};

const { planTransfer, transferShare, classifyTransferOutput } = require("../lib/share-transfer");
const { parseTable } = require("../lib/table");
const pcsExtra = require("../lib/pcs-extra");

const SHARE_URL = "https://pan.baidu.com/s/1Example";
const CLI = path.join(__dirname, "..", "bin", "bdp.js");

// CLI 级用例：把 node 当引擎（引擎子命令名 = 同名 .js 脚本），跨平台可用，
// 不用可执行假引擎（Windows 上没有 shebang 可执行文件）。
function cliRun(workDir, cfgDir, args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf-8",
    timeout: 60000,
    cwd: workDir,
    env: { ...process.env, BDP_CONFIG_DIR: cfgDir },
  });
}

function fakeEngineDir(scripts, cfg) {
  const work = makeTempDir("bdp-audit-engine-");
  const cfgDir = makeTempDir("bdp-audit-cli-cfg-");
  fs.writeFileSync(
    path.join(cfgDir, "config.json"),
    JSON.stringify({ pcsPath: "node", ua: "test-ua" }),
    "utf-8"
  );
  for (const [name, body] of Object.entries(scripts)) {
    fs.writeFileSync(path.join(work, name + ".js"), body, "utf-8");
  }
  return { work, cfgDir };
}

// ════════════════════════════════════════════════════════════════════
// B1（P0-01）转存要返回转存后的网盘路径
// ════════════════════════════════════════════════════════════════════

test("B1: 成功行的文件名要被解析出来（正则早就捕获了却从不读）", () => {
  const verdict = classifyTransferOutput("分享链接转存到网盘成功, 保存了报告.pdf到当前目录");
  assert.equal(verdict.ok, true);
  assert.equal(verdict.savedName, "报告.pdf");
  assert.deepEqual(verdict.savedNames, ["报告.pdf"]);
});

test("B1: 一次转存落多个文件时，savedNames 给出全部文件名", () => {
  const verdict = classifyTransferOutput(
    "分享链接转存到网盘成功, 保存了A.iso到当前目录\n分享链接转存到网盘成功, 保存了B.iso到当前目录\n"
  );
  assert.equal(verdict.ok, true);
  assert.deepEqual(verdict.savedNames, ["A.iso", "B.iso"]);
  assert.equal(verdict.savedName, "A.iso");
});

test("B1: 转存结果要带 workdir + savedPath（斜杠不重复）", async () => {
  outputs = {
    "--version": "BaiduPCS-Go version v4.0.2\n",
    pwd: "/\n",
    transfer: "分享链接转存到网盘成功, 保存了报告.pdf到当前目录\n",
  };
  calls = [];
  const r = await transferShare(SHARE_URL, { password: "abcd", confirm: true });
  assert.equal(r.success, true);
  assert.equal(r.savedName, "报告.pdf");
  assert.deepEqual(r.savedNames, ["报告.pdf"]);
  assert.equal(r.workdir, "/");
  assert.equal(r.workdirKnown, true);
  assert.equal(r.savedPath, "/报告.pdf");
  assert.deepEqual(r.savedPaths, ["/报告.pdf"]);
  // 既有字段不能被破坏（兼容旧调用方）
  assert.equal(r.url, SHARE_URL);
  assert.equal(r.destination, "engine-workdir");
  assert.equal(r.requiresLogin, true);
  assert.match(r.raw, /转存到网盘成功/);
  // 提取码绝不能出现在任何返回字段里
  assert.doesNotMatch(JSON.stringify(r), /abcd/);
});

test("B1: 工作目录不是根目录时，savedPath 拼成「工作目录 + 文件名」", async () => {
  outputs = {
    "--version": "BaiduPCS-Go version v4.0.2\n",
    pwd: "/我的网盘目录\n",
    transfer: "分享链接转存到网盘成功, 保存了报告.pdf到当前目录\n",
  };
  const r = await transferShare(SHARE_URL, { password: "abcd", confirm: true });
  assert.equal(r.workdir, "/我的网盘目录");
  assert.equal(r.savedPath, "/我的网盘目录/报告.pdf");
});

test("B1: 工作目录探测失败不致命（退回 / 并标明 workdirKnown=false）", async () => {
  outputs = {
    "--version": "BaiduPCS-Go version v4.0.2\n",
    pwd: "",
    transfer: "分享链接转存到网盘成功, 保存了报告.pdf到当前目录\n",
  };
  const r = await transferShare(SHARE_URL, { password: "abcd", confirm: true });
  assert.equal(r.success, true);
  assert.equal(r.workdirKnown, false);
  assert.equal(r.workdir, "/");
  assert.equal(r.savedPath, "/报告.pdf");
});

test("B1(CLI): transfer 的 JSON 信封里要有 savedPath（假引擎响应 pwd 与 transfer）", () => {
  const { work, cfgDir } = fakeEngineDir(
    {
      pwd: "process.stdout.write('/\\n');",
      transfer: "process.stdout.write('分享链接转存到网盘成功, 保存了报告.pdf到当前目录\\n');",
    }
  );
  const r = cliRun(work, cfgDir, ["transfer", SHARE_URL, "--pwd", "abcd", "--yes", "--json"]);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.savedPath, "/报告.pdf");
  assert.equal(out.savedName, "报告.pdf");
  assert.equal(out.workdir, "/");
  assert.deepEqual(out.savedPaths, ["/报告.pdf"]);
  assert.equal(out.success, true);
  // 提取码不能出现在信封里
  assert.doesNotMatch(r.stdout, /abcd/);
});

// ════════════════════════════════════════════════════════════════════
// B2（P1-02）转存失败时引擎 errno 被丢弃
// ════════════════════════════════════════════════════════════════════

test("B2: 失败行里的 errno 要被提取出来（引擎失败行本身就带错误码）", () => {
  const verdict = classifyTransferOutput(
    "分享链接转存到网盘失败: 遇到错误, 远端服务器返回错误, 代码: 31066, 消息: 文件不存在"
  );
  assert.equal(verdict.ok, false);
  assert.equal(verdict.errno, 31066);
  assert.match(verdict.reason, /文件不存在/);
});

test("B2: 失败行没有错误码时 errno 保持 null", () => {
  const verdict = classifyTransferOutput("分享链接转存到网盘失败: 提取码错误\n");
  assert.equal(verdict.ok, false);
  assert.equal(verdict.errno, null);
  assert.match(verdict.reason, /提取码错误/);
});

test("B2: 转存失败时错误对象要带上 errno（供上层出结构化错误码）", async () => {
  outputs = {
    "--version": "BaiduPCS-Go version v4.0.2\n",
    pwd: "/\n",
    transfer: "分享链接转存到网盘失败: 遇到错误, 远端服务器返回错误, 代码: 31066, 消息: 文件不存在\n",
  };
  await assert.rejects(
    transferShare(SHARE_URL, { password: "abcd", confirm: true }),
    (e) => {
      assert.match(e.message, /转存失败/);
      assert.equal(e.errno, 31066);
      return true;
    }
  );
});

// ════════════════════════════════════════════════════════════════════
// B7（P1-07）分享链接参数白名单过严
// ════════════════════════════════════════════════════════════════════

test("B7: 无害的查询参数（fromDevice/caninum 等）必须放行", () => {
  const plan = planTransfer(
    "https://pan.baidu.com/s/1Example?pwd=abcd&fromDevice=1&caninum=0"
  );
  assert.equal(plan.url, SHARE_URL);
  assert.equal(plan.password, "abcd");
  for (const q of [
    "?pwd=abcd&isappinstalled=0",
    "?pwd=abcd&bk=1",
    "?pwd=abcd&bdstoken=xyz",
    "?pwd=abcd&fromDevice=1&caninum=0&isappinstalled=0&bk=1",
  ]) {
    assert.equal(planTransfer(SHARE_URL + q).password, "abcd", q);
  }
});

test("B7: 短链 + 任意无害参数仍要能解析出 token", () => {
  assert.equal(planTransfer(SHARE_URL + "?fromDevice=1&caninum=0", "abcd").url, SHARE_URL);
});

test("B7: 真正表示子目录/文件选择的参数必须继续拒绝", () => {
  for (const q of [
    "?path=/subdir",
    "?dir=/subdir",
    "?folder=/subdir",
    "?file=x.pdf",
    "?fid=123",
    "?fsid=123",
    "?fs_id=123",
    "?root=1",
    "?uk=123",
    "?shareid=123",
    "?shorturl=abc",
    "?pagenum=2",
    "?page=2",
  ]) {
    assert.throws(() => planTransfer(SHARE_URL + q + "&pwd=abcd"), /子目录|文件选择/, q);
  }
  // 参数名大小写不敏感
  assert.throws(() => planTransfer(SHARE_URL + "?PATH=/subdir&pwd=abcd"), /子目录|文件选择/);
});

test("B7: pwd / surl 各自最多一个；短链形态下多余的 surl 放行", () => {
  assert.throws(() => planTransfer(SHARE_URL + "?pwd=abcd&pwd=EF12"), /多个 pwd/);
  assert.throws(
    () => planTransfer("https://pan.baidu.com/share/init?surl=A&surl=B&pwd=abcd"),
    /分享链接格式无效|多个 surl/
  );
  // 短链形态下 surl 是多余信息 —— 放行且不影响 token
  assert.equal(planTransfer(SHARE_URL + "?surl=Example&pwd=abcd").url, SHARE_URL);
});

// ════════════════════════════════════════════════════════════════════
// B3（P0-03）parseTable 列错位（offline taskId / share 提取码整列失真）
// ════════════════════════════════════════════════════════════════════

// 真机输出（BaiduPCS-Go v4.0.2 pcstable）：表头**居中**、数据单元格按类型对齐，
// 表头与数据的列偏移并不一致 —— 按表头偏移切会整行错位。
const OFFLINE_REAL =
  "  #    任务ID    任务名称  文件大小       创建日期         保存路径            资源地址             状态     \n" +
  "  0  6822928128  x.iso     0B        2026-12-03 10:58:08  /download/x.iso  http://example.com/x.iso  下载进行中  \n";
const OFFLINE_TITLES = ["#", "任务ID", "任务名称", "文件大小", "创建日期", "保存路径", "资源地址", "状态"];

const SHARE_REAL =
  "   #     ShareID    分享链接       提取密码       特征目录     特征路径            过期时间          浏览次数   \n" +
  "   0     12345     https://pan.baidu.com/s/1abcdef          a1b2    文档        /文档/报告.pdf     2026-12-10 15:04   12   \n";
const SHARE_TITLES = ["#", "ShareID", "分享链接", "提取密码", "特征目录", "特征路径", "过期时间", "浏览次数"];

test("B3: offline list 的任务ID/保存路径/资源地址不能串列", () => {
  const rows = parseTable(OFFLINE_REAL, OFFLINE_TITLES);
  assert.equal(rows.length, 1);
  const [r] = rows;
  assert.equal(r[0], "0");
  assert.equal(r[1], "6822928128", "任务ID 不能被切掉首位");
  assert.equal(r[2], "x.iso");
  assert.equal(r[3], "0B");
  assert.equal(r[4], "2026-12-03 10:58:08", "日期不能被 2 空格切开");
  assert.equal(r[5], "/download/x.iso");
  assert.equal(r[6], "http://example.com/x.iso");
  assert.equal(r[7], "下载进行中");
});

test("B3: share list 的提取密码/分享链接不能串列", () => {
  const rows = parseTable(SHARE_REAL, SHARE_TITLES);
  assert.equal(rows.length, 1);
  const [r] = rows;
  assert.equal(r[1], "12345");
  assert.equal(r[2], "https://pan.baidu.com/s/1abcdef");
  assert.equal(r[3], "a1b2", "提取密码不能被切到下一列去");
  assert.equal(r[4], "文档");
  assert.equal(r[5], "/文档/报告.pdf");
  assert.equal(r[6], "2026-12-10 15:04");
  assert.equal(r[7], "12");
});

test("B3: 中文表头 + 中文数据行也要能正确切列", () => {
  const output =
    "  #    任务ID    任务名称      文件大小       创建日期         保存路径            资源地址                  状态     \n" +
    "  1  6822928129  中文报告.iso  1.5GB        2026-12-03 11:00:00  /下载/中文报告.iso  http://example.com/中文.iso  下载成功  \n";
  const rows = parseTable(output, OFFLINE_TITLES);
  const [r] = rows;
  assert.equal(r[1], "6822928129");
  assert.equal(r[2], "中文报告.iso");
  assert.equal(r[3], "1.5GB");
  assert.equal(r[4], "2026-12-03 11:00:00");
  assert.equal(r[5], "/下载/中文报告.iso");
  assert.equal(r[6], "http://example.com/中文.iso");
  assert.equal(r[7], "下载成功");
});

test("B3: 分享列表里的中文路径与中文表格行", () => {
  const output =
    "   #     ShareID    分享链接                提取密码       特征目录     特征路径            过期时间          浏览次数   \n" +
    "   1     67890     https://pan.baidu.com/s/1中文abc          z9y8    文档        /文档/中文报告.pdf     2026-12-10 15:04   3   \n";
  const [r] = parseTable(output, SHARE_TITLES);
  assert.equal(r[1], "67890");
  assert.equal(r[2], "https://pan.baidu.com/s/1中文abc");
  assert.equal(r[3], "z9y8");
  assert.equal(r[5], "/文档/中文报告.pdf");
  assert.equal(r[7], "3");
});

test("B3: offlineList 命令级：任务ID 与资源地址不能错位", async () => {
  outputs = { "offlinedl list": OFFLINE_REAL };
  const r = await pcsExtra.offlineList();
  assert.equal(r.count, 1);
  assert.equal(r.tasks[0].taskId, 6822928128);
  assert.equal(r.tasks[0].savePath, "/download/x.iso");
  assert.equal(r.tasks[0].sourceUrl, "http://example.com/x.iso");
  assert.equal(r.tasks[0].status, "下载进行中");
});

test("B3: shareList 命令级：提取密码不能错位到特征目录", async () => {
  outputs = { "share list": SHARE_REAL };
  const r = await pcsExtra.shareList();
  assert.equal(r.count, 1);
  assert.equal(r.shares[0].pwd, "a1b2");
  assert.equal(r.shares[0].link, "https://pan.baidu.com/s/1abcdef");
  assert.equal(r.shares[0].typicalPath, "/文档/报告.pdf");
});

// ════════════════════════════════════════════════════════════════════
// C6（报告 #6）recycle restore 把部分失败报成全成功
// ════════════════════════════════════════════════════════════════════

test("C6: 全部成功 → 还原数量取引擎给的条数", async () => {
  outputs = { "recycle restore": "还原成功, 数量: 2\n" };
  const r = await pcsExtra.recycleRestore([111, 222]);
  assert.equal(r.ok, true);
  assert.equal(r.partial, false);
  assert.equal(r.restored, 2);
  assert.deepEqual(r.failed, []);
});

test("C6: 部分成功 → 必须报出失败项且不能当成全成功", async () => {
  outputs = {
    "recycle restore":
      "还原失败: fs_id: 222, 原因: 文件不存在\n以下的 fs_id 还原成功, 数量: 1\n111\n",
  };
  await assert.rejects(
    () => pcsExtra.recycleRestore([111, 222]),
    (e) => {
      assert.match(e.message, /还原部分失败/);
      assert.equal(e.partial, true);
      assert.equal(e.restored, 1, "还原数量要取引擎实际给出的数量");
      assert.deepEqual(e.failed, ["222"], "没出现在成功清单里的就是失败的");
      assert.deepEqual(e.restoredIds, ["111"]);
      return true;
    }
  );
});

test("C6(CLI): recycle restore 部分失败时退出码必须非 0", () => {
  const { work, cfgDir } = fakeEngineDir({
    recycle:
      "process.stdout.write('还原失败: fs_id: 222, 原因: 文件不存在\\n以下的 fs_id 还原成功, 数量: 1\\n111\\n');",
  });
  const r = cliRun(work, cfgDir, ["recycle", "restore", "111", "222", "--yes", "--json"]);
  assert.notEqual(r.status, 0, "部分失败不能退出 0：" + r.stdout);
  const out = JSON.parse(r.stdout);
  assert.match(out.error, /还原部分失败/);
  assert.match(out.error, /222/);
});

// ════════════════════════════════════════════════════════════════════
// C7（报告 #7）recycle list 把引擎报错吞成「回收站为空」
// ════════════════════════════════════════════════════════════════════

test("C7: 引擎报错必须抛错（不能报成回收站为空）", async () => {
  outputs = {
    "recycle list": "列出回收站: 遇到错误, 远端服务器返回错误, 代码: -6, 消息: 登录态失效\n",
  };
  await assert.rejects(
    () => pcsExtra.recycleList(),
    (e) => {
      assert.match(e.message, /列出回收站失败/);
      assert.match(e.message, /引擎/);
      assert.equal(e.errno, -6);
      return true;
    }
  );
});

test("C7: 真·空回收站 → 返回空列表，不抛错", async () => {
  outputs = { "recycle list": "" };
  const r = await pcsExtra.recycleList();
  assert.deepEqual(r.items, []);
  assert.equal(r.count, 0);
});

// ════════════════════════════════════════════════════════════════════
// C8（报告 #8）mv / rename 对路径含关键词的成功操作误报失败
// ════════════════════════════════════════════════════════════════════

test("C8: 路径里含「不存在」的成功改名不能被判成失败", async () => {
  outputs = { mv: "重命名成功: /music/不存在的回忆.mp3\n" };
  const r = await pcsExtra.mv("/music/不存在的回忆.mp3", "/music/回忆.mp3");
  assert.equal(r.op, "rename");
  assert.equal(r.renamed, true);
  assert.match(r.raw, /不存在的回忆/);
});

test("C8: 路径里含「操作失败」的成功改名不能被判成失败", async () => {
  outputs = { mv: "重命名成功: /reports/操作失败复盘.pdf\n" };
  const r = await pcsExtra.mv("/reports/操作失败复盘.pdf", "/reports/复盘.pdf");
  assert.equal(r.op, "rename");
});

test("C8: 真正的改名失败仍然要抛错", async () => {
  outputs = { mv: "重命名失败: xxx\n" };
  await assert.rejects(() => pcsExtra.mv("/a.mp4", "/b.mp4"), /移动失败: .*重命名失败/);
});

test("C8: 拷贝的成败同样按结构化前缀判定", async () => {
  outputs = { cp: "文件/目录拷贝成功: /文档/报告.pdf\n" };
  const ok = await pcsExtra.cp("/文档/报告.pdf", "/备份");
  assert.equal(ok.op, "cp");
  outputs = { cp: "操作失败, 以下文件/目录拷贝失败: /文档/报告.pdf\n" };
  await assert.rejects(() => pcsExtra.cp("/文档/报告.pdf", "/备份"), /拷贝失败/);
  outputs = { cp: "目标 /x 不是一个目录, 操作失败\n" };
  await assert.rejects(() => pcsExtra.cp("/a", "/x"), /拷贝失败: .*不是一个目录/);
});
