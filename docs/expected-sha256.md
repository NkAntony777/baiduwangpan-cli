# EXPECTED_SHA256 核对表（官方 release v4.0.2）

来源：`https://github.com/qjfoidnh/BaiduPCS-Go/releases/download/v4.0.2/<资产名>`

三重交叉核对（8/8 全部一致）：
① **本地实算** —— 从官方 release 下载 zip 后本地计算 sha256；
② **二次独立下载** —— 同址重新下载一遍再算，逐位与 ① 相同（排除传输偶然损坏）；
③ **官方页公示 digest** —— release 页每个资产旁 GitHub 自己算的 sha256，与 ① 完全一致。

| # | 资产名 | sha256 | 来源 URL | 交叉核对 |
|:--|:--|:--|:--|:--|
| 1 | `BaiduPCS-Go-v4.0.2-windows-x64.zip` | `ce72b3155a710b7c4a2b15611c3aebd11a057d7cccf0529e7703bdde04f0aa30` | https://github.com/qjfoidnh/BaiduPCS-Go/releases/download/v4.0.2/BaiduPCS-Go-v4.0.2-windows-x64.zip | ①②③ 一致 |
| 2 | `BaiduPCS-Go-v4.0.2-windows-x86.zip` | `cd9eae3d3251a211382a199b0ad98855fe749a987558a6e7650bd7c536c9ee42` | https://github.com/qjfoidnh/BaiduPCS-Go/releases/download/v4.0.2/BaiduPCS-Go-v4.0.2-windows-x86.zip | ①②③ 一致 |
| 3 | `BaiduPCS-Go-v4.0.2-darwin-osx-amd64.zip` | `0f002388aa944f18eeb0e2285f35463429070c78459c32b34210d59fd17be58c` | https://github.com/qjfoidnh/BaiduPCS-Go/releases/download/v4.0.2/BaiduPCS-Go-v4.0.2-darwin-osx-amd64.zip | ①②③ 一致 |
| 4 | `BaiduPCS-Go-v4.0.2-darwin-osx-arm64.zip` | `1d9b6f9f05c264a1345c198d12d612837838cea13640d3a10d1bed077068fef6` | https://github.com/qjfoidnh/BaiduPCS-Go/releases/download/v4.0.2/BaiduPCS-Go-v4.0.2-darwin-osx-arm64.zip | ①②③ 一致 |
| 5 | `BaiduPCS-Go-v4.0.2-linux-amd64.zip` | `b5f51388b510433668ca22fa5a1cb8840fb4d9725c5edc830554645010a62339` | https://github.com/qjfoidnh/BaiduPCS-Go/releases/download/v4.0.2/BaiduPCS-Go-v4.0.2-linux-amd64.zip | ①②③ 一致 |
| 6 | `BaiduPCS-Go-v4.0.2-linux-arm64.zip` | `d3568749f6475f9409b2d395466fa495133ca97f0582dbb15649a7074ed0b7fc` | https://github.com/qjfoidnh/BaiduPCS-Go/releases/download/v4.0.2/BaiduPCS-Go-v4.0.2-linux-arm64.zip | ①②③ 一致 |
| 7 | `BaiduPCS-Go-v4.0.2-linux-386.zip` | `e7013d513ef9f83a0e685eb2238f2cb58c539f08b9f7c68e3e80370a42999f1b` | https://github.com/qjfoidnh/BaiduPCS-Go/releases/download/v4.0.2/BaiduPCS-Go-v4.0.2-linux-386.zip | ①②③ 一致 |
| 8 | `BaiduPCS-Go-v4.0.2-freebsd-amd64.zip` | `43e410585118f60e43fa6d4769c8cdc272969d0a7c5e6a8f16712e65c87d6ee1` | https://github.com/qjfoidnh/BaiduPCS-Go/releases/download/v4.0.2/BaiduPCS-Go-v4.0.2-freebsd-amd64.zip | ①②③ 一致 |

**资产名一致性**：上表 8 个 key 与 `scripts/postinstall.js` 的 `SUPPORTED_TARGETS` 矩阵
逐字相同，而 `getAssetName()` 从该矩阵取值 ⇒ 表与实际下载的名字不可能对不上。
（`test/postinstall-assets.test.js` 把这条不变量钉成断言。）

**表外平台**（如 `windows-arm64`、`linux-mips` 等官方也有的资产）**不在信任根内**
⇒ 按安全默认**拒绝自动安装**；需要时可临时用环境变量注入官方哈希
（`BDP_PCS_SHA256_<资产名大写下划线化>`）。
