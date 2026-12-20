#!/usr/bin/env bash
set -uo pipefail
cd "$(dirname "$0")/.."
KEY=${BRIDGE_KEY:-$(cat .bridge-key 2>/dev/null || true)}
B=${BRIDGE:-}
if [ -z "$KEY" ] || [ -z "$B" ]; then
  echo "Set BRIDGE_KEY and BRIDGE first, e.g."
  echo "  BRIDGE_KEY=... BRIDGE=https://instinct-bridge.<your-subdomain>.workers.dev bash test/e2e.sh"
  exit 2
fi
pass=0; fail=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; pass=$((pass+1)); else echo "FAIL $1 (got '$2' want '$3')"; fail=$((fail+1)); fi; }

echo "== 1. health"
H=$(curl -s "$B/api/health" -H "Authorization: Bearer $KEY")
check "health ok" "$(echo "$H" | jq -r .ok)" "true"

echo "== 2. auth rejects a wrong key"
C=$(curl -s -o /dev/null -w '%{http_code}' "$B/api/inbox" -H "Authorization: Bearer wrongwrongwrongwrongwrongwrong")
check "401 on wrong key" "$C" "401"

echo "== 3. POST /api/message"
M=$(curl -s -X POST "$B/api/message" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"from":"e2e script","subject":"end to end","message":"Please reply to confirm the bridge."}')
T=$(echo "$M" | jq -r .thread_id)
check "message accepted" "$(echo "$M" | jq -r .ok)" "true"
echo "   thread: $T"

echo "== 4. GET /api/inbox returns it and collects it"
I=$(curl -s "$B/api/inbox" -H "Authorization: Bearer $KEY")
check "inbox has 1" "$(echo "$I" | jq -r .count)" "1"
check "inbox thread matches" "$(echo "$I" | jq -r '.messages[0].thread_id')" "$T"
I2=$(curl -s "$B/api/inbox" -H "Authorization: Bearer $KEY")
check "inbox empty after collect" "$(echo "$I2" | jq -r .count)" "0"

echo "== 5. POST /api/reply"
R=$(curl -s -X POST "$B/api/reply" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d "{\"thread_id\":\"$T\",\"message\":\"Confirmed: bridge reply works.\"}")
check "reply stored" "$(echo "$R" | jq -r .ok)" "true"
check "thread known" "$(echo "$R" | jq -r .thread_known)" "true"

echo "== 6. GET /api/replies returns it"
P=$(curl -s "$B/api/replies?thread_id=$T&wait=5" -H "Authorization: Bearer $KEY")
check "reply count" "$(echo "$P" | jq -r .count)" "1"
check "reply text" "$(echo "$P" | jq -r '.replies[0].message')" "Confirmed: bridge reply works."

echo "== 7. long poll returns immediately when a reply already exists"
P2=$(curl -s "$B/api/replies?thread_id=$T&wait=25" -H "Authorization: Bearer $KEY")
check "long poll count" "$(echo "$P2" | jq -r .count)" "1"

echo "== 8. MCP initialize + tools/list"
M1=$(curl -s -X POST "$B/api/mcp" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}')
check "mcp server name" "$(echo "$M1" | jq -r .result.serverInfo.name)" "instinct-bridge"
M2=$(curl -s -X POST "$B/api/mcp" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}')
check "mcp tool count" "$(echo "$M2" | jq -r '.result.tools | length')" "3"

echo "== 9. MCP send_to_instinct -> inbox -> reply -> check_replies"
M3=$(curl -s -X POST "$B/api/mcp" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"send_to_instinct","arguments":{"message":"MCP round trip test","from":"Claude Code"}}}')
TX=$(echo "$M3" | jq -r '.result.content[0].text' | jq -r .thread_id)
check "mcp send ok" "$(echo "$M3" | jq -r '.result.content[0].text' | jq -r .ok)" "true"
curl -s "$B/api/inbox" -H "Authorization: Bearer $KEY" > /dev/null
curl -s -X POST "$B/api/reply" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d "{\"thread_id\":\"$TX\",\"message\":\"MCP reply received.\"}" > /dev/null
M4=$(curl -s -X POST "$B/api/mcp" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d "{\"jsonrpc\":\"2.0\",\"id\":4,\"method\":\"tools/call\",\"params\":{\"name\":\"check_replies\",\"arguments\":{\"thread_id\":\"$TX\",\"wait_seconds\":10}}}")
check "mcp check_replies" "$(echo "$M4" | jq -r '.result.content[0].text' | jq -r '.count')" "1"

echo "== 10. threads + health"
TH=$(curl -s "$B/api/threads" -H "Authorization: Bearer $KEY")
check "threads listed" "$(echo "$TH" | jq -r '.count >= 2')" "true"

echo
echo "RESULT: $pass passed, $fail failed"
exit $([ "$fail" -eq 0 ] && echo 0 || echo 1)
