// 测试专用 preload：在 bdp 子进程里把 BaiduPCS-Go 引擎换成假实现，
// 并把 lib/http 换成「永远离线」的假实现 —— 绝不碰真实网盘与真实网络。
//
// 与 fixtures/fake-engine-preload.js 的差别：**不拦 curl**。
// bdp get 的下载走真 curl 打本机 HTTP 服务（那是本测试要验的下载链路），
// 只有引擎需要被替换。
//
// 可选环境变量：
//   BDP_FAKE_ENGINE_LOG —— 把每次引擎调用的 argv 追加到这个文件（测试据此断言
//     「手动 login 到底有没有同步引擎」「引擎收到的是目录还是文件路径」）。
//   BDP_FAKE_DLINK      —— locate 返回的 dlink。
//   BDP_FAKE_META       —— meta 返回的文本。
//   BDP_FAKE_UPLOAD     —— upload 返回的文本。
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
    if (sub === "locate") text = (process.env.BDP_FAKE_DLINK || "https://example.invalid/f") + "\n";
    else if (sub === "meta") text = process.env.BDP_FAKE_META || "文件大小          15, 0MB\n";
    else if (sub === "login") text = "登录成功\n";
    else if (sub === "pwd") text = "/\n";
    else if (sub === "u") text = process.env.BDP_FAKE_UPLOAD || "上传结束, 时间: 1, 总大小: 1B\n";
    child.stdout.emit("data", Buffer.from(text));
    child.emit("close", 0);
  });
  return child;
}

const fakeHttp = Object.assign({}, realHttp, {
  APP_ID: "250528",
  API_LIST_PAGE_SIZE: 500,
  // webJson 一律抛错 → 调用方回退到引擎文本解析（不触网）
  webJson: async () => { throw new Error("fake http: 离线"); },
  webJsonAsync: async () => { throw new Error("fake http: 离线"); },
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
