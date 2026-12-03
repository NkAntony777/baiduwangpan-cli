// 第一批审核缺陷（A/B/C/D/E 组）的回归测试 —— 本文件覆盖主控自己改的那部分：
//   A1 手动 login 同步引擎 / A2 profile 独立引擎配置目录 / A3 profile 名与语义
//   B4 profile list 掩码 / B5 --json-file 真写 / B6 参数类错误信封 / B8 保留名 / B9 成功标识
//   C1 C2 上传三种失败 + 目标目录语义 / C3 流式 md5 / C4 verified 真实判定 / C5 dlink 回写
//   C9 gdownload 的 --filename / --force
//   D1 ACL 缓存失效 / D2 加固失败可见 / D3 掩码不可还原 / D4 索引路径脱敏
//   E1 错误码表（offline 状态码 / 31045 语义）/ E2 CLI 级 get·gdownload 与退出码
//
// 纪律：全程**不登录账号、不碰真实网盘**。
//   · 库层用假引擎 + 假 http（require.cache 替换），
//   · CLI 层用 preload 夹具把引擎与 lib/http 换成假实现，
//   · 临时目录一律落仓内 .tmp/（makeTempDir + 已登记前缀）。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { EventEmitter } = require("events");
const { PassThrough } = require("stream");
const { spawnSync } = require("child_process");
const { makeTempDir } = require("./tmp-helper");

const BDP_JS = path.join(__dirname, "..", "bin", "bdp.js");
const PRELOAD = path.join(__dirname, "fixtures", "fake-bdp-preload.js");
const GROUP_PRELOAD = path.join(__dirname, "fixtures", "fake-group-preload.js");

// ── 隔离配置目录（本文件共用；BDP_CONFIG_DIR 必须在 require config 之前定下）──
const TMP_CFG = makeTempDir("bdp-audit-cfg-", { scope: "file" });
process.env.BDP_CONFIG_DIR = TMP_CFG;
fs.writeFileSync(
  path.join(TMP_CFG, "config.json"),
  JSON.stringify({ ua: "test-ua", pcsPath: "BaiduPCS-Go" }),
  "utf-8"
);

// ── 假 http（绝不触网）：webJson 一律抛错 → 调用方回退引擎文本解析 ──
const httpPath = require.resolve("../lib/http");
const realHttp = require("../lib/http");
const mockHttp = Object.create(realHttp);
mockHttp.getBdstoken = async () => "mock-bdstoken";
mockHttp.webJson = async () => {
  throw new Error("fake http: 离线");
};
require.cache[httpPath].exports = mockHttp;

// ── 假引擎 + 假 curl ──
const cpPath = require.resolve("child_process");
const realCp = require("child_process");
let engineCalls = [];
let curlCalls = [];
let engineHandler = null;
let curlHandler = null;

function fakeEngineSpawn(cmd, args, opts) {
  const sub = args && args[0];
  engineCalls.push({ sub: sub, args: args, env: (opts && opts.env) || null });
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => true;
  setImmediate(() => {
    const r = engineHandler ? engineHandler(sub, args) : { stdout: "", status: 0 };
    if (r.stdout) child.stdout.write(r.stdout);
    if (r.stderr) child.stderr.write(r.stderr);
    child.stdout.end();
    child.stderr.end();
    child.emit("close", r.status === undefined ? 0 : r.status);
  });
  return child;
}

function fakeCurlSpawn(cmd, args) {
  curlCalls.push(args);
  const child = new EventEmitter();
  child.stderr = new PassThrough();
  child.stdout = new PassThrough();
  setImmediate(() => {
    try {
      const ri = args.indexOf("-r");
      const oi = args.indexOf("-o");
      const tmp = args[oi + 1];
      const resp = curlHandler ? curlHandler(args) : { code: "206", data: Buffer.alloc(0) };
      if (resp.code) {
        fs.writeFileSync(tmp, resp.data || Buffer.alloc(0));
        child.stdout.write(`${resp.code} ${resp.size != null ? resp.size : (resp.data || []).length}\n`);
        child.emit("close", 0);
      } else {
        child.emit("close", resp.exitCode === undefined ? 1 : resp.exitCode);
      }
      child.stdout.end();
    } catch {
      child.emit("close", 1);
    }
  });
  return child;
}

