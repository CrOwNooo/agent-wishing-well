#!/usr/bin/env bash
# AIM × OpenClaw 安装脚本 — 把 Agent Issue Manager 交给 OpenClaw 执行
#
# 用法：
#   ./install.sh              # 安装并自检
#   ./install.sh --check      # 只自检，不改动
#   ./install.sh --uninstall  # 撤销
#
# 设计原则：不修改 OpenClaw 安装件本体（不改 node_modules），
# 只写 AIM 自己的配置和一个独立 launcher，可与现有 OpenClaw 用法共存。
set -euo pipefail

# 默认仓库根由脚本自身位置推导（integrations/openclaw/install.sh -> 仓库根），不写死宿主路径。
ROOT="${AIM_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"}
CONFIG="$ROOT/configs/aim.config.json"
AGENT_ID="${AIM_OC_AGENT:-main}"
MODE="install"

for arg in "$@"; do
  case "$arg" in
    --check) MODE="check" ;;
    --uninstall) MODE="uninstall" ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "未知参数: $arg" >&2; exit 2 ;;
  esac
done

say()  { printf '  %s\n' "$*"; }
ok()   { printf '  [OK]   %s\n' "$*"; }
warn() { printf '  [WARN] %s\n' "$*"; }
die()  { printf '  [FAIL] %s\n' "$*" >&2; exit 1; }

echo "AIM × OpenClaw  ${MODE}"
echo "-------------------------------------------"

# 1. 前置检查
echo "[1/6] 检查前置条件"
command -v node >/dev/null || die "未找到 node"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 24 ] || die "需要 Node >= 24，当前 $(node -v)"
ok "node $(node -v)"

command -v openclaw >/dev/null || die "未找到 openclaw 命令"
ok "openclaw $(openclaw --version 2>/dev/null | head -1)"

[ -f "$CONFIG" ] || die "缺少配置 $CONFIG"
ok "配置 $CONFIG"

# 2. 校验 Gateway 可达
echo "[2/6] 检查 OpenClaw Gateway"
if openclaw status 2>/dev/null | grep -q "reachable"; then
  ok "gateway 可达"
else
  warn "gateway 状态未知，请确认 openclaw gateway 正在运行"
fi

# 3. 确认 agent 存在
echo "[3/6] 检查 agent"
if openclaw agents list 2>/dev/null | grep -q "$AGENT_ID"; then
  ok "agent '$AGENT_ID' 存在"
else
  warn "未在 agents list 中找到 '$AGENT_ID'，将仍按该 id 尝试"
fi

if [ "$MODE" = "check" ]; then
  echo
  echo "自检完成（未改动任何文件）"
  exit 0
fi

# 4. 撤销
if [ "$MODE" = "uninstall" ]; then
  echo "[4/6] 撤销"
  node -e '
    const fs=require("fs");
    const p=process.argv[1];
    const j=JSON.parse(fs.readFileSync(p,"utf8"));
    j.executors.openclaw.enabled=false;
    j.executors.openclaw.mode="mock";
    fs.writeFileSync(p, JSON.stringify(j,null,2)+"\n");
  ' "$CONFIG"
  ok "openclaw executor 已关回 mock"
  echo
  echo "撤销完成。DSH 执行器未受影响。"
  exit 0
fi

# 5. 启用 openclaw 执行器
echo "[4/6] 启用 openclaw 执行器"
node -e '
  const fs=require("fs");
  const p=process.argv[1];
  const agent=process.argv[2];
  const j=JSON.parse(fs.readFileSync(p,"utf8"));
  j.executors.openclaw = Object.assign({}, j.executors.openclaw, {
    enabled: true,
    mode: "derived",
    agent_id: agent
  });
  fs.writeFileSync(p, JSON.stringify(j,null,2)+"\n");
' "$CONFIG" "$AGENT_ID"
ok "executors.openclaw.enabled=true mode=derived agent_id=$AGENT_ID"

# 6. 真实连通性测试
echo "[5/6] 真实连通性测试（会调用一次模型）"
if node "$ROOT/tests/test-openclaw-live.ts" 2>&1 | tee /tmp/aim-oc-install.log | grep -q 'success: true'; then
  ok "OpenClaw 执行器连通"
else
  warn "连通性测试未通过，日志 /tmp/aim-oc-install.log"
  tail -5 /tmp/aim-oc-install.log
fi

echo "[6/6] 完成"
echo
echo "现在 OpenClaw 可以作为 AIM 的执行器。常用命令："
say "aim doctor                      # 体检"
say "aim issue list                  # 列出工单"
say "aim scheduler scan              # 触发一次扫描"
echo
echo "注意：OpenClaw 为 derived 能力等级——不支持状态查询与取消。"
echo "     任务卡住时需人工介入，详见 docs/OPENCLAW.md 的已知限制。"
