# Changelog

本文件记录 baiduwangpan-cli 的显著变更。版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

-----

## Unreleased — 2026-12-24（安全：本地路径护栏与下载落盘）

### 🔒 安全修复

- **上传护栏可被绕过，登录凭证与 SSH 密钥可能被传上网盘**。此前只按少数文件名和 bdp 的两个子目录判断，
  `~/.bdp` 整个目录、引擎默认配置目录、`~/.ssh`、`~/.bashrc`、`~/.config/gh`，以及指向 `config.json` 的符号链接都会放行，
  而引擎会递归上传目录并跟随链接。现在按真实路径判断，补上各平台的凭证位置，并递归检查待上传目录，含有凭证就整体拒绝。
  目录里的普通 `config.json` 不受影响（含 BDUSS/STOKEN 的除外）。
- **`bdp get` 会往已有的本地文件后面追加远端内容**。此前目标文件「存在且更小」就被当成半截下载自动续传，
  从不核对内容，远端放一个同名文件即可改写本地文件。现在先写 `.bdp-part-<指纹>` 分片，完整后才换名到目标。
- **`bdp shared put` / `shared get`、群文件下载（`gdownload` / `bdp_gdownload`）此前没有接护栏**，现已接入同一套。
- **下载护栏新增 shell 启动文件、自启动目录与系统配置目录**；目录下载的落点不能是受保护位置的上级
  （此前把远端目录 `.config` 下载到主目录可以写进 `~/.config/autostart`）。

### ⚠️ 行为变化

- 目标文件已存在且大小与远端不同：此前更小的会自动续传，现在**报错且不改动它**（`--dry-run` 的 `action` 为 `conflict`，并新增 `partialSize`）。
- `--resume`：用于接着已有的目标文件（例如旧版 bdp 留下的半截文件）续传，会先核对已有内容，不一致则拒绝。
  bdp 自己的分片自动续传，不需要这个参数。
- `--force`：旧文件保留到新文件下载完整为止（此前先删除）。
- 下载失败后不再留下不完整的目标文件，只留分片。

### 维护补充：sync-global 默认目标跟随活动 npm 全局树

- **`scripts/sync-global.ps1` 默认目标改为 `npm root -g` 下的活动副本**：
  此前写死 `%APPDATA%\npm\node_modules\baiduwangpan-cli`；当 npm prefix 改到别的盘（本机为
  `D:\npm-global`）且 `%APPDATA%` 下旧目录是指向源仓的 Junction 时，默认 `-CheckOnly`
  会对着 Junction 报「全部一致」（假绿），真正的活动副本仍停在旧版本（实测 1.16.0）。
  现在默认先取 `npm root -g` 下已安装的 `baiduwangpan-cli`，取不到才回落历史默认；
  `-GlobalRoot` 显式覆盖与逐文件同步/自检逻辑不变。已用新默认目标把 `D:\npm-global` 副本
  同步到 1.16.1 并通过 `-CheckOnly`。
  回归覆盖加在既有 `test/audit-batch2-d.test.js` 的 22-1 断言内（未新增用例）。

### 🧪 测试与产物

- 测试总数 856 → **872**：新增 `test/local-guard.test.js`（9 条），`test/pan.test.js` 净增 7 条落盘用例；其中 3 条符号链接用例在 Windows 上跳过。
- 升级提示（沿用 v1.16.0）：索引按 profile 隔离后，需要重新 `bdp index build` 建立各 profile 的独立索引。
- `baiduwangpan-skill.zip` 随 Skill 文档更新重新构建（**53,823 字节** / 8 个文件）。

-----

## v1.16.1 — 2026-12-15（维护：分页中断 / 预览分发 / RIFF 识别 / LIKE 兜底过滤 + tokenizer 优化）

> 主题：一轮维护修掉 4 处可复现缺陷（均为「失败/类型被静默处理成另一件事」），
> 并把索引分词的逐字符热点改成字符码判定。新增的输出字段均为向后兼容的追加，按 patch（1.16.1）发布。

### 🔴 正确性修复

- **dedup / index / prune / organize 扫描：目录从第 2 页起失败或抛异常曾被当成完整扫描**。
  此前首页成功就置 `dirOk = true`，后续页 `errno != 0` 或抛异常时直接跳出循环，
  结果 `partial=false`、`failed=0`，调用方以为目录已扫全（漏掉后续页文件）。
  现在中途分页失败记入 `incompleteDirs` 并令 `partial=true`；
  dedup CLI `--json` 追加 `incompleteDirCount` / `incompleteDirPaths` / `depthCapped`，
  MCP `bdp_dedup` 追加 `scanIncompleteDirCount` / `scanIncompleteDirs`；
  organize CLI / MCP 追加 `scanIncompleteDirCount` / `scanIncompleteDirs`，
  `index build` / `index prune` 追加 `incompleteDirPaths`；CLI 人类可读输出也会列出不完整原因。
- **`bdp preview` 图片：真实 PNG / JPEG / GIF / BMP / WEBP 永远走不到图片分支**。
  `detectFileType()` 对带魔数的真实图片返回 `png` / `jpg` / `webp` 等具体类型，
  而 `preview()` 只判断 `type === "image"`（只有「无魔数、按扩展名判 binary」的图片才会返回它），
  于是真实图片一律落到「暂不支持内容预览」且不解析尺寸。现在按图片类型集合分发，
  `bdp preview` 返回 `width` / `height` / `format`。
- **`lib/file-type.js`：WAV 被误判成 webp**。RIFF 魔数表里 `webp` 排在 `wav` 前面且两者
  都只匹配前 4 字节 `RIFF` ⇒ 所有 RIFF 容器（WAV / AVI / 未知）都返回 `webp`，
  `detectFileType` 里 `magic === "riff"` 分支永远不可达。现在按 offset 8 的 tag
  区分 `WAVE` → `wav`、`WEBP` → `webp`，未知 RIFF 才走扩展名兜底（`wav`/`webp`/`avi`/binary）。
- **`bdp ask` / `bdp_ask`：FTS 抛错走 LIKE 兜底时绕过 `dirPrefix` / `ext` 过滤**。
  带 `-p /med` 或 `--ext txt` 的查询在 FTS 主路径失效时会搜出范围外文件（过滤参数被静默忽略）。
  现在 LIKE 兜底与主路径使用同一套目录边界（`path = ? OR path LIKE ? ESCAPE '~'`）与扩展名条件。

### ⚡ 性能

- **`lib/index-store.js` `tokenize()`**：把逐字符构造 + 正则判定改为字符码区间判定
  （CJK / 拉丁字母数字下划线），输出 token 逐字节一致（基准脚本先断言 old === new）。
  Node 24.20.0 同进程交替 9 轮取中位数：拉丁文本 520K 字符 **25.0ms → 6.4ms（约 3.9×）**；
  中英混合 500K 字符 **31.6ms → 11.0ms（约 2.7–2.9×）**；纯中文 420K 字符波动较大
  （复核 0.9×–1.2×，最小值 44.8ms → 27.9ms），主要收益在含拉丁词/标点/短段的文本。

### 🧪 测试

- 新增 `test/preview.test.js`（2 条）；另在既有测试文件补 3 条回归（分页第 2 页 errno/抛异常各场景、RIFF 子类型、LIKE 兜底过滤含 `/medsub`、`/medical` 边界）；合计 5 条，修前 5 条全红、修后全绿。
- 测试总数 851 → **856**（849 pass / 0 fail / 7 skipped）。
- 升级提示（沿用 v1.16.0）：索引按 profile 隔离后，需要重新 `bdp index build` 建立各 profile 的独立索引。
- `commands.md` 已同步新增字段；`baiduwangpan-skill.zip` 随之重建（**53,531 字节** / 8 个文件，逐文件与 `skills/baiduwangpan/` 一致）。

-----

## v1.16.0 — 2026-12-05（审计返工：tail 0 行 / DoS 封顶显式化 / share cancel 契约 / 四项回归测试）

> 主题：04a6a7f 在独立审计中被判不通过：tail -n 0 新回归、ZIP/PDF 封顶静默截断、
> share cancel --json 契约破坏、四项改动零回归测试。本版全部修完，并以「修前红、修复后绿」钉住。
> share cancel --json 保留对象形状，**按 minor（1.16.0）发布**。

### 🔴 失败不得再被包装成成功

- **`bdp tail -n 0` / `head -n 0`**：修前 `tail -n 0` 的 JSON 报 `lines:0` 却返回全部行
  （`slice(-0) === slice(0)`）；现在 0 行直接返回 `[]`，不发 Range（路径不存在仍报错）。
- **ZIP 中央目录超过 512 KiB**：修前只解析出 7,490 / 声明 20,000 条却当成全部；
  现在 `truncated:true` + `declaredEntryCount` + `truncatedReason:"central-directory-cap"` + `limitBytes`，
  `entryCount` 只代表实际列出的条数。
- **PDF ToUnicode CMap 总写入超限**：修前 `bfchar` 完全不计数、`bfrange` 还多放行 1 条
  （实测 1,048,577 条不报错）；现在 bfchar / bfrange（数组与连续形式）共用 1,048,576 条总上限，
  超限显式抛 `PDF_CMAP_LIMIT`，不输出残缺文本。
- **JSON 部分失败退出码**：`organize` / `dedup` / `rm` / `share cancel` 部分失败统一
  `ok:false` + `reason:"partial-failure"` + `error` + 退出码 1（04a6a7f 已有，本版补回归测试）。

### 🟡 公开契约与安全语义

- **`share cancel --json` 是对象信封**：`{ results, cancelled, failed, ok, error?, reason? }`
  （1.15.x 是裸数组）。这是破坏性 schema 变更，所以按 **minor 1.16.0** 发；直接迭代顶层的旧调用方
  需要改读 `results`。README / SKILL / commands / troubleshooting 四份文档已同步。
- **MCP 护栏拒绝是 `-32002` `BDP_GUARD_DENIED`**（`severity:"user-error"`、`retryable:false`、
  保留 `reason`），不再落到 `-32000` / `TOOL_ERROR` / `unknown`，action 不再引导提 Issue。
  覆盖 `bdp_remove` 删根（`root-path`）、`bdp_put` 上传凭证文件（`sensitive-local-upload`）、
  `bdp_get` 写入凭证目录（`sensitive-local-write`）；`bdp error -32002` 可查。
- **`raw` 引擎原文标记落地**：CLI `--json` / `--json-file` 的两个出口（`emitJson()` / `output()`）
  与 MCP 统一给 `raw` 包 `<untrusted_engine_output>…</untrusted_engine_output>`，伪造闭合标记会被中和。
- **`serve --json`**：不带 `--mcp` 时只返回模式描述，显式 `started:false`；`--mcp` 与 `--json`
  同用会明确报错退出 1（stdout 是 JSON-RPC 通道），不再报 `ok:true` 却根本没起服务。
- 公开仓 `docs/upgrade-report-bdp-1.1.0.md` 的真实用户名绝对路径已清除（改为 `~/.bdp/config.json`）。

### 🧪 回归测试与发布面

- 新增 `test/audit-r3.test.js`（39 条）与可编排引擎夹具 `test/fixtures/fake-script-preload.js`：
  MCP 三处护栏接线、CLI 两处 raw 标记接线、organize/dedup/rm/share cancel 部分失败退出码、
  serve started:false、CLI/MCP/ZIP/PDF 四处 DoS 封顶、tail/head 0 行、配置解析错误不回显凭证片段、
  `busy_timeout=10000`、写库失败算 partial、引擎登录失败原因净化。
- **「修复前红、修复后绿」**：修前 39 条中 **11 条红**（tail 0 行 / ZIP/PDF 封顶 / share cancel 文档 /
  MCP 护栏映射）；修后 **39/39 全绿**。四项 04a6a7f 既有改动的变异抽验：
  A 撤 MCP 护栏 ⇒ 3 条用例红；B JSON 部分失败仍退出 0 ⇒ 4 条红；C 撤 DoS 封顶 ⇒ 7 条红；
  D 撤 raw 标记 ⇒ 3 条红；还原后全部恢复绿色。
- 升级提示（沿用 v1.15.2）：索引按 profile 隔离后，需要重新 `bdp index build` 建立各 profile 的独立索引。
- 测试总数 812 → **851**（844 pass / 0 fail / 7 skipped；无新增 skip）。
- `baiduwangpan-skill.zip` 已重建（**54,900 字节** / 8 个文件；逐文件与 `skills/baiduwangpan/`
  源文件 **8/8 字节一致**）。

-----

## v1.15.2 — 2026-12-03（失败不再被包装成成功 + size 口径 + 落盘路径 + 索引新鲜度单一口径 + 浏览器交棒接管）

> 主题：v1.15.1 发布后，用**真实链路**（netdisk-search 检索 → 交接清单 → bdp transfer → get → 校验落盘）
> 跑通了一遍，暴露出三类缺陷：**失败被包装成成功**、**size 口径不一致**、**落盘路径与提示不一致**；
> 复核时又查出**第 4 个**：索引新鲜度在 bdp 内部有**两套口径**。
> 本轮全部修掉，并经**独立复核**逐条复现（复核方用真实引擎、真实网盘做了旧版↔新版对照），
> 复核结论：可以合入并发布。

### 🔴 失败不再被包装成成功

- **`bdp index build`：每个目录都扫失败 ⇒ 曾报 `ok:true` / 退出码 0，且照样刷新 `indexed_at`**
  （复核实测 `bdp index build "/__no_such_dir_probe__" --json` → exit=0、ok=true、failedDirs=1，
  而 meta.indexed_at 被刷新 1793698779003 → 1796290781851 ⇒ 一个 749 小时没更新的老索引被「刷新」成 0 小时）。
  现在：**全失败 ⇒ `ok:false` + 退出码 1**，且**不写 `indexed_at`**（索引与它的新鲜度保持原样）。
