// postinstall 信任根不变量的回归测试（第二批清单第 1、2 条）。
//
// 为什么这组断言重要：
//   EXPECTED_SHA256 是「下载下来的引擎二进制」的唯一信任根。
//   它一旦与实际下载的资产名对不上（比如改版本号只改了一处），
//   postinstall 就会「下载成功 → 找不到期望值 → 拒绝安装」，
//   而用户看到的只是一句「缺少 sha256 期望值」——极难定位。
//   所以这里把「表非空 / 每项 64 位 hex / 资产名集合与 getAssetName() 一致」
//   三条不变量钉死。
//
// 另含第 2 条：已有引擎的版本校验 + 下载超时可配置。

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");

const postinstall = require("../scripts/postinstall");
const {
  EXPECTED_SHA256,
  SUPPORTED_TARGETS,
  VERSION,
  getAssetName,
  detectEngineVersion,
  downloadTimeoutMs,
  expectedSha256For,
  assetEnvKey,
} = postinstall;

test("第 1 条：EXPECTED_SHA256 信任根表非空，且每项都是 64 位小写 hex", () => {
  const entries = Object.entries(EXPECTED_SHA256);
  assert.ok(entries.length > 0, "EXPECTED_SHA256 不能是空表 —— 空表 = 拒绝一切自动安装");
  for (const [name, hash] of entries) {
    assert.match(
      name,
      /^BaiduPCS-Go-v\d+\.\d+\.\d+-[a-z0-9-]+\.zip$/,
      "资产名形态不对（应为 BaiduPCS-Go-vX.Y.Z-<平台>.zip）：" + name
    );
    assert.match(
      hash,
      /^[0-9a-f]{64}$/,
      name + " 的 sha256 必须是 64 位小写 hex，实际：" + hash
    );
  }
});

test("第 1 条：资产名集合与 getAssetName() 完全一致（不多、不少、逐字相同）", () => {
  const fromMatrix = SUPPORTED_TARGETS.map((t) => t.assetName).sort();
  const fromTable = Object.keys(EXPECTED_SHA256).sort();
  assert.deepEqual(
    fromTable,
    fromMatrix,
    "EXPECTED_SHA256 的 key 集合必须与 getAssetName() 能产出的资产名集合一致" +
      "（表里有矩阵外的名字 = 死条目；矩阵里有表外的名字 = 该平台下载后无法校验）"
  );
  for (const t of SUPPORTED_TARGETS) {
    const got = getAssetName({ platform: t.platform, arch: t.arch });
    assert.equal(got.assetName, t.assetName, "getAssetName 应产出 " + t.assetName);
    assert.ok(
      Object.prototype.hasOwnProperty.call(EXPECTED_SHA256, got.assetName),
      got.assetName + " 必须有对应的 sha256 期望值"
    );
  }
});

test("第 1 条：EXPECTED_SHA256 的资产名带版本号，且与本仓 VERSION 一致", () => {
  const wanted = "BaiduPCS-Go-" + VERSION + "-";
  for (const name of Object.keys(EXPECTED_SHA256)) {
    assert.ok(name.startsWith(wanted), "资产名 " + name + " 应以 " + wanted + " 开头");
  }
});

test("第 1 条：8 个平台资产齐备（用户已拍板的信任根集合）", () => {
  const expected = [
    "BaiduPCS-Go-v4.0.2-windows-x64.zip",
    "BaiduPCS-Go-v4.0.2-windows-x86.zip",
    "BaiduPCS-Go-v4.0.2-darwin-osx-amd64.zip",
    "BaiduPCS-Go-v4.0.2-darwin-osx-arm64.zip",
    "BaiduPCS-Go-v4.0.2-linux-amd64.zip",
    "BaiduPCS-Go-v4.0.2-linux-arm64.zip",
    "BaiduPCS-Go-v4.0.2-linux-386.zip",
    "BaiduPCS-Go-v4.0.2-freebsd-amd64.zip",
  ];
  assert.deepEqual(Object.keys(EXPECTED_SHA256).sort(), expected.slice().sort(), "信任根表必须正好是这 8 个官方资产");
});

test("第 1 条：expectedSha256For 对每个受支持平台都能解析出期望值（不再落到 missing）", () => {
  for (const t of SUPPORTED_TARGETS) {
    const got = expectedSha256For(t.assetName, {});
    assert.equal(got.sha256, EXPECTED_SHA256[t.assetName], t.assetName + " 应解析出表里的期望值");
    assert.equal(got.source, "EXPECTED_SHA256", t.assetName + " 的来源应是硬编码信任根");
  }
});

test("第 1 条：环境变量注入仍优先于硬编码表，且平台级变量只影响本平台", () => {
  const name = SUPPORTED_TARGETS[0].assetName;
  const key = assetEnvKey(name);
  const other = SUPPORTED_TARGETS[1].assetName;
  const env = {};
  env[key] = "a".repeat(64);
  assert.equal(expectedSha256For(name, env).sha256, "a".repeat(64));
  assert.equal(expectedSha256For(name, env).source, "env:" + key);
  assert.equal(expectedSha256For(other, env).source, "EXPECTED_SHA256");
  const g = { BDP_PCS_SHA256: "b".repeat(64) };
  assert.equal(expectedSha256For(name, g).source, "env:BDP_PCS_SHA256");
  const bad = { BDP_PCS_SHA256: "zz" };
  assert.equal(expectedSha256For(name, bad).source, "EXPECTED_SHA256");
});

test("第 2 条：已安装引擎的版本可被读出；读不出时如实报告 ok=false", () => {
  const dir = require("./tmp-store").makeTempDir("bdp-audit-cfg-");
  try {
    // 用真正的可执行文件（node 本身）跑一个打印版本号的脚本 —— 不能用 .cmd/.sh：
    // Node 18+ 禁止不经 shell 直接 spawn .cmd/.bat（安全修复），会直接抛 EINVAL。
    const fake = path.join(dir, "fake-engine.js");
    fs.writeFileSync(fake, "console.log('BaiduPCS-Go version v4.0.2');", "utf8");
    const v = detectEngineVersion(process.execPath, { args: [fake] });
    assert.equal(v.ok, true, "应能读出版本，实际 " + JSON.stringify(v));
    assert.equal(v.version, "4.0.2");

    const junk = path.join(dir, "junk-engine.js");
    fs.writeFileSync(junk, "console.log('hello');", "utf8");
    const j = detectEngineVersion(process.execPath, { args: [junk] });
    assert.equal(j.ok, false, "读不出版本时必须如实报告 ok=false");
    assert.equal(j.version, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("第 2 条：下载总超时可配置（BDP_PCS_DOWNLOAD_TIMEOUT_MS），非法值回落默认 90s", () => {
  assert.equal(downloadTimeoutMs({}), 90000, "未设置时默认 90s");
  assert.equal(downloadTimeoutMs({ BDP_PCS_DOWNLOAD_TIMEOUT_MS: "180000" }), 180000);
  assert.equal(downloadTimeoutMs({ BDP_PCS_DOWNLOAD_TIMEOUT_MS: "abc" }), 90000, "非法值回落默认");
  assert.equal(downloadTimeoutMs({ BDP_PCS_DOWNLOAD_TIMEOUT_MS: "0" }), 90000, "0 回落默认");
  assert.equal(downloadTimeoutMs({ BDP_PCS_DOWNLOAD_TIMEOUT_MS: "-1" }), 90000, "负数回落默认");
});
