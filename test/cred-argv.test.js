// P1-4：凭证明文不得经子进程 argv 传递
//
// 回归背景：curl 侧此前用 `-H "Cookie: BDUSS=…; STOKEN=…"` —— 进程命令行里是完整
// Cookie，同机任何能列进程的用户都能读到（windowsHide 只隐藏控制台窗口，不隐藏
// 命令行），拿到 BDUSS/STOKEN 就等于劫持了网盘会话。
//
// 现在的口径：header（含 Cookie）经 `curl --config -` 从 **stdin** 传入，
// argv 里只剩 `--config -`。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");

const TMP_CFG = require("./tmp-helper").makeTempDir("bdp-cred-cfg-", { scope: "file" });
process.env.BDP_CONFIG_DIR = TMP_CFG;
const SECRET_BDUSS = "SECRET_BDUSS_0123456789abcdef";
const SECRET_STOKEN = "SECRET_STOKEN_fedcba9876543210";
fs.writeFileSync(
  path.join(TMP_CFG, "config.json"),
  JSON.stringify({ bduss: SECRET_BDUSS, stoken: SECRET_STOKEN }),
  "utf-8"
);

// ── 拦截 child_process.spawn：记录 argv 与 stdin ───────────────────────
const cpPath = require.resolve("child_process");
const realCp = require("child_process");
const captured = [];

function fakeSpawn(cmd, args, opts) {
  const rec = { cmd, args: args.slice(), opts, stdin: "" };
  captured.push(rec);
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.stdin.on("data", (d) => { rec.stdin += d.toString("utf-8"); });
  child.kill = () => true;
  setTimeout(() => {
    child.stdout.end("");
    child.stderr.end("");
    child.emit("close", 0);
  }, 5);
  return child;
}
require.cache[cpPath] = {
  id: cpPath,
  filename: cpPath,
  loaded: true,
  exports: Object.assign({}, realCp, { spawn: fakeSpawn }),
};

const http = require("../lib/http");

test.after(() => {
  delete require.cache[cpPath];
  fs.rmSync(TMP_CFG, { recursive: true, force: true });
});

function assertNoSecretsInArgv(label, args) {
  const joined = args.join(" ");
  assert.equal(joined.includes(SECRET_BDUSS), false, label + " 的 argv 里出现了 BDUSS: " + joined);
  assert.equal(joined.includes(SECRET_STOKEN), false, label + " 的 argv 里出现了 STOKEN: " + joined);
  assert.equal(/BDUSS=/i.test(joined), false, label + " 的 argv 里出现了 Cookie 形态");
}

test("curlGet: Cookie 走 stdin（--config -），argv 里没有 BDUSS/STOKEN", async () => {
  captured.length = 0;
  await http.curlGet("https://pan.baidu.com/api/x");
  assert.equal(captured.length, 1);
  const { cmd, args, stdin } = captured[0];
  assert.equal(cmd, "curl");
  assertNoSecretsInArgv("curlGet", args);
  assert.ok(args.includes("--config"), "应使用 --config");
  assert.ok(args.includes("-"), "--config 的值应是 -（stdin）");
  // stdin 是唯一的传递通道，且确实带上了凭证
  assert.ok(stdin.includes(SECRET_BDUSS), "stdin config 应包含 BDUSS");
  assert.ok(stdin.includes(SECRET_STOKEN), "stdin config 应包含 STOKEN");
  assert.ok(/header = "Cookie: /.test(stdin), "stdin config 应是 curl header 指令");
});

test("curlPost: Cookie 走 stdin，body 仍在 argv（body 不是凭证）", async () => {
  captured.length = 0;
  await http.curlPost("https://pan.baidu.com/api/y", "a=1&b=2");
  const { args, stdin } = captured[0];
  assertNoSecretsInArgv("curlPost", args);
  assert.ok(args.includes("--config"));
  assert.ok(args.includes("a=1&b=2"), "请求体仍在 argv");
  assert.ok(stdin.includes(SECRET_BDUSS));
});

test("curlRange: Cookie 走 stdin，argv 里没有 BDUSS/STOKEN", async () => {
  captured.length = 0;
  await http.curlRange("https://d.pcs.baidu.com/file/x", 0, 99, "ua/1.0");
  const { args, stdin } = captured[0];
  assertNoSecretsInArgv("curlRange", args);
  assert.ok(args.includes("--config"));
  assert.ok(args.includes("0-99"), "Range 仍在 argv");
  assert.ok(stdin.includes(SECRET_BDUSS));
  assert.ok(/header = "Range: bytes=0-99"/.test(stdin), "范围头应进 stdin config");
});

test("spawnCollected: input 写入 stdin 并 end（否则 curl --config - 会一直等 EOF）", async () => {
  captured.length = 0;
  const r = await http.spawnCollected("curl", ["--config", "-"], { encoding: "utf-8", input: "header = \"X: 1\"\n" });
  assert.equal(r.error, null);
  assert.equal(captured[0].stdin, "header = \"X: 1\"\n");
});

test("curlConfigFromHeaders: 转义引号与反斜杠，压平换行（防 config 注入）", () => {
  const cfgText = http.curlConfigFromHeaders({
    Cookie: 'BDUSS=a"b\\c',
    "X-Bad": "line1\r\nheader = \"X-Injected: yes\"",
  });
  const lines = cfgText.trim().split("\n");
  assert.equal(lines.length, 2, "换行必须被压平，不能多出 config 行: " + JSON.stringify(cfgText));
  assert.ok(cfgText.includes('\\"'), "双引号应被转义");
  assert.ok(cfgText.includes("\\\\"), "反斜杠应被转义");
  // 注入内容必须留在**同一行**里（换行被压成空格），不能变成独立的 config 指令
  const badLine = lines.find((l) => l.includes("X-Injected"));
  assert.ok(badLine, "注入文本应仍存在（只是被压平）");
  assert.ok(badLine.startsWith('header = "X-Bad: '), "注入文本不得脱离原 header 行: " + badLine);
});