- **部分失败 ⇒ `status:"partial"`**，与 `complete` 明确区分（`ask` / `doctor` 都标 `partial`）；
  残缺构建**不刷新** `indexed_at` —— 那份时间戳表示「最近一次**完整**构建」，
  半新半旧的索引不会被说成全新。
- **`bdp du`：扫描全失败 ⇒ 曾报 `ok:true`**（复核实测 `{"failed":1,"ok":true}`）。
  现在：`ok:false` + 退出码 1 —— `size:0` **不代表目录是空的**，只代表一个字节都没测到。
- **`bdp get`：远端路径不存在 ⇒ 曾报 `ok:true`**
  （复核实测 `{"engine":"pcs","raw":"…数据总量: 0B","ok":true}`，且**没有 verified 键**）——
  只看 `ok` 的调用方会把「没下到」当「下好了」。
  现在：`ok:false` + `errno:31066`（FILE_NOT_FOUND）+ 退出码 1；
  且 **`verified` 在所有分支都有定义**（引擎回退 / `--dry-run` / 群文件直下 = `false`）。

### 🔴 索引新鲜度：统一成一套口径（复核新增的第 4 个缺陷）

- 此前 **doctor 读行级 `MAX(files.indexed_at)`、ask 读 meta 级 `indexed_at`**
  ⇒ 同一个索引在两个命令下会得出「过期」与「新鲜」**相反**的结论
  （行级时间戳会被任何一次 upsert 刷成「现在」）。
- 现在统一为 **meta 级（最近一次完整构建的时刻）**：
  `lib/index-store.js` 的 `indexHealth()` 是**单一事实来源**，
  `doctor` / `ask` / `index status` / MCP `bdp_ask` 同口径，并新增 `partial` 状态。
- 回归测试直接断言「同一索引状态下 doctor 与 ask 的新鲜度结论一致」。

### 🧮 `ls` 的 size：权威字节数 vs 估算值

- 引擎表格里的大小是**给人看的展示串**（`11.73MB`），反推成字节数必然带误差
  （复核实测同一本 EPUB：`ls` 报 12299796，权威值 12294816，**差 4980 字节**）
  ⇒ 拿它做预校验会误判「文件被篡改」。
- 现在：取得到 web 权威字节数就用权威值（`sizeIsEstimate:false` / `sizeSource:"web-api"`），
  取不到就**显式标注为估算**（`sizeIsEstimate:true` / `sizeSource:"engine-display"`）—— 调用方不会误用。

### 📍 `put` 的保存路径 = 实际落盘路径

- 引擎 stdout 的「保存到网盘路径: X」实测**漏掉一层目录**
  （提示 `/中医/边界探针.txt`，实际落在 `/中医/2025版药典X测试/边界探针.txt`
  ／复核实测：提示 `/put-probe.txt`，实际 `/bdp-e2e-verify/put-probe.txt`）⇒ 照提示去 `get` 会扑空。
- 现在输出里给**真实落盘路径**（`savedPath`），并把引擎那行改写成真实路径。

### 🌐 浏览器传输：`code=0` 交棒 ≠ 「浏览器起不来」（本机实测复现）

- 根因：**同一 user-data-dir 已在跑一个 Chrome 时**，再启动 `chrome.exe` 会**立刻以 code=0 退出**
  （把命令行转交给已有实例），请求的新调试端口**从未打开**；
  而那个已有实例照常在**它自己的**端口上提供 DevTools。
  bdp 此前把「启动器退出」一律当成「浏览器起不来」⇒ 白试 5 个端口后报
  「浏览器调试端口不可用：已尝试 5 个端口……最后一次错误：浏览器进程已退出（code=0），DevTools 未就绪」。
- 现在：区分「code=0 交棒」与「code≠0 真崩了」，交棒时**接管**已有实例
  （扫进程表找同一 profile 的实例，从它的命令行取调试端口）。
- **绕过办法（仍然有效）**：临时 `bdp config --set webTransport native`（用完可改回 browser）。

### 🧪 测试

- 本轮**未改索引格式**（`INDEX_FORMAT_VERSION` 仍是 2），已有索引继续可用；
  想让 meta 里的构建状态反映最新一次构建，**重新 `bdp index build`**（重建索引）即可。
- 新增 `test/failure-truth.test.js`（14 条）、`test/browser-handoff.test.js`（7 条）
  与 `test/fixtures/fake-truth-preload.js`（可按环境变量编排的假引擎 / 假 web 夹具，全程不触网、不碰真实网盘）。
- **修复前红、修复后绿**：对同一份新测试暂存源码改动后跑 → 21 条里 **20 条红**（1 条通过）；恢复改动后 **21 条全绿**。
- 测试总数 791 → **812**。
- `baiduwangpan-skill.zip` 已重建（51,544 字节 / 8 个文件；`scripts/setup.ps1` 钉住 UTF-8 控制台编码
  并修掉 4 处非法 `/* */` 注释，`reference/commands.md` 同步更新了
  `ls` 的 size 口径、`index build` 的三种结果、`get` 的失败语义、`put` 的 `savedPath`、`du` 的全失败语义）。

### ⚠️ 使用须知（复核点名的四条，均非阻塞）

1. **browser 传输接管了，但浏览器 profile 需要重新登录**：交棒接管修好后，bdp 会复用已在跑的 Chrome
   实例；那个 profile 若没登录百度网盘，web API 会报「无法获取 bdstoken: Web 会话未认证」。
   要用 browser 传输请先 `bdp login`；想新起一个实例，先关掉旧实例。
2. **`ls` 的权威 size 只在 native/curl（或同进程 MCP）拿得到**：browser 传输下每次 CLI 都是新进程、
   没有活跃会话，`ls` 仍返回估算值，但已显式标注 `sizeIsEstimate` / `sizeSource`，
   调用方按标记决定是否严格校验。
3. **`put` 的 `savedPath` 是按引擎语义计算的落盘路径**，未做上传后回查确认；要 100% 落地验证
   需补一次上传后 `ls` 校验。
4. **`index build` 的 partial 语义**：残缺构建不再刷新 `indexed_at`（那份时间戳表示「最近一次**完整**
   构建」），因此 partial 索引的 `indexAgeHours` 会明显大于 0 —— 这是设计，不是缺陷。

---

## v1.15.1 — 2026-12-03（Node 下限修正：带 FTS5 的 Node ≥ 22.16 + CI 矩阵 + FTS5 缺失可读报错）

> 主题：**v1.15.0 发布后，GitHub Actions 第一次跑就红**（run 47065431175 / commit bfcbfb1：
> 779 tests / 742 pass / **30 fail** / 7 skipped）。本机（Node v24.20.0）全绿
> ⇒ **环境差异，不是实现回归**。根因：CI 跑的 Node 22.13 的内置 SQLite **没有 FTS5**。

### 🔧 Node 版本下限修正（根因）

- **`engines.node` 与 CI 的 `node-version` 都写着 `>=22.13`，但 Node 内置 SQLite 从 22.16.0 起才带 FTS5**
  （`package.json` / `.github/workflows/ci.yml`）。Node 22.13~22.15 建 FTS5 表报
  `no such module: fts5` ⇒ CI 上 30 条索引相关用例全红（index-store / index-builder /
  index-health / 检索中文 / 前缀过滤 / schema 判定 / LIKE ESCAPE …）。
  **实测清单**（`npx node@<ver>` 实跑 `require('node:sqlite')` + `CREATE VIRTUAL TABLE ... USING fts5`）：
  - ❌ 无 FTS5：22.13.0 / 22.14.0 / 22.15.0 / 22.15.1 / 23.4.0 / 23.6.0 / 23.11.0；
    23.0.0 连 `node:sqlite` 模块都没有。
  - ✅ 有 FTS5：22.16.0（SQLite 3.49.1）/ 22.17.0 / 22.18.0 / 22.19.0 / 22.20.0 /
    24.0.0 / 24.20.0 / 25.0.0 / 25.5.0。
  - 结论：**带 FTS5 的最低 Node 版本是 22.16.0**；但 **Node 23.x 整条线都没有**
    （该大版本已 EOL，回补没落到这条线）⇒ `engines.node` 不能写 `>=22.16.0`（那会放行 23.x），
    改成 **`>=22.16.0 <23.0.0 || >=24.0.0`**。
  - CI 改成矩阵 `['22.16.0', '24.x']`：**下限 + 当前 LTS** 都跑
    （只跑新版本 ⇒「只有新版本才过」的回归 CI 抓不到）。
  - README / CONTRIBUTING / SKILL 包（SKILL.md、reference/authentication.md、
    reference/commands.md、scripts/setup.ps1、scripts/setup.sh）里的版本说明一并统一。

### 🧱 FTS5 缺失时给出可读错误（不再整屏 SQL 报错）

- `lib/index-store.js` 的 `openIndex()` 此前直接抛裸的 `no such module: fts5`。
  现在抛**可读**错误（带稳定 code `FTS5_UNSUPPORTED`）：说明「当前 Node 的内置 SQLite 不含 FTS5，
  需 Node ≥ 22.16.0」+ 下一步（升级 Node；其余命令不受影响）。
  `bdp index build/status/prune`、`bdp ask`、`bdp doctor`、MCP `bdp_ask` **同一口径**。
- 新增**自动闸门**：把 `engines.node` 调低 → CI 立刻红（见下 `test/node-engine-floor.test.js`）。

### 🧹 EBUSY：删临时库前句柄必须已关（Windows）

- **根因不是「测试没关句柄」，而是 `openIndex()` 初始化失败时把 DatabaseSync 句柄泄漏了**：
  FTS5 缺失 → `db.exec()` 抛错 → 异常直接冒出、句柄没关 ⇒ Windows 上那个 `.db` 仍被本进程持有
  ⇒ 之后删临时目录必然 `EBUSY: resource busy or locked, unlink '...\index\default.db'`。
  **CI 上那 2 条 EBUSY 正是这个根因的连带效应**（不是独立缺陷）。
  现在 `openIndex()` 在初始化失败时**先关句柄再抛**（`lib/index-store.js`）。
- 测试侧同步加固：`test/index-health.test.js` / `test/audit-v1113.test.js` 删临时目录改用
  `tmp-store.removeTree`（**带重试**），不再用裸 `fs.rmSync`。
- 索引库结构**未变**（`INDEX_FORMAT_VERSION` 仍是 2，老库继续复用）；若升级后索引表现异常，
  **重新 `bdp index build` 重建索引**即可。

### 🧪 测试

- 新增 `test/node-engine-floor.test.js`（7 条）：Node 版本下限闸门（engines / CI 矩阵 / 文档三处一致）。
- 新增 `test/fts5-missing.test.js`（6 条）：FTS5 缺失的可读错误 + 句柄泄漏（EBUSY）回归
  + CLI / doctor / MCP 同口径（**用夹具模拟缺 FTS5，不依赖任何特定 Node 版本**）。
- 新增 `test/fixtures/no-fts5.js`：替换 `node:sqlite` 模块的夹具。
- 测试总数 778 → **791**。
- `baiduwangpan-skill.zip` 已重建（50,025 字节 / 8 个文件；SKILL.md 与 reference 文档同步更新）。

### 📌 升级提示（本次唯一的破坏性变化）

- **`engines.node` 由 `>=22.13` 改为 `>=22.16.0 <23.0.0 || >=24.0.0`**：
  Node 内置 SQLite 从 **22.16.0** 起才带 FTS5，22.13~22.15 与**整个 23.x 都没有**
  ⇒ 那些版本上 `bdp index build` / `bdp ask` 无法建索引。装不上就升级 Node
  （22.16+ 或 24+），其余命令在旧 Node 上仍可用，只是索引功能不可用。
- 版本号 bump 到 **1.15.1**（package.json / package-lock / SKILL.md frontmatter / 文档 `meta.version` 示例）。

---
## v1.15.0 — 2026-12-03（第二批审核缺陷修复：健壮性 + 卫生 + 发布面）

> 主题：**第二批 28 条缺陷**（发布面 / 健壮性 / 卫生 / 正确性 / 安全护栏）。
> 每条都配了「修复前红、修复后绿」的回归测试。

### 🔒 安全与护栏

- **postinstall 的 sha256 信任根表是空的**（`scripts/postinstall.js`）：`EXPECTED_SHA256`
  没有任何值 ⇒ 期望值缺失 = 拒绝安装 ⇒ **自动安装永远不成立**。
  现在填入官方 release v4.0.2 的 **8 个平台资产哈希**，来源三重交叉核对一致：
  ① 从官方 release 下载后本地实算 sha256；② 同址**二次独立下载**重算（8/8 逐位相同）；
  ③ 官方 release 页自己公示的 digest（8/8 与 ① 一致）。
  同时把资产名收敛到 `SUPPORTED_TARGETS` 矩阵（`getAssetName()` 由它驱动）——
  此前「拼名字」与「敲表 key」是两处独立写法，改版本号只改一处就会静默变成「永远拒绝安装」。
- **postinstall 看到已有引擎就无条件跳过**（`scripts/postinstall.js`）：不校验版本，
  旧版引擎（CLI 按 v4.0.2 行为写死）会让用户拿到「装上了但用不了」的引擎，且无任何提示。
  现在读 `BaiduPCS-Go --version`，版本不符时走升级流程；读不到版本时也升级（保守）。
