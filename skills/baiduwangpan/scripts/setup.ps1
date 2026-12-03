# baiduwangpan skill 安装脚本 (Windows PowerShell)
# 用法: powershell -ExecutionPolicy Bypass -File setup.ps1
# 只读检测（不安装、不改 PATH）: powershell -ExecutionPolicy Bypass -File setup.ps1 -CheckOnly
[CmdletBinding()]
param(
    # 只做只读检测：不 npm install、不改 PATH（供 CI / 审计脚本安全调用）
    [switch]$CheckOnly
)

# 只读模式也可以用环境变量打开（与 setup.sh 口径一致）
$CheckOnly = $CheckOnly -or ($env:BDP_SETUP_CHECK_ONLY -eq '1')

# ── 编码归一：把控制台钉成 UTF-8 ─────────────────────────────────────
# 中文 Windows 的控制台代码页是 936(GBK)，PowerShell 默认就用它收发原生进程输出：
#   · 读：`bdp`/`node`/`npm` 输出的是 UTF-8，被按 GBK 解码 ⇒ 含中文的引擎路径被破坏
#     （实测 D:\...\中医\引擎.exe 解出 3 个错字 ⇒ Test-Path 恒为假 ⇒ 明明装了引擎却报「未检测到」）
#   · 写：Write-Host 的中文以 GBK 字节落地 ⇒ Agent / 测试按 UTF-8 读全是乱码
# 必须在任何原生调用之前设置；失败（如无控制台）不影响主流程。
try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch { }
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)

Write-Host "=== baiduwangpan-cli 安装 ===" -ForegroundColor Cyan
if ($CheckOnly) {
    Write-Host "（只读检测模式：不安装、不改 PATH）" -ForegroundColor DarkGray
}

# 1. 检查 node
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host "❌ 未找到 Node.js。请先安装 Node.js 22.16+（22.x）或 24+（推荐 24）: https://nodejs.org" -ForegroundColor Red
    exit 1
}
Write-Host "✅ Node.js: $(node --version)" -ForegroundColor Green

# 2. 安装 bdp
if (Get-Command bdp -ErrorAction SilentlyContinue) {
    Write-Host "✅ bdp 已安装" -ForegroundColor Green
} elseif ($CheckOnly) {
    Write-Host "⚠️  未检测到 bdp（只读模式，不执行安装）" -ForegroundColor Yellow
} else {
    Write-Host "→ 安装 baiduwangpan-cli (全局)..." -ForegroundColor Yellow
    npm install -g baiduwangpan-cli
    Write-Host "✅ bdp 安装完成" -ForegroundColor Green
}

# ── 引擎检测（判定口径与 setup.sh 完全一致）───────────────────────────
#
# ⚠️ 为什么不能直接用 `bdp config --json` 的 pcsPath：
#    那条命令输出的是**已脱敏**的路径（形如 <local-path>，见 lib/sanitize.js 的
#    redactLocalPaths）—— 拿它做 Test-Path 恒为假 ⇒ 检测逻辑等于从未生效，
#    永远报「未检测到」。正确做法是从**真实来源**拿引擎路径，并对脱敏占位符显式跳过。

# 脱敏占位符闸门：<local-path> 这类占位符**不是**真实路径，必须显式跳过 ——
# 绝不能把它当成一个文件名去做存在性判断。
function Test-RedactedPlaceholder([string]$value) {
    if ([string]::IsNullOrWhiteSpace($value)) { return $false }
    return ($value -match '<[^>]*>')
}