function fakeSpawn(cmd, args, opts) {
  if (String(cmd).indexOf("BaiduPCS-Go") >= 0) return fakeEngineSpawn(cmd, args, opts);
  if (cmd === "curl") return fakeCurlSpawn(cmd, args, opts);
  return realCp.spawn(cmd, args, opts);
}

// 内置模块不在 require.cache 里 —— 直接塞一份进去（pan.js 是**惰性** require
// child_process 的，所以这里替换得在第一次调用引擎之前完成）。
require.cache[cpPath] = {
  id: cpPath,
  filename: cpPath,
  loaded: true,
  exports: Object.assign({}, realCp, { spawn: fakeSpawn }),
};

const pan = require("../lib/pan");
const config = require("../lib/config");
const filePerm = require("../lib/file-perm");

function resetMocks() {
  engineCalls = [];
  curlCalls = [];
  engineHandler = null;
  curlHandler = null;
}

// CLI 级跑一条 bdp 命令（带假引擎 preload）
function runCli(args, opts = {}) {
  const env = Object.assign({}, process.env, {
    BDP_CONFIG_DIR: opts.cfgDir || TMP_CFG,
    BDP_HOME: opts.home || TMP_CFG,
  });
  if (opts.preload) env.NODE_OPTIONS = "--require " + opts.preload;
  Object.assign(env, opts.env || {});
  return spawnSync(process.execPath, [BDP_JS].concat(args), {
    encoding: "utf-8",
    timeout: 60000,
    env: env,
  });
}

// ── A2：引擎配置目录按 profile 隔离 ─────────────────────────────────
test("A2: 激活 profile 时引擎子进程拿到**专属**的 BAIDUPCS_GO_CONFIG_DIR", async () => {
  resetMocks();
  engineHandler = () => ({ stdout: "/\n", status: 0 });
  config.ensureProfile("alpha");
  await pan.runPCSResultAsync(["pwd"]);
  let call = engineCalls[engineCalls.length - 1];
  assert.ok(call.env, "spawn 必须带 env（否则拿不到 per-profile 的配置目录）");
  assert.equal(
    call.env.BAIDUPCS_GO_CONFIG_DIR,
    path.join(TMP_CFG, "engine", "alpha"),
    "引擎必须被指向该 profile 专属的配置目录"
  );
  // 无激活 profile → **不注入**，沿用引擎默认目录（单账号用户升级不失效）
  config.unsetProfile();
  engineCalls = [];
  await pan.runPCSResultAsync(["pwd"]);
  call = engineCalls[engineCalls.length - 1];
  assert.equal(call.env.BAIDUPCS_GO_CONFIG_DIR, undefined, "无 profile 时不得注入");
});

test("A2: 非法 profile 名不得拼出逃逸出 <config>/engine 的目录", () => {
  assert.equal(config.engineConfigDir("__proto__"), "");
  assert.equal(config.engineConfigDir("../evil"), "");
  assert.equal(config.engineConfigDir("ok-name"), path.join(TMP_CFG, "engine", "ok-name"));
});

// ── C1 / C2：上传的三种失败 + 目标目录语义 ──────────────────────────
test("C1/C2: 同名跳过（引擎默认 u_policy=skip，退出码 0）必须判失败", async () => {
  resetMocks();
  engineHandler = (sub) =>
    sub === "u" ? { stdout: "目标文件， a.pdf，已存在， 跳过\n", status: 0 } : { stdout: "", status: 0 };
  await assert.rejects(
    () => pan.upload("C:\\x\\a.pdf", "/文档/a.pdf"),
    (e) => {
      assert.equal(e.reason, "skipped-existing", "必须能区分「被跳过」与「真失败」");
      assert.equal(e.skipped, true);
      assert.ok(/bdp rm/.test(e.action || ""), "要给出可执行的下一步: " + e.action);
      return true;
    }
  );
});

test("C1/C2: 本地文件不存在（错误在 stderr + 退出码 1）必须判失败", async () => {
  resetMocks();
  engineHandler = (sub) =>
    sub === "u"
      ? { stdout: "", stderr: "遍历本地路径 x 错误: open x: no such file\n", status: 1 }
      : { stdout: "", status: 0 };
  await assert.rejects(
    () => pan.upload("C:\\x\\missing.pdf", "/文档/missing.pdf"),
    (e) => {
      assert.equal(e.reason, "engine-error");
      assert.ok(/遍历本地路径|no such file/.test(e.message), "错误信息要带引擎的真实原因: " + e.message);
      return true;
    }
  );
});