- **下载超时写死 90s**（`scripts/postinstall.js`）：慢网络用户直接失败，且提示只有一句
  "timeout"，看不出是超时还是源挂了。现在可用 `BDP_PCS_DOWNLOAD_TIMEOUT_MS` 配置，
  超时时明确打印上限与放宽方法。
- **`bdp rm /`（删网盘根目录）没有任何护栏**（`bin/bdp.js`）：一条命令让整个网盘在当前账号视图里空掉。
  现在拒绝删根，并说清为什么。
- **`bdp put` 可把凭证文件传上云端、`bdp get` 可覆盖本地凭证文件**（`bin/bdp.js`）：
  `~/.bdp/config.json`、`.env`、`.npmrc`、`id_rsa` 等属凭证/身份类文件，
  上传 = 复制到可被分享的网盘，下载覆盖 = 凭证被替换。现在两条路都拒绝。
- **MCP `bdp_move` 无需确认**（`lib/mcp.js`）：移动会让源路径消失（不等同拷贝），
  但它此前是唯一没有确认闸门的写操作。现在必须传 `confirm=true`（布尔，字符串不算）。
- **用户正则直接交给 `RegExp`**（`lib/name-match.js`）：`(.+)+` 这类嵌套量词正则
  匹配失败时回溯是指数级的 —— 能把 CLI/MCP 进程卡死（ReDoS）。
  现在经 `lib/guard.js` 的 `safeUserRegExp` 检查：拦嵌套量词、拦超长正则、拦语法错误。

### 🧱 健壮性

- **PDF / ZIP 解压炸弹**（`lib/pdf.js` / `lib/preview.js`）：`inflateSync` 没传 `maxOutputLength`，
  恶意 PDF 内嵌的 deflate 流能膨胀到无限大；ZIP 成员读取对 `compSize` 也无上限。
  现在统一用 zip 侧的 64MB 上限（一处定义、多处使用），超限**抛错**而不是静默截断。
- **`decodeXmlEntities` 是空操作**（`lib/preview.js`）：把 `&lt;` 之类替换成字符自身。
  现在真正解码 5 个命名实体，且**只解码一遍**（`&amp;lt;` 只得字面 `&lt;`，不会被二次解码）。
- **`gtree --concurrency` 算了没用**（`lib/group.js`）：整层 `Promise.all` 一次并发所有子项。
  现在真正按并发限流（concurrency=1 时严格串行）。
- **空文件读出会 416**（`lib/pan.js`）：0 字节文件仍发 `Range: bytes=0-1048575` ⇒ 远端回 416。
  现在 0 字节文件不发 Range；`cat`/`grep`/`peek`/`preview` 统一处理。
- **超过 1MB 的截断没有任何标记**（`lib/pan.js`）：`cat`/`grep` 静默截断，返回值与输出里
  都没有「这是截断」与「原始多大」的信息 —— Agent 以为读到的是完整文件。
  现在输出 `truncated` 标记与原始字节数。
- **`tail -n` 多出一个空行**（`lib/pan.js`）：以换行结尾的文件 `tail -n 2` 返回 `["l3", ""]`。
  现在返回的行数**恰好等于** n。
- **`du --depth` 按网盘根算绝对深度**（`lib/pan.js`）：与 dedup/index 扫描的相对深度口径不一致。
  现在改为相对深度（从传入目录起算）。
- **`cache clear` 递归删整个缓存目录**（`lib/group.js`）：连带删掉用户放在那里的无关文件，
  且只按 `.json` 后缀识别自己的条目。现在只删本模块写进去的条目（专属文件名标识）。
- **gid / from_uk / msg_id 未编码直接拼 URL**（`lib/group.js` / `lib/mcp.js`）：
  现在先做字符集校验（RFC 3986 unreserved）再 `encodeURIComponent`，非法值触网前即报错。
- **多 profile 浏览器登录共用同一个 Chrome profile**（`lib/browser-login.js`）：
  第二个账号可能读到第一个账号的 cookie（账号串味）。现在每个 profile 一个独立目录，
  且调试端口被占用时**换端口重试**（上限 5 次）。
- **多 profile 浏览器登录的目录选择**（`lib/browser-login.js`）：旧目录 `~/.bdp/browser-profile`
  刻意**不迁移**（它可能装着别的账号的 cookie，复制过去等于把串味 bug 固化）；
  代价是老用户升级后要重跑一次浏览器登录。

### 🎯 正确性

- **一次瞬时抽取失败被永久记成「已索引」**（`lib/index-store.js` / `lib/index-builder.js`）：
  增量构建靠 md5 判「内容没变」⇒ 一次网络抖动造成的抽取失败会被记成已索引，
  此后每次增量都跳过 ⇒ 该文件的正文**永远补不上**。
  现在落库 `extract_ok` 标记，抽取失败的条目强制重试直到抽成功。
- **`index prune` 忽略 `scan.partial`**（`lib/index-builder.js`）：列举失败的目录下仍在的条目
  会被误删（扫描不全 ≠ 已删除）。现在 partial 时**不删任何条目**，并把原因报出来。
- **`ask -p /med` 命中 `/medical/…`**（`lib/index-store.js`）：目录前缀没落在路径分段边界上。
  现在按边界匹配（前缀本身或其下子路径才算命中）。
- **技能脚本读的是「已脱敏的 pcsPath」**（`skills/baiduwangpan/scripts/setup.ps1` / `setup.sh`）：
  脱敏占位符 `<local-path>` 让存在性判断恒为假 ⇒ 恒报「未检测到引擎」，检测逻辑从未生效。
  现在改从**真实**来源取引擎路径（复用 CLI 自己的解析逻辑），并显式跳过脱敏占位符。

### 🧹 卫生与发布面

- **版本号不一致**：package.json 是 1.14.0，注释/CHANGELOG 是 1.15.0。
  现在统一到 **1.15.0**（package.json / package-lock.json 根条目 / README / CHANGELOG /
  SKILL.md 与 reference 文档 / 注释），skill zip 已重建。
- **Node 版本下限不一致**：CI 用 22.5、package.json `engines` 也是 22.5。
  现在统一为 **>= 22.13**（CI 的 `node-version` 与 `engines` 同步），README / CONTRIBUTING /
  SKILL 文档里的版本说明一并更新。
- **CI 里「postinstall 没被执行」那一步只是打印一句话**（`.github/workflows/ci.yml`）：
  现在真的跑一次 postinstall 的**校验逻辑**（信任根表非空 / 每项 64 位 hex /
  资产名集合与 `getAssetName()` 一致），并加断言 engines 与 Node 下限一致。
- **`BDP_HOME` 与 `BDP_CONFIG_DIR` 语义互相打架**（`lib/paths.js` 新增）：
  此前三个环境变量各管一块 ——「把 BDP_HOME 指到 D 盘」并不能把缓存带走。
  现在口径统一：**BDP_CONFIG_DIR（配置）> BDP_HOME（数据根）> ~/.bdp**，
  缓存落在数据根下；所有模块（含脱敏读配置的路径）共用同一套解析。
- **仓库卫生**（`.gitignore`）：`.worktrees/` 只登记在本机 `.git/info/exclude`（别人 clone 下来无效）、
  `.wt/` 根本没排除。现在都写进 `.gitignore`（提交进仓库，任何机器生效），
  skill zip 作为「要发布的产物」显式放行。
- **10 处弱断言**（测试自身）：1 处恒真（`assert.ok(true)`）、6 处 `assert.rejects/throws`
  没有 matcher（任意失败都算通过）、若干 matcher 恒真。现在全部补成有意义的断言，
  并加**自动闸门**：仓库里再出现恒真断言 / 无 matcher 的 rejects 立即红。

### 🧪 测试

- 新增 `test/audit-batch2-a.test.js`（14 条）：PDF/ZIP 解压上限 + XML 实体解码。
- 新增 `test/audit-batch2-b.test.js`（9 条）：gtree 并发限流 + cache clear 只删自己的条目 + gid 编码。
- 新增 `test/audit-batch2-c.test.js`（10 条）：浏览器 profile 隔离 + 端口重试。
- 新增 `test/audit-batch2-d.test.js`（16 条）：技能脚本引擎检测 + 全局同步清单。
- 新增 `test/audit-batch2-e.test.js`（26 条）：CLI 层：终端净化 / config --set / serve --port / get 落盘 / dry-run 语义。
- 新增 `test/audit-batch2-f.test.js`（16 条）：库层：du 深度 / 截断标记 / 空文件 / tail 行数。
- 新增 `test/audit-batch2-main.test.js`（19 条）：索引两处正确性 + ask 前缀 + 环境变量口径 +
  安全护栏 + 弱断言闸门 + README 残余风险。
- 新增 `test/audit-batch2-r2.test.js`（15 条）：复核返工轮：终端净化补漏 / ReDoS 加固 /
  CHANGELOG 条数自检 / skill zip 分发口径 / 索引重建提示。
- 新增 `test/postinstall-assets.test.js`（8 条）：EXPECTED_SHA256 信任根表与资产名一致性。
- 测试总数 643 → **778**。
- `baiduwangpan-skill.zip` 已重建（49,827 字节 / 8 个文件；SKILL.md 与 reference 文档同步更新）。

### 🔁 复核返工（独立复核挑出的 4 处收尾项）

- **终端净化仍有漏网**（`bin/bdp.js`）：`gshares` 输出里的**分享者昵称** `fromUser`（远端可控）
  直接拼进了 `console.log` —— 同一循环里 `s.name` 净化了、`fromUser` 没有。
  现在 `fromUser` 与 `s.name` 走同一个 `sanitizeControl`。
  **顺带自查发现并一并补上的同类漏网**（都是远端可控、此前未过净化）：
  `gshares` 的 `msg_id`、三个群命令的 `fs_id`、`groups` 的 `gid`、`quota` 的 `username`、
  `recycle` 的条目路径与 `fs_id`、`offline` 的任务名与 `taskId`、`peek` 的路径与预览行、
  `get --dry-run` 的远端路径、`mv`/`cp` 的源/目标、`share list` 的分享链接与提取码。
- **ReDoS 护栏可被绕过**（`lib/guard.js`）：旧启发式只查「分组内含量词」，于是
  `(a|a)*b` 这类「同层可重叠交替 + 外层量词」被放行 —— 复核实测
  `new RegExp("(a|a)*b").test("a".repeat(50)+"c")` 耗时 **87 秒**（进程被卡死）。
  可达路径真实存在：`bdp search --regex` 的客户端二次过滤，输入是**远端文件名**。
  现在：① 启发式扩到「分支字面前缀重叠 / 可空 / 首字符集相交」，`(a|a)*b`、`(a|ab)*b`、
  `(a|)*b` 全部拦下，而 `(a|b)*` 这类无重叠的不误杀；
  ② **再执行超时兜底** —— 正则匹配放进 worker 线程跑 + 硬超时
  （`BDP_REGEX_TIMEOUT_MS`，默认 2000ms），超时即中止并报明确错误。
  静态检查必然有漏网形态（实测 `a{1,9}`×12 不被拦但执行 77 秒），这层兜底才是保底。
  `bdp grep` 的 pattern 同样是用户正则，现在也走同一套护栏。
- **CHANGELOG 条数写错**：本节写的「audit-batch2-main.test.js（17 条）」实际是 19 条
  （audit-batch2-e/-f 当时也没标条数）。现在三个文件的条数都按实际写对，
  并加**自动闸门**：CHANGELOG 里声明的条数与实际不符立即红。
- **skill zip 分发说明与实际不符**（`.gitignore` / `CONTRIBUTING.md`）：
  文档说「随 npm 包分发」，但 `package.json` 的 `files` 字段**不含它**
  （实测 `npm pack --dry-run` 清单里没有任何 zip）。
  **本次选择改文档口径**（而不是把它塞进 npm 包）：zip 的真实去向是 **GitHub Releases 附件**，
  供人下载安装；npm 包里多一个二进制资产对 `postinstall` 没用，反而让包体积与发布审核面变大。
  现在 `.gitignore` 与 `CONTRIBUTING.md` 都写清「仓库内资产、不随 npm 包分发」，并加了断言。
- **README 补升级提示**：索引改为按 profile 隔离后，旧账号的 `<数据根>/index/default.db`
  不会被自动复用 ⇒ 升级后需**重新 `bdp index build`**。README 与本节各写一句。

---

## v1.15.0 — 2026-12-03（第一批审核缺陷修复）

> 主题：**两份审核报告合并去重后的第一批 28 条缺陷**（A1-A3 / B1-B9 / C1-C10 / D1-D4 / E1-E2）。
> 每条都配了「修复前红、修复后绿」的回归测试。

### 🔒 安全与凭据

- **`bdp profile list --json` 明文吐出 BDUSS**（`lib/config.js` / `bin/bdp.js`）：BDUSS 就是完整的
  网盘会话凭据，而 `--json` 是 Agent 优先调用的通道 —— 密钥会直接进上下文与上游日志。
  现在列表里的凭证一律掩码为 `"***set***"`，并在信封出口加了一层**按键兜底掩码**
  （`bduss`/`stoken`/`cookie`）。
- **`maskSecret` 保留凭证前 10 + 后 4 字符**（`bin/bdp.js`）：BDUSS/STOKEN 的开头是固定的账号
  标识前缀，结尾几位又能把候选空间砍掉几个数量级 —— 等于**部分**泄漏了会话密钥。
  现在统一为**不可还原**的 `"***set***"`（不泄漏长度与头尾）。
- **错误消息不做凭证值级脱敏**（`lib/sanitize.js`）：引擎 stderr / HTTP 错误体里的完整 BDUSS
  会一路进 CLI 输出、JSON 信封、`--json-file` 产物。现在做**值级**脱敏
  （注册表 + 惰性读当前配置 + `BDUSS=`/`cookie:`/`Bearer` 形态兜底），替换标记固定 `***`。
