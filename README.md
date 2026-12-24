<div align="center">

# baiduwangpan-cli

**百度网盘 CLI — 全盘读写 · 免下载读取 · 群聊文件浏览/下载**

专为 AI Agent 设计的百度网盘命令行工具

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.16-brightgreen)](https://nodejs.org)
[![npm version](https://img.shields.io/npm/v/baiduwangpan-cli)](https://www.npmjs.com/package/baiduwangpan-cli)
[![npm downloads](https://img.shields.io/npm/dm/baiduwangpan-cli)](https://www.npmjs.com/package/baiduwangpan-cli)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-blue)]()
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)

</div>

---

## ✨ 特性

- **🗂️ 全盘访问** — 不受 `/apps/` 目录限制，读写网盘任意路径
- **📄 免下载读取** — 通过 HTTP Range 直接读取文件内容到 stdout，无需下载整个文件
- **👥 群聊文件浏览 + 下载** — 逆向 mbox API，列出群组、浏览群内分享库、搜索群文件，并支持**直接下载群文件到本地**（免转存）
- **🤖 Agent 友好** — 所有命令支持 `--json` 结构化输出，零解析成本
- **🔌 MCP 接入** — `bdp serve --mcp` 可作为 MCP 服务器运行（stdio 或 HTTP），工具描述与参数 schema 由客户端自动发现；23 个工具含移动/重命名/删除，Agent 可自主整理
- **🗂️ 内容整理** — `bdp organize` 按类型/年份/来源生成归类方案，默认只出计划不动文件
- **🌐 MCP over HTTP** — `bdp serve --mcp --http` 支持独立进程/远程 agent 接入（默认仅本机 + 令牌认证）
- **📚 结构化目录/搜索** — `ls` / `search` 的 `--json` 返回真正的结构化 `entries[]`，不再需要解析文本表格
- **🔤 编码自动识别** — UTF-8 / GBK / Big5 自动判别，中文古籍不再乱码，grep 不再静默漏检
- **🚦 可信的退出码** — 命令失败一定以非零退出码结束，Agent 不会把失败当成功
- **🔧 双模式** — 既是 CLI 工具，也可作为 Node.js 库 `require()` 使用
- **🔐 凭证安全** — 配置存储在 `~/.bdp/config.json`，不写入代码或日志；`bdp config` 默认脱敏
- **🧹 重复文件清理** — `bdp dedup` 先按 size 粗筛再按 md5 精算，自动破解百度的 md5 混淆
- **👁️ 全类型预览** — `bdp preview` 抽取 PDF 文本层（中文 CID 字体可还原）、ZIP 中央目录、DOCX/XLSX 正文
- **🔎 本地全文索引** — `bdp index` + `bdp ask`，中文二元分词 + SQLite FTS5，零外部依赖。
  索引**按 profile 隔离**（每个账号一份，互不串味）—— v1.15.0 起生效，
  升级后请**重新 `bdp index build`**（旧的 `<数据根>/index/default.db` 不会被自动复用）。
  索引状态分四档并**与查询结果分开**：`complete` / `stale`（过期，结果照给但标明来源已降级）/
  `empty` / `missing`（没得查，`total` 为 `null` 而不是 `0`）

## 📌 能力一览

| 能力 | 命令 | 说明 |
|:-----|:------|:-----|
| 列目录 | `bdp ls /` | 全盘任意目录 |
| 搜索文件名 | `bdp search "报告"` | 递归全盘搜索，支持 glob/正则 |
| **读取文件内容** | `bdp cat /文档/data.json` | 免下载，限 1MB |
| **读取前 N 行** | `bdp head -n 50 /文档/log.txt` | 免下载 |
| **读取后 N 行** | `bdp tail -n 30 /文档/log.txt` | 免下载 |
| **搜索文件内容** | `bdp grep "关键词" /文档/file.txt` | 免下载 |
| 预览文件 | `bdp peek /文档/report.pdf` | 类型检测 + 前 10 行 + md5/ctime |
| **全类型预览** | `bdp preview /文档/报告.pdf` | PDF 文本 / ZIP 目录 / DOCX / XLSX / 图片尺寸；单次读取上限 512 KiB，读不完时显式标 `truncated:true`（ZIP 另给 `declaredEntryCount`） |
| **查重复文件** | `bdp dedup /med` | 自动反混淆 md5，报告可释放空间 |
| **建立全文索引** | `bdp index build /中医` | 本地 SQLite FTS5，增量更新 |
| **检索内容** | `bdp ask "甘草配伍"` | 基于索引搜正文，不只搜文件名 |
| **内容整理** | `bdp organize /med --by type` | 按类型/年份/来源归类（默认只出计划） |
| **设置配置项** | `bdp config --set webTransport native` | 白名单校验，凭证类字段需用 `bdp login` |
| 下载 | `bdp get /文档/file.zip` | 保存到本地，**size 校验 + 断点续传** |
| 上传 | `bdp put ./file.txt /文档/` | 全盘任意位置 |
| 移动/重命名 | `bdp mv <src> <dst>` | 移动或重命名 |
| 拷贝 | `bdp cp <src> <dst>` | 网盘内复制 |
| 配额 | `bdp quota` | 总容量/已用/剩余 |
| 容量分析 | `bdp du [path]` | 递归统计目录大小，找空间大户 |
| 回收站 | `bdp recycle list/restore/clean` | 列出/还原/清空回收站 |
| 离线下载 | `bdp offline add <url>` | 百度服务器代下 |
| 分享管理 | `bdp share set/cancel` | 生成/取消分享链接 |
| **个人共享文件夹** | `bdp shared create/list/ls/members/invite/remove/put/get/cancel` | 普通文件夹右键“共享”，成员加入后共同管理文件 |
| 分享转存 | `bdp transfer <url> --pwd CODE --yes` | 登录后将整个分享转存到引擎当前网盘目录 |
| **列出群组** | `bdp groups` | 所有群聊 + gid |
| **群内分享库** | `bdp gshares <gid>` | 顶层分享目录 |
| **浏览群文件** | `bdp gls <gid> <fs_id>` | 分页 + 递归 |
| **搜索群文件** | `bdp gsearch <gid> "关键词"` | 按文件名搜索（缓存命中秒回） |
| **下载群文件** | `bdp gdownload <gid> <fs_id>` | **直接下载到本地，免转存**（逆向 sharedownload API） |
| 群目录树 | `bdp gtree <gid>` | BFS 构建目录树 |
| 群缓存管理 | `bdp cache [clear]` | 查看 / 清空会话缓存 |
| 列出我的分享 | `bdp share list` | 网页 API，绕过引擎 panic bug |
| 错误码释义 | `bdp error -3 [--json]` | 内置错误码字典（`--json` 返回结构化：code/codeText/name/description/severity/retryable/action；`--verbose` 附带 internalDetail） |
| **MCP 服务器** | `bdp serve --mcp [--http]` | stdio 或 HTTP 传输，23 个带 schema 的工具（含写操作） |

## 🚀 快速开始

### 1. 安装

```bash
npm install -g baiduwangpan-cli
```

安装时会尝试**自动下载** BaiduPCS-Go 引擎（镜像优先加速，国内也能装）。

> **完整性闸门（安全默认）**：下载的引擎会被当作可执行文件运行、并携带你的登录态，
> 所以 postinstall **必须**先拿到官方 release 的 sha256 才会下载；拿不到就**拒绝自动安装**
> 并打印补值指引（不阻断 `npm install`，包本身仍可用，只是没有引擎）。
>
> **信任根已内置**：`scripts/postinstall.js` 的 `EXPECTED_SHA256` 写死了官方 release
> v4.0.2 的 **8 个平台资产哈希**（windows-x64/x86、darwin-osx-amd64/arm64、
> linux-amd64/arm64/386、freebsd-amd64），来源三重交叉核对一致：
> ① 从官方 release 下载后本地实算；② 同址**二次独立下载**重算（8/8 逐位相同）；
> ③ 官方 release 页自己公示的 digest（8/8 与 ① 一致）。
> 资产名由 `SUPPORTED_TARGETS` 矩阵驱动（`getAssetName()` 从它取值），
> 因此「表里的 key」与「实际下载的名字」不可能对不上。
>
> 表外的平台（如 windows-arm64）属于**无法证明完整性** ⇒ 按安全默认拒绝自动安装。
> 若要装它，可临时注入官方哈希（hex 为 64 位小写）：
>
> ```bash
> # 通用注入（本次安装生效）
> BDP_PCS_SHA256=<hex> npm install -g baiduwangpan-cli
> # 平台精确注入
> BDP_PCS_SHA256_BAIDUPCS_GO_V4_0_2_WINDOWS_ARM64_ZIP=<hex> npm install -g baiduwangpan-cli
> ```
>
> 注意**不要**填镜像站算出来的值——那样等于把信任根交给镜像；必须是官方 release 原始产物的 sha256。
> 引擎也可手动放置（见下），CLI 会自动发现。

CLI 会自动发现引擎（包根固定路径或 `BaiduPCS-Go-v4.0.2-windows-x64/` 版本子目录），升级不会丢 `pcsPath` 配置。也支持手动克隆：

```bash
git clone https://github.com/NkAntony777/baiduwangpan-cli.git
cd baiduwangpan-cli
npm install        # postinstall 在拿到 sha256 时自动下载引擎，否则打印补值指引
npm link           # 全局注册 bdp 命令
```

> **依赖**: Node.js **22.16+（22.x）或 24+**（推荐 24）（`bdp index` / `bdp ask` 依赖内置 `node:sqlite` 的 **FTS5** —— Node **22.16.0** 起才内置 FTS5，Node 23.x 整条线都没有）和 `curl`（已在 Windows 10+ / macOS / 大多数 Linux 预装）

### 2. 配置认证

**方式一：浏览器自动登录（推荐）**

```bash
bdp login
```

自动启动 Chrome/Edge → 打开百度网盘登录页 → **手机扫码** → 在页面会话内验证登录 → 自动同步引擎。无需 F12。

扫码产生的新会话可能被百度限制为只能在原浏览器上下文中使用。因此 `bdp` 会保留专用 profile，并在登录后将浏览器最小化；PCS API 继续使用 BDUSS/STOKEN，网页和群聊 API 通过该浏览器的 CDP 会话调用。浏览器被关闭后，下次网页 API 调用会使用同一 profile 自动重启。

**方式二：手动凭证**

```bash
bdp login --bduss <你的BDUSS> --stoken <你的STOKEN>
bdp whoami  # 验证
```

<details>
<summary>📋 如何获取 BDUSS 和 STOKEN（手动方式）</summary>

1. 浏览器打开 [pan.baidu.com](https://pan.baidu.com) 并登录
2. 按 `F12` → **Application** → **Cookies** → `https://pan.baidu.com`
3. 找到 **BDUSS** 和 **STOKEN** 的值，复制

> ⚠️ STOKEN 必须在百度网盘页面获取（不是百度首页），值中应包含大写字母。

> 💡 推荐直接运行 `bdp login`，全程自动化，无需手动操作。

</details>

### 3. 开始使用

```bash
# 浏览网盘
bdp ls /
bdp search "中医"

# 免下载读取文件
bdp head -n 10 /文档/data.csv
bdp cat /文档/config.json

# 浏览群聊文件
bdp groups
bdp gshares 539478953581833690
bdp gls 539478953581833690 742474845517885
# 下载群文件到本地 (免转存)
bdp gdownload 539478953581833690 954615608563687 -o ./downloads
```

## 📜 版本沿革

历次版本的完整变更记录见 [CHANGELOG.md](CHANGELOG.md)。下面只列**至今仍然影响使用方式**的那些改动 —— 已经修好的历史 bug 不必占着 README 的篇幅。

| 主题 | 说明 |
|:-----|:-----|
| **统一响应信封** | 所有 `--json` 输出追加 `meta`（`command`/`version`/`profile`/`elapsedMs`），**只追加不改既有字段**；`--no-meta` 可关闭。返回**裸数组**的历史接口（`groups`/`gshares`/`--legacy-json`）不加；`share cancel --json` 自 1.16.0 起也是对象信封（`results` / `cancelled` / `failed` + `ok`，1.15.x 是裸数组） |
| **结构化错误码** | 错误码表抽到 `lib/error-codes.js`，CLI `bdp error --json` 与 MCP `bdp_error` 返回**同一份结构**；每条错误带 `severity`（`retryable`/`fatal`/`user-error`/`unknown`）与 `action`（建议的下一步） |
| **信封带成功标识** | `--json` 的**操作信封**顶层带 `ok`（成功 `true` / 失败 `false`），不必再靠「顶层字段名各不相同」猜成败；`bdp error` 是查表命令、返回的就是错误码描述本身，不带 `ok` |
| **结论与内部细节分层** | 每条错误码拆成 `description`（结论）与 `internalDetail`（实测记录/实现坑）。**默认只下发结论**；CLI `--verbose` / MCP `{"verbose":true}` 才给内部细节 |
| **提示注入防线** | 所有返回值都清洗控制字符与 Unicode 格式字符，正文类字段包上 `<untrusted_file>…</untrusted_file>` 边界标记；引擎原文字段 `raw` 包上 `<untrusted_engine_output>…</untrusted_engine_output>`（引擎会把远端文件名 / 错误文本原样回显，CLI `--json` / `--json-file` 与 MCP 同口径）；错误消息同样净化并中和伪标记 |
| **凭证默认脱敏** | `bdp config` / `bdp config --json` 默认对 BDUSS/STOKEN 脱敏（`"redacted": true`），仅 `--show-secrets` 才输出原值 |
| **失败不再伪装成功** | 引擎失败时退出码可能仍是 0，因此成功与否**只看输出文本**：`ls`/`get`/`put` 失败统一以退出码 1 结束，JSON 带 `{"error","errno"}`；`rm`/`rename`/`share set` 未确认即成功同样被堵 |
| **扫描全失败不再算成功** | `bdp index build` 每个目录都扫失败 ⇒ `ok:false` + 退出码 1 且**不刷新 `indexed_at`**；部分失败 ⇒ `status:"partial"`（`ask`/`doctor` 同步标 `partial`）。`bdp du` 扫描全失败同样报错（`size:0` 不代表目录是空的） |
| **索引新鲜度单一口径** | `doctor` / `ask` / `index status` / MCP `bdp_ask` 共用 `lib/index-store.js` 的 `indexHealth()`（meta 级「最近一次**完整**构建」的时刻），不再一个读行级、一个读 meta 级 |
| **size 口径显式标注** | `bdp ls` 的 `size` 取得到 web 权威字节数时是精确值（`sizeIsEstimate:false`），取不到就是**估算值**（`sizeIsEstimate:true` / `sizeSource:"engine-display"`）—— 不要拿估算值做「文件是否被篡改」的严格校验 |
| **落盘路径以 `savedPath` 为准** | `bdp put` 输出里的 `savedPath` 是**真实落盘路径**；引擎 stdout 那行「保存到网盘路径」实测会漏掉一层目录，bdp 已改写，照它去 `get` 不会扑空 |
| **md5 反混淆** | 百度返回的 md5 是混淆值 —— 同一内容在不同路径返回值不同，不解密就无法去重。算法移植自 BaiduPCS-Go 源码 |
| **编码自动识别** | UTF-8 / GBK / Big5 自动判别，中文古籍不再乱码，grep 不再静默漏检 |
| **二进制守卫** | PDF/zip/图片/音视频不再被当文本读取，直接报错并提示改用 `bdp get` |
| **Node 版本要求** | 需要 **Node.js **22.16+（22.x）或 24+****（`bdp index` / `bdp ask` 依赖内置 `node:sqlite` 的 FTS5；Node 22.16.0 起才内置 FTS5，23.x 整条线没有） |

### 并发与事件循环

引擎调用全部改为**异步 spawn**（此前 `spawnSync` 一次 `ls /` 冻结事件循环 594ms，MCP 单进程下所有并发请求全部排队，加速比只有 1.0×），**输出逐字节不变**。

**并发基准**（实测；**同一台机器、同一网盘账号**；改前 = `spawnSync`，改后 = 异步 spawn）：

| 并发数 | 改前 | 改后 |
|:---|:---|:---|
| 1 | 436ms | ~470ms |
| 2 | 869ms | 460ms |
| 4 | 1733ms | 441ms |
| 8 | **4047ms** | **554ms（7.3×）** |

> 事件循环也不再被冻结：8 并发期间定时器触发 **52 次**（改前**单次**调用就是 0 次）。

> v1.9.2 及更早版本的完整变更记录见 [docs/CHANGELOG-archive.md](docs/CHANGELOG-archive.md)。

## 📖 完整命令参考

### 网盘文件操作

```
bdp ls [path]                    列出目录
bdp search <keyword> [-p dir]    搜索文件名
                                  [--regex 正则] [--glob 通配符] [--any-word] [--exact]
bdp cat <path>                   读取文件内容 (免下载, 限 1MB)
bdp head [-n N] <path>           读取前 N 行 (默认 20)
bdp tail [-n N] <path>           读取后 N 行 (默认 20)
bdp grep <pattern> <path>        搜索文件内容
bdp peek <path>                  预览文件信息 + 前 10 行 (含 md5/ctime)
bdp preview <path>              多类型预览 (PDF文本/ZIP目录/DOCX/XLSX/EPUB/图片尺寸)
bdp dedup [path]                查重复文件 (自动反混淆md5) [--top N] [--depth N]
bdp dedup <path> --remove-duplicates --yes   删除重复副本 (走回收站, 可恢复)
bdp organize [path] --by type|year|source   内容整理归类 (默认只出计划)
                              [--target /归档] [--layout type-year] [--apply --yes]
bdp index build [path]          建立本地全文索引 [--include a,b] [--no-extract]
bdp index status                查看索引状态 (索引在 ~/.bdp/index/)
                              ⚠️ v1.15.0 起索引按 profile 隔离 —— 升级后需重新 bdp index build
bdp ask <查询>                  检索网盘正文 [--limit N] [-p dir] [--ext ext]
bdp get <path> [-o dir]          下载文件 (直链分块, size 校验, 断点续传；不改动已有的不同文件)
                                  [--resume] [--force] [--progress] [--no-verify-size] [--dry-run]
                                  <gid>:<fs_id> 形式自动走群文件直下
bdp put <local> <remote>         上传文件 [--dry-run]
bdp mkdir <path>                 创建目录
bdp rm <path>                    删除文件/目录 [--dry-run]
bdp mv <src> <dst>               移动/重命名文件/目录
bdp rename <path> <newName>      只改文件名 (默认 dry-run, --yes 才改名; 不能跨目录)
bdp cp <src> <dst>               拷贝文件/目录
bdp quota                        网盘配额 (总/已用/剩余)
bdp du [path]                   目录容量分析 (递归统计, --depth/--top/--concurrency)
bdp recycle list / restore <id>... / clean   回收站管理 (clean 不可恢复，需 --yes)
bdp offline add <url> [--path D] 离线下载 (百度服务器代下)
bdp offline list                 离线任务列表
bdp share set <path> [--pwd P]   创建分享链接 [--combined 输出带密码链接]
bdp share cancel <id>...         取消分享
bdp share list                   列出分享 (受 BaiduPCS-Go v4.0.2 引擎 bug 限制)
bdp shared list                  列出“共享给我的文件夹”
bdp shared create <own-dir> --yes 将已有普通文件夹设为共享并生成邀请链接
bdp shared put <local> <dir> --yes 上传到已共享目录（拥有者用真实路径，接收者用虚拟路径）
bdp shared get <file> [-o dir]   下载共享文件（首版单文件上限 32MiB）
bdp transfer <url> --pwd CODE    转存整个个人版分享（--yes 执行，--dry-run 仅展示计划）
bdp profile list / use <name>    多账号 profile 管理
bdp serve --mcp                 启动 MCP 服务器 (stdio) -- 23 个带 schema 的工具
bdp serve --mcp --http [--port N] [--host H] [--token T]  MCP over HTTP
                              (默认仅绑 127.0.0.1 + Bearer 令牌; /health 免令牌)
bdp serve --json                 只查看 MCP 模式信息，不启动服务 (信封标 started:false;
                              --mcp 不能与 --json 同用: stdout 是 JSON-RPC 通道)
bdp config --set <key> <value>  设置配置项 (白名单: webTransport/maxBytes/ua/pcsPath)
bdp doctor                       健康检查 (登录/配置/引擎/索引新鲜度; ok=false 时退出码 1)
bdp help [command]               帮助总览 / 单命令详情 (--json 结构化输出)
```

### 群聊文件操作

```
bdp groups                       列出所有群组
bdp gshares <gid> [--no-cache]    列出群内分享库 (自动游标翻页)
bdp gls <gid> <fs_id> [--page N] [--page-size N] [--from-uk X] [--msg-id Y]
                                  [--parent-fs-id Z] [--no-cache]   浏览分享库内容
bdp gtree <gid> [--depth N] [--concurrency N] [--max-nodes N]
                                  [--max-pages N] [--max-requests N] [--no-cache]   构建群目录树
bdp gsearch <gid> <keyword>      搜索群文件名 (全量遍历目录)
                                  [--page N] [--limit N] [--depth N] [--concurrency N]
                                  [--max-pages N] [--max-requests N] [--no-unique]
                                  [--all|--all-results] [--timeout N] [--save-partial]
                                  [--any-word] [--exact] [--no-cache]
bdp gdownload <gid> <fs_id>...   直接下载群文件到本地 (逆向 /api/sharedownload, 免转存)
                                  单文件直下；多个 fs_id（同消息）自动 zip 打包下载
                                  [-o dir] [--filename NAME] [--from-uk X] [--msg-id Y] [--no-cache]
bdp cache [clear]                查看 / 清空会话缓存 (~/.bdp/cache/)
bdp error <code> [--json]       解释错误码 (结构化: code/codeText/name/description/severity/retryable/action)
bdp error --list [--json]       列出全部已知错误码
```

> **群文件下载限制说明**（实测，2026-08）：
> - 单文件 ≤ ~20MB：直接下载 ✅
> - 同消息多文件：zip 打包下载 ✅（总包 ≤ ~100MB）
> - 大文件（> ~100MB）：网页端受百度限制（单文件加密 / zip 报 `31090 package is too large`），需用官方客户端；转存接口已被百度下线（`errno=-10`）
> - 详见 `docs/group-download-final-verdict.md`

### 通用选项

> 当前共 **41** 条 CLI 命令、**23** 个 MCP 工具、**23** 个内置错误码（15 条 errno / MCP 侧错误码 + 8 条离线下载任务状态）。

### 个人版共享文件夹（右键“共享”）

```bash
bdp mkdir /协作资料
bdp shared create /协作资料 --yes --json
bdp shared members /协作资料 --json
bdp shared invite /协作资料 --yes --json
bdp shared put ./note.txt /协作资料 --yes
# 另一个账号接受邀请后，使用自己 shared list 返回的原始路径：
bdp shared list --json
bdp shared ls '/<share>123-456' --json
bdp shared put ./note.txt '/<share>123-456' --yes
bdp shared get '/<share>123-456/note.txt' -o ./downloads
```

该命令使用个人版 `/sharedir` 接口，对应“共享给我的文件夹”，不创建团队空间。拥有者使用自己的真实共享路径；接收者使用列表返回的 `/<share>拥有者UK-目录FID` 路径。成员通过邀请链接加入，`shared remove <own-dir> <uk> --yes` 移除授权但保留文件，`shared cancel <own-dir> --yes` 取消共享。首版不提供未确认存在的独立只读/编辑角色参数。

写操作需要确认，`--dry-run` 不请求接口；下载也支持 dry-run。上传和下载当前只支持不超过 **32MiB 的单个文件**，已有同名文件不覆盖；没有目录递归、断点续传或 MCP 工具。推荐先用 `bdp login` 建立浏览器登录态。API 和限制的证据见 [个人共享文件夹实现记录](docs/rfcs/collaborative-folders.md)。
`bdp transfer` 支持完整的 `/s/1...` 或 `/share/init?surl=...` 个人版链接，以及 URL 自带的 `?pwd=...`（显式 `--pwd` 优先）。需要先用 `bdp login` 登录引擎；提取码必须是四位字母数字（**本 CLI 的安全限制**：引擎 v4.0.2 只校验长度是否为 4），无提取码分享暂不支持。**引擎必须是 BaiduPCS-Go v4.0.2+**：v4.0.1 有上游缺陷 #534 —— 百度反爬会把分享页弹成不含 `loginstate` 的页面，引擎因而误报「请确认登录参数中已经包含了网盘STOKEN」（与你的 STOKEN 无关）。CLI 在转存前会检查引擎版本，过旧时直接给出升级指引。它保存整个分享到 **BaiduPCS-Go 当前网盘工作目录**，不修改该目录设置、不提供覆盖开关、不下载到本地；同名冲突和目录存在性由引擎处理。`--dry-run` 只校验参数并展示计划，不联网检查链接、提取码或登录态。首版仅提供 CLI，不包含企业版分享、匿名下载或 MCP 工具。

```
--json                           JSON 结构化输出 (Agent 友好)
--json-file <path>               JSON 写入文件 (UTF-8, 绕开控制台编码)
--verbose                        进度/日志只写 stderr（bdp error：附带 internalDetail）
-n <N>                           行数 (head/tail, 默认 20)
-p <path>                        搜索路径 (search, 默认 /)
-i                               忽略大小写 (grep)
-N                               显示行号 (cat/grep)
-o <dir>                         输出目录 (get)
--resume                         接着已有的目标文件续传 (get；先核对内容。bdp 自己的分片自动续传，无需此参数)
--force                          覆盖重下 (get；新文件完整后才替换旧文件)
--progress                       显示实时进度 + 速度 (get，stderr)
--no-verify-size                 关闭下载后 size 校验 (get；默认开启)
--regex / --glob                 搜索模式: 正则 / 通配符 (search)
--any-word                       空格分隔关键词命中任意一个 (search/gsearch)
--exact                          整名精确匹配 (search/gsearch)
--pwd <P>                        分享提取码 (share set)
--combined                       输出带提取码的分享链接 (share set)
--dry-run                        模拟执行不落盘 (get/put/rm/dedup)
--profile <name>                 切换账号 profile (全局参数，命令前/后均可)
--page <N>                       页码 (gls/gsearch, 默认 1)
--page-size <N>                  每页条数 (gls, 默认 50, 最大 100)
--limit <N>                      每页条数 (search/gsearch 默认 50；ask 默认 20)
--depth <N>                      递归深度 (gsearch 默认 1 / gtree 默认 2 / du 默认 3 / dedup 默认 12)
--concurrency <N>                并发扫描数 (gsearch/gtree 默认 4，1-8；du/dedup 默认 8；get 分块默认 3)
--max-nodes <N>                  树节点上限 (gtree, 默认 2000)
--max-pages <N>                  单目录最大页数 (gsearch/gtree, 默认 50, 100 条/页)；preview 为 PDF 解析页数上限 (默认 200)
--max-requests <N>               单命令请求预算 (gsearch/gtree, 默认 400, 防限流)
--from-uk <X> / --msg-id <Y>     分享来源参数 (gls 子目录)
--parent-fs-id <Z>               父目录 fsId (gls, errno=-3 时回退用)
--no-unique                      保留不同 msgId 的重复项 (gsearch)
--all, --all-results             忽略分页获取全部结果 (gsearch; 不限时, 慢但完整)
--timeout <N>                    超时秒数，到点返回已扫到的部分结果 (gsearch; 0=不限时, 默认 0)
--save-partial                    未完整时自动把已搜到的结果存为 JSON 并打印路径 (gsearch; 配 --json-file 时写该文件)
--any-word                        空格分隔关键词命中任意一个即可 (gsearch; 默认=全部命中 AND)
--exact                           按文件名精确匹配，忽略路径前缀 (gsearch; 大小写不敏感)
--no-cache                       禁用会话缓存 (gsearch/gtree/gshares/gls)
```

> **全局选项位置自由**：`--json` / `--verbose` / `--no-meta` / `--legacy-json` / `--profile <name>` /
> `--json-file <path>` 都可以放在**命令之前**，也可以放在命令之后，布尔开关与带值选项**可任意交错**
> （如 `bdp --json --profile x error -3`）。带值选项的取值**不能以 `-` 开头**（`-x` 和 `--json` 都不行）—— 否则报错退出 1。
>
> **只给开关不给命令 → 退出码 1**：`bdp --json`（给了全局选项但没给命令）会报「缺少命令」并**退出码 1**，
> `--json` 下返回 JSON 错误体。裸跑 `bdp`（一个参数都不给）仍打印帮助并**退出码 0**。
>
> **同步引擎路径：已清零**（v1.11.0，v1.11.1 经四路审核复核）—— 此前 15 条命令走同步引擎
> （`spawnSync` 冻结整个事件循环，引擎挂死 = MCP 服务器整体不可用）。现已全部改为异步 spawn，
> 写操作不再冻住事件循环。读操作默认 120s、写操作 600s；登录时同步引擎凭证单独限 30s。
> 到点会杀掉该子进程，只有这一次调用失败。

> **curl 也不再冻住事件循环**（v1.11.3）：`webTransport=curl` 的 Web API / Range、群文件下载、预览 HEAD 兜底都改成异步 spawn。
> 下载时限仍是单文件约 3600s、打包约 7200s，但只占一次调用，不再卡住整个进程。
> Windows 交互终端启动时仍会同步查一次代码页（chcp），耗时可以忽略。

> **MCP 并发闸门**：stdio 与 HTTP 的并发工具调用默认上限 **4**（`BDP_MCP_MAX_CONCURRENCY`）。
> 没设置或不是数字 → 4；设成 0 或负数 → 1。
> 计费口径是**槽位数**：普通工具占 1 个槽；`bdp_dedup` / `bdp_organize` 会按内部 worker
> 并发数计费（默认 4、上限 16，可用参数 `concurrency` 显式指定）——因为它们各自会扇出
> 多个 `BaiduPCS-Go` 进程，只按"一次调用 = 一个槽"算会让实际并发远超闸门设定，
> 从而触发百度 API 风控（errno=-3）。`ask` / `quota` 不扇出，各占 1 个槽。

### get 下载可靠性（v1.2.0）

`bdp get` 已从裸跑 BaiduPCS-Go 升级为**直链分块下载 + 三重保障**（实测，2026-08）：

```
bdp get /文档/大文件.zip                 # 下载到当前目录，自动 size 校验
bdp get /文档/大文件.zip -o ./dl         # 下载到指定目录 (自动创建)
bdp get /文档/大文件.zip --resume        # 接着旧版 bdp 留下的半截目标文件续传（先核对内容）
bdp get /文档/大文件.zip --force         # 已有文件时覆盖重下
bdp get /文档/大文件.zip --progress      # 实时进度 + 速度 (stderr)
bdp get /文档/大文件.zip --json          # JSON 元信息: {path, localPath, size, md5, remoteMd5,
                                         #   md5Match, md5Obfuscated, dlinkExpiry, verified,
                                         #   skipped, resumed, avgSpeedBps}
```

- **size 校验**（默认开启，`--no-verify-size` 可关）：下载后比对远端/本地字节数，0 字节或大小不符即报错并**保留分片**，目标文件不动
- **断点续传**：curl 有界 Range 分块下载（4MB/块，实测部分 CDN 节点只接受 ≤5MB 的有界 Range，无界请求会 403），每块失败自动**换新 dlink 重试**；中断后重跑同一命令即从断点继续
- **未完成的内容写在分片文件里**：同目录的 `.bdp-part-<指纹>`，指纹绑定远端路径、大小与远端 md5，完整后才换名到目标。自动续传**只认这种分片**；放弃的下载可以直接删掉它
- **已有的目标文件不会被自动改动**：大小与远端一致 ⇒ 跳过；不一致 ⇒ 报错（`--dry-run` 显示 `action:"conflict"`）。`--resume` 先把已有内容的最后 ≤4MB 与远端比对，一致才接着下，不一致则拒绝；`--force` 重下，旧文件保留到新文件完整为止
- **并发分块**：大文件（>32MB）默认 3 路并发分块（`--concurrency 1` 可回串行）。实测百度对非 SVIP 是**账号级限速**，并发无法突破总量限速，但多 CDN 节点并行能提升稳定性（坏节点/单连接抖动不影响整体）
- **md5 软校验**：百度 `/api/list` 返回的 md5 是**混淆键**（含 `o`/`t` 等非 hex 字符，非内容哈希），无法作为完整性依据；CLI 计算本地 md5 供流水线比对，`md5Obfuscated:true` 标注远端不可信
- **默认保存位置**：`-o` 指定目录，否则当前目录（与 `gdownload` 一致）
- 目录下载 / 获取 dlink 失败等边界场景自动回退 BaiduPCS-Go 引擎（无校验/续传）
- **远端路径不存在 ⇒ 明确失败**：`{"ok":false,"errno":31066}` + **退出码 1**
  （引擎此时退出码仍是 0、stdout 只有「数据总量: 0B」—— 此前会被报成成功）
- **`verified` 在所有分支都有定义**：直链下载且校验通过为 `true`；
  引擎回退 / `--dry-run` / 群文件直下为 `false`（这三条分支不做 size/md5 校验）

### 多账号 profile（v1.3.0）

多个百度账号切换，认证字段按 profile 隔离（pcsPath/ua 等配置保持全局）：

```
bdp --profile svip login --bduss X --stoken Y   # 登录到 svip profile（**建号 + 登录**，同时同步引擎）
bdp profile list                                 # 列出所有 profile
bdp --profile svip quota                         # 用 svip 账号执行命令（profile 必须**已存在**）
bdp login --profile 备份 ...                     # --profile 也可放命令后
bdp profile unset                                # 切回全局账号

> **profile 语义**：`--profile <名>` 只接受**已存在**的 profile —— 名字拼错会直接报错
> （不再静默新建并激活一个空 profile，那样所有命令其实还在用全局账号）。
> 要新建账号用 `bdp --profile <名> login --bduss … --stoken …`。
> 每个 profile 还有**独立的引擎配置目录**（`<配置目录>/engine/<profile>`），
> 引擎账号随 profile 隔离 —— 写操作不会再打到别的账号上。
```

- 存储在 `~/.bdp/config.json` 的 `profiles` + `activeProfile` 字段；无 profile 时行为与旧版完全一致
- `bdp whoami` 会显示当前 profile

### 容量管理（v1.6.0）

网盘容量见底时的排查三件套（百度无服务端目录大小接口，`du` 走 /api/list 并发遍历）：

```
bdp quota                          # 总/已用/剩余（实测 99.78% 时优先排查下面两项）
bdp recycle list                   # 回收站：删除的文件保留 60 天仍占容量，先看这里
bdp recycle restore <fs_id>...     # 还原误删
bdp recycle clean --yes            # 清空回收站释放容量（不可恢复，非交互环境必须加 --yes）
bdp du /                           # 顶层目录容量分布（找空间大户）
bdp du /玄学 --depth 5 --top 20    # 深扫指定目录（深度封顶的子目录标 [深度封顶]）
bdp du / --json                    # JSON 输出（Agent 可解析）
```

> 注意：`du` 全盘扫描较慢（API 限制，深度 4 全盘约 10 分钟），建议先顶层后深扫；若 quota 已用量与全盘可见内容差距巨大，优先怀疑**百度扩容/福利空间到期**（总量缩水，历史总量需在网页端空间明细核实）。

## 🤖 Agent 集成示例

所有命令支持 `--json` 输出，适合 AI Agent 直接调用和解析。**Agent 运行时发现用法**：

```bash
bdp help --json                # 全部命令的 usage/desc/options/examples（结构化）
bdp help get --json            # 单个命令的完整定义
bdp help gsearch --json        # 群搜索的全部选项
```

```bash
# Agent 获取群组列表 (JSON)
bdp groups --json
# → [{"gid":"539478953581833690","name":"国学文化SVIP13",...}]

# Agent 读取文件内容 (JSON)
bdp head -n 5 /文档/data.csv --json
# → {"path":"/文档/data.csv","lines":5,"content":["header","row1","row2",...]}

# Agent 搜索群文件 (JSON)
bdp gsearch 539478953581833690 "倪海厦" --json
# → [{"name":"N 倪海厦","path":"/全店svip200位大师课(共16T)/N 倪海厦","isDir":true,...}]
```

### 作为 Node.js 库使用

```javascript
const { pan, group } = require('baiduwangpan-cli');

// 免下载读取文件
const content = pan.cat('/文档/data.json');

// 搜索群聊文件
const results = await group.searchFiles('539478953581833690', '倪海厦');
```

## 🏗️ 架构

```
┌─────────────────────────────────────────────────────┐
│                    Agent / 用户                      │
├─────────────┬───────────────────────────────────────┤
│   CLI 模式  │            库模式 (require)            │
│  bdp <cmd>  │     const {pan, group} = require()    │
├─────────────┴───────────────────────────────────────┤
│                   bin/bdp.js                         │
│              (统一命令解析 + 路由)                    │
├──────────────────┬──────────────────────────────────┤
│    lib/pan.js    │         lib/group.js             │
│   全盘文件操作    │   群聊文件浏览 + 下载             │
├──────────────────┼──────────────────────────────────┤
│  BaiduPCS-Go     │  lib/http.js (curl / browser)    │
│  (BDUSS 认证)    │     mbox API (逆向)              │
│  locate → dlink  │     /mbox/group/listshare        │
│  upload/download │     /mbox/msg/shareinfo          │
│                  │     /api/sharedownload → dlink   │
├──────────────────┴──────────────────────────────────┤
│              百度网盘 CDN / API                      │
└─────────────────────────────────────────────────────┘
```

### 免下载读取原理

```
bdp cat /文档/报告.txt
    │
    ├── BaiduPCS-Go locate /文档/报告.txt
    │       → 获取 CDN 直链 dlink (有效期 8h)
    │
    ├── curl -r 0-1048575 <dlink>
    │       → HTTP Range 请求，只读取前 1MB
    │       → 百度 CDN 返回 206 Partial Content
    │
    └── stdout 输出文件内容
            → Agent 直接读取，无需下载整个文件
```

### 群聊 API 链路（逆向 `/mbox/`）

```
bdp groups                          bdp gshares <gid>
    │                                   │
    ├── /mbox/group/list                ├── /mbox/group/listshare
    │   → 获取全部群组 (gid)             │   → 获取分享库 (msg_id + from_uk + fs_id)
    │                                   │       └ has_more=1 时按 last_msg_time 游标翻页
    └───────────────────────────────────┘
                ↓
        bdp gls <gid> <fs_id>       bdp gsearch <gid> "关键词"
                │                        │
                ├── /mbox/msg/shareinfo  ├── 全量遍历: shareinfo 自动翻页 (每页上限 100)
                │   → 浏览文件/子目录     │   → 目录级并发扫描 + 磁盘缓存
                ↓                        ↓
            文件列表 (名称/大小/类型/fs_id)    匹配结果
```

**逆向实测结论（2026-08）**：

- 群聊文件**没有服务端搜索接口**（`listshare`/`shareinfo` 的 `key`/`keyword` 参数被忽略，`/api/search` 不支持群维度）——网页端搜索同样是客户端遍历，`gsearch` 走的是同一条路。
- `shareinfo` 每页**硬上限 100 条**（`num>100` 不返回更多），`page` 翻页可用 → `gsearch`/`gtree` 自动全页遍历，不再漏数据。
- 高频调用会触发限流，表现为 `errno=-3`、**self-echo**（`errno=0` 但返回目录自身）、或空列表；工具自动退避重试、连续限流停止扫描，重跑命令即续扫（`--max-requests` 可控制单命令请求预算，默认 400）。
- 群文件路径可能含**非法百分号编码**（裸 `%`），直接 `decodeURIComponent` 会抛 `URIError` 报废整个目录 → 已改为安全解码。
- `gsearch`/`gtree`/`gshares` 默认启用**磁盘会话缓存**（目录 30min / 分享 5min，`~/.bdp/cache/`，`--no-cache` 关闭、`bdp cache clear` 清理）——重复搜索秒回，深扫续扫收敛。

## 🏠 源仓是唯一来源

本仓同时存在于两处：

| 位置 | 角色 |
| --- | --- |
| `<repo>`（本仓根） | **源仓（唯一来源）** —— 所有改动落这里 |
| `%APPDATA%\npm\node_modules\baiduwangpan-cli` | npm 全局安装副本 |

**流程**：改源仓 → 跑一次同步脚本 → 全局副本即最新。

```powershell
powershell -ExecutionPolicy Bypass -File scripts\sync-global.ps1
```

- 脚本**字面量绝对路径**、可**重复运行**（幂等）、可**自检**（逐文件 SHA256 比对，不一致就报告而不是静默跳过）。加 `-CheckOnly` 只自检不复制。
- **不联网、不 `npm install` / `npm update`** —— 只做逐文件复制。
- **为什么需要它**：`npm update` / 重装会**覆盖**全局副本里的补丁。本仓的修复（例如测试临时目录不再漏，见 [docs/tmp-leak-fix.md](docs/tmp-leak-fix.md)）都住在源仓里，全局副本随时可能被重装冲掉 ⇒ 每次重装后跑一次本脚本即可恢复。

## 📁 项目结构

```
baiduwangpan-cli/
├── package.json              # npm 配置 (bin: bdp，唯一入口)
├── bin/
│   └── bdp.js                # CLI 入口 (统一命令解析 + 命令注册表)
├── lib/
│   ├── index.js              # 库导出
│   ├── config.js             # 配置管理 (~/.bdp/config.json，含多账号 profile)
│   ├── http.js               # 网页 API 双传输 (curl / browser)
│   ├── browser-login.js      # 浏览器登录、持久 profile 与 CDP 请求
│   ├── pan.js                # 网盘操作 (BaiduPCS-Go 桥接 + 直链分块下载)
│   ├── group.js              # 群聊操作 (逆向 mbox API)
│   ├── pcs-extra.js          # 引擎扩展命令 (mv/cp/quota/offline/share)
│   ├── name-match.js         # 文件名匹配 (glob/正则/AND/OR)
│   ├── table.js              # pcstable 表格解析 (CJK 显示宽对齐)
│   ├── file-type.js          # 二进制文件类型识别 (魔数)
│   ├── mcp.js                # MCP 服务器 (stdio + HTTP, JSON-RPC 2.0)
│   └── console.js            # Windows 控制台编码兜底 (chcp 65001)
├── test/                     # Node.js 回归测试
├── skills/
│   └── baiduwangpan/         # Agent Skill 源文件 (SKILL.md + reference + scripts)
└── baiduwangpan-skill.zip    # Agent Skill 打包 (Releases 附件)
```

> **唯一入口**：`bdp` 命令（`bin/bdp.js`）。历史原型 `bdp.py` / `bdp.js` / `bdp-group.js` 已删除（git 历史可查），避免多入口行为不一致。Agent 不确定命令用法时用 `bdp help <命令> --json` 查询。

## 🤖 Agent Skill 使用

本仓库附带一个标准格式的 Agent Skill，让 Claude Code / Codex / OpenClaw / Cursor 等 Agent 通过自然语言操作百度网盘。

### 安装 Skill

从 [Releases](https://github.com/NkAntony777/baiduwangpan-cli/releases) 下载 `baiduwangpan-skill.zip`，或直接复制仓库 `skills/baiduwangpan/` 文件夹：

```bash
# 各平台 skills 目录
~/.claude/skills/            # Claude Code
~/.codex/skills/             # Codex CLI
~/.config/opencode/skills/   # OpenCode
# 或对应 Agent 的 skills 目录
```

### Skill 使用

Agent 加载 skill 后，自然语言即可驱动（skill 会自动触发）：

```
用户: 看看我网盘里有什么
用户: 在群里找倪海厦的资料
用户: 读一下 /文档/data.csv 前几行
用户: 搜索网盘里所有报告文件
```

skill 会自动执行 `bdp` 命令并返回结构化结果（含 `--json` 输出）。

### Skill 内容

```
skills/baiduwangpan/
├── SKILL.md                      # 技能定义（触发规则 + 命令规范 + 安全边界）
├── reference/
│   ├── commands.md               # 完整命令参考
│   ├── authentication.md         # 凭证获取与配置
│   ├── examples.md               # Agent 使用示例 + JSON 输出格式
│   └── troubleshooting.md        # 故障排查
└── scripts/
    ├── setup.sh                  # macOS/Linux 自动安装
    └── setup.ps1                 # Windows 自动安装
```

## ⚠️ 注意事项

- **BDUSS 有效期**：Cookie 会过期，失效后重新执行 `bdp login`
- **下载限速**：非 SVIP 用户下载受百度限速策略限制
- **cat 限制**：为防止误读超大文件，`cat` 默认限制 1MB，可通过 `BDP_MAX_CAT_BYTES` 环境变量调整
- **群聊文件**：群聊 API 为逆向获取，可能随百度服务端变更而失效
- **share list**：v1.7.0 起改走网页 API（BaiduPCS-Go v4.0.2 引擎的 `share list` 有 panic bug，网页 API 正常）
- **rm 高危**：非交互环境（Agent/管道）执行 `bdp rm` 必须显式加 `--yes`，否则拒绝执行并返回退出码 1；交互终端会弹 y/N 确认
- **config 脱敏**：`bdp config` / `bdp config --json` 默认对 BDUSS/STOKEN 脱敏（`"redacted": true`），仅 `--show-secrets` 才输出原值
- **du 的 size 可能偏小**：百度没有服务端目录大小接口，`du` 靠递归求和，默认只扫 3 层；JSON 里 `partial: true` 表示因深度封顶而不完整，**实际占用以 `bdp quota` 为准**
- **PowerShell 中文乱码**：CLI 启动时自动 `chcp 65001`（仅 TTY 且非 UTF-8 代码页时），中文正常显示；管道/重定向场景无副作用
- **1.1.0 升级**：若引擎丢失（postinstall 网络失败），CLI 会自动发现 `BaiduPCS-Go-v*` 版本子目录中的二进制；config 里失效的绝对 `pcsPath` 也会自动回退到自动发现，无需手改配置

## 🔒 安全模型

### 1) 引擎二进制必须过 sha256

`postinstall` 会从 4 个公开镜像 + GitHub 下载 `BaiduPCS-Go` 的 release zip。这些镜像
**是无认证的公开 CORS 代理**，任何人都能让它返回任意内容 —— 而下载到的二进制会被
spawn 并携带你的 BDUSS/STOKEN。所以：

- 期望 sha256 写死在 `scripts/postinstall.js` 的 `EXPECTED_SHA256`（信任根，**已内置 8 个平台**）；
- **镜像只是加速渠道**，它的产物同样要过同一个校验；
- **期望值缺失 = 拒绝安装**（安全默认），校验不通过立即删除文件并中止，绝不复制到包根；
- 资产名由 `SUPPORTED_TARGETS` 矩阵驱动 —— 表里的 key 与 `getAssetName()` 产出的名字**不可能对不上**。

临时注入（表外的平台，或自建镜像）：

```bash
# 官方 release 下载后算 sha256（Windows 用 certutil -hashfile <zip> SHA256）
sha256sum BaiduPCS-Go-v4.0.2-windows-x64.zip

# 临时注入（本次安装生效，不改代码）
BDP_PCS_SHA256=<64位hex> npm install
BDP_PCS_SHA256_BAIDUPCS_GO_V4_0_2_WINDOWS_X64_ZIP=<64位hex> npm install   # 平台精确
```

### 2) MCP HTTP 端点的鉴权面

| 项 | 口径 |
|:--|:--|
| 令牌传递 | **只认** `Authorization: Bearer <token>`；`?token=` 已移除（URL 会进 access log / 浏览器历史 / Referer / 终端 history） |
| Bearer scheme | 大小写不敏感（RFC 7235） |
| 跨源 | Origin 白名单 `BDP_MCP_ALLOWED_ORIGINS`（逗号分隔）；**默认空 = 拒绝一切带 Origin 的请求**；curl/SDK 不带 Origin 不受影响 |
| Content-Type | 强制 `application/json`（挡掉不触发 CORS 预检的 text/plain 简单请求） |
| 路由 | **精确** `POST /mcp`（`/mcpANYTHING` 不再放行） |
| 请求体 | 上限 8MB（按字节），读之前先占并发槽位（占不到直接 503）；`requestTimeout` / `headersTimeout` 已设置 |
| 令牌落盘 | `--token-file` 单独 0600 文件；`--json-file` 场景令牌**不进 JSON**（自动写 `<jsonFile>.token`） |

### 3) 凭据不会进子进程命令行

- **curl 侧**：所有 header（含 `Cookie: BDUSS=…; STOKEN=…`）经 `curl --config -`
  从 **stdin** 传入，argv 里只剩 `--config -`。
- **引擎侧（已知残余风险）**：`BaiduPCS-Go login` 只接受 `-bduss=/-stoken=` 命令行参数
  （已核对 `login --help`：没有 stdin / 环境变量 / config 路径入口）。因此在 `bdp login`
  执行的那几百毫秒内，同机其他用户仍可能从进程列表读到 Cookie。
  缓解：① 只在 `bdp login` 这一条命令里发生，登录成功后引擎自己持久化；
  ② 超时压到 30s 且登录成功即退出；③ 日常所有网络请求走上面的 stdin 通道。
  > **手动登录同样会同步引擎**（`bdp login --bduss … --stoken …` 也会调引擎 `login`）——
  > 否则手动登录后所有引擎类命令（ls/search/get/put/mv/rm…）都会因「引擎未登录」而失败。
  > 因此上面的残余风险**同样适用于手动登录**：凭证会短暂出现在引擎子进程的 argv 里。

#### 已知残余风险：登录时凭证会短暂出现在引擎子进程 argv（上游限制，本仓无法消除）

这是**上游引擎的限制**，不是本 CLI 的选择：`BaiduPCS-Go v4.0.2` 的 `login` 子命令
只接受 `-bduss=` / `-stoken=` 形式的**命令行参数**（已核对 `login --help`：
仅 `--username/--password/--bduss/--ptoken/--stoken/--cookies` 六种入参，
**没有** stdin、环境变量或 config 路径入口）。引擎因此**不接受**通过 stdin/env
传凭证 —— 本仓无法把这条路径改成无痕。

| 触发方式 | 凭证出现在 argv 的时间窗 | 说明 |
|:--|:--|:--|
| `bdp login`（浏览器扫码） | 引擎 `login` 子进程存活期间（通常几百毫秒） | 扫码拿到的凭证要写进引擎自己的账号态 |
| `bdp login --bduss … --stoken …`（手动） | 同上 | **手动登录同样走引擎 `login`** ⇒ 同样会短暂出现在 argv 里 |

**缓解措施**（本仓能做的都做了）：

1. **只在登录命令里出现** —— 凭证只在 `bdp login` 这一条命令的子进程 argv 里存在；
   日常所有网络请求走 stdin 通道（`curl --config -`），argv 里只剩 `--config -`。
2. **超时即退** —— 引擎登录子进程超时压到 **30s**；登录成功后引擎自己把账号态
   持久化到 `pcs_config.json`，后续命令**不再携带凭证**。
3. **别在共享机器上登录** —— 多用户机器上，进程列表对同机用户可见；
   若机器不共享，请在**自己的**机器上完成一次 `bdp login`。
4. **自查手段** —— 怀疑时用系统进程列表工具（Windows: `tasklist /v`、
   Linux/macOS: `ps auxww | grep BaiduPCS-Go`）确认没有残留的引擎进程。

> 现状：**这是已知且未消除的风险**（上游限制）。本仓不做「假装没有」的表述 ——
> 既没有把 argv 换成 stdin 的能力（引擎不支持），也不隐瞒这条路径。

### 4) 文件权限

`~/.bdp/config.json`、令牌文件、`--json-file` 产物、群会话缓存都按 0600 写。
**Windows 上 `mode: 0o600` 不收紧 ACL**（只影响只读位），所以写入后额外调
`icacls <file> /inheritance:r /grant:r <user>:F` 断开继承、只保留当前用户。
若收紧失败，`bdp` 会在 stderr 给出告警（**不再静默吞掉**）。

配置文件是「写临时文件 → rename」的原子写，**rename 不会带 ACL** —— 所以收紧动作
发生在**临时文件**上（rename 后 ACL 一并带过去），并且每次写入后都会按文件身份
（inode + mtime + size）重新核对：**同进程里第二次写配置也不会退回继承态**。

### 5) 破坏性操作的护栏

| 操作 | 护栏 | 为什么 |
|:--|:--|:--|
| `bdp rm /` | **拒绝删网盘根目录** | 删根不是「删一个目录」—— 它让整个网盘在当前账号视图里空掉，且无法撤销 |
| `bdp put` / `bdp shared put` | **拒绝上传凭证/身份类文件与目录**：按文件名（`config.json`、`.env`、`.npmrc`、`id_rsa`、`.git-credentials`、`pcs_config.json` …）和按位置（`~/.bdp` 的凭证、引擎默认配置目录、`.ssh`、`.gnupg`、云/gh 凭证、浏览器数据、`~/.bashrc` 等 shell 启动文件）；符号链接按真实位置判。上传目录时递归检查，含任意一项就整体拒绝（目录里的普通 `config.json` 放行，除非含 BDUSS/STOKEN） | 上传 = 复制到**可被分享**的网盘，等于凭证外泄 |
| `bdp get` / `gdownload` / `shared get` | **拒绝写入凭证/身份类路径、shell 启动文件、自启动目录与系统配置目录**；判最终落点并解析符号链接。目录下载另外要求落点不是这些位置的上级（如把远端 `.config` 下到 `~`） | 远端文件名由别人决定：覆盖凭证，或新建 `authorized_keys`、`.bashrc` 就能接管本机 |
| MCP `bdp_remove` / `bdp_put` / `bdp_get` / `bdp_gdownload` | **与 CLI 同一套护栏**：拒绝删网盘根、拒绝上传凭证类本地文件、拒绝把 `outDir` 指向凭证目录 | 拒绝是结构化的 `code:-32002` `BDP_GUARD_DENIED`（`severity:"user-error"`，带 `reason`：`root-path` / `sensitive-local-upload` / `sensitive-local-write`）—— 是策略拒绝，不要原样重试 |
| MCP `bdp_move` | 必须传 `confirm=true`（布尔） | 移动会让源路径消失（不等同拷贝） |
| 用户正则（`--regex` / regex 模式） | 拦「嵌套量词」正则（`(.+)+` / `(a*)*`）与超长正则 | 灾难性回溯（ReDoS）匹配失败时耗时指数级，能把进程卡死 |

护栏按名字和位置判断，**不检查普通文件的内容**：复制到别处并改了名的密钥、凭证的硬链接拦不住。

护栏的判定口径集中在 `lib/guard.js`（CLI 与 MCP 共用同一份），不散落在各命令里；护栏拒绝在 CLI 侧是 `ok:false` + `reason` + 退出码 1，在 MCP 侧是 `-32002`（`bdp error -32002` 可查）。

### 6) 账号隔离

| 状态 | 隔离方式 |
|:--|:--|
| 引擎配置目录 | 每个 profile 一个独立目录（第一批） |
| 浏览器 Chrome profile | 每个 profile 一个独立目录（第二批） |
| 本地索引库 | 每个 profile 一个独立 `<数据根>/index/<profile>.db`（第二批） |

> 索引隔离的理由与前两条相同：索引里存的是**某个账号**的网盘文件路径与正文，
> 两个账号共用一份索引 = 用 A 账号的目录回答 B 账号的查询（并把 A 的正文带进 B 的会话）。

### 7) 目录环境变量

| 变量 | 含义 | 缺省 |
|:--|:--|:--|
| `BDP_CONFIG_DIR` | **配置**目录（`config.json` / `engine/` / `browser-profiles/`） | `~/.bdp` |
| `BDP_HOME` | **数据根**（索引等派生数据落这里） | `BDP_CONFIG_DIR` → `~/.bdp` |
| `BDP_CACHE_DIR` | **缓存**目录 | `<数据根>/cache` |

> 一句话：**BDP_CONFIG_DIR 指「配置」，BDP_HOME 指「数据」，BDP_CACHE_DIR 指「缓存」**。
> 设了 `BDP_HOME` 会把配置与缓存一起带走（此前三者各管各的，
> 「把 BDP_HOME 指到 D 盘」并不能把缓存带走）。

## 🤝 致谢

- [BaiduPCS-Go](https://github.com/qjfoidnh/BaiduPCS-Go) — 强大的百度网盘 Go 客户端，本工具的底层引擎
- [hustuhao/bdntoy](https://github.com/hustuhao/bdntoy) — mbox API 逆向参考
- 所有百度网盘逆向工程社区的贡献者

## 📄 License

[MIT](LICENSE)
