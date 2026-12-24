// 本地路径护栏：上传不外泄凭证、下载不写进凭证/启动文件。
// 全部在假主目录里进行，不碰真实的 ~/.bdp 与 ~/.ssh。
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { makeTempDir } = require("./tmp-helper");

const HOME = makeTempDir("bdp-audit-cfg-", { scope: "file" });
for (const k of Object.keys(process.env)) {
  if (/^(BDP_|XDG_)/.test(k) || ["BAIDUPCS_GO_CONFIG_DIR", "GNUPGHOME", "GH_CONFIG_DIR", "CLOUDSDK_CONFIG", "ZDOTDIR"].includes(k)) delete process.env[k];
}
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
process.env.APPDATA = path.join(HOME, "AppData", "Roaming");
process.env.LOCALAPPDATA = path.join(HOME, "AppData", "Local");

const guard = require("../lib/guard");
const POSIX_ONLY = { skip: process.platform === "win32" }; // Windows 建符号链接要特权

function put(rel, text = "x") {
  const p = path.join(HOME, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  return p;
}
const at = (rel) => path.join(HOME, rel);
const noUpload = (p) => assert.throws(() => guard.assertSafeLocalUpload(p), { reason: "sensitive-local-upload" }, "应拒绝上传: " + p);
const noWrite = (p) => assert.throws(() => guard.assertSafeLocalWrite(p), { reason: "sensitive-local-write" }, "应拒绝写入: " + p);

put(".bdp/config.json", '{"bduss":"fake","stoken":"fake"}');
put(".bdp/downloads/film.mp4");
put(".bdp/engine/work/pcs_config.json");
put(".config/BaiduPCS-Go/pcs_config.json");
put(".config/gh/hosts.yml");
put(".ssh/work_key");
put(".ssh/authorized_keys");
put(".bashrc");
put("project/config.json", '{"port":8080}');
put("project/src/index.js");

test("护栏: 上传凭证目录、引擎登录态、SSH 密钥、shell 启动文件一律拒绝", () => {
  for (const rel of [
    ".bdp", ".bdp/config.json", ".bdp/engine", ".config/BaiduPCS-Go/pcs_config.json", ".config/BaiduPCS-Go",
    ".ssh", ".ssh/work_key", ".ssh/authorized_keys", ".bashrc", ".config/gh/hosts.yml", ".config",
  ]) noUpload(at(rel));
  noUpload(HOME);
  process.env.BAIDUPCS_GO_CONFIG_DIR = path.dirname(put("custom-engine/state.json"));
  try { noUpload(at("custom-engine/state.json")); } finally { delete process.env.BAIDUPCS_GO_CONFIG_DIR; }
});

test("护栏: 上传时跟随符号链接判断真实位置", POSIX_ONLY, () => {
  fs.mkdirSync(at("links/deep"), { recursive: true });
  fs.symlinkSync(at(".bdp/config.json"), at("links/notes.txt"));
  noUpload(at("links/notes.txt"));
  fs.unlinkSync(at("links/notes.txt"));
  // 目录里藏着链接：引擎会跟进去
  fs.symlinkSync(at(".config"), at("links/deep/docs"));
  noUpload(at("links"));
  noUpload(at("links/deep/docs/gh/hosts.yml"));
  // "link/.." 不能按字面抵消
  fs.symlinkSync(at(".config/gh"), at("links/gh"));
  noUpload(at("links") + "/gh/../gh/hosts.yml");
  // 循环链接不会卡死
  fs.mkdirSync(at("loop"));
  fs.symlinkSync(at("loop"), at("loop/self"));
  assert.equal(guard.assertSafeLocalUpload(at("loop")), true);
});

test("护栏: 目录里有凭证文件则拒绝，普通项目目录与普通文件放行", () => {
  assert.equal(guard.assertSafeLocalUpload(at("project")), true, "普通 config.json 不应误伤整个目录");
  assert.equal(guard.assertSafeLocalUpload(at("project/src/index.js")), true);
  assert.equal(guard.assertSafeLocalUpload(at(".bdp/downloads")), true);
  assert.equal(guard.assertSafeLocalUpload(at("不存在.txt")), true, "不存在的文件交给引擎报错");
  put("backup/old/config.json", '{"bduss": "fake"}');
  noUpload(at("backup"));
  put("webapp/.env");
  noUpload(at("webapp"));
  put("other-user/.ssh/key");
  noUpload(at("other-user"));
});

test("护栏: 下载不能写进凭证目录、shell 启动文件与自启动目录", () => {
  for (const rel of [
    ".ssh", ".ssh/authorized_keys", ".bashrc", ".zshrc", ".profile", ".gitconfig", ".bdp/config.json",
    ".config/autostart/a.desktop", ".config/systemd/user/a.service", ".config/BaiduPCS-Go/pcs_config.json",
    "Library/LaunchAgents/a.plist", "AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup/a.bat",
  ]) noWrite(at(rel));
  for (const rel of ["", ".bdp/downloads", ".bdp/downloads/a.zip", "Downloads/a.zip", "project/.bashrc"]) {
    assert.equal(guard.assertSafeLocalWrite(at(rel)), true, "应允许写入: " + rel);
  }
});

test("护栏: 写入时解析链接，包括指向尚不存在文件的悬空链接", POSIX_ONLY, () => {
  fs.mkdirSync(at("dl"));
  fs.symlinkSync(at(".ssh"), at("dl/keys"));
  fs.symlinkSync(at(".zshenv"), at("dl/a.txt"));
  noWrite(at("dl/keys/new_key"));
  noWrite(at("dl/a.txt"));
});

test("护栏: 目录下载的落点不能是受保护位置的上级", () => {
  for (const rel of ["", ".config", ".bdp", ".ssh"]) {
    assert.throws(() => guard.assertSafeLocalTreeWrite(at(rel)), { reason: "sensitive-local-write" }, rel);
  }
  for (const rel of ["Downloads", "Downloads/film", ".bdp/downloads"]) {
    assert.equal(guard.assertSafeLocalTreeWrite(at(rel)), true, rel);
  }
});

test("护栏: 共享目录上传与下载走同一套护栏（dry-run 同样拒绝）", async () => {
  const shared = require("../lib/shared-folder");
  const opts = { dryRun: true, confirm: true };
  await assert.rejects(shared.put(at(".ssh/work_key"), "/协作", opts), { reason: "sensitive-local-upload" });
  await assert.rejects(shared.get("/协作/.bashrc", HOME, opts), { reason: "sensitive-local-write" });
  assert.equal((await shared.put(at("project/src/index.js"), "/协作", opts)).dryRun, true);
});

test("护栏: 群文件单个与打包下载都判最终落点，且不会先建目录", async () => {
  const http = require("../lib/http");
  const saved = { webJson: http.webJson, spawnCollected: http.spawnCollected, getBdstoken: http.getBdstoken };
  http.getBdstoken = async () => "fake"; // lib/group.js 在加载时取走引用，须先替换再 require
  const group = require("../lib/group");
  let downloads = 0;
  http.webJson = async () => ({
    errno: 0, dlink: "https://d.example.com/z",
    list: [{ dlink: "https://d.example.com/f", server_filename: "authorized_keys", size: 5, isdir: 0, fs_id: 1 }],
  });
  http.spawnCollected = async () => { downloads++; return { status: 0, stdout: "", stderr: "" }; };
  try {
    const src = { fromUk: "1", msgId: "2" };
    const dir = at("fresh/.ssh");
    await assert.rejects(group.downloadFile("9", "1", { outDir: dir, ...src }), { reason: "sensitive-local-write" });
    await assert.rejects(group.downloadFiles("9", ["1", "3"], { outDir: dir, ...src }), { reason: "sensitive-local-write" });
    assert.equal(downloads, 0);
    assert.equal(fs.existsSync(dir), false);
  } finally {
    Object.assign(http, saved);
  }
});

test("护栏: CLI put 与 MCP bdp_put 拒绝整个 ~/.bdp，给出结构化原因", async () => {
  const r = spawnSync(process.execPath, [path.join(__dirname, "..", "bin", "bdp.js"), "put", at(".bdp"), "/x", "--dry-run", "--json"], { encoding: "utf-8", env: process.env });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /sensitive-local-upload/);
  const s = spawnSync(process.execPath, [path.join(__dirname, "..", "bin", "bdp.js"), "serve", "--mcp"], {
    encoding: "utf-8", env: process.env, timeout: 20000,
    input: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "bdp_put", arguments: { local: at(".bdp"), remote: "/x" } } }) + "\n",
  });
  assert.match(s.stdout, /sensitive-local-upload/, s.stderr);
});