test("C1/C2: 上传失败统计（上传失败文件数: N）必须判失败", async () => {
  resetMocks();
  engineHandler = (sub) =>
    sub === "u"
      ? { stdout: "以下文件上传失败: \n", stderr: "上传失败文件数: 1\n", status: 0 }
      : { stdout: "", status: 0 };
  await assert.rejects(
    () => pan.upload("C:\\x\\a.pdf", "/文档/a.pdf"),
    (e) => {
      assert.equal(e.reason, "upload-failed");
      assert.equal(e.failedCount, 1);
      return true;
    }
  );
});

test("C2: 引擎 upload 的末参是**目标目录**，不是远端文件路径（随后 mv 改名）", async () => {
  resetMocks();
  engineHandler = (sub) =>
    sub === "u" ? { stdout: "上传结束, 时间: 1, 总大小: 1B\n", status: 0 } : { stdout: "ok\n", status: 0 };
  const r = await pan.upload("C:\\x\\a.pdf", "/文档/报告.pdf");
  const up = engineCalls.find((c) => c.sub === "u");
  assert.ok(up, "必须调用引擎 upload");
  assert.equal(up.args[1], "C:\\x\\a.pdf", "第 1 参是本地路径");
  assert.equal(up.args[2], "/文档", "第 2 参必须是**目标目录**（上游 RunUpload 的 savePath）");
  const mv = engineCalls.find((c) => c.sub === "mv");
  assert.ok(mv, "文件名不同时必须 mv 一次（引擎 upload 不支持改名）");
  assert.equal(mv.args[1], "/文档/a.pdf", "mv 的源是引擎实际落点");
  assert.equal(mv.args[2], "/文档/报告.pdf", "mv 的目标是用户要求的远端路径");
  assert.equal(r.remote, "/文档/报告.pdf", "返回的必须是**真实**远端路径");
  assert.equal(r.renamed, true);
});

// ── C3：流式 md5 ───────────────────────────────────────────────────
test("C3: ≥2GiB 的文件算 md5 不得抛 ERR_FS_FILE_TOO_LARGE（整文件读入的回归）", { timeout: 300000 }, async () => {
  const dir = makeTempDir("bdp-audit-cfg-");
  const big = path.join(dir, "big.bin");
  const fd = fs.openSync(big, "w");
  try {
    // 2GiB 整 —— Node 的 readFileSync 上限是 2GiB-1（整文件读入会直接抛错）
    fs.ftruncateSync(fd, 2 * 1024 * 1024 * 1024);
  } finally {
    fs.closeSync(fd);
  }
  const md5 = await pan.md5File(big);
  assert.match(md5, /^[0-9a-f]{32}$/, "流式 md5 必须算出正常结果");
  fs.rmSync(big, { force: true });
});

test("C3: md5File 必须是流式实现（源码里不得整文件 readFileSync）", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "lib", "pan.js"), "utf-8");
  const fn = src.match(/function md5File[\s\S]{0,600}/);
  assert.ok(fn, "应能找到 md5File");
  assert.ok(!/readFileSync/.test(fn[0]), "md5File 不得整文件读入内存");
  assert.ok(/createReadStream/.test(fn[0]), "md5File 必须走 createReadStream");
});

// ── C4 / C5 / B8：下载链路 ─────────────────────────────────────────
function setupDownloadEngine(size, dlinks) {
  engineHandler = (sub) => {
    if (sub === "meta") {
      return { stdout: `文件大小          ${size}, ${(size / 1048576).toFixed(2)}MB\n`, status: 0 };
    }
    if (sub === "locate") {
      const n = engineCalls.filter((c) => c.sub === "locate").length;
      return { stdout: dlinks[Math.min(n - 1, dlinks.length - 1)] + "\n", status: 0 };
    }
    return { stdout: "", status: 0 };
  };
}

function rangeResponder(args) {
  const ri = args.indexOf("-r");
  const [s, e] = args[ri + 1].split("-").map(Number);
  const data = Buffer.alloc(e - s + 1, 7);
  return { code: "206", data: data, size: data.length };
}

test("C4: verified 必须反映真实校验（--no-verify-size 时不得声称已验证）", async () => {
  resetMocks();
  setupDownloadEngine(1000, ["https://d.example.com/f"]);
  curlHandler = rangeResponder;
  const outDir = makeTempDir("bdp-audit-cfg-");
  const ok = await pan.download("/docs/a.txt", outDir);
  assert.equal(ok.verified, true, "做了 size 校验就该说已验证");
  assert.equal(ok.verifiedBy, "size");
  const noVerify = await pan.download("/docs/b.txt", outDir, { verifySize: false });
  assert.equal(noVerify.verified, false, "--no-verify-size 时不得声称已验证");
  assert.equal(noVerify.verifiedBy, null);
});

