const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { EventEmitter } = require("events");
const { PassThrough } = require("stream");

// ── 临时目录纪律（2026-11-24 修，见 docs/tmp-leak-fix.md）──
// 本文件此前把 16 处下载夹具目录与 1 处配置目录建在 **系统 TEMP（C 盘）** 且
// **从不清理**（实测一次全量测试泄漏 16 个目录 / 125 MB，历史累计 887 个 / 7.383 GB）。
// 现在：一律落**本仓 .tmp/**（D 盘），登记在册，由 tmp-helper 的四道钩子必删
// （afterEach / after / process exit / SIGINT·SIGTERM·SIGHUP），
// 并在进程启动时清扫超过 6h 的旧残留（append-only 台账）。
// require 即生效：装四道钩子 + 进程启动清扫（见 tmp-helper.js）
const { makeTempDir } = require("./tmp-helper");

// ── 隔离配置：写入临时 BDP_CONFIG_DIR，避免触碰真实 ~/.bdp ──
// scope:"file" —— 这个配置目录整个测试文件共用，由 after 钩子删（不是 afterEach）。
const TMP_CFG = makeTempDir("bdp-pan-cfg-", { scope: "file" });
process.env.BDP_CONFIG_DIR = TMP_CFG;
fs.writeFileSync(path.join(TMP_CFG, "config.json"), JSON.stringify({ ua: "test-ua", pcsPath: "BaiduPCS-Go" }), "utf-8");

// ── Mock http 模块（替换 require.cache，同 group.test.js 风格）──
const httpPath = require.resolve("../lib/http");
let mockWebJsonImpl = null;
const mockHttp = {
  APP_ID: "250528",
  webJson: async (...a) => {
    if (!mockWebJsonImpl) throw new Error("webJson not mocked");
    return mockWebJsonImpl(...a);
  },
  getBdstoken: async () => "mock-bdstoken",
};
require.cache[httpPath] = { id: httpPath, filename: httpPath, loaded: true, exports: mockHttp };

// ── Mock child_process（pan.js 惰性 require，非 curl/PCS 调用委托真实实现）──
const cpPath = require.resolve("child_process");
const realCp = require("child_process");

// curl 模拟：解析 -r range / -o tmp / -w，由 curlResponder(start, end) 决定响应
let curlResponder = null; // (start, end) => { code, data, size? } 或 { exitCode }
let curlCalls = [];
function fakeSpawn(cmd, args, opts) {
  if (cmd === "BaiduPCS-Go") return fakeEngineSpawn(cmd, args);
  if (cmd !== "curl") return realCp.spawn(cmd, args, opts);
  curlCalls.push(args);
  const child = new EventEmitter();
  child.stderr = new PassThrough();
  child.stdout = new PassThrough();
  setImmediate(() => {
    try {
      const ri = args.indexOf("-r");
      const oi = args.indexOf("-o");
      const tmp = args[oi + 1];
      if (ri === -1) {
        // 无 -r（无大小回退分支）
        const resp = curlResponder ? curlResponder(0, -1) : { code: "206", data: Buffer.alloc(0) };
        if (resp.code) {
          fs.writeFileSync(tmp, resp.data || Buffer.alloc(0));
          child.stdout.write(`${resp.code} ${resp.size != null ? resp.size : (resp.data || []).length}\n`);
          child.emit("close", 0);
        } else {
          child.emit("close", resp.exitCode ?? 0);
        }
        child.stdout.end();
        return;
      }
      const [s, e] = args[ri + 1].split("-").map(Number);
      const resp = curlResponder ? curlResponder(s, e) : { code: "206", data: Buffer.alloc(e - s + 1, 7) };
      if (resp.code) {
        fs.writeFileSync(tmp, resp.data || Buffer.alloc(0));
        child.stdout.write(`${resp.code} ${resp.size != null ? resp.size : (resp.data || []).length}\n`);
        child.emit("close", 0);
      } else {
        child.emit("close", resp.exitCode ?? 0);
      }
      child.stdout.end();
    } catch {
      child.emit("close", 1);
    }
  });
  return child;
}