- **ACL 收紧在同进程第二次保存后失效**（`lib/file-perm.js` / `lib/config.js`）：缓存按路径记账，
  而配置是「写临时文件 → rename」的原子写，rename 出来的文件**没有**之前收紧过的 ACL
  （ACL 跟着 inode 走）。实测第二次 `config.save()` 后 ACL 退回继承态（`Authenticated Users:(I)(M)`），
  而 `bdp --profile svip login --bduss … --stoken …` 恰好在一次进程里保存两次。
  现在收紧动作发生在**临时文件**上（rename 后 ACL 一并带过去），并按**文件身份**
  （inode+mtime+size）核对缓存，文件被换过就重新收紧。
- **ACL 收紧失败被 `catch {}` 静默吞掉**（`lib/config.js` / `bin/bdp.js`）：用户以为凭证被保护了，
  实际上同机其他用户仍能读。现在失败**必须可见**（stderr 告警）。
- **索引库本地绝对路径未脱敏**（`bin/bdp.js` / `lib/mcp.js`）：Windows 用户名与目录结构会泄出去。
  现在 CLI 与 MCP 共用同一份脱敏出口（`lib/sanitize.js` 的 `redactEnvelopePaths`）。

### 🔧 修复

- **手动 `bdp login` 根本不登录引擎**（`bin/bdp.js`）：全盘操作（ls/search/get/put/mv/rm/quota/…）
  全走引擎，引擎只认自己的活动账号 —— 按 SKILL.md 推荐方式登录的用户，第一次 `bdp ls` 就报
  `errno -6 请重新登录`，而错误码给的处置建议正是那条修不好它的命令。
  现在**手动登录也会同步引擎**（与浏览器登录同一条路径），同步结果以 `engine: {ok, reason?}` 下发。
- **多账号 profile 对引擎无效**（`lib/config.js` / `lib/pan.js`）：多个账号共用引擎的
  `pcs_config.json`，后登录的会**覆盖**前一个 —— `--profile B rm` 实际删的是账号 A 的文件。
  现在每个 profile 有**独立的引擎配置目录**（`<配置目录>/engine/<profile>`，
  经 `BAIDUPCS_GO_CONFIG_DIR` 注入）；没有激活 profile 时沿用引擎默认目录（单账号用户升级不失效）。
- **`--profile` 拼错名字会新建并激活一个空 profile**（`lib/config.js` / `bin/bdp.js`）：
  用户以为切到了另一个账号，实际所有命令都还在用全局账号；空 profile 还会**继承全局凭证**
  显示「已登录」。现在拼错**直接报错**、空 profile **不继承全局凭证**、
  profile 名走白名单（拒绝 `__proto__` 等危险名与路径穿越字符）。
- **`bdp put` 三种失败全报 `ok: true`**（`lib/pan.js` / `bin/bdp.js`）：同名跳过（引擎默认
  `u_policy=skip`，退出码 0）、上传失败（`上传失败文件数: N`）、本地文件不存在（错误在 stderr，
  退出码 1）—— 三种都报成功。用户以为新版传上去了，网盘上还是旧文件。
  现在三种都 `ok:false` + **退出码非 0** + 可读原因（`reason`/`action` 可机读）。
- **引擎 `upload` 的末参是目标目录**（上游 `RunUpload(localPaths, savePath, opt)`）：
  `bdp put a.pdf /文档/b.pdf` 实际落在 `/文档/b.pdf/a.pdf`，而返回的 `remote` 写着 `/文档/b.pdf`。
  现在按「目录 + 文件名」拆分，上传后必要时 `mv` 改名，返回**真实**远端路径。
- **`bdp get` 对 ≥2GiB 的文件必定报错**（`lib/pan.js`）：md5 校验是整文件 `readFileSync`，
  Node 24 上 ≥2GiB 直接抛 `ERR_FS_FILE_TOO_LARGE`。改成 `createReadStream` 分块，
  内存占用与文件大小无关。
- **`verified: true` 是硬编码**（`lib/pan.js`）：哪怕 `--no-verify-size` 关掉了校验、
  哪怕远端 md5 是百度的混淆值，返回值依然声称「已验证」。现在 `verified` 反映**真实做过的校验**，
  另给 `verifiedBy`（`size`/`md5`/`size+md5`/null）。
- **dlink 过期后新链不回写**（`lib/pan.js`）：7 块里过期后 5 次多余失败、6 次 `locate`
  （应为 1 次失败、2 次 locate）。现在新链**回写共享引用**，后面的分块直接用新链。
- **`bdp get` 的本地文件名没做 Windows 保留名净化**（`lib/pan.js` / 新增 `lib/safe-name.js`）：
  网盘里的 `CON.txt` 会让下载直接失败（`curl -o CON` 把字节写到控制台）。
  现在与群文件下载**共用同一份**净化规则（保留设备名 / NTFS ADS 流 / 路径穿越 / 控制字符）。
- **`--json-file` 对 17 条命令静默失效**（`bin/bdp.js`）：成功路径不写文件、退出码仍是 0，
  而失败路径反而写文件 —— 语义完全反了。现在**所有命令都真写文件**；
  该命令没有 JSON 输出时**明确报错且退出码非 0**（错误信封同样写进文件）。
- **参数类错误没有信封**（`bin/bdp.js`）：未知命令/缺参数/未知选项只写 stderr，
  `bdp lst --json` 的 stdout 是**整屏 HELP**。现在统一输出结构化错误信封 + 非 0 退出码，
  stdout 不再被 HELP 污染。
- **成功信封没有机器可读的成功标识**（`bin/bdp.js` / `lib/console.js`）：失败信封有 `errorCode`，
  成功侧什么都没有。现在操作信封顶层带 `ok`（`true`/`false`，只追加不改既有字段）。
- **`bdp transfer` 不返回转存后的网盘路径**（`lib/share-transfer.js`）：`destination` 是字面量
  `"engine-workdir"`，成功行里的文件名被正则捕获后丢弃 —— Agent 无从拼出 `bdp get` 的参数。
  现在返回 `savedName`/`savedNames`/`savedPath`/`savedPaths`/`workdir`（既有字段保留兼容）。
- **转存失败时引擎 errno 被丢弃**（`lib/share-transfer.js`）：`31066`/`31045` 等已登记错误码
  永远不可达。现在失败分支也跑一次 `detectEngineError`，errno 能到 Agent 手里。
- **分享链接参数白名单过严**（`lib/share-transfer.js`）：真实分享 URL 常带 `&fromDevice=1` 等无害参数，
  现在只拒绝**表示子目录/文件选择**的参数。
- **`parseTable` 按表头显示偏移切数据行**（`lib/table.js`）：tablewriter 的表头是**居中**的、
  数据按类型对齐，两者列偏移本就不一致 —— `offline list` 的 taskId 与 `share list` 的提取码
  **整列错位**（taskId 6822928128 被读成 22928128）。改成列语义 + 动态规划对齐。
- **`recycle restore` 把部分失败报成全成功**（`lib/pcs-extra.js`）：引擎只还原 1/2 项时输出含
  「以下的 fs_id 还原成功」，却打印「已还原 2 项」并退出 0。现在按引擎实际条数判定，
  失败项单列，**退出码非 0**。
- **`recycle list` 把引擎报错吞成「回收站为空」**（`lib/pcs-extra.js`）：鉴权错误也返回
  `{"items":[],"count":0}` —— Agent 会得出「回收站是空的」这个**确定性错误结论**。
  现在引擎报错必须抛错并带 errno。
- **`mv`/`rename` 对路径含关键词的成功操作误报失败**（`lib/pcs-extra.js`）：用否定关键词判失败，
  而引擎成功输出会回显路径 —— `/music/不存在的回忆.mp3` 改名成功后被判失败。
  现在按引擎的结构化成功/失败前缀判定。
- **`gdownload --filename NAME` 坏了、`--force` 被拒**（`bin/bdp.js`）：`--filename` 没在解析器里登记，
  取值被当成**第二个 fs_id** 推给 API；`--force` 不在选项白名单。现在两项都正确。
- **MCP `bdp_search` 的正则字符类是 `¶` 而不是 `$`**（`lib/mcp.js`）：U+00B6 长得像 `$` 但完全不是一回事，
  锚定模式搜不到结果。现在 CLI 与 MCP **共用同一份**实现（新增 `lib/search-pattern.js`）。

### 📖 错误码表

- **离线下载任务状态码 0–7 不在表内**（`lib/error-codes.js`）：`bdp error 3` 只能回 UNKNOWN。
  现在补齐 8 条任务状态（`OFFLINE_STATUS_*`），与 errno **分成两个命名空间**
  （errno 优先；撞号的状态另有 `offline-N` 别名，保证 8 条全部可达）。
- **31045 的语义与处置写反**（`lib/error-codes.js`）：`bdp search` 返回 31045 时被解释成
  「离线下载失败」，`action` 又把 `bdp get` 说成「上传」方向。现在描述覆盖两种场景，
  处置指向 `bdp put`。
- **「当前 13 条」实为 14 条**（`lib/error-codes.js`）：条数改为**动态计算**，不再写死。

### 🧪 测试

- 新增 `test/audit-batch1-main.test.js`（31 条）：A1-A3 / B4-B6 / B8 / B9 / C1-C5 / C9 / D1-D4 / E1-E2
  的回归测试（库层用假引擎 + 假 http，CLI 层用 preload 夹具；全程不登录、不碰真实网盘）。
- 新增 `test/audit-batch1-a.test.js`（28 条）：B1/B2/B7/B3/C6/C7/C8 的回归测试。
- 新增 `test/audit-batch1-c.test.js`（13 条）：C10 / D4 / D3 的回归测试。
- 新增 `test/fixtures/fake-bdp-preload.js` 与 `test/fixtures/fake-group-preload.js`：
  CLI 级测试用的假引擎 / 假群聊模块夹具。
- 扩展 `test/config.test.js`（profile 语义）、`test/fixes.test.js`（掩码口径）、
  `test/cli-flag-guards.test.js`（`--profile` 只接受已存在的 profile）、`test/audit-v192.test.js`。
- 测试总数 568 → **643**。
- `baiduwangpan-skill.zip` 已重建（44,611 字节 / 8 个文件；SKILL.md 与 commands.md 同步更新）。

---
## v1.15.0 — 2026-12-01（安全加固 P0/P1/P2 一轮）

> 主题：**安全加固（P0/P1/P2 一轮）** —— 下载产物完整性、路径穿越、MCP HTTP 鉴权面、
> 凭证不进程地泄漏、并发闸门按扇出计费。

### 🔒 安全

- **下载的引擎二进制必须过 sha256**（`scripts/postinstall.js`）：此前从 4 个无认证公开
  CORS 代理 + GitHub 下载 zip，**零完整性校验**就解压成 `BaiduPCS-Go.exe`，随后由
  `lib/pan.js` spawn 并携带用户 BDUSS/STOKEN。现在期望值写死在 `EXPECTED_SHA256`
  （可用 `BDP_PCS_SHA256` / `BDP_PCS_SHA256_<ASSET>` 注入）；**缺失期望值 = 拒绝安装**；
  校验不通过立即删除已下载文件并中止，绝不复制到包根。镜像只是加速渠道，不是信任根。
- **`gsearch --save-partial` 的 gid 路径穿越**（`lib/partial.js` / `bin/bdp.js`）：
  gid 未净化就拼进落盘文件名，`gid="x/../../evil"` 可逃出 cwd 写任意文件。现在 gid
  只允许 `[0-9A-Za-z_-]`，CLI 侧再要求纯数字，部分结果文件以 0600 写入。
- **MCP HTTP 鉴权面收口**（`lib/mcp.js`）：删除 `?token=`（URL 会进 access log / 浏览器
  历史 / Referer / 终端 history），只认 `Authorization: Bearer`（scheme 大小写不敏感）；
  新增 Origin 白名单（`BDP_MCP_ALLOWED_ORIGINS`，默认空 = 拒绝一切跨源）；
  Content-Type 强制 `application/json`（挡不触发预检的简单请求）；路由改为**精确匹配**
  `/mcp`（`/mcpANYTHING` 不再放行）；读 body 前占槽位，并设置 requestTimeout/headersTimeout。
  `bdp serve --json-file` 不再把令牌写进 JSON，改为单独 0600 令牌文件。
- **凭证明文不再进子进程 argv**（`lib/http.js` / `lib/preview.js` / `lib/shared-folder.js`）：
  curl 侧 `-H "Cookie: BDUSS=…"` 改为 `curl --config -`（stdin 传 header），
  argv 里只剩 `--config -`。引擎 `login -bduss=` 没有 stdio/环境变量入口（已核对
  `login --help`），该残余风险在代码与 README 中明确记录。
- **postinstall 解压不再经 shell**（`scripts/postinstall.js`）：旧实现把安装路径插进
  `powershell -Command "Expand-Archive -Path '<路径>'"`，路径含单引号即可注入命令。
  现在首选纯 Node 解压（复用 `lib/zip.js`，零 shell，带 zip-slip 防护），兜底也全部
  `spawnSync` + argv 数组；`execSync` 全部移除。
- **Windows 上 0600 不收紧 ACL**（新增 `lib/file-perm.js`）：`config.json`、令牌文件、
  `--json-file` 产物写入后补 `icacls /inheritance:r /grant:r <user>:F`；群会话缓存补 0600。

### 🔧 修复