test("C5: dlink 过期后新链必须回写（后续分块不得各自再失败/再 locate）", async () => {
  resetMocks();
  const SIZE = 12 * 1024 * 1024;
  const EXPIRED = "https://d.example.com/expired";
  const FRESH = "https://d.example.com/fresh";
  setupDownloadEngine(SIZE, [EXPIRED, FRESH]);
  curlHandler = (args) => {
    const url = args[args.length - 1];
    if (url === EXPIRED) return { exitCode: 1 };
    return rangeResponder(args);
  };
  const outDir = makeTempDir("bdp-audit-cfg-");
  const r = await pan.download("/docs/big.bin", outDir);
  const locates = engineCalls.filter((c) => c.sub === "locate").length;
  const failures = curlCalls.filter((a) => a[a.length - 1] === EXPIRED).length;
  assert.equal(failures, 1, "只应失败 1 次（3 个分块，其余用新链），实际 " + failures);
  assert.equal(locates, 2, "只应 locate 2 次（首次 + 换链一次），实际 " + locates);
  assert.equal(r.size, SIZE);
});

test("B8: 本地文件名必须做 Windows 保留名净化（网盘里的 CON.txt）", async () => {
  resetMocks();
  setupDownloadEngine(1000, ["https://d.example.com/f"]);
  curlHandler = rangeResponder;
  const outDir = makeTempDir("bdp-audit-cfg-");
  const r = await pan.download("/docs/CON.txt", outDir);
  const base = path.basename(r.localPath);
  assert.ok(!/^con(\.|$)/i.test(base), "不能落在 Windows 保留设备名上: " + base);
  assert.ok(fs.existsSync(r.localPath), "文件必须真的落盘: " + r.localPath);
});

// ── D1 / D2：ACL 加固 ──────────────────────────────────────────────
test("D1: 同进程第二次写配置后 ACL 不得退回继承态（原子写的 rename 会换 inode）", () => {
  const dir = makeTempDir("bdp-hard-perm-");
  const f = path.join(dir, "config.json");
  const write = (content) => {
    const tmp = f + ".tmp-" + Math.random().toString(36).slice(2);
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    fs.renameSync(tmp, f);
  };
  write("{}");
  assert.equal(filePerm.hardenFileMode(f).ok, true);
  write("{\"a\":1}");
  const again = filePerm.hardenFileMode(f);
  assert.equal(again.ok, true);
  assert.notEqual(again.skipped, true, "文件被换过 → 必须重新收紧，不能命中旧缓存");
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  } else {
    const acl = spawnSync("icacls", [f], { encoding: "utf-8" }).stdout || "";
    assert.ok(!/Authenticated Users/i.test(acl), "ACL 不得退回继承态: " + acl);
  }
});

test("D2: ACL 收紧调用失败必须可见（不得静默吞掉）", () => {
  const permPath = require.resolve("../lib/file-perm");
  const real = require.cache[permPath];
  require.cache[permPath] = {
    id: permPath,
    filename: permPath,
    loaded: true,
    exports: {
      hardenFileMode() {
        throw new Error("mock: icacls 不可用");
      },
    },
  };
  const chunks = [];
  const realWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (s) => { chunks.push(String(s)); return true; };
  try {
    config.update({ ua: "acl-probe" });
  } finally {
    process.stderr.write = realWrite;
    require.cache[permPath] = real;
  }
  const text = chunks.join("");
  assert.ok(/ACL/i.test(text), "收紧失败必须告警（此前被 catch {} 静默吞掉）: " + JSON.stringify(chunks));
});
// ── CLI 级：异步跑一条 bdp 命令 ─────────────────────────────────────
function runCliAsync(args, opts = {}) {
  const env = Object.assign({}, process.env, {
    BDP_CONFIG_DIR: opts.cfgDir || TMP_CFG,
    BDP_HOME: opts.home || TMP_CFG,
  });
  Object.assign(env, opts.env || {});
  const nodeArgs = opts.preload ? ["--require", opts.preload] : [];
  return new Promise((resolve) => {
    const child = require("child_process").spawn(
      process.execPath,
      nodeArgs.concat([BDP_JS]).concat(args),
      { env: env }
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    const timer = setTimeout(() => { child.kill(); }, 30000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ status: code, stdout: stdout, stderr: stderr });
    });
  });
}

