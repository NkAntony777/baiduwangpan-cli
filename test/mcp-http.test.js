const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const mcp = require("../lib/mcp");
require("./tmp-helper");

const TOOL_LIST = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });

function post(port, opts = {}) {
  const headers = Object.assign({ "Content-Type": "application/json" }, opts.headers || {});
  return fetch("http://127.0.0.1:" + port + (opts.path || "/mcp"), {
    method: opts.method || "POST",
    headers,
    body: opts.body === undefined ? TOOL_LIST : opts.body,
  });
}

test("MCP: 写操作工具齐备（Agent 能自主整理）", () => {
  const names = mcp.toolDefs().map((t) => t.name);
  for (const n of ["bdp_move", "bdp_copy", "bdp_remove", "bdp_rename", "bdp_organize"]) {
    assert.ok(names.includes(n), "缺少工具: " + n);
  }
});

test("MCP: bdp_remove 的 schema 要求显式 confirm", () => {
  const t = mcp.toolDefs().find((x) => x.name === "bdp_remove");
  assert.ok(t.inputSchema.required.includes("confirm"));
  assert.ok(t.inputSchema.properties.confirm, "应声明 confirm 参数");
});

test("MCP: bdp_rename 的 schema 有 files 与 dryRun", () => {
  const t = mcp.toolDefs().find((x) => x.name === "bdp_rename");
  assert.ok(t.inputSchema.properties.files);
  assert.ok(t.inputSchema.properties.dryRun);
});

test("MCP: startHttpServer 导出且可启动", async () => {
  assert.equal(typeof mcp.startHttpServer, "function");
  const srv = await mcp.startHttpServer({ port: 0, token: "t-unit-test" });
  try {
    assert.ok(srv.port > 0);
    assert.equal(srv.host, "127.0.0.1", "默认必须只绑定本机");
    assert.equal(srv.token, "t-unit-test");
  } finally {
    await srv.close();
  }
});