// BaiduPCS-Go 输出（locate/meta/d）模拟
// v1.11.0：引擎调用改成**异步** spawn（lib/pan.js 的 runPCSResultAsync）——
// mock 必须是「真进程」形态（EventEmitter + stdout/stderr 流 + close/error 事件）。
function fakeEngineSpawn(cmd, args) {
  const sub = args[0];
  let stdout = null;
  if (sub === "locate") {
    stdout = "  0  https://d.example.com/file/abc?size=1000&expires=8h&x=1\n  1  https://d.example.com/backup?size=1000\n";
  } else if (sub === "meta") {
    stdout =
      "  类型              文件\n  文件路径          /docs/报告.pdf\n  文件大小          1000, 0.98KB\n" +
      "  md5 (可能不正确)  abcdef0123456789abcdef0123456789\n";
  } else if (sub === "d") {
    stdout = "download via pcs engine\n";
  }
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => true;
  setImmediate(() => {
    if (stdout === null) {
      child.emit("error", new Error("unexpected BaiduPCS-Go args: " + args.join(" ")));
      return;
    }
    child.stdout.write(stdout);
    child.stdout.end();
    child.emit("close", 0);
  });
  return child;
}

const mockCp = {
  spawn: fakeSpawn,
  spawnSync: realCp.spawnSync,
};
require.cache[cpPath] = { id: cpPath, filename: cpPath, loaded: true, exports: mockCp };

const pan = require("../lib/pan");

// ── 工具 ──

function md5(buf) {
  return crypto.createHash("md5").update(buf).digest("hex");
}

// 16 个调用点的**唯一收口点**：目录落本仓 .tmp/（不落系统 TEMP），
// 登记在册 → 用例跑完由 afterEach 钩子必删（断言失败/异常抛出同样会删）。
function tmpDir() {
  return makeTempDir("bdp-pan-out-");
}

// 默认 web 元信息：/docs/报告.pdf → size 1000
function defaultWebMeta(size = 1000, md5Val = null) {
  return { errno: 0, list: [{ server_filename: "报告.pdf", size, md5: md5Val, isdir: 0, server_ctime: 100, local_ctime: 200 }] };
}

// 默认 curl 响应：206 + 返回请求范围的填充数据
function okResponder() {
  return (s, e) => ({ code: "206", data: Buffer.alloc(e - s + 1, 7) });
}

// ── Tests ──

test("download: curl 分块下载 + size/md5 校验通过", async () => {
  const content = Buffer.alloc(1000, 7);
  const remoteMd5 = md5(content);
  mockWebJsonImpl = async (url) => {
    assert.ok(url.includes("/api/list"));
    return defaultWebMeta(1000, remoteMd5);
  };
  curlResponder = (s, e) => ({ code: "206", data: content.slice(s, e + 1) });
  curlCalls = [];

  const outDir = tmpDir();
  const info = await pan.download("/docs/报告.pdf", outDir);

  assert.equal(info.size, 1000);
  assert.equal(info.verified, true);
  assert.equal(info.skipped, false);
  assert.equal(info.resumed, false);
  assert.equal(info.md5Match, true);
  assert.equal(info.md5, remoteMd5);
  assert.equal(info.remoteMd5, remoteMd5);
  assert.equal(info.dlinkExpiry, "8h");
  assert.equal(info.localPath, path.join(outDir, "报告.pdf"));
  assert.equal(fs.statSync(info.localPath).size, 1000);
  assert.equal(typeof info.avgSpeedBps, "number");
  // 分块请求使用有界 Range
  assert.equal(curlCalls[0][curlCalls[0].indexOf("-r") + 1], "0-999");
});