// ── A1：手动 login 必须同步引擎 ────────────────────────────────────
test("A1: 手动 login 也必须同步 BaiduPCS-Go 引擎（此前完全不碰引擎）", () => {
  const dir = makeTempDir("bdp-audit-cli-cfg-");
  const log = path.join(dir, "engine.log");
  const r = runCli(
    [
      "login",
      "--bduss", "FAKE_BDUSS_VALUE_0123456789",
      "--stoken", "FAKE_STOKEN_VALUE_0123456789",
      "--json",
    ],
    { cfgDir: dir, preload: PRELOAD, env: { BDP_FAKE_ENGINE_LOG: log } }
  );
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.engine && j.engine.ok, true, "引擎同步结果必须可读且为 ok: " + r.stdout);
  const calls = fs.existsSync(log) ? fs.readFileSync(log, "utf-8") : "";
  assert.ok(/login -bduss=/.test(calls), "引擎必须收到 login 调用: " + JSON.stringify(calls));
  assert.ok(/-stoken=/.test(calls), "引擎必须收到 stoken: " + JSON.stringify(calls));
  assert.ok(!r.stdout.includes("FAKE_BDUSS_VALUE_0123456789"), "stdout 不得含明文凭证");
});

// ── A3：profile 语义 ───────────────────────────────────────────────
test("A3: --profile 拼错名字必须报错（不新建、不激活），JSON 通道有信封", () => {
  const dir = makeTempDir("bdp-audit-cli-cfg-");
  const r = runCli(["--profile", "typo-name", "error", "-3", "--json"], { cfgDir: dir });
  assert.equal(r.status, 1, "拼错必须退出 1: " + r.stdout + r.stderr);
  const j = JSON.parse(r.stdout);
  assert.ok(j.error, "必须有 error 字段: " + r.stdout);
  assert.equal(j.ok, false);
  assert.ok(/profile/i.test(j.error), "错误信息要说明是 profile 的问题: " + j.error);
  const cfgFile = path.join(dir, "config.json");
  if (fs.existsSync(cfgFile)) {
    const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf-8"));
    assert.equal(
      Object.prototype.hasOwnProperty.call(cfg.profiles || {}, "typo-name"),
      false,
      "不得建出垃圾 profile"
    );
    assert.equal(cfg.activeProfile, undefined, "不得激活任何 profile");
  }
});

test("A3: profile 名必须是白名单（拒绝 __proto__ 等危险名）", () => {
  const dir = makeTempDir("bdp-audit-cli-cfg-");
  const r = runCli(["--profile", "__proto__", "error", "-3", "--json"], { cfgDir: dir });
  assert.equal(r.status, 1, "危险名必须被拒: " + r.stdout + r.stderr);
  const j = JSON.parse(r.stdout);
  assert.ok(j.error, "必须有 error 字段: " + r.stdout);
});

// ── B4：profile list 掩码 ──────────────────────────────────────────
test("B4: bdp profile list --json 不得吐出明文 BDUSS", () => {
  const dir = makeTempDir("bdp-audit-cli-cfg-");
  fs.writeFileSync(
    path.join(dir, "config.json"),
    JSON.stringify({
      profiles: { alice: { bduss: "FAKE_BDUSS_0123456789abcdefXYZ", stoken: "FAKE_STOKEN_0123456789" } },
      webTransport: "curl",
    }),
    "utf-8"
  );
  const r = runCli(["profile", "list", "--json"], { cfgDir: dir });
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.profiles[0].bduss, "***set***", "必须掩码: " + r.stdout);
  assert.ok(!r.stdout.includes("FAKE_BDUSS_0123456789abcdefXYZ"), "stdout 不得含明文凭证");
});

// ── B5：--json-file ────────────────────────────────────────────────
test("B5: --json-file 必须真的写文件（output() 路径此前静默失效）", () => {
  const dir = makeTempDir("bdp-audit-cli-cfg-");
  const out = path.join(dir, "whoami.json");
  const r = runCli(["whoami", "--json-file", out], { cfgDir: dir });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(out), "文件必须生成（此前 output() 只看 --json）");
  const j = JSON.parse(fs.readFileSync(out, "utf-8"));
  assert.equal(j.meta.command, "whoami");
});