test("MCP: HTTP 无令牌被拒（401），健康检查免令牌", async () => {
  const srv = await mcp.startHttpServer({ port: 0, token: "t-secret" });
  try {
    const health = await fetch("http://127.0.0.1:" + srv.port + "/health");
    assert.equal(health.status, 200);
    const hj = await health.json();
    assert.equal(hj.ok, true);
    assert.equal(hj.transport, "http");

    const noAuth = await fetch("http://127.0.0.1:" + srv.port + "/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(noAuth.status, 401);

    const badAuth = await fetch("http://127.0.0.1:" + srv.port + "/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer wrong" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(badAuth.status, 401);

    const ok = await fetch("http://127.0.0.1:" + srv.port + "/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer t-secret" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.ok(body.result.tools.length >= 18);
  } finally {
    await srv.close();
  }
});

// ── P0-3：?token= 取消 / Origin 白名单 / 路由精确匹配 ─────────────────

test("P0-3: ?token= 不再能鉴权（令牌只能走 Authorization: Bearer）", async () => {
  const srv = await mcp.startHttpServer({ port: 0, token: "t-secret" });
  try {
    // 旧通道：URL 查询串。URL 会进反向代理 access log / 浏览器历史 / Referer / 终端 history
    const viaQuery = await post(srv.port, { path: "/mcp?token=t-secret" });
    assert.equal(viaQuery.status, 401, "?token= 必须不再鉴权");
    // 同时带 Bearer 才是合法请求
    const viaBearer = await post(srv.port, { headers: { Authorization: "Bearer t-secret" } });
    assert.equal(viaBearer.status, 200);
  } finally {
    await srv.close();
  }
});

test("P0-3: 跨源请求被拒（Origin 不在白名单 → 403）", async () => {
  const srv = await mcp.startHttpServer({ port: 0, token: "t-secret" });
  try {
    // 简单请求（text/plain 不触发预检）也必须被挡
    const simple = await post(srv.port, {
      headers: {
        "Content-Type": "text/plain",
        Origin: "https://evil.example",
        Authorization: "Bearer t-secret",
      },
    });
    assert.equal(simple.status, 403, "跨源 + text/plain 必须被拒");

    const crossJson = await post(srv.port, {
      headers: { Origin: "https://evil.example", Authorization: "Bearer t-secret" },
    });
    assert.equal(crossJson.status, 403, "跨源请求必须被拒");

    const sameOrigin = await post(srv.port, {
      headers: { Origin: "http://127.0.0.1:" + srv.port, Authorization: "Bearer t-secret" },
    });
    assert.equal(sameOrigin.status, 403, "默认白名单为空 → 即使同源带 Origin 也拒（非浏览器客户端不发 Origin）");

    const noOrigin = await post(srv.port, { headers: { Authorization: "Bearer t-secret" } });
    assert.equal(noOrigin.status, 200, "没有 Origin 头（curl/SDK）应放行");
  } finally {
    await srv.close();
  }
});

test("P0-3: Origin 白名单命中时放行（allowedOrigins 可配置）", async () => {
  const srv = await mcp.startHttpServer({
    port: 0,
    token: "t-secret",
    allowedOrigins: ["https://trusted.example"],
  });
  try {
    const ok = await post(srv.port, {
      headers: { Origin: "https://trusted.example", Authorization: "Bearer t-secret" },
    });
    assert.equal(ok.status, 200);
    const bad = await post(srv.port, {
      headers: { Origin: "https://other.example", Authorization: "Bearer t-secret" },
    });
    assert.equal(bad.status, 403);
  } finally {
    await srv.close();
  }
});

test("P0-3: 路由精确匹配 /mcp —— /mcpANYTHING 不再放行", async () => {
  const srv = await mcp.startHttpServer({ port: 0, token: "t-secret" });
  try {
    for (const p of ["/mcpANYTHING", "/mcp/extra", "/mcpx", "/"]) {
      const r = await post(srv.port, { path: p, headers: { Authorization: "Bearer t-secret" } });
      assert.equal(r.status, 404, p + " 应 404，实际 " + r.status);
    }
    const exact = await post(srv.port, { path: "/mcp", headers: { Authorization: "Bearer t-secret" } });
    assert.equal(exact.status, 200, "/mcp 本身应可用");
    const withQuery = await post(srv.port, { path: "/mcp?x=1", headers: { Authorization: "Bearer t-secret" } });
    assert.equal(withQuery.status, 200, "/mcp?query 也应可用（路径精确匹配，查询串不参与）");
  } finally {
    await srv.close();
  }
});

test("P0-3: Content-Type 强制 application/json（挡简单请求）", async () => {
  const srv = await mcp.startHttpServer({ port: 0, token: "t-secret" });
  try {
    for (const ct of ["text/plain", "application/x-www-form-urlencoded"]) {
      const r = await post(srv.port, {
        headers: { "Content-Type": ct, Authorization: "Bearer t-secret" },
      });
      assert.equal(r.status, 415, "Content-Type=" + JSON.stringify(ct) + " 应 415，实际 " + r.status);
    }
    // fetch 会自动补 Content-Type，所以「完全不带」只能用裸 http 测
    const missing = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: srv.port,
          path: "/mcp",
          method: "POST",
          headers: { Authorization: "Bearer t-secret" },
        },
        (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); }
      );
      req.on("error", reject);
      req.end(TOOL_LIST);
    });
    assert.equal(missing, 415, "缺 Content-Type 应 415，实际 " + missing);

    const withCharset = await post(srv.port, {
      headers: { "Content-Type": "application/json; charset=utf-8", Authorization: "Bearer t-secret" },
    });
    assert.equal(withCharset.status, 200, "application/json; charset=utf-8 应放行");
  } finally {
    await srv.close();
  }
});

// ── P2-9：Bearer scheme 大小写不敏感 / 服务端超时 / body 槽位 ─────────

test("P2-9: Bearer scheme 大小写不敏感（RFC 7235）", async () => {
  const srv = await mcp.startHttpServer({ port: 0, token: "t-secret" });
  try {
    for (const auth of ["bearer t-secret", "BEARER t-secret", "Bearer   t-secret"]) {
      const r = await post(srv.port, { headers: { Authorization: auth } });
      assert.equal(r.status, 200, auth + " 应被接受，实际 " + r.status);
    }
    const wrong = await post(srv.port, { headers: { Authorization: "Basic t-secret" } });
    assert.equal(wrong.status, 401);
  } finally {
    await srv.close();
  }
});

