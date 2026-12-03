// 浏览器传输：「同一 profile 已有实例在跑」时的**交棒**处理（Windows 实测复现的根因）。
//
// 现象（本机实测）：
//   chrome.exe 在 user-data-dir 已被占用时，**启动器立刻以 code=0 退出**
//   （把命令行转交给已有实例），请求的新调试端口**从未打开**；
//   而那个已有实例照常在**它自己的**端口上提供 DevTools。
//
// 修复前 bdp 把「启动器退出」一律当成「浏览器起不来」⇒ 白试 5 个端口后报
// 「浏览器调试端口不可用」，而浏览器其实好好地开着。
//
// 本文件钉住三件事：
//   ① waitForDevTools 区分「code=0 交棒」与「code≠0 真崩了」
//   ② launchOrReuse 在交棒时**接管**已有实例（而不是白试端口）
//   ③ 端口解析是纯函数（可直接单测）
//
// 纪律：**不拉起真实浏览器**（全部用注入的假依赖）。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { makeTempDir } = require("./tmp-helper");

const { _internals } = require("../lib/browser-login");
const { waitForDevTools, launchOrReuse, parseExistingBrowserPort, normalizePathArg } = _internals;

/** 假进程：启动器「立刻以 code 退出」。 */
function fakeProc(exitCode) {
  const p = new EventEmitter();
  p.exitCode = exitCode;
  p.killed = true; // 避免 killBrowser 真去 taskkill
  return p;
}

test("① 启动器以 code=0 退出 ⇒ 判定为「交棒」（handoff），不是「浏览器起不来」", async () => {
  await assert.rejects(
    () => waitForDevTools(45999, 1000, fakeProc(0)),
    (err) => {
      assert.equal(err.handoff, true, "code=0 必须标记为交棒，调用方据此去接管已有实例");
      assert.match(err.message, /code=0/);
      return true;
    }
  );
});

test("① 启动器以 code≠0 退出 ⇒ 真崩了，立刻失败（不标记交棒）", async () => {
  await assert.rejects(
    () => waitForDevTools(45999, 1000, fakeProc(1)),
    (err) => {
      assert.notEqual(err.handoff, true, "真崩溃不是交棒");
      assert.match(err.message, /浏览器进程已退出（code=1）/);
      return true;
    }
  );
});

test("② 交棒时 launchOrReuse 接管已有实例（不白试 5 个端口）", async () => {
  const dir = makeTempDir("bdp-browser-handoff-");
  let launches = 0;
  let portSeq = 9460;
  const deps = {
    getDevToolsVersion: async (port) => {
      if (port === 9466) return { Browser: "Chrome/158.0" };
      throw new Error("ECONNREFUSED " + port);
    },
    isPortAvailable: async () => true,
    launchBrowser: () => {
      launches++;
      return fakeProc(0);
    },
    waitForDevTools: async () => {
      const e = new Error("浏览器启动器已退出（code=0）");
      e.handoff = true;
      throw e;
    },
    randomPort: () => ++portSeq,
    findExistingPort: async () => 9466,
  };
  const res = await launchOrReuse(deps, {
    browser: "chrome.exe",
    profileDir: dir,
    maxAttempts: 5,
  });
  assert.equal(res.port, 9466, "必须接管已有实例的端口");
  assert.equal(res.attached, true);
  assert.equal(launches, 1, "只该试一次启动（接管成功就不该继续换端口）");
});

test("② profile 目录正在被用时，优先接管已有实例（压根不再启动浏览器）", async () => {
  const dir = makeTempDir("bdp-browser-inuse-");
  // Chrome 在运行时会留下 lockfile（Windows）
  fs.writeFileSync(path.join(dir, "lockfile"), "");
  let launches = 0;
  const deps = {
    getDevToolsVersion: async (port) => {
      if (port === 10926) return { Browser: "Chrome/158.0" };
      throw new Error("ECONNREFUSED " + port);
    },
    isPortAvailable: async () => true,
    launchBrowser: () => {
      launches++;
      return fakeProc(0);
    },
    waitForDevTools: async () => {
      throw new Error("不该走到这里");
    },
    randomPort: () => 10999,
    findExistingPort: async () => 10926,
  };
  const res = await launchOrReuse(deps, { browser: "chrome.exe", profileDir: dir });
  assert.equal(res.port, 10926);
  assert.equal(res.attached, true);
  assert.equal(launches, 0, "已有实例在跑时不该再启动浏览器");
});

test("② 没有已有实例且一直失败 ⇒ 仍然是明确的失败（EBDP_PORT_UNAVAILABLE）", async () => {
  const dir = makeTempDir("bdp-browser-fail-");
  const deps = {
    getDevToolsVersion: async () => {
      throw new Error("no devtools");
    },
    isPortAvailable: async () => true,
    launchBrowser: () => fakeProc(1),
    waitForDevTools: async () => {
      throw new Error("浏览器进程已退出（code=1）");
    },
    randomPort: () => 9500,
    findExistingPort: async () => 0,
  };
  await assert.rejects(
    () => launchOrReuse(deps, { browser: "chrome.exe", profileDir: dir, maxAttempts: 3 }),
    (err) => {
      assert.equal(err.code, "EBDP_PORT_UNAVAILABLE");
      assert.equal(err.tried.length, 3);
      return true;
    }
  );
});

test("③ 端口解析：从命令行里认出「同一 profile」的实例（引号/大小写/其它 profile）", () => {
  const cmdlines = [
    '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --remote-debugging-port=9466 --user-data-dir=C:\\Users\\x\\.bdp\\browser-profiles\\default --no-first-run',
    '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --type=renderer --remote-debugging-port=9466 --user-data-dir="C:\\Users\\x\\.bdp\\browser-profiles\\default"',
    '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --remote-debugging-port=10926 --user-data-dir=C:\\Users\\x\\.bdp\\browser-profile',
  ].join("\n");
  const port = parseExistingBrowserPort(cmdlines, "C:\\Users\\x\\.bdp\\browser-profiles\\default");
  assert.equal(port, 9466, "必须认出本 profile 的实例端口");
  assert.equal(
    parseExistingBrowserPort(cmdlines, "C:\\Users\\x\\.bdp\\browser-profile"),
    10926,
    "不同 profile 的实例不能串"
  );
  assert.equal(parseExistingBrowserPort(cmdlines, "C:\\Users\\x\\.bdp\\其它"), 0);
  assert.equal(parseExistingBrowserPort("", "C:\\x"), 0);
});

test("③ 路径归一：大小写与末尾分隔符不影响比较", () => {
  assert.equal(
    normalizePathArg("C:\\Users\\X\\.bdp\\browser-profiles\\default\\"),
    normalizePathArg("c:/users/x/.bdp/browser-profiles/default")
  );
});
