// 测试专用 preload：在 fake-truth-preload（离线 web / 可编排 listing / 引擎基础应答）之上，
// 增加「按 argv 前缀编排引擎应答」与「写库失败注入」两种能力。
//
// 纪律：**绝不碰真实网盘、真实网络、真实账号**。
//   · lib/http 的 webJson 一律离线或按 BDP_FAKE_WEB_LIST 编排（继承自 fake-truth-preload）；
//   · 只有本机 127.0.0.1 的 Range 服务会被真正访问（cat / head / tail / preview 的读取链路）。
//
// 环境变量：
//   BDP_FAKE_ENGINE_SCRIPT_FILE  JSON 文件：[ { argv: ["rm","/b"], stdout: "...", stderr: "...", status: 0 }, ... ]
//                                匹配规则：按顺序取第一条「argv 是实际 argv 的**前缀**」的规则；
//                                都没命中 ⇒ 走 fake-truth-preload 的默认应答（ls / d / u / meta / locate）。
//   BDP_FAKE_ENGINE_LOG          引擎调用日志（每行一条 argv，空格分隔；没调用 ⇒ 文件不存在）
//   BDP_FAKE_FAIL_UPSERT=1       让 lib/index-store 的 upsertFile 抛错（模拟 SQLITE_BUSY / 磁盘满）
"use strict";

require("./fake-truth-preload.js");

const Module = require("module");
const fs = require("fs");
const { EventEmitter } = require("events");

const prevRequire = Module.prototype.require;

function scriptRules() {
  const file = process.env.BDP_FAKE_ENGINE_SCRIPT_FILE;
  if (!file) return [];
  try {
    const rules = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(rules) ? rules : [];
  } catch {
    return [];
  }
}

function logEngine(args) {
  if (!process.env.BDP_FAKE_ENGINE_LOG) return;
  try {
    fs.appendFileSync(process.env.BDP_FAKE_ENGINE_LOG, (args || []).join(" ") + "\n");
  } catch {}
}

/** 第一条「argv 是实际 argv 前缀」的规则；没有 ⇒ null（交给 fake-truth-preload 的默认应答）。 */
function matchRule(args) {
  return (
    scriptRules().find(
      (r) => r && Array.isArray(r.argv) && r.argv.every((a, i) => String(args[i]) === String(a))
    ) || null
  );
}

/** 按 argv 前缀匹配的引擎应答（与 fake-engine-preload 同一套 stdout/close 事件口径）。 */
function scriptedSpawn(args) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = function () {};
  const rule = matchRule(args) || {};
  logEngine(args);
  process.nextTick(() => {
    if (rule.stdout) child.stdout.emit("data", Buffer.from(rule.stdout));
    if (rule.stderr) child.stderr.emit("data", Buffer.from(rule.stderr));
    child.emit("close", rule.status === undefined ? 0 : rule.status);
  });
  return child;
}

Module.prototype.require = function (id) {
  const mod = prevRequire.apply(this, arguments);
  if (id === "child_process") {
    const baseSpawn = mod.spawn;
    return Object.assign({}, mod, {
      spawn: function (cmd, args, opts) {
        if (String(cmd).indexOf("BaiduPCS-Go") >= 0 && matchRule(args)) return scriptedSpawn(args);
        return baseSpawn(cmd, args, opts);
      },
    });
  }
  // 写库失败注入：只包 upsertFile，openIndex / needsReindex / writeMeta / status 仍走真实实现。
  if (process.env.BDP_FAKE_FAIL_UPSERT === "1" && /(?:^|[./])index-store$/.test(id)) {
    return Object.assign({}, mod, {
      upsertFile: function () {
        const e = new Error("database is locked（fake SQLITE_BUSY）");
        e.code = "SQLITE_BUSY";
        throw e;
      },
    });
  }
  return mod;
};