# 判定单个候选路径：含分隔符/绝对路径 ⇒ 看存在性；裸文件名 ⇒ 交给 PATH 解析。
# 返回 @{ Ok = $true/$false; Path = 真实路径或空; Reason = 未通过的原因 }
function Test-EngineCandidate([string]$candidate) {
    if ([string]::IsNullOrWhiteSpace($candidate)) {
        return @{ Ok = $false; Path = ''; Reason = '候选路径为空' }
    }
    if (Test-RedactedPlaceholder $candidate) {
        return @{ Ok = $false; Path = ''; Reason = "脱敏占位符，不是真实路径：$candidate" }
    }
    if ($candidate -match '[\\/]' -or [IO.Path]::IsPathRooted($candidate)) {
        if (Test-Path -LiteralPath $candidate -PathType Leaf) {
            return @{ Ok = $true; Path = $candidate; Reason = '' }
        }
        return @{ Ok = $false; Path = ''; Reason = "路径不存在：$candidate" }
    }
    try {
        $cmd = Get-Command $candidate -ErrorAction SilentlyContinue
        if ($cmd) { return @{ Ok = $true; Path = $candidate; Reason = '' } }
    } catch {
        <# 名字非法 ⇒ 当作找不到 #>
    }
    return @{ Ok = $false; Path = ''; Reason = "PATH 上找不到：$candidate" }
}

# 已安装 CLI 包的候选根目录：
#   ① npm 的全局 root（npm root -g）
#   ② bdp 启动器所在目录下的 node_modules（npm 的标准布局：<prefix>/bdp 与
#      <prefix>/node_modules/baiduwangpan-cli 同级）—— npm 的 prefix 被改过时
#      ① 会指错地方，② 才是真实安装位置。
function Get-InstalledPackageRoots {
    $roots = New-Object System.Collections.ArrayList
    try {
        $npmRoot = (& npm root -g 2>$null | Out-String).Trim()
        if ($npmRoot) { [void]$roots.Add($npmRoot) }
    } catch {
        <# 没装 npm ⇒ 少一个候选而已 #>
    }
    try {
        $cmd = Get-Command bdp -ErrorAction SilentlyContinue
        if ($cmd -and $cmd.Source) {
            $shimDir = Split-Path -Parent $cmd.Source
            if ($shimDir) { [void]$roots.Add((Join-Path $shimDir 'node_modules')) }
        }
    } catch {
        <# 没装 bdp ⇒ 少一个候选而已 #>
    }
    return @($roots | Select-Object -Unique)
}

# 从**已安装的 CLI 包**里取真实引擎路径（lib/config.js 的 get().pcsPath）。
# 复用 CLI 自己的解析逻辑（findPCS / resolvePcsPath），不另造一套路径拼接规则。
function Get-EnginePathFromCli {
    foreach ($root in (Get-InstalledPackageRoots)) {
        try {
            $cfgJs = Join-Path (Join-Path (Join-Path $root 'baiduwangpan-cli') 'lib') 'config.js'
            if (-not (Test-Path -LiteralPath $cfgJs)) { continue }
            $raw = (& node -e "process.stdout.write((require(process.argv[1]).get()||{}).pcsPath||'')" $cfgJs 2>$null | Out-String).Trim()
            if ($raw) { return $raw }
        } catch {
            <# 这个候选不可用 ⇒ 试下一个 #>
        }
    }
    return $null
}

# `bdp config --json` 的 pcsPath —— **已脱敏**（形如 <local-path>），
# 只作兜底候选，且必定先过占位符闸门。
function Get-EnginePathFromConfigJson {
    try {
        $raw = (bdp config --json 2>$null | Out-String)
        if (-not $raw) { return $null }
        $obj = $raw | ConvertFrom-Json
        if ($obj -and $obj.pcsPath) { return [string]$obj.pcsPath }
        return $null
    } catch {
        return $null
    }
}

# `bdp doctor --json` —— CLI 自己做真实 exists+spawn 检查（路径都拿不到时的兜底）
function Get-DoctorEngine {
    try {
        $raw = (bdp doctor --json 2>$null | Out-String)
        if (-not $raw) { return $null }
        $doc = $raw | ConvertFrom-Json
        if (-not $doc.engine) { return $null }
        return @{ Ok = ($doc.engine.ok -eq $true); Detail = [string]$doc.engine.detail }
    } catch {
        return $null
    }
}

Write-Host ""
Write-Host "=== 引擎检测 ===" -ForegroundColor Cyan