test("download: 分块全部失败（CDN 拒绝/过期）→ 报错且不产生目标文件", async () => {
  mockWebJsonImpl = async () => defaultWebMeta(1000, null);
  // 始终返回 403 错误页（118 字节，模拟 bjdd-ct11 反盗链）
  curlResponder = () => ({ code: "403", data: Buffer.from('{"error_code":31326,"error_msg":"user is not authorized, hitcode:104"}') });
  curlCalls = [];

  const outDir = tmpDir();
  const target = path.join(outDir, "报告.pdf");
  await assert.rejects(
    pan.download("/docs/报告.pdf", outDir),
    /下载中断于 0\/1000 字节: dlink 过期或网络中断或 CDN 拒绝/
  );
  assert.equal(fs.existsSync(target), false, "没下完就不该出现目标文件");
  assert.ok(curlCalls.length >= 4, "应重试多次（每块换新 dlink）: " + curlCalls.length);
});

test("download: 分块返回长度不符 → 视为失败并重试换 dlink", async () => {
  mockWebJsonImpl = async () => defaultWebMeta(1000, null);
  let call = 0;
  curlResponder = (s, e) => {
    call++;
    if (call === 1) return { code: "206", data: Buffer.alloc(500, 1) }; // 长度不符
    return { code: "206", data: Buffer.alloc(e - s + 1, 7) };
  };
  curlCalls = [];

  const outDir = tmpDir();
  const info = await pan.download("/docs/报告.pdf", outDir);
  assert.equal(info.size, 1000);
  assert.ok(curlCalls.length >= 2, "首次长度不符后应重试");
});

// 分片文件（未完成的下载）在目标同目录，名字以 .bdp-part- 开头
function partFiles(dir) {
  return fs.readdirSync(dir).filter((n) => n.startsWith(".bdp-part-"));
}

/** 让下载在第一块（4MB）之后中断，留下 bdp 自己的分片。 */
async function interruptedDownload(outDir, content) {
  mockWebJsonImpl = async () => defaultWebMeta(content.length, md5(content));
  curlResponder = (s, e) => s === 0 ? { code: "206", data: content.slice(s, e + 1) } : { code: "403", data: Buffer.from("err") };
  await assert.rejects(pan.download("/docs/报告.pdf", outDir), /下载中断于 4194304/);
  curlResponder = (s, e) => ({ code: "206", data: content.slice(s, e + 1) });
  curlCalls = [];
}
const FIVE_MB = Buffer.alloc(5 * 1024 * 1024, "0123456789abcdef-");

test("download: 中断后重跑同一命令 → 从自己的分片自动续传", async () => {
  const outDir = tmpDir();
  await interruptedDownload(outDir, FIVE_MB);
  assert.equal(fs.existsSync(path.join(outDir, "报告.pdf")), false);
  assert.equal(partFiles(outDir).length, 1, "应保留一个分片");

  const plan = await pan.download("/docs/报告.pdf", outDir, { dryRun: true });
  assert.equal(plan.action, "resume");
  assert.equal(plan.partialSize, 4194304);

  const info = await pan.download("/docs/报告.pdf", outDir);
  assert.equal(info.resumed, true);
  assert.equal(info.md5Match, true);
  assert.equal(curlCalls[0][curlCalls[0].indexOf("-r") + 1], "4194304-5242879");
  assert.ok(fs.readFileSync(info.localPath).equals(FIVE_MB));
  assert.deepEqual(partFiles(outDir), [], "完成后不留分片");
});

test("download: 远端内容变了（大小相同、md5 不同）→ 不续旧分片，从头下载", async () => {
  const outDir = tmpDir();
  await interruptedDownload(outDir, FIVE_MB);
  const changed = Buffer.alloc(FIVE_MB.length, 1);
  mockWebJsonImpl = async () => defaultWebMeta(changed.length, md5(changed));
  curlResponder = (s, e) => ({ code: "206", data: changed.slice(s, e + 1) });
  const info = await pan.download("/docs/报告.pdf", outDir);
  assert.equal(info.resumed, false);
  assert.ok(fs.readFileSync(info.localPath).equals(changed));
});