- **并发闸门按扇出系数计费**（`lib/mcp.js` / `lib/dedup.js`）：4 个并发 `bdp_dedup`
  × 内部 8 worker = 32 个并发请求绕过闸门。现在 dedup/organize 按内部 worker 数占槽位，
  dedup 默认并发 8 → 4，MCP 侧显式传 `concurrency`（schema 已暴露）。
- **`DEFAULT_UA` 未定义**（`lib/http.js`）：`cfg.ua || DEFAULT_UA` 里的常量全仓没定义，
  一旦默认值被改就抛 ReferenceError 并被包成「网络请求失败」。现已定义。
- **`~/.bdp/cache` 无限增长**（`lib/group.js`）：按 mtime 的进程级清扫（默认 7 天），
  不再只靠「读到时才发现过期」。
- **下载静默覆盖**（`lib/pan.js` / `lib/group.js`）：无 size 校验的单请求下载与群文件下载
  遇到同名文件默认拒绝（等价 `flag:"wx"`），`--force` 才覆盖。
- **本地路径脱敏口径不一**（`bin/bdp.js` / `lib/pan.js`）：文本分支与 JSON 分支统一走
  `redactLocalPaths`。
- **SQL LIKE 兜底缺 ESCAPE 子句**（`lib/index-store.js`）：转义了 `%`/`_` 却没声明
  `ESCAPE '\'`，反斜杠转义不生效。

### 🧪 测试

- 新增 `test/postinstall-security.test.js`（12 项）：sha256 期望值解析/注入/拒绝、
  校验失败必删文件、纯 Node 解压（store 与 deflate 两种）、含单引号路径、zip-slip、
  源码无 `execSync` 与命令串拼接。
- 新增 `test/cred-argv.test.js`（5 项）：`curlGet/curlPost/curlRange` 的 argv 不含
  BDUSS/STOKEN、header 走 stdin、config 编码的换行/引号转义。
- 扩展 `test/mcp-http.test.js`（+9 项）：`?token=` 失效、跨源 403、白名单、路由精确匹配、
  Content-Type 415、Bearer 大小写、超时字段、body 槽位 503、`--json-file` 不含明文令牌。
- 扩展 `test/partial.test.js`（+4 项）：gid 穿越载荷、`sanitizeGid`、CLI 拒绝非数字 gid。
- 新增 `test/security-hardening.test.js`（11 项）：`DEFAULT_UA` 为空时的回落、
  闸门按扇出计费与 `createGate` 排队、缓存按 mtime 清扫、群文件/zip 下载的覆盖保护、
  `bdp cache` 文本与 JSON 同口径脱敏、`hardenFileMode` 与 config.json 权限。
- 扩展 `test/index-store.test.js`（+1 项）：LIKE 兜底的 `ESCAPE` 生效。
- 扩展 `test/tmp-leak-guard.test.js`（+1 项）：端到端脚本覆盖 `~/.bdp` 与 `Downloads/`。
- 测试总数 525 → **568**。
- `baiduwangpan-skill.zip` 已重建（43,756 字节 / 8 个文件；SKILL.md 的鉴权说明同步更新）。

-----

## v1.15.0 — 2026-11-25（临时目录泄漏收敛到整个前缀族）

> 主题：**把测试临时目录泄漏从「只堵了 2 个前缀」扩到整个前缀族** ——
> 全量跑完后，系统 TEMP 不再新增任何 `bdp-*` 目录。

### 🔧 修复

- **前缀族全收**：2026-11-24 只把 `test/pan.test.js` 收进仓内 `.tmp/`（2 个前缀），
  其余 **33 个文件、43 个前缀**仍在 `os.tmpdir()`（C 盘）建目录，且**一个都没清理**
  —— 实测单跑 `test/index-store.test.js`（21/21 通过）就净增 **11 个** `bdp-idx-*`。
  现在全部落仓内 `<repo>/.tmp/`，由 `test/tmp-helper.js` 的四道钩子必删。
- **产品代码与开发脚本也不再往系统 TEMP 写**：`lib/shared-folder.js` 的
  `bdp-shared-upload-`（共享上传分块中转）与 `scripts/bench-concurrency.js` 的
  `bdp-bench-`（压测隔离配置）改落 `lib/scratch.js` 统一解析的临时目录根（仓内 `.tmp/`）。
- **启动清扫覆盖历史残留**：`sweepStaleTempDirs()` 现在**默认**同时扫仓内 `.tmp/`
  与**系统 TEMP**里同前缀族、超过 6 小时的旧目录（`BDP_SWEEP_LEGACY_TEMP=0` 可关）；
  append-only 对账台账（`sweep-ledger.jsonl` / `sweep-last.json`）保持不变。

### 🧪 测试

- 新增 `test/tmp-leak-guard.test.js`（5 项）：静态闸门（仓库里除白名单外不许再出现
  `os.tmpdir()`）、前缀登记闸门、运行时闸门、仓内残留闸门，
  外加一条默认关闭的端到端闸门。
- 新增 `scripts/tmp-leak-check.js`（`npm run test:tmp-leak`）：跑前跑后各数一次，
  断言全量跑完系统 TEMP 的 `bdp-*` **增量为 0**。
- 测试总数 520 → **525**。
- `baiduwangpan-skill.zip` 未变更（44,802 字节 / 8 个文件）。

## v1.14.0 — 2026-11-18

> 主题：**把「输入降级」与「分析缺数据」分成两件事**，并把一条边界断言从
> **源码文本扫描**改到**运行时导入闭包**上。

### 🔧 修复

- **索引过期不再被说成「当前网盘的完整答案」**：`bdp ask` / `bdp_ask` 此前只区分
  「索引里一个文件都没有」与「查不到匹配」，于是**过期索引**（>7 天）里的旧结果被
  当成当前答案直接返回，没有任何提示。现在索引健康状态**单独成档**：

  | `indexState` | 含义 | `total` |
  |:--|:--|:--|
  | `complete` | 索引新鲜（7 天内） | 命中数 |
  | `stale` | 索引已过期 —— **结果仍然给出**（命中是真的），但标明来源已降级 | 命中数 |
  | `empty` | 索引建过，但一条内容都没入库 | `null` |
  | `missing` | 压根没建过索引 | `null` |

  - **过期不会把结论抹掉** —— 命中是真的，只是来源不完整；因此 `stale` 照常返回
    `hits`，额外带 `indexAgeHours` 与 `note`（说明网盘此后的变动未包含在内）。
  - **`empty` / `missing` 的 `total` 是 `null` 而不是 `0`**：`0` 意味着「查了，没有」，
    `null` 意味着「**没执行检索**」。两者混为一谈时，Agent 会把「没得查」当成
    「确实没有」，从而放弃重试。
  - 「**没建过**」与「**建过但是空的**」此前无法区分：`openIndex` 会现场建一个空库，
    于是两者在 `status()` 里长得一模一样（都是 0 条）。现在建索引时写 `indexed_at`
    标记，把两档分开。
- **新鲜度以「最近一次 `bdp index build` 的时刻」为准**，不是行级 `indexed_at` 的最大值 ——
  行级时间戳会被 `upsertFile` 刷成「现在」，于是「30 天前建的索引 + 今天补录了一个文件」
  会被误判成新鲜的。
- **「7 天」这个阈值只保留一份**：`lib/index-store.js` 是单一事实来源，
  `lib/doctor.js` 与 `bdp ask` 用同一个值，不会对「索引算不算过期」给出不同答案。

### 🧪 测试

- 新增 `test/index-health.test.js`（10 项）：四档状态各自的判定、CLI 与 MCP 的同一口径、
  `empty` 与 `missing` 的区分、以及「**过期索引不得把结论抹掉**」这条不变量。
- 新增 `test/runtime-closure.test.js`（4 项）：把「引擎永不**同步**调用」这条边界
  从**源码文本扫描**改到**运行时**上：

  - 契约 9 扫的是**目录树**，有两类洞它看不见 —— ① **别名**：
    `const ss = require("child_process").spawnSync; ss(...)` 在文本里没有 `spawnSync(`；
    ② **越界**：require 一个 `lib/` 与 `bin/` 之外的模块，扫描根本不知道它存在。
  - 现在改为：预加载探针记录运行期间**真正发生过的**同步子进程调用，并导出
    **运行时导入闭包**。断言真实 CLI 一次同步调用都没有发生，且闭包完全落在
    `lib/` + `bin/` + `node_modules` 之内 —— 也就是契约 9 扫描的那片区域**确实是全部**，
    不是「扫到的那部分」。
  - 同时断言引擎层 `lib/pan.js` **确实在闭包里**，免得「零同步调用」只是因为
    引擎路径压根没走到。
  - 变异测试确认非空断言：把 `lib/pan.js` 的引擎调用换成 `spawnSync` → 用例变红；
    require 一个 `lib/`+`bin/` 之外的模块 → 用例变红；`indexHealth` 永远返回
    `complete` → 3 项变红。
- 测试总数 506 → **520**。

### 📚 文档

- README / Skill 文档写明索引的四档状态与 `total: null` 的含义（`0` 与 `null` 的区别），
  以及新鲜度以「最近一次 build」为准。

### 📦 分发

- 重建 `baiduwangpan-skill.zip`（44,802字节 / 8 个文件）。

## v1.13.0 — 2026-11-18

> 主题：**个人版共享文件夹**（普通文件夹右键「共享」/「共享给我的文件夹」）——
> 用 `/sharedir` 接口，不创建团队空间。**已通过两个真实百度账号的跨账号验收。**

### ✨ 功能

- 新增个人版 `bdp shared create/list/ls/members/invite/remove/cancel/put/get`，对应普通文件夹右键「共享」及「共享给我的文件夹」，不使用团队空间接口。
- 实现共享设置、成员与邀请链接管理、32MiB 以内单文件分块上传和下载；写操作需确认，dry-run 不请求接口，移除成员保留文件。
- 拥有者保留真实路径，接收者保留 `/<share>拥有者UK-目录FID` 路径；不回退到个人目录，不覆盖已有同名文件。

### 🔧 修复

- **下载 dlink 的 http:// scheme 不再直接拒绝**：实测（真实账号）服务端当前下发的
  dlink 是 **https**（`https://d.pcs.baidu.com/file/<hash>?fid=…&rt=pr&sign=…`），
  但仍按「可能出现 http://」做防御 —— 直接放行 http 会把 BDUSS Cookie 明文发到网络上。
  现改为**主机白名单仍是安全边界、scheme 升级到 https**：凭证不外发，也不因 scheme
  卡住真实下载。非百度主机仍被拒绝。
- **所有者路径向上查找共享祖先目录改为批量取元信息**：`/api/filemetas` 的 target
  支持数组，一次可拿整条祖先链的 fs_id/isdir，不再每层单查。实测 50 层路径的
  请求数从 101 降到 53（filemetas 50 → 2）。超过 64 层的错误信息改为如实说明
  「已向上查找 64 层仍未找到共享目录」。
- **新增已登记错误码 errno=142 `SHARED_PERMISSION_DENIED`**（fatal / 不可重试）：
  服务端在成员被移除后只回 errno、不带任何文案，此前 CLI 只能丢一句
  「响应不是有效的成功结果」。现在结构化错误码与文案都指向「无权限访问该共享目录，
  请拥有者重新邀请」。

### 🧪 测试

- 测试总数 472 → **506**。
  计数口径为**用例声明数**（与 `test/doc-contract.test.js` 的核对方式一致）。
- 新增用例覆盖 errno=142 的登记口径与文案兜底（服务端只回 errno 时不再输出无信息量文案）。

### ✅ 验收（两个真实百度账号）

| 验收项 | 结果 |
|---|---|
| 拥有者建共享目录 → 生成邀请链接 | `/sharedir/create`、`/sharedir/invite/link` 均 `errno=0` |
| 接收方接受邀请 | 网页端「立即加入」→ `POST /sharedir/invite/accept` `errno=0`；接收方 `shared list` 可见该目录 |
| **接收方跨账号上传** | `shared put` 成功（fsId 210117295226797，42 字节，md5 一致）；**拥有者在自己的真实路径下看到同一个 fsId** |
| **移除成员后跨账号权限失效** | `shared remove` → 成员列表只剩拥有者；接收方 `shared list` 不再列出该目录，`shared ls` / `shared put` 一律 **errno=142** |
| 移除成员不删其文件 | 拥有者侧仍可见接收方已上传的文件（`delete_files=0`） |
| 服务端真实 dlink scheme | `https://d.pcs.baidu.com/…`（详见上方修复条目） |

测试用的共享目录已取消、已删除，**网盘无残留**。

### 📦 分发

- 重建 `baiduwangpan-skill.zip`（44,113 字节 / 8 个文件）。

## v1.12.1 — 2026-11-18

> 主题：**修好 `bdp transfer` 的真实成功路径** —— 之前它被一个上游引擎缺陷挡住，
> 而上游给出的报错把用户引向了错误的方向（怀疑自己的 STOKEN 过期）。

### 🔧 修复

