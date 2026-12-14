#Requires -Version 5.1
<#
.SYNOPSIS
    把源仓（唯一来源）同步到 npm 全局安装副本。

.DESCRIPTION
    纪律：**源仓是唯一来源**。改完源仓 → 跑一次本脚本 → 全局副本即最新。

    硬约束：
      · **不联网**、**不 npm install / npm update** —— 只做**逐文件复制**；
      · 路径写成**字面量绝对路径**（不靠 $env: 推导，避免换机器就指错地方）；
      · 可**重复运行**（幂等）：已一致的文件照样复制，不报错；
      · 可**自检**：复制后逐文件比对 SHA256，不一致就**报告**而不是静默跳过。

    同步清单是**目录级规则**（见下面的 $SyncDirs / $SyncFiles），不是一个个硬编码文件名：
      · 下次新增文件（bin/ 下加一个命令、lib/ 下加一个模块、skills/ 下加一份文档）
        **无需改本脚本** —— 目录规则自动把它纳入。
      · 测试目录、.git、.tmp、夹具等由 $ExcludeDirNames 明确排除。
      · 此前本脚本写死 7 个文件名（当年 tmp-leak 那批），bin/、lib/、
        scripts/postinstall.js 都不在里面 ⇒ 同步过去的全局副本是**残缺的、跑不起来**。

    为什么必须有这个脚本：npm update / 重装会**覆盖**全局副本里的补丁。
    本仓的修复（测试临时目录不漏 + 后续任何改动）都住在源仓里，
    全局副本随时可能被重装冲掉 ⇒ 每次重装后跑一次本脚本即可恢复。

.PARAMETER CheckOnly
    只自检、不复制（发现不一致就报告并以非 0 退出）。

.PARAMETER PlanOnly
    只打印同步计划（不复制、不比对）—— 供审计/测试核对清单覆盖范围。

.PARAMETER GlobalRoot
    覆盖全局副本路径（默认当前 npm 全局树 `npm root -g` 下的 baiduwangpan-cli；
    取不到时回落到 %APPDATA%\npm\node_modules\baiduwangpan-cli）。
    供测试在仓内临时目录里演练（绝不会碰真实全局目录）。

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\sync-global.ps1

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\sync-global.ps1 -PlanOnly
#>
[CmdletBinding()]
param(
    # 只自检、不复制
    [switch]$CheckOnly,
    # 只打印同步计划（不复制、不比对）
    [switch]$PlanOnly,
    # 覆盖全局副本路径（默认 %APPDATA%\npm\node_modules\baiduwangpan-cli）
    [string]$GlobalRoot = ''
)

$ErrorActionPreference = "Stop"

# ── 编码归一：把控制台钉成 UTF-8 ─────────────────────────────────────
# 中文 Windows 控制台代码页是 936(GBK)：Write-Host 的中文会以 GBK 字节落地，
# 调用方（Agent / 回归测试 / CI 日志）按 UTF-8 读就全是乱码，[一致]/[已同步]
# 这类标记也匹配不上。失败（如无控制台）不影响主流程。
try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch { }
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)

# ── 路径解析（不写死本机路径，便于公开仓与跨机使用）────────────────────
#    源仓 = 本脚本所在目录的上一级；
#    全局副本 = 当前 npm 全局树（`npm root -g` → <root>\baiduwangpan-cli）中已安装的那一份；
#    取不到再回落到历史默认 %APPDATA%\npm\node_modules\baiduwangpan-cli。
#
#    为什么不能只认 %APPDATA%：npm prefix 可能被改到别的盘（本机实测 D:\npm-global）。
#    那时 %APPDATA% 下的旧目录还可能是指向源仓的 Junction（自检恒「一致」），
#    真正的活动副本却是另一份停在旧版本的实体目录 —— 默认自检会给出假绿的「全部一致」。
$SourceRoot = (Split-Path -Parent $PSScriptRoot)
if (-not $GlobalRoot) {
    $npmRoot = $null
    try {
        $npmExe = if ($env:OS -eq 'Windows_NT') { 'npm.cmd' } else { 'npm' }
        $npmOut = & $npmExe root -g 2>$null
        if ($LASTEXITCODE -eq 0 -and $npmOut) {
            $last = $npmOut | Select-Object -Last 1
            if ($last) { $npmRoot = ([string]$last).Trim() }
        }
    } catch { $npmRoot = $null }
    if ($npmRoot) {
        $candidate = Join-Path $npmRoot 'baiduwangpan-cli'
        if (Test-Path -LiteralPath $candidate) { $GlobalRoot = $candidate }
    }
    if (-not $GlobalRoot) {
        $GlobalRoot = (Join-Path $env:APPDATA 'npm\node_modules\baiduwangpan-cli')
    }
}

