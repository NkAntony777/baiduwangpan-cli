#!/usr/bin/env bash
# baiduwangpan skill 安装脚本 (macOS / Linux)
# 用法: bash setup.sh
# 只读检测（不安装、不改 PATH）: bash setup.sh --check

set -e

# 只读模式：命令行 --check 或环境变量 BDP_SETUP_CHECK_ONLY=1（与 setup.ps1 口径一致）
CHECK_ONLY=0
if [ "${1:-}" = "--check" ]; then CHECK_ONLY=1; fi
if [ "${BDP_SETUP_CHECK_ONLY:-0}" = "1" ]; then CHECK_ONLY=1; fi

echo "=== baiduwangpan-cli 安装 ==="
if [ "$CHECK_ONLY" = "1" ]; then
  echo "（只读检测模式：不安装、不改 PATH）"
fi

# 1. 检查 node
if ! command -v node &>/dev/null; then
  echo "❌ 未找到 Node.js。请先安装 Node.js 22.16+（22.x）或 24+（推荐 24）: https://nodejs.org"
  exit 1
fi
echo "✅ Node.js: $(node --version)"

# 2. 检查 curl
if ! command -v curl &>/dev/null; then
  echo "❌ 未找到 curl。请安装 curl。"
  exit 1
fi
echo "✅ curl 已安装"

# 3. 安装 bdp
if command -v bdp &>/dev/null; then
  echo "✅ bdp 已安装"
elif [ "$CHECK_ONLY" = "1" ]; then
  echo "⚠️  未检测到 bdp（只读模式，不执行安装）"
else
  echo "→ 安装 baiduwangpan-cli (全局)..."
  npm install -g baiduwangpan-cli
  echo "✅ bdp 安装完成"
fi

# ── 引擎检测（判定口径与 setup.ps1 完全一致）───────────────────────────
#
# ⚠️ 为什么不能直接用 `bdp config --json` 的 pcsPath：
#    那条命令输出的是**已脱敏**的路径（形如 <local-path>，见 lib/sanitize.js 的
#    redactLocalPaths）—— 拿它做 [ -x ] 恒为假 ⇒ 检测逻辑等于从未生效，
#    永远报「未检测到」。正确做法是从**真实来源**拿引擎路径，并对脱敏占位符显式跳过。

# 脱敏占位符闸门：<local-path> 这类占位符**不是**真实路径，必须显式跳过 ——
# 绝不能把它当成一个文件名去做存在性/可执行性判断。
is_redacted_placeholder() {
  printf '%s' "$1" | grep -qE '<[^>]*>'
}

# 文件是否可执行（Windows/MSYS 下 .exe/.cmd 视为可执行）
is_executable_file() {
  [ -f "$1" ] || return 1
  [ -x "$1" ] && return 0
  case "$1" in
    *.exe|*.EXE|*.cmd|*.CMD|*.bat|*.BAT) return 0 ;;
  esac
  return 1
}