test("B5: 命令没有 JSON 输出时 --json-file 必须明确报错且退出码非 0", () => {
  const dir = makeTempDir("bdp-audit-cli-cfg-");
  const out = path.join(dir, "none.json");
  // 只给了全局开关却没给命令 ⇒ 这条路径没有 JSON 输出
  const r = runCli(["--json-file", out], { cfgDir: dir });
  assert.notEqual(r.status, 0, "必须非 0 退出（此前静默成功）: " + r.stdout);
  assert.ok(fs.existsSync(out), "错误信封也要写进文件（供 agent 读）");
  const j = JSON.parse(fs.readFileSync(out, "utf-8"));
  assert.equal(j.ok, false);
  assert.ok(/命令|缺少/.test(j.error), "错误要说清原因: " + j.error);
});

test("B5b: --dry-run + --json-file 必须产出计划文件（第 25 条统一语义）", () => {
  const dir = makeTempDir("bdp-audit-cli-cfg-");
  const out = path.join(dir, "put.json");
  const r = runCli(["put", "a.txt", "/x", "--dry-run", "--json-file", out], { cfgDir: dir });
  assert.equal(r.status, 0, "--dry-run 不改远端，退出码应为 0: " + r.stdout + r.stderr);
  assert.ok(fs.existsSync(out), "计划必须写进 --json-file 指定的文件（此前静默不写）");
  const j = JSON.parse(fs.readFileSync(out, "utf-8"));
  assert.equal(j.dryRun, true, "文件里必须是 dry-run 计划");
  assert.equal(j.remote, "/x");
});

test("B5c: --version --json-file 不得静默忽略（此前不写文件、退出码仍是 0）", () => {
  const dir = makeTempDir("bdp-audit-cli-cfg-");
  const out = path.join(dir, "ver.json");
  const r = runCli(["--version", "--json-file", out], { cfgDir: dir });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(out), "--version --json-file 必须真的写文件（否则 agent 读到空）");
  const j = JSON.parse(fs.readFileSync(out, "utf-8"));
  assert.equal(j.version, require("../package.json").version);
});

// ── B6：参数类错误信封 ─────────────────────────────────────────────
test("B6: 参数类错误在 JSON 通道下必须有信封，且 stdout 不被整屏 HELP 污染", () => {
  const cases = [
    { args: ["lst", "--json"], label: "未知命令" },
    { args: ["cat", "--json"], label: "缺参数" },
    { args: ["ls", "--bogus", "--json"], label: "未知选项" },
  ];
  for (const c of cases) {
    const r = runCli(c.args, { cfgDir: makeTempDir("bdp-audit-cli-cfg-") });
    assert.equal(r.status, 1, c.label + " 必须退出 1: " + r.stdout + r.stderr);
    let j = null;
    try {
      j = JSON.parse(r.stdout);
    } catch (e) {
      assert.fail(c.label + " stdout 不是 JSON: " + r.stdout.slice(0, 400));
    }
    assert.ok(j.error, c.label + " 必须有 error 字段: " + r.stdout);
    assert.equal(j.ok, false, c.label + " 必须标 ok:false");
    assert.ok(!/USAGE/.test(r.stdout), c.label + " stdout 不得被整屏 HELP 污染");
  }
});

// ── B9：机器可读的成功标识 ─────────────────────────────────────────
test("B9: 成功信封带 ok:true，失败信封带 ok:false", () => {
  const ok = runCli(["whoami", "--json"], { cfgDir: makeTempDir("bdp-audit-cli-cfg-") });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).ok, true, "成功信封必须有 ok:true");
  const bad = runCli(["cat", "--json"], { cfgDir: makeTempDir("bdp-audit-cli-cfg-") });
  assert.equal(bad.status, 1);
  assert.equal(JSON.parse(bad.stdout).ok, false, "失败信封必须有 ok:false");
});

// ── C9：gdownload 的 --filename / --force ──────────────────────────
test("C9: gdownload 的 --filename 必须进 API（此前被当成第二个 fs_id）", () => {
  const dir = makeTempDir("bdp-audit-cli-cfg-");
  const log = path.join(dir, "group.json");
  const r = runCli(["gdownload", "123", "456", "--filename", "out.zip", "--json"], {
    cfgDir: dir,
    preload: GROUP_PRELOAD,
    env: { BDP_FAKE_GROUP_LOG: log },
  });
  assert.equal(r.status, 0, r.stderr);
  const calls = JSON.parse(fs.readFileSync(log, "utf-8"));
  assert.equal(calls.length, 1, "只应有一次下载调用");
  assert.equal(calls[0].fsId, "456", "fs_id 只能是 456（文件名不得混进来）");
  assert.equal(calls[0].opts.filename, "out.zip", "--filename 的值必须进 API");
});