- **引擎从 BaiduPCS-Go v4.0.1 升级到 v4.0.2**，修好分享转存的**成功路径**。
  v4.0.1 存在上游缺陷 [#534](https://github.com/qjfoidnh/BaiduPCS-Go/issues/534)：
  它用 Chrome/76 UA 请求分享页，百度反爬会把这种请求弹到一个**不含 `loginstate`** 的登录页，
  于是引擎判定「没有 STOKEN」并报「请确认登录参数中已经包含了网盘STOKEN」。
  **这与用户的 STOKEN 毫无关系** —— 实测中 STOKEN 有效、Web API 正常，转存仍然失败。
  v4.0.2 改用 NetdiskUA 并放宽正则终结符后才真正走通。
  实测（同一账号、同一分享链接、同一目标目录）：

  | 引擎 | 结果 |
  |---|---|
  | v4.0.1 | `分享链接转存到网盘失败: 请确认登录参数中已经包含了网盘STOKEN` |
  | v4.0.2 | `分享链接转存到网盘成功, 保存了<文件名>到当前目录` |

  转存目标目录经网盘侧确认确实落地（`ls` 可见被转存的文件），随后已清理，无残留。
- **转存前核对引擎版本**：CLI 现在会先跑一次引擎 `--version`，发现低于 v4.0.2 就**直接拦下**，
  并给出可执行的升级指引（`npm i -g baiduwangpan-cli`），而不是让用户对着上游那句
  误导性报错去检查自己的 STOKEN。探测不出版本时**不阻断** —— 探测是辅助检查，
  不能变成新的失败点。
- 引擎升级不改变任何命令的输出格式：v4.0.2 下 `share list` **仍然**有 nil pointer panic
  （与 v4.0.1 相同），因此 `bdp share list` 继续走网页 API。

### 🧪 测试

- 新增 6 项用例覆盖引擎版本闸门：版本解析、`v4.0.2` 分水岭判定、旧引擎被拦下且**不真的去跑转存**、
  新引擎正常转存、版本探测失败不阻断、`--dry-run` 不触碰引擎。
  全部用例在**所有平台**执行（用假引擎注入，不依赖可执行位）。
- 测试总数 466 → **472**。

### 📚 文档

- README / Skill 文档写明分享转存对引擎版本的**硬性要求**，并把「STOKEN 报错」的真实成因
  写清楚；故障排查新增一节专门解释这句话的来源与升级方式。

### 📦 分发

- 重建 `baiduwangpan-skill.zip`（43,208 字节 / 8 个文件）。

## v1.12.0 — 2026-11-18

> 主题：**个人版分享转存命令（`bdp transfer`）+ 三份 PR 的严格审核修复**，以及 README / CHANGELOG 的精简归档。

### ✨ 功能

- **新增 `bdp transfer <url> [--pwd CODE] [--dry-run] [--yes]`**：异步封装 BaiduPCS-Go v4.0.1 的
  个人版分享链接转存。实际写入需确认，`--dry-run` 不调用引擎。失败正文或异常退出**不能伪装成成功**。
- 新增 `CONTRIBUTING.md`：README 顶部的 **PRs Welcome** 徽章此前指向缺失的文件（404）。
  内容涵盖改动前是否需要先开 Issue、本地环境与测试方式、CLI/MCP/Skill 文档同步要求、
  PR 的范围与提交信息、`baiduwangpan-skill.zip` 的重建流程，以及本项目的安全底线
  （不提交凭证、不谎报成功、引擎输出视为不可信输入）。

### 🔧 修复

- **转存成功判定锚定 stdout 末尾**：上游 v4.0.1 打印成功行后即结束，此前逐行匹配成功字样
  会把「成功行之后还有输出」也当成成功。失败行优先于成功行。判定抽成纯函数
  `classifyTransferOutput`，使这些断言在**所有平台**都执行。
- **提取码字符集是本 CLI 自加的限制**（`[A-Za-z0-9]{4}`）：上游 v4.0.1 只校验提取码**长度**
  是否为 4，并不校验字符集。文档不再把它说成引擎的要求。
- **披露 `--pwd` 全局解析变化的影响面**：`--pwd` 走顶层参数校验，这**影响所有使用 `--pwd` 的命令**
  （含既有的 `bdp share set`）—— 此前 `--pwd` 会静默吞掉下一个参数（如 `--json`），现在取值缺失 /
  为空 / 以 `-` 开头都直接报「选项取值非法」。属行为变化，既有脚本需留意。
- **修复 Linux 扫码登录无法发现只提供 `microsoft-edge-stable` 的 Edge 安装**；同时识别 beta/dev 通道。
  浏览器检测回归测试使用隔离的 PATH，不依赖本机浏览器或手动软链接。

### 🧪 测试

- 新增参数、确认、CLI JSON 和假引擎端到端测试；新增逐条断言**判定与上游状态行格式完全一致**的用例
  （对照 `baidupcs.go:86` 的 `OperationShareFileSavetoLocal` 与 `transfer.go:107` 的输出格式），
  上游若改文案，测试会立刻指出。
- 测试总数 444 → **466**。
  计数口径为**用例声明数**（与 `test/doc-contract.test.js` 的核对方式一致）；
  其中 5 项依赖可执行假引擎，**仅在 Linux/macOS 执行**，Windows 上被 skip。
- 变异测试确认新用例对旧实现**会变红**（非空测试）。

### 📚 文档

- **README 精简**：原先按版本堆了 8 段「🆕 vX.Y.Z 新增」（v1.7.0 ~ v1.9.1），内容与 CHANGELOG
  高度重复且**并非按时间顺序排列**，读者很难判断某项能力是哪版引入的。现合并为一段「📜 版本沿革」，
  只保留**至今仍影响使用方式**的十项（响应信封、结构化错误码、提示注入防线、凭证脱敏、
  失败不伪装成功、md5 反混淆等），并保留并发基准表。
- **CHANGELOG 归档**：v1.9.2 及更早的版本记录移到 `docs/CHANGELOG-archive.md`，主文件自 v1.10.0 起。
  内容**逐字保留**，仅拆分成两个文件，归档文件开头有回链。
- 契约 10 要求 README 与 CHANGELOG 的并发性能表逐格一致，两边的表都留在主文件里，未受影响。

### 📦 分发

- 重建 `baiduwangpan-skill.zip`（42,597 字节 / 8 个文件）。

## v1.11.3 — 2026-11-02

> 主题：**把剩下的同步 curl 和缺的命令补上**。群文件下载、curl 传输、预览 HEAD 不再冻住事件循环。MCP 补齐群工具。CLI 补上 `rename` 与 `doctor`。

### 🔧 修复

- **curl 传输与群文件下载改为异步 spawn**（`lib/http.js` 的 `spawnCollected`）。`webTransport=curl`、`gdownload`、预览 HEAD 兜底都不再 `spawnSync`。下载时限不变（单文件约 3600s、打包约 7200s），但只占这一次调用。
- **`bdp_search` 的 keyword、`bdp_ask` 的 query 必须是字符串**。数字不会再被悄悄当成搜索词。
- **`bdp_rename` 的非字符串 `from`/`to` 会真的改名**（`-32001`）：此前 `{to: 123}` 被
  `String()` 成 `"123"`、`{to: {}}` 成 `"[object Object]"`、`{from: 123}` 成 `"/123"`，
  `dryRun:false` 时**真的在网盘上改名** —— 与 v1.11.2 修的 `bdp_mkdir {path:123}` 同一类
  （非字符串被静默强转成真实写操作）。现在 `files[]` 逐项校验类型/长度；`renameFiles` 也加了
  兜底不再是 `String()` 照改。目标名的语义（含 `/`、`.`、`..`、控制字符）仍是**逐条**记失败
  —— 批量接口不该因为一条坏名字整批中止。
- **`bdp_organize` 的 `target` 未校验类型**：`{target: 123}` 会把数字当成目标根目录。现在必须是字符串路径。
- **`bdp config --set --json` 的 `file` 脱敏**，与 whoami 一样不再回显本地绝对路径。

### ✨ 功能

- **MCP 群工具**：`bdp_gshares` / `bdp_gls` / `bdp_gtree` / `bdp_gdownload`。下载必须传布尔 `confirm: true`。
- **`bdp rename <path> <newName>`**：与 `bdp_rename` 同一套规则，默认 dry-run，`--yes` 才改名。目标不能含 `/`、`\`，不能是 `.` 或 `..`。
- **`bdp doctor`**：一次报出登录态、配置是否可读、引擎能否启动、索引是否在 7 天内。索引过期只警告。输出不含本地路径。
- **`npm run bench:concurrency`**：不连真实网盘的 1/2/4/8 并发曲线，可进 CI。

### 🧪 测试

- `test/envelope-read.test.js`：cat/head/tail/grep 的 `--json` 用假引擎和本机 HTTP 验证信封，不再因没有网盘账号而跳过。
- `test/async-curl.test.js`、`test/rename-doctor.test.js`，以及 MCP 参数矩阵补上群工具和 search/ask。
- `test/rename-args.test.js`：`bdp_rename` / `bdp_organize.target` 的参数闸门（含「参数错误与
  dry-run 都**不得**触发真实 mv」这条，直接对着上面那个写操作缺陷）。
- `test/bench-concurrency.test.js`：基准脚本同时守**库式入口**（`runLevel` 的 4 路墙钟）与
  **CLI 入口**（曲线真的输出两档 / 闸门被抬到 16 / **只有一档必须 FAIL**）。
  后者是写测试时立刻抓到的脚本自身 bug：`--levels` 用 `parseInt("1,4")` 解析 → 恒等于 1，
  曲线只剩一档而判定条件写的是 `results.length > 1 && …` → **静默通过**。
- **契约 9 从「扫固定 4 个文件」改成「全目录扫 `lib/`+`bin/` + 白名单」**：此前新增的
  `lib/doctor.js`、`lib/rename.js` 根本不在扫描范围，「只要新开一个文件就能绕过全部保证」。
  白名单每条都写明理由（chcp / command -v / taskkill），且白名单文件里用 `spawnSync` 起**引擎**
  仍然算违规。已用探针文件实测：新文件里的 `spawnSync(cfg.pcsPath)` 现在会被抓出来。
- 测试总数 414 → **444**（`414` 是上一发布版 v1.11.2 的实际值；此前误写成中途提交的 420）。

### 🔒 输出净化（`raw` 字段 / 人读版 / 错误长度）

- **CLI `--json` 的 `raw` 字段未标记**：引擎原文是**远端可控**的内容（会回显远端文件名 / 错误文本），
  此前直接交给 Agent，等于让它把「数据」当「指令」。现在与 MCP 侧一致，包上
  `<untrusted_engine_output>…</untrusted_engine_output>`（深度遍历，只处理名为 `raw` 的字符串字段）。
- **人读版 `bdp ls` / `bdp get` 直出引擎原文**：远端文件名里的 ESC / OSC 能劫持终端
  （清屏、改标题、写剪贴板）。现在同样过 `sanitizeControl`（保留 `\t` / `\n` / `\r`）。
- **CLI 错误消息无长度上限**：实测引擎一大段输出能让 `--json` 的 `error` 达 50KB，
  一次失败就把 Agent 上下文挤爆；MCP 侧早就有 1000 字符上限，两侧文案因此不一致。
  新增共享的 `capErrorMessage()`（`lib/sanitize.js`，上限 1000），CLI 与 MCP 用**同一个常量**。

### 🛡️ 四路审核修复（v1.11.3 轮）

> 审核基线 `c0cb1c5`。下面每一条都有实测复现，且多数被**两路以上独立命中**。

- **`bdp rename` 可以重命名网盘根目录**：`from:"/"` 归一化后就是根，`--yes` 时把
  `mv / /root-new` 直接投给引擎。现在根路径与「归一化后变成根」的写法（`/a/..`）都拒绝。
- **`from` 含 `..` 会被静默改写成另一个文件**：`/a/../../etc/passwd` 归一成 `/etc/passwd`，
  用户以为改的是 A、实际改的是 B。现在含 `..` 段一律拒绝（请传规范化后的绝对路径）。
- **目标名含不可见格式符时「预览 ≠ 执行」**：U+202A-202E / U+2066-206F / U+FEFF 会被
  `sanitize` 从**回显**里剥掉，但文件真的带着它们落盘 —— Agent 按预览名寻址会指向另一个文件
  （扩展名伪装）。现在这类字符**拒绝**而不是剥离，`from` 里同样拒绝。
- **目标名纯空白 / 超长未挡**：`rename /a.txt "   " --yes` 会造出「看不见名字」的文件；
  超长名（>255）也不拦。现在两侧同口径（`renameFiles` 层挡，CLI 与 MCP 都覆盖）。
- **`bdp organize --target ../../x` 零校验**：`--apply` 会拿 target 直接 `mkdir` + `mv`，
  计划项 `to` 就是 `../../x/文档/x.pdf`。现在 MCP 与 CLI 共用同一套归一校验（拒绝 `..`、归一成绝对路径）。
- **`bdp doctor` 对「PATH 上的引擎」给假阴性**：`checkEngine` 用 `fs.existsSync` 判存在，
  而 `findPCS()` 的兜底正是一个**裸名** `BaiduPCS-Go` —— 引擎明明能跑却被报「引擎文件不存在」且退出码 1。
  现在裸名交 `spawn` 判定。
- **`bdp doctor` 对「配置的引擎已失效」给假阳性且不可见**：`resolvePcsPath` 会静默回退到自动发现，
  于是「我配的那个引擎坏了」（安全上是**静默引擎替换**）对调用方完全不可见。现在输出
  `engine.source`（`configured`/`path`/`auto-fallback`），回退时进 `warnings`。
- **群下载失败只说「下载失败」**：超时（可重试）/ 输出超限（改参数）/ 0 字节（换链接）的处理动作不同，
  此前一律同一句话。现在消息带原因，口径与 `http.assertCurlOk` 一致。
- **群下载落盘名未挡 Windows 保留设备名与 ADS 流**：`CON` 会让 `curl -o` 写到控制台、
  `x.txt:hidden` 是 NTFS 数据流。现在回落到兜底名。
- **群文件列表页 `page` 未钳制**（`page=-3`/`1e9` 原样拼进 URL），现在与 `pageSize` 同口径。
- **`spawnCollected` 静默吞掉非法数值**：`timeoutMs:"abc"` → `NaN` → `setTimeout(NaN)` 变成 **1ms**
  （每次调用都立刻超时，还往 stderr 吐 NaN 警告）；`0` 被 `||` 吞成默认值。现在显式 `Number.isFinite` 归一。
- **人读通道泄漏本地绝对路径**：`bdp gdownload` / `bdp get <gid>:<fsid>` 的人读输出、
  `bdp cache info` 的 `cacheDir`、`gdownload --verbose` 的 cwd 此前都直出（`--json` 已脱敏，人读没跟上）。
  现在统一过 `redactLocalPaths`。
- **`bdp rename` 人读输出直出远端文件名**（含 ESC 会打到终端），现在过 `sanitizeControl`。
- **`bdp_rename` 的工具描述与实现矛盾**：schema 写「`to`：新文件名**或完整新路径**」，
  实现却拒绝含 `/` 的目标 —— 这是 Agent 唯一能读到的权威说明，照着传必然失败，
  还暗示「可以借改名移动文件」。已改为「仅新文件名」并指向 `bdp_move`；同时删掉不存在的
  「`->` / `=>` 规则串」描述。

### 📚 文档

- `commands.md` 补 `### rename` 与 `### doctor` 两节（含退出码语义：`doctor` 的 `ok=false` 退 1 不代表崩了）。
- README 的完整命令参考补 `bdp rename` / `bdp doctor` 两行（此前主入口完全看不到这两个新命令）。
- SKILL.md「MCP 工具从 14 → 23」改为 **19 → 23**（基线错：v1.11.2 实测就是 19）。
- v1.11.2 段落的测试数与 zip 体积还原成**该 tag 的真实值**（414 / 38,346）——
  此前被改写成后面提交的水位（420 / 40,748），使已发布的发布说明与自己的 tag 不自洽。

### 📦 分发

- 重新构建 `baiduwangpan-skill.zip`（40,873 字节 / 8 个文件）。
- **已发布到 npm：`baiduwangpan-cli@1.11.3`**（2026-11-03）。
  `npm view baiduwangpan-cli version --prefer-online` → `1.11.3`；并已从 registry 装到干净目录实跑验证。
- v1.11.0 / v1.11.1 / v1.11.2 是**未发布**的开发 tag，首次对外发布即本版。

---

## v1.11.2 — 2026-11-02

> 主题：**MCP 参数校验统一到 -32001** —— 四路审核的 P2-4 发现。
> 其中一条是**会真的写数据**的：`bdp_mkdir {path: 123}` 会在网盘根目录建出一个名为 `123` 的目录。

### 🔧 修复

- **参数错误被误报成服务端错误（-32000 → -32001）**：此前 `bdp_remove` 缺 `confirm`、
  `bdp_organize` 缺归类维度、`bdp_gsearch` 缺 gid/keyword 都抛普通 `Error` →
  MCP 侧映射成 `-32000 / severity=unknown / retryable=false`，Agent 会以为「百度侧出问题了」，
  甚至去提 Issue。现在统一打 `toolArgumentError` → **`-32001 / user-error / 不重试`**。
- **`bdp_mkdir {path: 123}` 会真的建出名为 `123` 的目录**：数字被 `String()` 之后直接拼进引擎参数。
  现在路径参数做**类型校验**（必须是字符串）+ 长度上限（4096）+ 控制字符拒绝 —— 引擎根本不会被调用。
- **`bdp_gsearch` 缺参时先打网络请求**：报的是「无法获取 bdstoken: Web 会话未认证」。
  现在先校验 `gid`/`keyword`，参数错就直接 `-32001`，不发任何请求。
- **`bdp_remove` 的 `confirm` 必须是布尔 `true`**：字符串 `"true"` 也拒绝
  （布尔与字符串混用会让这道确认闸门形同虚设）。
- **`bdp_read {lines:"abc"}` 静默回落 20**：现在 `lines` 必须是整数且在 `1–10000`，
  否则 `-32001`（此前调用方以为参数生效了）。
- **超长路径报「引擎找不到」**：`path` 40000 字符会真的 spawn 并返回 `ENAMETOOLONG`，
  被映射成「未找到 BaiduPCS-Go 可执行文件」。现在长度上限 4096，直接 `-32001`。
- 校验覆盖面：`bdp_ls` / `bdp_read` / `bdp_preview` / `bdp_peek` / `bdp_get` / `bdp_put` /
  `bdp_move` / `bdp_copy` / `bdp_remove` / `bdp_mkdir` / `bdp_organize` / `bdp_gsearch`。
  `bdp_put` 的 `local` 是**本地**路径，只做字符串/长度校验，不套网盘路径规则。

### 🧪 测试

- 新增 `test/mcp-args.test.js`（4 条 / 15 个非法参数用例）：
  参数错误矩阵、`bdp_mkdir {path:123}` **不得触发引擎**、端到端 `error.code === -32001`、
  合法参数（含空格路径）不被误伤。
- 测试总数 410 → **414**。

### 📦 分发

- 重新构建 `baiduwangpan-skill.zip`（38,346 字节 / 8 个文件）。
- **npm 上仍为 1.10.2**：`v1.11.0` / `v1.11.1` 是未发布的开发 tag，首次发布将是本版。

---

## v1.11.1 — 2026-11-02

> 主题：**四路审核的修正版** —— v1.11.0 的两条对外声明被审核**实测证伪**，本版修正实现与措辞。
> v1.11.0 的 tag 保留为历史记录；npm 上尚未发过 v1.11.0，本版是首个发布版本。

### 🔧 修复

**P1 —— 两条声明被实测证伪**

- **「全库没有任何同步引擎调用点」不成立**：`bin/bdp.js` 的引擎登录此前是 `spawnSync`（30s 上限），
  一次调用把整个 Node 进程冻住。现在改走 `lib/pan.js` 的异步 runner。
  **契约测试的扫描范围也补上了 `bin/`** —— 此前只扫 lib/ 三个文件，正是它没抓到这里的原因
  （审核用「在 bin/bdp.js 注入一个 spawnSync(cfg.pcsPath, …)」做突变测试验证过这个盲区）。
- **「唯一还走同步子进程的是 curl 传输模式」不成立**：`lib/pan.js` 的 Range 读取**无条件**走
  `http.curlRange`（内部 spawnSync），**没有传输门控** —— 于是**默认的 native 传输**下，
  `cat`/`head`/`tail`/`grep` 每次都同步 fork curl，事件循环照样被冻住
  （审核运行时实测：默认配置下 cat/head/grep 仍产生 `spawnSync("curl")`）。
  现在按传输模式分流（与 `lib/preview.js` 的 readRange 同一套写法）：
  native → `http.fetchRange`（异步 fetch），curl → `http.curlRange`。

**P2**

- **截断诊断在写操作上丢失**：`mkdir`/`rm`/`mv`/`cp`/`quota`/`share`/`offline`/`recycle`
  直接调 `runPCSResultAsync` 却**不看截断标志**，25MB 的引擎输出会被当成「无输出」，
  报出「无法解析输出」这种误导性结论。现在截断在**唯一出口**就抛错 —— 两条路径的诊断一致。
- **`bdp share cancel` 中途失败会中断后续并丢掉已完成结果**：现在与 `bdp rm` 口径一致
  —— 逐条汇总、单条失败不影响其余，部分失败退出码 1。
- **`bdp organize --apply` / `bdp dedup --remove-duplicates` 部分失败时退出码仍是 0**：
  Agent 只看退出码会把「部分没删掉」当成「全部成功」。现在部分失败退出码 1。
- **MCP 成功响应里的逐条 error 未脱敏**：`bdp_rename` 的 `results[].error` 里的本地绝对路径
  会原样进 Agent 上下文，现在走同一套 `sanitizeErrorMessage()`。
- **`bdp config --json` 泄漏本地绝对路径**：`pcsPath`/`browserProfile` 现在与 `bdp whoami --json`
  口径一致，脱敏后再输出。
- 并发闸门归一化：`BDP_MCP_MAX_CONCURRENCY=0` 现在是 **1**（此前被 `|| 4` 吃掉，实际得到 4）。
- 超时消息：小于 1s 时显示毫秒（此前显示「超时（0s）」这种自相矛盾的文案）。

### 🧪 测试

- 新增 `test/native-transport.test.js`（2 条）：native 传输下 `cat`/`head`/`tail`/`grep`
  **不得**产生任何 `spawnSync` 调用（这条直接守住上面那个 P1）。
- `test/async-engine.test.js` +1 条：写操作超限也要报「20MB」（截断诊断不能丢）。
- 契约测试的「同步引擎调用点 = 0」断言**扩展到 `bin/`**。
- 测试总数 407 → **410**。

### 📚 文档

- README / SKILL.md / commands.md 的同步路径说明改为**准确清单**：
  明确区分「引擎调用点（已清零）」与「仍存在的同步子进程（curl 传输模式 / 群文件下载 / 预览 HEAD 兜底）」。
- CHANGELOG v1.11.0 段的两条不实声明，由本段明确纠正（历史段保留原文，不改写历史）。

### 📦 分发

- 重新构建 `baiduwangpan-skill.zip`（38,343 字节 / 8 个文件）。

---

## v1.11.0 — 2026-11-02

> 主题：**全异步化** —— 消灭「同步引擎路径」这个类别。
> 此前 15 条命令走同步 `spawnSync` 调 BaiduPCS-Go：一次调用就把整个 Node 进程冻住，
> 引擎挂死 = MCP 服务器整体不可用、且没有自愈。现在**一条同步引擎路径都不剩**。

### ⚡ 性能与稳定性

- **写操作不再冻结事件循环**：`mkdir` / `rm` / `put` / `mv` / `cp` / `quota` / `offline` /
  `share` / `recycle` / `cat` / `head` / `tail` / `grep` / `peek` / `get` 全部改为**异步 spawn**。
  此前它们走 `spawnSync` —— 一次调用就把整个 Node 进程卡住，MCP 单进程下**所有**并发请求排队，
  且引擎挂死时**整个服务器**永久不可用。
- **同步包装器整体删除**：`lib/pan.js` 的 `runPCSResult`（spawnSync）与 `runPCS`（同步包装）
  已删除，`lib/pcs-extra.js` 自带的 `spawnSync` 版引擎调用也删除 ——
  现在**全库没有任何同步引擎调用点**（契约测试会持续守住这条线）。
- **统一到一条引擎通道**：`lib/pcs-extra.js` 与 `lib/preview.js` 的引擎调用改为复用
  `lib/pan.js` 的异步 runner（超时 / 输出上限 / 截断通道判定都在那一处）。

### 🧪 测试

- 新增 `test/async-engine.test.js` 的 2 条：写操作并发期间**定时器仍能触发**（不再冻结事件循环）、
  写操作的结果与失败语义不变（mkdir 幂等 / rm 逐条汇总）。
- 契约测试的「同步遗留清单」断言改为**结构性不变量**：
  源码里同步引擎调用点必须为 **0**，且三处文档必须声明「已清零」、不得再列出任何命令。
- 既有测试改为 `await` / `assert.rejects`；引擎 mock 从 `spawnSync` 形态改为**真进程形态**
  （EventEmitter + stdout/stderr 流 + close/error 事件）。
- 测试总数 406 → **407**。

### 📚 文档

- README / SKILL.md / commands.md 的「已知遗留（同步引擎路径）」清单**归零**：
  此前写着「15 条仍是同步的」，现在改为「已清零」并说明为什么。
- **仍然存在**的一处同步子进程：`webTransport=curl` 的**传输模式**（HTTP 层，不是引擎调用）。
  默认的 `native` 传输用 fetch，无此问题；curl 模式会让 `--concurrency` 失效（v1.8.1 起已记录）。

### 📦 分发

- 重新构建 `baiduwangpan-skill.zip`（38,080 字节 / 8 个文件）。

---

## v1.10.2 — 2026-11-02

> 主题：**边界穷举审核的补丁** —— v1.10.1 发布到 npm 之后，第四路审核（边界穷举）又查出 3 项缺陷。
> 本版修掉这 3 项。

### 🔧 修复

- **引擎时限超过 2³¹ 会被 Node 静默截断成 1ms**：
  `BDP_ENGINE_TIMEOUT_MS=2147483648` 时 Node 只打一条 `TimeoutOverflowWarning` 就把时长截成 1ms ——
  用户「把超时调大」反而让**每一次**引擎调用都在 4ms 内失败，而错误消息宣称「超时 2147484 秒」，
  与实际行为完全矛盾。现在时限归一化：超过 2³¹−1 截到上界；非法/非正取值
  （`0` / `-1` / `abc` / 空）回落到默认值（此前 `-1` 会变成 1ms 的病态超时）。
- **同步版的 ENOBUFS 不含通道信息 —— stderr 超限被误报成 stdout**：
  Node 的 `spawnSync` 对 stdout / stderr 超限**一律**返回 `error.code=ENOBUFS`，
  所以同步版此前**永远**说 stdout（异步版能分别报），同一份引擎行为在两条路径上结论不同。
  现在按「已收回多少字节」反推通道，两条路径一致。
- **`bdp --profile x`（只给 profile 不给命令）静默建号**：
  `--profile` 被前置换到 `profileName`（**不进** `preCommandFlags`），所以「缺少命令」守卫漏掉了它 ——
  结果是**建出并激活**一个垃圾 profile（名字还可能是打错的），打印帮助后**退出 0**，
  Agent 会把它当成成功。现在「缺少命令」的检查**前移到切换 profile 之前**，与其它全局开关口径一致。

### 🧪 测试

- 新增 `test/engine-timeout-guards.test.js`（4 条）：时限归一化（溢出 / 非法值）、
  同步版 ENOBUFS 通道判定、`bdp --profile x` 不建号。
- 测试总数 402 → **406**。

### 📦 分发

- 重新构建 `baiduwangpan-skill.zip`（38,273 字节 / 8 个文件）。
- 已发布到 npm（`npm latest` = 1.10.2）。

---

## v1.10.1 — 2026-11-02

> 主题：**止血与对齐** —— 修掉 v1.10.0 异步化引入的 2 个 P0 回归，
> 一次清干净 9 项文档漂移，并给「文档漂移」装上**自动守门**。

### 🔧 修复

- **引擎输出超限 → 明确错误，不再返回「空成功」**（P0-1，v1.10.0 引入的回归）：
  引擎 stdout 超过 20MB 时，此前输出被丢弃而 `truncated` 标志**无人读取** ——
  MCP 返回 `{"path":"/","total":0,"entries":[]}` 且 `isError:false`，
  Agent 会据此得出「目录是空的」这个**确定性错误结论**。
  现在超限抛明确错误（`error.message` 含「20MB」，`error.code` = `-32000`），
  **不再出现 `total:0` 的静默成功**。同步版的 `ENOBUFS` 也从「误报成引擎不存在」
  改成「输出超限」。
- **引擎挂死 → timeout 内明确失败**（P0-2，v1.10.0 引入的回归）：
  异步 spawn 此前**没有 timeout** → 引擎挂死 → Promise 永不 settle →
  MCP 闸门槽位**永不释放** → **4 个挂死即整个 MCP 服务器永久不可用**。
  现在引擎调用带超时（读操作 120s、写操作 600s，可用 `BDP_ENGINE_TIMEOUT_MS` /
  `BDP_ENGINE_TIMEOUT_SLOW_MS` 覆盖），超时 kill 子进程并抛明确错误
  （`severity: retryable` —— 引擎挂死是环境问题，Agent 退避重试是有意义的）。
- **stderr 与 stdout 同为 20MB 上限**（P1-4）：
  `child.stderr` 此前**完全无上限**（实测 60MB stderr 全保留，RSS +121MB）。
  现在两者同上限，超限一律转成明确错误。
- **stdio 传输补上并发闸门**（P1-3）：
  闸门此前**只覆盖 HTTP 路径** —— 实测 12 个并发 `bdp_ls` 起到 **12 个同时存活的引擎进程**
  （stdio 是 MCP 默认传输，也是 Agent 最常用的接法）。
  现在 stdio 与 HTTP 走**同一段闸门逻辑**，并发上限统一由 `BDP_MCP_MAX_CONCURRENCY` 控制
  （默认 4）。口径说明：限的是**工具调用总数**，不是引擎进程数。
- **路径脱敏抽公共函数，CLI 与 MCP 共用**（P1-5）：
  MCP 侧的正则以**空白**为终止符 → 含空格的路径（`C:\Program Files\...`）
  只遮蔽第一段，残留目录结构与文件名；CLI 侧顶层 catch **完全不做脱敏**。
  现在统一走 `lib/sanitize.js` 的 `redactLocalPaths()`，两侧对同一输入产出一致结果。
- **后置 `--profile` 取值校验**（P2-6）：
  `bdp error -3 --profile --json` 此前会把 `--json` 建成一个垃圾 profile 并**激活**它
  （正是 v1.9.2 声称修复的同一个 bug —— 只修了前置位）。
  现在前置/后置**共用**同一个校验函数，缺值也报错退出 1。
- **`--json-file` 取值校验**（P2-7）：
  `bdp --json-file --json error -3` 此前会把 `--json` 当成输出文件名，
  在当前目录**真的建出**一个名为 `--json` 的文件。现在同样报错退出 1。

### 📚 文档

- `bdp error` 字段清单**四处逐字段一致**（`bdp help error` / SKILL.md / commands.md / README）：
  此前 README / SKILL.md / commands.md / `bdp help error` 各漏了 `codeText` 或 `description`。
- `meta.version` 示例统一到 1.10.1（`commands.md` / `examples.md` 两处此前仍是 1.9.0）。
- 布尔取值集合补全（`yes`/`no`/`on`/`off`/`""`），并写明**大小写不敏感、忽略首尾空白**。
- 补三段此前**任何用户可见文档都没写**的语义：
  ①「只给开关不给命令 → 退出码 1」（裸跑 `bdp` 仍打印帮助并退出 0）；
  ②全局选项的前置能力（含此前漏掉的 `--profile` / `--json-file`）；
  ③`bdp error` 的 code 取值规则（只接受 纯数字 / `errno=NNN` / `errno = -3`）。
- **同步遗留清单补全**（README / SKILL.md / commands.md 三处一致）：
  `cat`/`head`/`tail`/`grep`/`peek`/`get`/`put`/`mkdir`/`rm`/`mv`/`cp`/`quota`/`offline`/`share`/`recycle`
  共 **15** 条（+ `preview` 的回退说明）—— 原清单只写了 10 条，漏了 5 条读命令。
- v1.10.0 性能摘要补齐 1/2/4 并发档、52 次定时器与**测量环境口径**；
  `commands.md` 补上此前缺失的 `gdownload` / `cache` 两节。

### 🧪 测试

- 新增 `test/doc-contract.test.js`（12 条）—— **文档契约测试**（F22）：
  自动断言「字段清单四处一致 / 运行时键集 == 文档字段表 / 数量口径 / 版本号 / zip 逐字节一致」，
  以及本轮新写的**语义**（D5 布尔取值集合 / D6 退出码 / D8 code 取值规则 / D9 遗留清单 / D10 性能表互校）。
  **判据**：把 `commands.md` 里的 `codeText` 删掉 → 测试**必须失败**（已实测）。
- 新增 `test/mcp-concurrency.test.js`（2 条）+ `test/mcp-concurrency-env.test.js`（1 条）：
  stdio 并发闸门（≤4）与 `BDP_MCP_MAX_CONCURRENCY` 生效。
- 新增 `test/redact-paths.test.js`（11 条）：路径脱敏（CLI / MCP 两侧一致 + 全部路径形态）。
- 新增 `test/cli-flag-guards.test.js`（6 条）：`--profile` / `--json-file` 的取值守卫与等号形式。
- 扩展 `test/async-engine.test.js`（7 → 14 条）：输出超限、stderr 上限、超时 + kill，
  以及 MCP 层的 `isError` / `error.code === -32000` / `severity: retryable` 验收。
- 测试总数 363 → **402**。

### 🔍 四路审核（2026-11-02）→ 已全部修复

v1.10.1 发布前按任务书 §5 派了四路审核（正确性/回归、信息泄漏与安全、文档对拍、边界穷举）。
**三路 FAIL**（边界穷举在修复开始时仍在跑），共查出 **15 项**问题 —— 全部已修，并补了回归测试：

| 级别 | 问题 | 修法 |
|:--|:--|:--|
| **P1** | `lib/pcs-extra.js` 与 `lib/preview.js` 的**同步**引擎调用**完全没有 timeout** —— 引擎挂死时 `spawnSync` 冻结**整个** Node 进程（不只是占一个闸门槽位），MCP 服务器整体不可用 | 新增 `lib/engine-timeout.js` 作**单一事实来源**（读 120s / 写 600s），三处引擎调用点全部带上 `timeout` + `killSignal`；写档按**引擎真实子命令**分档（`offlinedl` 而非死条目 `offline`，并补 `d`） |
| **P1** | 「已知遗留（同步引擎路径）」清单**仍漏 6 条命令** —— 任务书与上轮审核都写错了（把 16 个「调用点」当成了 10 个「命令」）。`cat`/`head`/`tail`/`grep`/`peek` 也走同步引擎（`locate`/`meta`），`preview` 回退时也是 | 清单改为 **15** 条 + `preview` 回退说明，README / SKILL.md / commands.md 三处一致；契约测试新增「清单 == 实现」断言（命令→引擎子命令映射 + 调用点总数） |
| **P1** | 路径脱敏可被多种常规写法绕过：正斜杠 Windows 路径、UNC、无扩展名路径（**用户名反而泄漏**）、长/非字母数字扩展名、POSIX 含空格路径 | `redactLocalPaths` 重写：覆盖上述全部形态；路径末尾按「末段扩展名 / 末段首个空格」回退 —— **不误吞正文**、**幂等** |
| **P2** | CLI 错误通道只脱敏路径，**没做**控制字符剔除与伪标记中和 —— 与 MCP 口径不一致 | 新增共享的 `sanitizeErrorMessage()`（控制字符 + 标记中和 + 路径脱敏），CLI 与 MCP 走**同一个实现** |
| **P2** | CLI 的内层 catch（login / config --set / offline / profile 切换）绕过脱敏；`whoami` 的 `pcsPath` / `configFile` 直接回显绝对路径 | 内层 catch 与这两个字段全部走脱敏 |
| **P2** | `--profile -x`（单个连字符）仍会**建出并激活**垃圾 profile；`--profile " "`（纯空白）静默忽略 | 取值一律以 `-` 开头即拒绝；纯空白按空值拒绝 |
| **P2** | 后置位 `--profile=x` 等号形式不被支持（前置位支持 → 前后不对称） | parseArgs 支持 `--flag=value` 形式（`--profile` / `--json-file`） |
| **P2** | 前置位取值错误不走 JSON 通道（同一意图因参数顺序得到不同通道） | 两条路径统一按 `argv` 判定 `--json` |
| **P2** | README / SKILL.md 没写 MCP 并发闸门（上限、env、口径） | 补：stdio 与 HTTP 上限都是 4、`BDP_MCP_MAX_CONCURRENCY` 可调、口径是**工具调用总数** |
| **P2** | 契约测试对**本轮新写的语义零断言**（只守字段/数量/版本/zip 四类） | 契约测试 7 → 12 条，补 D5 布尔集合 / D6 退出码 / D8 code 规则 / D9 遗留清单 / D10 性能表互校 |
| **P3** | 无 id 的 `tools/call` 通知仍会收到响应（违反 JSON-RPC） | 通知不再回包 |
| **P3** | 超时提示始终指向 `BDP_ENGINE_TIMEOUT_MS`（写档实际用另一个变量） | 两个变量都写进提示 |
| **P3** | 契约测试的 zip 体积断言写在 `if(zm)` 里 —— 措辞一改就静默失效 | 改成无条件断言 |

> **契约测试的有效性判据已复测**：删掉 commands.md 里的 `codeText` 行 → **3 条断言同时失败**。
> 该测试还抓出一处**两轮审核都漏掉**的漂移：`commands.md` 里第二份 `meta.version` 示例。

### 📦 分发

- 重新构建 `baiduwangpan-skill.zip`（随 `skills/` 变更同步，38,272 字节 / 8 个文件）。

> **本版本已发布到 npm**（`npm latest` = 1.10.1；随后又查出 3 项边界缺陷，见 **v1.10.2**）。

## v1.10.0 — 2026-11-02

> 主题：**MCP 并发恢复** —— 把「Agent 调用效率」的真问题解决掉：引擎调用不再冻结事件循环。

### 🔧 修复

- **引擎调用冻结事件循环，MCP 并发等于串行**：
  实测引擎一次 `ls /` 耗时 594ms，期间 `setInterval(5ms)` **一次都触发不了** ——
  `spawnSync` 把整个 Node 进程卡死。而 MCP 服务器是**单进程**跑所有工具调用的，
  于是任何一次走引擎路径的调用都会让**所有并发请求排队**：
  实测 8 个并发 `bdp_ls` 耗时 4047ms，串行 8 次是 3488ms —— 并发比串行还慢，加速比 **1.0×**。
  现在 `ls` / `search` 走**异步 spawn**（`runPCSAsync`）：引擎进程各自独立并行跑，
  stdout/stderr **逐字节不变**，因此 `bdp ls` 的人类可读输出（直接打印引擎原文）
  与 `--json` 的字段结构完全不变。

  实测（同一台机器、同一网盘账号）：

  | 并发数 | 改前 | 改后 |
  |:---|:---|:---|
  | 1 | 436ms | ~470ms |
  | 2 | 869ms | 460ms |
  | 4 | 1733ms | 441ms |
  | 8 | **4047ms** | **554ms（7.3×）** |

  事件循环也不再被冻结：8 并发期间定时器触发 52 次（改前**单次**调用就是 0 次）。

### 📚 文档

- 纯内部改动 —— CLI 与 MCP 的输出契约、字段结构、人类可读输出均未变。

### 🧪 测试

- 新增 `test/async-engine.test.js`（7 条）：异步契约、并发重叠（4 并发耗时应接近 1 次而非 4 次）、
  并发期间事件循环仍能转动、解析结果与同步版逐字段一致、引擎错误文本仍按 errno 判定。
  测试总数 356 → **363**。

> **已知遗留**：`quota` / `get` / `put` / `mkdir` / `rm` / `mv` / `cp` / `offline` / `share` / `recycle`
> 的引擎路径仍是同步的（`lib/pcs-extra.js` 与 `lib/pan.js` 里其余的 `runPCS` 调用点）。
> 它们要么低频、要么是写操作（本就不该并发），故本版未动。

> **本版本尚未发布到 npm**（npm latest 仍为 1.8.5）。
> 需要 1.9.x/1.10.x 的功能请从 GitHub tag 安装：
> `npm install -g NkAntony777/baiduwangpan-cli#v1.10.0` 或等 npm 发布后再升级。

---

> **v1.9.2 及更早版本**的完整变更记录已移至 [docs/CHANGELOG-archive.md](docs/CHANGELOG-archive.md)，
> 以免主文件过长而难以检索。本文件自 v1.10.0 起。