# 判定单个候选路径：含分隔符 ⇒ 看存在性+可执行性；裸文件名 ⇒ 交给 PATH 解析。
# 成功打印 "OK<TAB>真实路径"，失败打印 "MISS<TAB>原因"。
check_engine_candidate() {
  local c="$1" p
  if [ -z "$c" ]; then printf 'MISS\t%s\n' "候选路径为空"; return 1; fi
  if is_redacted_placeholder "$c"; then
    printf 'MISS\t%s\n' "脱敏占位符，不是真实路径：$c"; return 1
  fi
  case "$c" in
    */*|*\\*)
      if is_executable_file "$c"; then printf 'OK\t%s\n' "$c"; return 0; fi
      printf 'MISS\t%s\n' "路径不存在或不可执行：$c"; return 1 ;;
    *)
      if p=$(command -v "$c" 2>/dev/null); then printf 'OK\t%s\n' "$p"; return 0; fi
      printf 'MISS\t%s\n' "PATH 上找不到：$c"; return 1 ;;
  esac
}

# 已安装 CLI 包的候选根目录：
#   ① npm 的全局 root（npm root -g）
#   ② bdp 启动器所在目录下的 node_modules（npm 的标准布局：<prefix>/bdp 与
#      <prefix>/node_modules/baiduwangpan-cli 同级）—— npm 的 prefix 被改过时
#      ① 会指错地方，② 才是真实安装位置。
CLI_PACKAGE_ROOTS=()
collect_package_roots() {
  CLI_PACKAGE_ROOTS=()
  local r bdp_path
  r=$(npm root -g 2>/dev/null | tr -d '\r' | head -n 1) || r=""
  if [ -n "$r" ]; then CLI_PACKAGE_ROOTS+=("$r"); fi
  bdp_path=$(command -v bdp 2>/dev/null || true)
  if [ -n "$bdp_path" ]; then
    r="$(dirname "$bdp_path")/node_modules"
    CLI_PACKAGE_ROOTS+=("$r")
  fi
}

# 从**已安装的 CLI 包**里取真实引擎路径（lib/config.js 的 get().pcsPath）。
# 复用 CLI 自己的解析逻辑（findPCS / resolvePcsPath），不另造一套路径拼接规则。
cli_engine_path() {
  collect_package_roots
  local root cfg out
  for root in "${CLI_PACKAGE_ROOTS[@]}"; do
    cfg="$root/baiduwangpan-cli/lib/config.js"
    [ -f "$cfg" ] || continue
    out=$(node -e 'process.stdout.write((require(process.argv[1]).get()||{}).pcsPath||"")' "$cfg" 2>/dev/null) || out=""
    if [ -n "$out" ]; then printf '%s\n' "$out"; return 0; fi
  done
  return 1
}

# `bdp config --json` 的 pcsPath —— **已脱敏**（形如 <local-path>），
# 只作兜底候选，且必定先过占位符闸门。
config_json_engine_path() {
  local raw
  raw=$(bdp config --json 2>/dev/null | tr -d '\r') || return 1
  printf '%s' "$raw" | grep -o '"pcsPath"[[:space:]]*:[[:space:]]*"[^"]*"' | head -n 1 |
    sed 's/.*: *"//; s/"$//'
}

# `bdp doctor --json` —— CLI 自己做真实 exists+spawn 检查（路径都拿不到时的兜底）。
# 输出里的 engine 对象（已把换行压平，便于 grep）。
doctor_engine_block() {
  local raw block
  raw=$(bdp doctor --json 2>/dev/null | tr -d '\r\n') || return 1
  block=$(printf '%s' "$raw" | grep -o '"engine"[[:space:]]*:[[:space:]]*{[^}]*}' | head -n 1)
  [ -n "$block" ] || return 1
  printf '%s\n' "$block"
}

echo ""
echo "=== 引擎检测 ==="

engine_path=""
engine_reason=""
engine_ok_by_doctor=0
skipped_msgs=""
candidates=()
sources=()

# 候选顺序：
#   ① BDP_ENGINE_PATH（显式指定 ⇒ 权威，只判它一个）
#   ② CLI 自身解析出的真实引擎路径（lib/config.js 的 get().pcsPath）
#   ③ `bdp config --json` 的 pcsPath（**已脱敏**，兜底；必定过占位符闸门）
override=$(printf '%s' "${BDP_ENGINE_PATH:-}" | tr -d '\r' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')
if [ -n "$override" ]; then
  candidates+=("$override")
  sources+=("BDP_ENGINE_PATH")
else
  p=$(cli_engine_path || true)
  if [ -n "$p" ]; then candidates+=("$p"); sources+=("CLI(lib/config.js)"); fi
  p=$(config_json_engine_path || true)
  if [ -n "$p" ]; then candidates+=("$p"); sources+=("bdp config --json"); fi
fi

for i in "${!candidates[@]}"; do
  c="${candidates[$i]}"
  src="${sources[$i]}"
  res=$(check_engine_candidate "$c" || true)
  status="${res%%$'\t'*}"
  detail="${res#*$'\t'}"
  if [ "$status" = "OK" ]; then
    engine_path="$detail"
    break
  fi
  case "$detail" in
    脱敏占位符*) skipped_msgs="$skipped_msgs   · 跳过脱敏占位符（来源 $src）: $c —— 不是真实路径，不能用于存在性判断"$'\n' ;;
    *) engine_reason="$detail" ;;
  esac
done

# 路径候选全都没命中 ⇒ 用 CLI 自己的诊断兜底（它做的是真实 exists+spawn）
if [ -z "$engine_path" ] && [ -z "$override" ]; then
  block=$(doctor_engine_block || true)
  if [ -n "$block" ]; then
    case "$block" in
      *'"ok": true'*|*'"ok":true'*) engine_ok_by_doctor=1 ;;
      *)
        detail=$(printf '%s' "$block" | grep -o '"detail"[[:space:]]*:[[:space:]]*"[^"]*"' | head -n 1 |
          sed 's/.*: *"//; s/"$//')
        if [ -n "$detail" ]; then engine_reason="$detail"; fi
        ;;
    esac
  fi
fi

if [ -n "$skipped_msgs" ]; then printf '%s' "$skipped_msgs"; fi

if [ -n "$engine_path" ]; then
  echo "✅ 已检测到 BaiduPCS-Go 引擎: $engine_path"
elif [ "$engine_ok_by_doctor" = "1" ]; then
  echo "✅ 已检测到 BaiduPCS-Go 引擎（bdp doctor 确认引擎可启动）"
else
  echo "⚠️  未检测到 BaiduPCS-Go 引擎"
  if [ -n "$engine_reason" ]; then echo "   原因: $engine_reason"; fi
  echo "   修复: bdp doctor --json 看诊断；或 bdp config --set pcsPath <BaiduPCS-Go 的真实路径>"
  echo "   见 reference/troubleshooting.md"
fi

# 4. 检查登录状态
echo ""
if bdp whoami --json 2>/dev/null | grep -q '"loggedIn"[[:space:]]*:[[:space:]]*true'; then
  echo "✅ 已登录百度网盘"
else
  echo "⚠️  尚未配置凭证。"
  echo "   请运行: bdp login --bduss <BDUSS值> --stoken <STOKEN值>"
  echo "   获取方法见 reference/authentication.md"
fi

echo ""
if [ "$CHECK_ONLY" = "1" ]; then
  echo "=== 只读检测完成（未做任何安装 / 改动） ==="
else
  echo "=== 安装完成 ==="
fi
echo "快速测试: bdp ls /"