$enginePath = ''
$engineReason = ''
$engineOkByDoctor = $false
$skipped = New-Object System.Collections.ArrayList

# 候选顺序：
#   ① BDP_ENGINE_PATH（显式指定 ⇒ 权威，只判它一个）
#   ② CLI 自身解析出的真实引擎路径（lib/config.js 的 get().pcsPath）
#   ③ `bdp config --json` 的 pcsPath（**已脱敏**，兜底；必定过占位符闸门）
$candidates = New-Object System.Collections.ArrayList
$override = ''
if ($env:BDP_ENGINE_PATH) { $override = $env:BDP_ENGINE_PATH.Trim() }
if ($override) {
    [void]$candidates.Add(@{ Value = $override; Source = 'BDP_ENGINE_PATH' })
} else {
    $cliPath = Get-EnginePathFromCli
    if ($cliPath) { [void]$candidates.Add(@{ Value = $cliPath; Source = 'CLI(lib/config.js)' }) }
    $cfgPath = Get-EnginePathFromConfigJson
    if ($cfgPath) { [void]$candidates.Add(@{ Value = $cfgPath; Source = 'bdp config --json' }) }
}

foreach ($c in $candidates) {
    $r = Test-EngineCandidate $c.Value
    if ($r.Ok) {
        $enginePath = $r.Path
        break
    }
    if ($r.Reason -like '脱敏占位符*') {
        [void]$skipped.Add($c)
    } else {
        $engineReason = $r.Reason
    }
}

# 路径候选全都没命中 ⇒ 用 CLI 自己的诊断兜底（它做的是真实 exists+spawn）
if (-not $enginePath -and -not $override) {
    $doctor = Get-DoctorEngine
    if ($doctor -and $doctor.Ok) {
        $engineOkByDoctor = $true
    } elseif ($doctor -and $doctor.Detail) {
        $engineReason = $doctor.Detail
    }
}

foreach ($s in $skipped) {
    Write-Host "   · 跳过脱敏占位符（来源 $($s.Source)）: $($s.Value) —— 不是真实路径，不能用于存在性判断" -ForegroundColor DarkGray
}

if ($enginePath) {
    Write-Host "✅ 已检测到 BaiduPCS-Go 引擎: $enginePath" -ForegroundColor Green
} elseif ($engineOkByDoctor) {
    Write-Host "✅ 已检测到 BaiduPCS-Go 引擎（bdp doctor 确认引擎可启动）" -ForegroundColor Green
} else {
    Write-Host "⚠️  未检测到 BaiduPCS-Go 引擎" -ForegroundColor Yellow
    if ($engineReason) { Write-Host "   原因: $engineReason" -ForegroundColor Yellow }
    Write-Host "   修复: bdp doctor --json 看诊断；或 bdp config --set pcsPath <BaiduPCS-Go 的真实路径>" -ForegroundColor Yellow
    Write-Host "   见 reference/troubleshooting.md" -ForegroundColor Yellow
}

# 4. 检查登录状态
Write-Host ""
try {
    $status = bdp whoami --json 2>$null | Out-String | ConvertFrom-Json
    if ($status.loggedIn) {
        Write-Host "✅ 已登录百度网盘" -ForegroundColor Green
    } else {
        Write-Host "⚠️  尚未配置凭证。" -ForegroundColor Yellow
        Write-Host "   请运行: bdp login --bduss <BDUSS值> --stoken <STOKEN值>" -ForegroundColor Yellow
        Write-Host "   获取方法见 reference/authentication.md" -ForegroundColor Yellow
    }
} catch {
    Write-Host "⚠️  无法读取登录状态，见 reference/authentication.md" -ForegroundColor Yellow
}

Write-Host ""
if ($CheckOnly) {
    Write-Host "=== 只读检测完成（未做任何安装 / 改动） ===" -ForegroundColor Green
} else {
    Write-Host "=== 安装完成 ===" -ForegroundColor Green
}
Write-Host "快速测试: bdp ls /"
