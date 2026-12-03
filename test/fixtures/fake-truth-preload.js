// 测试专用 preload：把引擎与 lib/http 换成**可按环境变量编排**的假实现。
//
// 用途：复现「真实端到端复跑暴露的缺陷」——
//   · web 传输全挂（/api/list 抛错）⇒ index build / dedup / du 的扫描必然全失败
//   · web 传输部分可用（根目录成功、子目录失败）⇒ 扫描是「部分失败」
//   · 引擎的 d / u / ls 输出可控（复现「数据总量: 0B」「保存到网盘路径少一层目录」）
//
// 纪律：**绝不碰真实网盘、真实网络、真实账号**。
//
// 环境变量：
//   BDP_FAKE_WEB_MODE       "offline"（默认，webJson 一律抛错）| "listing"
//   BDP_FAKE_WEB_LIST       JSON：{ "<dir>"|"*": [ {server_filename,size,isdir,path,md5} ] }
//   BDP_FAKE_WEB_FAIL_DIRS  逗号分隔：这些目录的 /api/list 一律抛错
//   BDP_FAKE_ENGINE_LS      引擎 ls 的 stdout
//   BDP_FAKE_ENGINE_D       引擎 d 的 stdout
//   BDP_FAKE_ENGINE_U       引擎 u 的 stdout
//   BDP_FAKE_ENGINE_META    引擎 meta 的 stdout
//   BDP_FAKE_ENGINE_LOCATE  引擎 locate 的 stdout（置空串 ⇒ 没有 dlink）
//   BDP_FAKE_ENGINE_LOG     引擎调用日志（每行一条 argv）
const Module = require("module");
const { EventEmitter } = require("events");
const fs = require("fs");
const path = require("path");
const realRequire = Module.prototype.require;
const cp = realRequire.call(module, "child_process");
// 真实 http 模块（按绝对路径取 —— 本夹具在 test/fixtures/ 下，"./http" 解析不到）
const realHttp = require(path.join(__dirname, "..", "..", "lib", "http.js"));

function fakeSpawn(cmd, args) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = function () {};
  const sub = args && args[0];
  if (process.env.BDP_FAKE_ENGINE_LOG) {
    try {
      fs.appendFileSync(process.env.BDP_FAKE_ENGINE_LOG, (args || []).join(" ") + "\n");
    } catch {}
  }
  process.nextTick(() => {
    let text = "ok\n";
    if (sub === "ls") text = process.env.BDP_FAKE_ENGINE_LS || "";
    else if (sub === "d") text = process.env.BDP_FAKE_ENGINE_D || "下载完成, 数据总量: 100B\n";
    else if (sub === "u") text = process.env.BDP_FAKE_ENGINE_U || "上传结束, 时间: 1, 总大小: 1B\n";
    else if (sub === "meta") text = process.env.BDP_FAKE_ENGINE_META || "";
    else if (sub === "locate") {
      text = process.env.BDP_FAKE_ENGINE_LOCATE !== undefined
        ? process.env.BDP_FAKE_ENGINE_LOCATE
        : (process.env.BDP_FAKE_DLINK || "https://example.invalid/f") + "\n";
    }
    child.stdout.emit("data", Buffer.from(text));
    child.emit("close", 0);
  });
  return child;
}

function fakeWebJson(url) {
  const mode = process.env.BDP_FAKE_WEB_MODE || "offline";
  if (mode !== "listing") throw new Error("fake http: 离线（web 传输不可用）");
  const m = String(url).match(/[?&]dir=([^&]*)/);
  const dir = m ? decodeURIComponent(m[1]) : "/";
  const failDirs = String(process.env.BDP_FAKE_WEB_FAIL_DIRS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (failDirs.includes(dir)) throw new Error("fake http: 目录列举失败 " + dir);
  let lists = {};
  try { lists = JSON.parse(process.env.BDP_FAKE_WEB_LIST || "{}"); } catch { lists = {}; }
  const list = lists[dir] || lists["*"] || [];
  return { errno: 0, list };
}

const fakeHttp = Object.assign({}, realHttp, {
  APP_ID: "250528",
  API_LIST_PAGE_SIZE: 500,
  webJson: async (url) => fakeWebJson(url),
  webJsonAsync: async (url) => fakeWebJson(url),
  getBdstoken: async () => "fake-bdstoken",
  spawnCollected: async () => ({ error: null, status: 0, stdout: "", stderr: "" }),
});

Module.prototype.require = function (id) {
  if (id === "child_process") {
    return Object.assign({}, cp, {
      spawn: function (cmd, args, opts) {
        if (String(cmd).indexOf("BaiduPCS-Go") >= 0) return fakeSpawn(cmd, args, opts);
        return cp.spawn(cmd, args, opts);
      },
    });
  }
  if (id === "./http" || id === "../lib/http" || id === "../http") return fakeHttp;
  return realRequire.apply(this, arguments);
};