# ── 同步清单（**目录级规则**：新增文件自动纳入）────────────────────────
# 规则 A：目录整体同步 —— 下列目录里的**所有**文件都同步（递归）。
#         新增文件（bin/ 加命令、lib/ 加模块、skills/ 加文档）**无需改本脚本**。
$SyncDirs = @(
    'bin',
    'lib',
    'skills'
)
# 规则 B：单文件同步 —— 不在上述目录里的散文件。
$SyncFiles = @(
    'scripts\postinstall.js',
    'scripts\bench-concurrency.js',
    'package.json',
    'README.md',
    'LICENSE'
)
# 规则 C：明确排除 —— 测试/夹具/仓库元数据/临时目录**永远不同步**。
#         （docs/ 是开发过程记录，不影响运行，也不进全局副本。）
$ExcludeDirNames = @(
    'test', 'tests', 'fixtures', 'docs', 'node_modules',
    '.git', '.tmp', '.github', '.vscode', '.idea'
)

function Get-Sha256([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
}

# 相对路径里出现了被排除的目录名 ⇒ 不许同步
function Test-ExcludedPath([string]$RelPath) {
    $parts = $RelPath -split '[\\/]'
    foreach ($p in $parts) {
        if ($ExcludeDirNames -contains $p) { return $true }
    }
    return $false
}

# 计算同步计划：源仓相对路径（正斜杠分隔），已去重、已排序。
# 目录规则 ⇒ 新增文件自动纳入，不需要在这里登记文件名。
function Get-SyncPlan([string]$Root) {
    $root = $Root.TrimEnd('\', '/')
    $plan = New-Object System.Collections.Generic.List[string]
    foreach ($dir in $SyncDirs) {
        $abs = Join-Path $root $dir
        if (-not (Test-Path -LiteralPath $abs -PathType Container)) { continue }
        foreach ($f in (Get-ChildItem -LiteralPath $abs -Recurse -File -Force)) {
            $rel = $f.FullName.Substring($root.Length).TrimStart('\', '/')
            if (Test-ExcludedPath $rel) { continue }
            $plan.Add(($rel -replace '\\', '/'))
        }
    }
    foreach ($rel in $SyncFiles) {
        $abs = Join-Path $root $rel
        if (Test-Path -LiteralPath $abs -PathType Leaf) {
            $plan.Add(($rel -replace '\\', '/'))
        }
    }
    return @($plan | Sort-Object -Unique)
}

# ── 前置检查 ────────────────────────────────────────────────────────
if (-not (Test-Path -LiteralPath $SourceRoot)) {
    throw "源仓不存在：$SourceRoot"
}

$plan = Get-SyncPlan $SourceRoot

Write-Host "=== 同步自检 ===" -ForegroundColor Cyan
Write-Host "源仓（唯一来源）: $SourceRoot"
Write-Host "全局副本        : $GlobalRoot"
Write-Host "同步清单        : $($plan.Count) 个文件（目录级规则：新增文件自动纳入）"

if ($PlanOnly) {
    # 只算计划、不复制、不比对 —— 供审计/测试核对清单
    Write-Host ""
    Write-Host "=== 同步计划（PlanOnly：只计算不复制）===" -ForegroundColor Cyan
    Write-Host "--- BEGIN PLAN ---"
    foreach ($rel in $plan) { Write-Host $rel }
    Write-Host "--- END PLAN ---"
    exit 0
}

if (-not (Test-Path -LiteralPath $GlobalRoot)) {
    throw "全局安装副本不存在：$GlobalRoot（npm ls -g 确认路径）"
}

# 全局副本是否是指向源仓的链接（npm link / junction）——两种都要正确处理
$globalItem = Get-Item -LiteralPath $GlobalRoot -Force
$isLink = ($globalItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0
if ($isLink) {
    Write-Host "全局副本形态    : Junction/链接 -> $($globalItem.Target)" -ForegroundColor Yellow
} else {
    Write-Host "全局副本形态    : 实体目录（逐文件复制）" -ForegroundColor Yellow
}

# ── 复制 + 自检 ─────────────────────────────────────────────────────
$results = @()
$failed = 0
$copied = 0

foreach ($rel in $plan) {
    $src = Join-Path $SourceRoot ($rel -replace '/', '\')
    $dst = Join-Path $GlobalRoot ($rel -replace '/', '\')

    if (-not (Test-Path -LiteralPath $src)) {
        Write-Host "  [跳过] 源仓缺文件: $rel" -ForegroundColor Red
        $results += [pscustomobject]@{ File = $rel; Status = '源仓缺失'; SrcHash = ''; DstHash = '' }
        $failed++
        continue
    }

    $srcHash = Get-Sha256 $src
    $dstHash = Get-Sha256 $dst

    if ($dstHash -eq $srcHash) {
        Write-Host "  [一致] $rel" -ForegroundColor DarkGray
        $results += [pscustomobject]@{ File = $rel; Status = '已一致'; SrcHash = $srcHash; DstHash = $dstHash }
        continue
    }

    if ($CheckOnly) {
        Write-Host "  [不一致] $rel（-CheckOnly，未复制）" -ForegroundColor Yellow
        $results += [pscustomobject]@{ File = $rel; Status = '不一致'; SrcHash = $srcHash; DstHash = $dstHash }
        $failed++
        continue
    }

    # 逐文件复制（不联网、不 npm install）
    $dstDir = Split-Path -Parent $dst
    if (-not (Test-Path -LiteralPath $dstDir)) {
        New-Item -ItemType Directory -Path $dstDir -Force | Out-Null
    }
    Copy-Item -LiteralPath $src -Destination $dst -Force
    $copied++

    # 复制后自检：哈希必须一致，否则**报告**（不静默跳过）
    $afterHash = Get-Sha256 $dst
    if ($afterHash -eq $srcHash) {
        Write-Host "  [已同步] $rel" -ForegroundColor Green
        $results += [pscustomobject]@{ File = $rel; Status = '已同步'; SrcHash = $srcHash; DstHash = $afterHash }
    } else {
        Write-Host "  [失败] $rel 复制后哈希不一致（src=$srcHash dst=$afterHash）" -ForegroundColor Red
        $results += [pscustomobject]@{ File = $rel; Status = '哈希不一致'; SrcHash = $srcHash; DstHash = $afterHash }
        $failed++
    }
}

# ── 汇总 ────────────────────────────────────────────────────────────
Write-Host "=== 汇总 ===" -ForegroundColor Cyan
Write-Host "共 $($plan.Count) 个文件；本次复制 $copied 个；失败/跳过 $failed 个"
foreach ($r in $results) {
    $color = switch ($r.Status) {
        '已同步' { 'Green' }
        '已一致' { 'DarkGray' }
        default { 'Red' }
    }
    Write-Host ("  {0,-28} {1}" -f $r.File, $r.Status) -ForegroundColor $color
}

if ($failed -gt 0) {
    Write-Host ""
    Write-Host '自检未全绿：见上表逐行状态（不一致的项不会被静默跳过）。' -ForegroundColor Red
    exit 1
}

Write-Host ""
Write-Host '自检通过：全局副本与源仓在同步清单涉及的文件上逐字节一致。' -ForegroundColor Green
exit 0