test("P2-9: 服务端设置了 requestTimeout / headersTimeout", async () => {
  const srv = await mcp.startHttpServer({ port: 0, token: "t-secret" });
  try {
    assert.ok(srv.server.requestTimeout > 0, "requestTimeout 应被设置");
    assert.ok(srv.server.headersTimeout > 0, "headersTimeout 应被设置");
  } finally {
    await srv.close();
  }
});

test("P2-9: 读 body 前占槽位 —— 并发上传超过上限时 503（不再 N×8MB 无限缓冲）", async () => {
  const prev = process.env.BDP_MCP_MAX_CONCURRENT_BODIES;
  process.env.BDP_MCP_MAX_CONCURRENT_BODIES = "1";
  const srv = await mcp.startHttpServer({ port: 0, token: "t-secret" });
  try {
    // 请求 A：只写半个 body，不 end —— 它一直占着唯一的 body 槽位
    let aStatus = null;
    const aDone = new Promise((resolve) => {
      const reqA = http.request(
        {
          host: "127.0.0.1",
          port: srv.port,
          path: "/mcp",
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer t-secret" },
        },
        (res) => {
          aStatus = res.statusCode;
          res.resume();
          res.on("end", resolve);
        }
      );
      reqA.on("error", () => resolve());
      reqA.write('{"jsonrpc":"2.0",');
      setTimeout(() => {
        // 请求 B：槽位已被 A 占满 → 503
        post(srv.port, { headers: { Authorization: "Bearer t-secret" } })
          .then((r) => {
            assert.equal(r.status, 503, "并发上传超限应 503，实际 " + r.status);
            reqA.end('"id":1,"method":"tools/list"}');
          })
          .catch(() => { try { reqA.destroy(); } catch {} resolve(); });
      }, 60);
    });
    await aDone;
    assert.equal(aStatus, 200, "A 结束后应正常处理");
    // 槽位已释放：再来一次应成功
    const after = await post(srv.port, { headers: { Authorization: "Bearer t-secret" } });
    assert.equal(after.status, 200, "槽位应已释放，实际 " + after.status);
  } finally {
    await srv.close();
    if (prev === undefined) delete process.env.BDP_MCP_MAX_CONCURRENT_BODIES;
    else process.env.BDP_MCP_MAX_CONCURRENT_BODIES = prev;
  }
});

// ── P0-3(d)：--json-file 场景令牌不得写进 JSON ─────────────────────────
test("P0-3: bdp serve --http --json-file 不把令牌写进 JSON，令牌单独落 0600 文件", async () => {
  const { spawn } = require("node:child_process");
  const fs = require("node:fs");
  const path = require("node:path");
  const { makeTempDir } = require("./tmp-helper");
  const BDP_JS = path.join(__dirname, "..", "bin", "bdp.js");
  const dir = makeTempDir("bdp-mcp-serve-");
  const outJson = path.join(dir, "serve.json");
  const TOKEN = "unit-test-token-0123456789";
  const port = 20000 + Math.floor(Math.random() * 20000);

  const child = spawn(
    process.execPath,
    [BDP_JS, "serve", "--http", "--port", String(port), "--token", TOKEN, "--json-file", outJson],
    {
      env: Object.assign({}, process.env, { BDP_CONFIG_DIR: path.join(dir, "cfg") }),
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d.toString(); });
  try {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && !fs.existsSync(outJson)) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(fs.existsSync(outJson), "应写出 JSON 文件（stderr: " + stderr.slice(0, 300) + "）");
    const info = JSON.parse(fs.readFileSync(outJson, "utf-8"));
    assert.equal(info.token, null, "JSON 里不得有明文令牌");
    assert.equal(info.tokenRedacted, true);
    assert.equal(
      JSON.stringify(info).includes(TOKEN),
      false,
      "整个 JSON 载荷都不得出现令牌原文"
    );
    assert.ok(info.tokenFile && fs.existsSync(info.tokenFile), "令牌应单独落盘");
    assert.equal(fs.readFileSync(info.tokenFile, "utf-8").trim(), TOKEN);
  } finally {
    child.kill("SIGKILL");
  }
});