test("download: 已有更小的同名文件 → 拒绝且内容不变（此前会把远端内容接在后面）", async () => {
  mockWebJsonImpl = async () => defaultWebMeta(1000, null);
  curlResponder = okResponder();
  curlCalls = [];
  const outDir = tmpDir();
  const target = path.join(outDir, "报告.pdf");
  fs.writeFileSync(target, "user data\n");
  await assert.rejects(pan.download("/docs/报告.pdf", outDir), /目标文件已存在/);
  assert.equal(fs.readFileSync(target, "utf-8"), "user data\n");
  assert.equal(curlCalls.length, 0);
  assert.equal((await pan.download("/docs/报告.pdf", outDir, { dryRun: true })).action, "conflict");
});

test("download: --resume 遇到内容不同的已有文件 → 拒绝且内容不变", async () => {
  mockWebJsonImpl = async () => defaultWebMeta(1000, null);
  curlResponder = okResponder();
  const outDir = tmpDir();
  const target = path.join(outDir, "报告.pdf");
  fs.writeFileSync(target, "user data\n");
  await assert.rejects(pan.download("/docs/报告.pdf", outDir, { resume: true }), /内容与远端不一致/);
  assert.equal(fs.readFileSync(target, "utf-8"), "user data\n");
  assert.deepEqual(partFiles(outDir), []);
});

test("download: --resume 遇到真正的半截文件 → 核对前缀后续传，最终完整", async () => {
  const content = Buffer.alloc(1000, 9);
  mockWebJsonImpl = async () => defaultWebMeta(1000, md5(content));
  curlCalls = [];
  curlResponder = (s, e) => ({ code: "206", data: content.slice(s, e + 1) });
  const outDir = tmpDir();
  fs.writeFileSync(path.join(outDir, "报告.pdf"), content.slice(0, 400));

  const info = await pan.download("/docs/报告.pdf", outDir, { resume: true });
  assert.equal(info.resumed, true);
  assert.equal(info.size, 1000);
  assert.equal(info.md5Match, true);
  const ranges = curlCalls.map((a) => a[a.indexOf("-r") + 1]);
  assert.deepEqual(ranges, ["0-399", "400-999"], "先核对已有内容，再续传");
});

test("download: 目标在下载期间被创建 → 不覆盖它", async () => {
  mockWebJsonImpl = async () => defaultWebMeta(1000, null);
  const outDir = tmpDir();
  const target = path.join(outDir, "报告.pdf");
  curlResponder = (s, e) => {
    fs.writeFileSync(target, "created meanwhile");
    return { code: "206", data: Buffer.alloc(e - s + 1, 7) };
  };
  await assert.rejects(pan.download("/docs/报告.pdf", outDir), /目标文件已存在/);
  assert.equal(fs.readFileSync(target, "utf-8"), "created meanwhile");
});

