#!/usr/bin/env bash
# 探测 gateway 通道（web_system /api/ai-agent/agent/run）是否真的打通。
#
# 为什么单独一个脚本：这条通道需要 **web_system 用户 token**（不是 TokenHub 那种厂商 key），
# 而 token 只能从进程环境进（凭证纪律：不写配置文件、不入库、不贴回答）。
# 所以把「怎么验」做成脚本，谁有 token 谁自己跑，结论可复现。
#
# 用法：
#   AI_AGENT_BASE_URL=http://localhost:6000 AI_AGENT_TOKEN=<web_system JWT> \
#     bash apps/scenario-desktop/scripts/probe-gateway.sh
#
# 退出码：0=200/201 且有内容 / 2=401-403（token 无效或过期）/ 3=连不上 / 4=其它 HTTP
set -uo pipefail

BASE="${AI_AGENT_BASE_URL:-http://localhost:6000}"
TOKEN="${AI_AGENT_TOKEN:-}"
URL="${BASE%/}/api/ai-agent/agent/run"

if [ -z "$TOKEN" ]; then
  cat >&2 <<'MSG'
缺少 AI_AGENT_TOKEN。
  · 这是 **web_system 用户 token**（登录后拿到的 JWT），不是 TokenHub 的 API key；
  · 获取方式：web_system 前端登录 → 浏览器 DevTools → Application/Network 里的 access token；
  · 只放进本次命令的环境变量，别写进 config.json、别贴进聊天记录。
MSG
  exit 1
fi

echo "→ POST $URL"
BODY_FILE="$(mktemp -t scenario-gw-probe)"
CODE="$(curl -sS -o "$BODY_FILE" -w '%{http_code}' --max-time 30 \
  -X POST "$URL" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"userInput":"只回复两个字：收到"}' 2>/dev/null)"
CURL_RC=$?

if [ "$CURL_RC" -ne 0 ]; then
  echo "✗ 连不上 ${URL}（curl rc=${CURL_RC}）。先确认 gateway 在跑：curl -s $BASE/health" >&2
  rm -f "$BODY_FILE"
  exit 3
fi

BYTES="$(wc -c < "$BODY_FILE" | tr -d ' ')"
echo "HTTP $CODE · 响应 ${BYTES} 字节"
echo '--- 响应前 400 字节（SSE 事件或 JSON 错误）---'
head -c 400 "$BODY_FILE"; echo
rm -f "$BODY_FILE"

case "$CODE" in
  200|201) echo "✅ 通道打通（有内容；Nest @Post 默认 201）"; exit 0 ;;
  401|403) echo "✗ 鉴权失败：token 无效/过期，或该用户没有 AI 权限" >&2; exit 2 ;;
  *) echo "✗ 非预期状态码：$CODE" >&2; exit 4 ;;
esac
