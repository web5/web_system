#!/usr/bin/env bash
# 起窗并接上真实模型通道（OpenAI 兼容端点，如 TokenHub / DeepSeek / 通义 / GLM）。
#
# 凭证唯一来源：~/env_config/llm.env（只读）。
# 🔴 本仓库不落任何含 token 的文件：变量只活在进程环境里，进程退出即消失。
#    （因此 config.json 里请**不要**写 token，除非你明确接受把凭证复制一份到 home。）
#
# 用法：
#   bash apps/scenario-desktop/scripts/dev-with-llm.sh           # 交互起窗
#   bash apps/scenario-desktop/scripts/dev-with-llm.sh --smoke   # 无头冒烟（含一次真实模型回合）
# 可覆盖：SCENARIO_MODEL=deepseek-v4-flash（默认取 llm.env 里 TOKENHUB_MODELS 的第一个）
set -euo pipefail

ENV_FILE="${SCENARIO_LLM_ENV:-$HOME/env_config/llm.env}"
if [ ! -f "$ENV_FILE" ]; then
  echo "找不到凭证文件 $ENV_FILE（可用 SCENARIO_LLM_ENV 指定别的路径）" >&2
  exit 1
fi

set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a

: "${TOKENHUB_API_KEY:?llm.env 里缺少 TOKENHUB_API_KEY}"
: "${TOKENHUB_BASE_URL:?llm.env 里缺少 TOKENHUB_BASE_URL}"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
DEFAULT_MODEL="${TOKENHUB_MODELS%%,*}"

export AI_MODEL_PROVIDER=openai
export AI_AGENT_BASE_URL="$TOKENHUB_BASE_URL"
export AI_AGENT_TOKEN="$TOKENHUB_API_KEY"
export AI_MODEL="${SCENARIO_MODEL:-$DEFAULT_MODEL}"

if [ "${1:-}" = "--smoke" ]; then
  export SCENARIO_SMOKE=1
  export SCENARIO_MODEL_SMOKE=1
  # 行情是外网取数，跟模型回合一样属于「需要网络」的验收项
  export SCENARIO_QUOTE_SMOKE=1
fi

cd "$REPO_ROOT/apps/scenario-desktop"
# 直接调 electron-vite（不依赖 pnpm 在 PATH 里，本机非交互 shell 常常没有 pnpm）
# ELECTRON_RUN_AS_NODE 会让 Electron 二进制退化成纯 Node（agent 运行时常见），必须剥掉
exec env -u ELECTRON_RUN_AS_NODE node node_modules/electron-vite/bin/electron-vite.js dev