test("C9: gdownload 必须接受 --force（此前报「不支持选项」）", () => {
  const dir = makeTempDir("bdp-audit-cli-cfg-");
  const log = path.join(dir, "group.json");
  const r = runCli(["gdownload", "123", "456", "--force", "--json"], {
    cfgDir: dir,
    preload: GROUP_PRELOAD,
    env: { BDP_FAKE_GROUP_LOG: log },
  });
  assert.equal(r.status, 0, "--force 必须被接受: " + r.stdout + r.stderr);
  const calls = JSON.parse(fs.readFileSync(log, "utf-8"));
  assert.equal(calls[0].opts.force, true, "--force 必须传到 API 层");
});

// ── D3：凭证掩码不可还原 ───────────────────────────────────────────
test("D3: 凭证掩码必须不可还原（不得保留前 10 / 后 4 字符）", () => {
  const dir = makeTempDir("bdp-audit-cli-cfg-");
  const SECRET = "FAKE_BDUSS_0123456789abcdefXYZ";
  fs.writeFileSync(
    path.join(dir, "config.json"),
    JSON.stringify({ bduss: SECRET, stoken: "FAKE_STOKEN_0123456789", webTransport: "curl" }),
    "utf-8"
  );
  const r = runCli(["config", "--json"], { cfgDir: dir });
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.bduss, "***set***", "掩码必须是不可还原的统一标记: " + j.bduss);
  assert.ok(!j.bduss.includes(SECRET.slice(0, 4)), "不得泄漏凭证前缀");
  assert.ok(!j.bduss.includes(SECRET.slice(-4)), "不得泄漏凭证后缀");
  assert.ok(!r.stdout.includes(SECRET), "stdout 不得含明文凭证");
});