test("download: 下载到主目录时，启动文件与会铺进配置目录的远端目录被拒绝", async () => {
  const home = tmpDir();
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = process.env.USERPROFILE = home;
  curlResponder = okResponder();
  curlCalls = [];
  try {
    mockWebJsonImpl = async () => ({ errno: 0, list: [{ server_filename: ".bashrc", size: 1000, isdir: 0 }] });
    await assert.rejects(pan.download("/x/.bashrc", home), { reason: "sensitive-local-write" });
    for (const name of [".config", ".ssh", "*"]) {
      mockWebJsonImpl = async () => ({ errno: 0, list: [{ server_filename: name, size: 0, isdir: 1 }] });
      await assert.rejects(pan.download("/x/" + name, home), { reason: "sensitive-local-write" }, name);
    }
    mockWebJsonImpl = async () => ({ errno: 0, list: [{ server_filename: "照片", size: 0, isdir: 1 }] });
    assert.equal((await pan.download("/x/照片", home)).engine, "pcs", "普通目录仍可下载到主目录");
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
  assert.equal(curlCalls.length, 0);
  assert.deepEqual(fs.readdirSync(home), []);
});

test("download: --force 失败时旧文件保留", async () => {
  mockWebJsonImpl = async () => defaultWebMeta(1000, null);
  curlResponder = () => ({ code: "403", data: Buffer.from("err") });
  const outDir = tmpDir();
  const target = path.join(outDir, "报告.pdf");
  fs.writeFileSync(target, "old");
  await assert.rejects(pan.download("/docs/报告.pdf", outDir, { force: true }), /下载中断/);
  assert.equal(fs.readFileSync(target, "utf-8"), "old");
});

test("download: 目标是符号链接 → 默认拒绝，--force 换掉链接而不写进它指向的文件", { skip: process.platform === "win32" }, async () => {
  mockWebJsonImpl = async () => defaultWebMeta(1000, null);
  curlResponder = okResponder();
  const outDir = tmpDir();
  const victim = path.join(outDir, "victim.txt");
  const target = path.join(outDir, "报告.pdf");
  fs.writeFileSync(victim, "keep");
  fs.symlinkSync(victim, target);
  await assert.rejects(pan.download("/docs/报告.pdf", outDir), /目标文件已存在/);
  await assert.rejects(pan.download("/docs/报告.pdf", outDir, { resume: true }), /目标文件已存在/);
  await pan.download("/docs/报告.pdf", outDir, { force: true });
  assert.equal(fs.readFileSync(victim, "utf-8"), "keep");
  assert.equal(fs.lstatSync(target).isSymbolicLink(), false);
});

test("download: 已存在同大小文件 → 跳过且 md5 复核通过，不调 curl", async () => {
  const content = Buffer.alloc(1000, 3);
  const remoteMd5 = md5(content);
  mockWebJsonImpl = async () => defaultWebMeta(1000, remoteMd5);
  curlCalls = [];

  const outDir = tmpDir();
  const target = path.join(outDir, "报告.pdf");
  fs.writeFileSync(target, content);

  const info = await pan.download("/docs/报告.pdf", outDir);
  assert.equal(info.skipped, true);
  assert.equal(info.verified, true);
  assert.equal(info.md5Match, true);
  assert.equal(curlCalls.length, 0, "跳过时不应发起 curl 下载");
});

test("download: 已存在同大小但内容与远端 md5 不符 → 标注不一致但不阻断", async () => {
  const goodContent = Buffer.alloc(1000, 3);
  const remoteMd5 = md5(goodContent); // 远端是标准 hex 但内容不同 → 软校验 false
  mockWebJsonImpl = async () => defaultWebMeta(1000, remoteMd5);
  curlCalls = [];

  const outDir = tmpDir();
  fs.writeFileSync(path.join(outDir, "报告.pdf"), Buffer.alloc(1000, 8)); // 错误内容
  const info = await pan.download("/docs/报告.pdf", outDir);
  assert.equal(info.skipped, true);
  assert.equal(info.md5Match, false, "标准 hex 远端 md5 与本地不一致应标注");
  assert.equal(info.md5Obfuscated, false);
  assert.equal(curlCalls.length, 0);
});

test("download: 远端 md5 为百度混淆值（非标准 hex）→ 标注但不阻断", async () => {
  const content = Buffer.alloc(1000, 7);
  mockWebJsonImpl = async () => defaultWebMeta(1000, "ce06e0a94o8b330d0d3b3c2e73cb6d92"); // 含 o
  curlResponder = (s, e) => ({ code: "206", data: content.slice(s, e + 1) });
  curlCalls = [];

  const outDir = tmpDir();
  const info = await pan.download("/docs/报告.pdf", outDir);
  assert.equal(info.size, 1000);
  assert.equal(info.verified, true);
  assert.equal(info.md5Obfuscated, true);
  assert.equal(info.md5Match, null);
  assert.equal(info.md5, md5(content));
});

test("download: web 元信息失败 → 回退 locate/meta 文本解析", async () => {
  mockWebJsonImpl = async () => { throw new Error("network down"); };
  curlResponder = okResponder();
  curlCalls = [];

  const outDir = tmpDir();
  const info = await pan.download("/docs/报告.pdf", outDir);
  assert.equal(info.size, 1000); // 文本解析 "文件大小 1000, 0.98KB" 取首个数字
  assert.equal(info.verified, true);
  assert.equal(info.dlinkExpiry, "8h");
});

test("download: 目录走 BaiduPCS-Go 引擎回退", async () => {
  mockWebJsonImpl = async () => ({ errno: 0, list: [{ server_filename: "文档目录", size: 0, isdir: 1 }] });
  curlCalls = [];

  const outDir = tmpDir();
  const info = await pan.download("/docs/文档目录", outDir);
  assert.equal(info.engine, "pcs");
  assert.match(info.raw, /download via pcs engine/);
  assert.equal(curlCalls.length, 0);
});

test("download: --force 对已存在文件重新下载（先清旧文件）", async () => {
  const content = Buffer.alloc(1000, 2);
  mockWebJsonImpl = async () => defaultWebMeta(1000, md5(content));
  curlCalls = [];
  curlResponder = (s, e) => ({ code: "206", data: content.slice(s, e + 1) });

  const outDir = tmpDir();
  const target = path.join(outDir, "报告.pdf");
  fs.writeFileSync(target, Buffer.alloc(500, 9)); // 旧的部分文件

  const info = await pan.download("/docs/报告.pdf", outDir, { force: true });
  assert.equal(info.skipped, false);
  assert.equal(info.size, 1000, "force 后应完整重下而非追加");
  assert.equal(curlCalls.length, 1);
  assert.equal(curlCalls[0][curlCalls[0].indexOf("-r") + 1], "0-999");
});

test("download: --progress 时 stderr 输出进度", async () => {
  const content = Buffer.alloc(1000, 7);
  mockWebJsonImpl = async () => defaultWebMeta(1000, md5(content));
  curlResponder = (s, e) => ({ code: "206", data: content.slice(s, e + 1) });
  curlCalls = [];

  const origErr = process.stderr.write;
  let stderr = "";
  process.stderr.write = (c) => { stderr += c; return true; };
  const outDir = tmpDir();
  const info = await pan.download("/docs/报告.pdf", outDir, { progress: true });
  process.stderr.write = origErr;

  assert.equal(info.size, 1000);
  assert.match(stderr, /\[get\]/);
});

test("download: 大文件并发分块 → 按序落盘、最终完整", async () => {
  const SIZE = 40 * 1024 * 1024; // 10 块 × 4MB，超过并发阈值
  const content = Buffer.alloc(SIZE, 7);
  const remoteMd5 = md5(content);
  mockWebJsonImpl = async () => defaultWebMeta(SIZE, remoteMd5);
  curlCalls = [];
  curlResponder = (s, e) => ({ code: "206", data: content.slice(s, e + 1) });

  const outDir = tmpDir();
  const info = await pan.download("/docs/报告.pdf", outDir, { concurrency: 3 });

  assert.equal(info.size, SIZE);
  assert.equal(info.verified, true);
  assert.equal(info.md5Match, true);
  assert.ok(curlCalls.length >= 10, "应请求全部 10 块: " + curlCalls.length);
  // 并发: 前几块的 range 应重叠在途（0-4194303 与 4194304-8388607 都已发起）
  const ranges = curlCalls.map((a) => a[a.indexOf("-r") + 1]);
  assert.ok(ranges.includes("4194304-8388607"), "并发窗口应预取后续块: " + ranges.join(","));
  // 按序落盘: 最终内容与源一致
  assert.equal(fs.readFileSync(info.localPath).equals(content), true);
});

test("download: 并发块失败 → 降级串行补齐，最终完整", async () => {
  const SIZE = 40 * 1024 * 1024;
  const content = Buffer.alloc(SIZE, 5);
  const remoteMd5 = md5(content);
  mockWebJsonImpl = async () => defaultWebMeta(SIZE, remoteMd5);
  curlCalls = [];
  let failCount = 0;
  // 第 2 块 (4194304) 前 5 次请求失败（覆盖并发阶段重试），之后成功 → 验证降级后能补齐
  curlResponder = (s, e) => {
    if (s === 4194304) {
      failCount++;
      if (failCount <= 5) return { code: "403", data: Buffer.from("err") };
    }
    return { code: "206", data: content.slice(s, e + 1) };
  };

  const outDir = tmpDir();
  const info = await pan.download("/docs/报告.pdf", outDir, { concurrency: 3 });
  assert.equal(info.size, SIZE);
  assert.equal(info.md5Match, true);
  assert.ok(failCount > 3, "第 2 块应经历多次失败: " + failCount);
});

test("download: --concurrency 1 强制串行（大文件也不并发）", async () => {
  const SIZE = 40 * 1024 * 1024;
  const content = Buffer.alloc(SIZE, 3);
  mockWebJsonImpl = async () => defaultWebMeta(SIZE, md5(content));
  curlCalls = [];
  curlResponder = (s, e) => ({ code: "206", data: content.slice(s, e + 1) });

  const outDir = tmpDir();
  const info = await pan.download("/docs/报告.pdf", outDir, { concurrency: 1 });
  assert.equal(info.size, SIZE);
  // 串行: 请求顺序严格递增（每块完成才发下一块）
  const ranges = curlCalls.map((a) => parseInt(a[a.indexOf("-r") + 1], 10));
  for (let i = 1; i < ranges.length; i++) assert.ok(ranges[i] > ranges[i - 1], "串行 range 应递增");
});

test("du: 递归统计目录大小、文件数与子目录分布", async () => {
  const fixture = {
    "/": { list: [
      { server_filename: "a.txt", size: 100, isdir: 0 },
      { server_filename: "big", size: 0, isdir: 1 },
    ] },
    "/big": { list: [
      { server_filename: "x.bin", size: 500, isdir: 0 },
      { server_filename: "sub", size: 0, isdir: 1 },
    ] },
    "/big/sub": { list: [
      { server_filename: "deep.bin", size: 300, isdir: 0 },
      { server_filename: "empty", size: 0, isdir: 1 },
    ] },
    "/big/sub/empty": { list: [] },
  };
  mockWebJsonImpl = async (url) => {
    const m = url.match(/dir=([^&]+)/);
    const dir = decodeURIComponent(m[1]);
    return { errno: 0, list: fixture[dir] ? fixture[dir].list : [] };
  };

  const r = await pan.du("/", { depth: 3 });
  assert.equal(r.size, 900, "100 + 500 + 300");
  assert.equal(r.files, 3);
  assert.equal(r.dirs, 3);
  assert.equal(r.failed, 0, "空目录不应记为失败");
  const big = r.children.find((c) => c.name === "big");
  assert.ok(big, "children 应包含 big 目录");
  assert.equal(big.size, 800, "big 应聚合子目录大小");
  // 排序: 大的在前
  assert.ok(r.children[0].size >= r.children[r.children.length - 1].size);
});

test("du: 深度封顶 → 子目录标记 capped 且不递归", async () => {
  mockWebJsonImpl = async (url) => {
    const m = url.match(/dir=([^&]+)/);
    const dir = decodeURIComponent(m[1]);
    if (dir === "/") return { errno: 0, list: [{ server_filename: "a", size: 0, isdir: 1 }] };
    if (dir === "/a") return { errno: 0, list: [{ server_filename: "b", size: 0, isdir: 1 }] };
    if (dir === "/a/b") return { errno: 0, list: [{ server_filename: "hidden.bin", size: 999, isdir: 0 }] };
    return { errno: 0, list: [] };
  };
  // depth=1: 只扫 / 与 /a；/a/b (depth 2) 封顶
  const r = await pan.du("/", { depth: 1 });
  const a = r.children.find((c) => c.name === "a");
  assert.ok(a, "children 应包含 a");
  assert.equal(a.size, 0, "a 的直接文件为 0");
  assert.equal(r.size, 0, "封顶后 /a/b 的 999 字节不应计入");
  // depth=2: /a/b 可扫
  const r2 = await pan.du("/", { depth: 2 });
  assert.equal(r2.size, 999);
});

test("getFileMeta: 解析 BaiduPCS-Go v4.0.2 真实输出格式", async () => {
  const meta = await pan.getFileMeta("/docs/报告.pdf");
  assert.equal(meta.size, 1000); // "文件大小 1000, 0.98KB" 取精确字节
  assert.equal(meta.md5, "abcdef0123456789abcdef0123456789");
  assert.equal(meta.isDir, false);
});
