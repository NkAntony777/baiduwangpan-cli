// lib/preview.js 类型分发回归：真实图片魔数（PNG/JPEG）必须走图片分支返回尺寸；
// RIFF/WAV 不能被误认成 webp 图片。
const test = require("node:test");
const assert = require("node:assert/strict");
require("./tmp-helper");

const http = require("../lib/http");
const config = require("../lib/config");
const preview = require("../lib/preview");

const orig = {
  getBdstoken: http.getBdstoken,
  webJson: http.webJson,
  fetchRange: http.fetchRange,
  fetchHead: http.fetchHead,
  configGet: config.get,
};

function makePng(width, height) {
  const b = Buffer.alloc(64);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

function makeJpeg(width, height) {
  const b = Buffer.alloc(64);
  b[0] = 0xff;
  b[1] = 0xd8;
  b[2] = 0xff;
  b[3] = 0xc0;
  b.writeUInt16BE(17, 4); // SOF0 段长度
  b.writeUInt16BE(height, 7);
  b.writeUInt16BE(width, 9);
  return b;
}

function makeWav() {
  return Buffer.concat([
    Buffer.from("RIFF"),
    Buffer.from([0x24, 0, 0, 0]),
    Buffer.from("WAVE"),
    Buffer.from("fmt "),
    Buffer.alloc(24),
  ]);
}

let currentHead = null;

async function withStubs(fn) {
  config.get = () => ({
    webTransport: "native",
    ua: "test-ua",
    bduss: "bduss-test-value",
    stoken: "stoken-test-value",
    cookie: "",
    browserProfile: "",
    browserPort: 0,
  });
  http.getBdstoken = async () => "tok";
  http.webJson = async (url) => {
    if (String(url).includes("/api/filemetas")) {
      return { info: [{ dlink: "https://example.invalid/dlink" }] };
    }
    throw new Error("unexpected webJson: " + url);
  };
  http.fetchRange = async () => currentHead;
  http.fetchHead = async () => ({
    headers: { get: (k) => (String(k).toLowerCase() === "content-length" ? "1024" : null) },
  });
  try {
    await fn();
  } finally {
    http.getBdstoken = orig.getBdstoken;
    http.webJson = orig.webJson;
    http.fetchRange = orig.fetchRange;
    http.fetchHead = orig.fetchHead;
    config.get = orig.configGet;
  }
}

test("preview: PNG / JPEG 魔数文件走图片分支并返回尺寸", async () => {
  await withStubs(async () => {
    currentHead = makePng(800, 600);
    const png = await preview.preview("/图/照片.png", { fsId: 42 });
    assert.equal(png.error, undefined);
    assert.equal(png.type, "png");
    assert.equal(png.width, 800);
    assert.equal(png.height, 600);
    assert.equal(png.format, "png");

    currentHead = makeJpeg(640, 480);
    const jpg = await preview.preview("/图/照片.jpg", { fsId: 43 });
    assert.equal(jpg.error, undefined);
    assert.equal(jpg.type, "jpg");
    assert.equal(jpg.width, 640);
    assert.equal(jpg.height, 480);
    assert.equal(jpg.format, "jpeg");
  });
});

test("preview: WAV 不被当成 webp 图片预览", async () => {
  await withStubs(async () => {
    currentHead = makeWav();
    const r = await preview.preview("/音频/录音.wav", { fsId: 44 });
    assert.equal(r.error, undefined);
    assert.equal(r.type, "wav");
    assert.equal(r.width, undefined);
    assert.match(r.note, /暂不支持内容预览/);
  });
});