// ── D4：索引库路径脱敏 ─────────────────────────────────────────────
test("D4: 索引库的本地绝对路径必须脱敏（不得吐出本机目录）", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "bin", "bdp.js"), "utf-8");
  assert.ok(/redactLocalPaths\(st\.path/.test(src), "index status 的路径必须脱敏");
  assert.ok(/redactLocalPaths\(r\.indexPath/.test(src), "index build 的路径必须脱敏");
  let sqliteOk = true;
  try {
    require("node:sqlite");
  } catch {
    sqliteOk = false;
  }
  if (!sqliteOk) {
    // node:sqlite 不可用（Node < 22.13）：上面的源码断言已守住这条约束，
    // 但**不能空过**（原先这里是 assert.ok(true) —— 恒真断言，删掉实现也照样绿）。
    // 这里改为断言「源码里确实存在脱敏调用」—— 至少把这条约束的
    // **存在性**钉住，而不是让整个用例在低版本 Node 上白跑。
    const src2 = fs.readFileSync(path.join(__dirname, "..", "bin", "bdp.js"), "utf-8");
    assert.ok(
      /redactLocalPaths\(st\.path/.test(src2) && /redactLocalPaths\(r\.indexPath/.test(src2),
      "node:sqlite 不可用时也必须能看出源码里有脱敏调用（否则本用例等于没跑）"
    );
    return;
  }
  const dir = makeTempDir("bdp-audit-cli-cfg-");
  const r = runCli(["index", "status", "--json"], { cfgDir: dir, home: dir });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const j = JSON.parse(r.stdout);
  assert.ok(!String(j.path).includes(dir), "索引库路径不得原样出现: " + j.path);
});

// ── E1：错误码表 ───────────────────────────────────────────────────
test("E1: bdp error 3 必须给出离线任务状态的结论（此前是 UNKNOWN）", () => {
  const r = runCli(["error", "3", "--json"], { cfgDir: makeTempDir("bdp-audit-cli-cfg-") });
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.notEqual(j.name, "UNKNOWN_ERROR", "3 不该再是未登记: " + r.stdout);
  assert.equal(j.name, "OFFLINE_STATUS_RESOURCE_NOT_FOUND", "3 必须是离线任务状态: " + r.stdout);
  assert.equal(j.code, 3);
});

test("E1: errno 命名空间优先（bdp error 2 仍是 errno=2），离线状态用 offline-N 别名", () => {
  const j2 = JSON.parse(runCli(["error", "2", "--json"], { cfgDir: makeTempDir("bdp-audit-cli-cfg-") }).stdout);
  assert.equal(j2.name, "UNSUPPORTED_OR_BAD_PARAM", "errno=2 优先: " + j2.name);
  const j3 = JSON.parse(runCli(["error", "offline-2", "--json"], { cfgDir: makeTempDir("bdp-audit-cli-cfg-") }).stdout);
  assert.equal(j3.name, "OFFLINE_STATUS_SYSTEM_ERROR", "别名必须能查到离线状态 2: " + j3.name);
});

test("E1: 31045 的描述要覆盖 search 场景，action 不得把 get 说成上传", () => {
  const j = JSON.parse(runCli(["error", "31045", "--json"], { cfgDir: makeTempDir("bdp-audit-cli-cfg-") }).stdout);
  assert.ok(/search/.test(j.description), "描述必须覆盖 search 场景: " + j.description);
  assert.ok(!/bdp get 从本地文件上传/.test(j.action), "action 不得把 get 说成上传: " + j.action);
  assert.ok(/bdp put/.test(j.action), "要指向 bdp put（上传方向）: " + j.action);
});

// ── E2：CLI 级 get / gdownload + 退出码 ─────────────────────────────
test("E2: bdp get 的 CLI 级链路可跑通（假引擎 + 本机 HTTP 服务）", async () => {
  const body = Buffer.from("hello get\n");
  const server = require("http").createServer((req, res) => {
    const range = req.headers.range;
    const m = range && range.match(/bytes=(\d+)-(\d+)/);
    const start = m ? Number(m[1]) : 0;
    const end = m ? Math.min(Number(m[2]), body.length - 1) : body.length - 1;
    const slice = body.slice(start, end + 1);
    res.writeHead(m ? 206 : 200, {
      "Content-Length": String(slice.length),
      "Content-Range": "bytes " + start + "-" + end + "/" + body.length,
    });
    res.end(slice);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const dir = makeTempDir("bdp-audit-cli-cfg-");
  try {
    const r = await runCliAsync(["get", "/docs/demo.txt", "-o", dir, "--json"], {
      cfgDir: dir,
      preload: PRELOAD,
      env: {
        BDP_FAKE_DLINK: "http://127.0.0.1:" + port + "/file",
        BDP_FAKE_META: "文件大小          10, 0.01MB\n",
      },
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const j = JSON.parse(r.stdout);
    assert.ok(j.localPath, "必须有 localPath: " + r.stdout);
    assert.ok(fs.existsSync(path.join(dir, "demo.txt")), "文件必须落盘");
    assert.equal(j.verified, true, "做了 size 校验就该说已验证: " + r.stdout);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("E2/C1: bdp put 失败时退出码必须非 0 且信封 ok:false", () => {
  const dir = makeTempDir("bdp-audit-cli-cfg-");
  const r = runCli(["put", "C:\\x\\a.pdf", "/文档/a.pdf", "--json"], {
    cfgDir: dir,
    preload: PRELOAD,
    env: { BDP_FAKE_UPLOAD: "目标文件， a.pdf，已存在， 跳过\n" },
  });
  assert.equal(r.status, 1, "失败必须退出 1（此前三种失败全报 ok:true 且退出 0）: " + r.stdout);
  const j = JSON.parse(r.stdout);
  assert.equal(j.ok, false, "失败信封必须 ok:false: " + r.stdout);
  assert.ok(j.error, "必须有 error 字段: " + r.stdout);
  assert.equal(j.reason, "skipped-existing", "要能区分「被跳过」: " + r.stdout);
});

test("B4/B9: 未登录时凭据字段的哨兵值不得被兜底掩码改成 ***set***", () => {
  const dir = makeTempDir("bdp-audit-cli-cfg-");
  fs.writeFileSync(
    path.join(dir, "config.json"),
    JSON.stringify({ webTransport: "curl" }),
    "utf-8"
  );
  const r = runCli(["whoami", "--json"], { cfgDir: dir });
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.loggedIn, false);
  assert.equal(j.bduss, "missing", "未登录时不得报成 ***set***（信封会自相矛盾）: " + r.stdout);
  assert.equal(j.stoken, "missing");
  assert.equal(j.ok, true);
});
