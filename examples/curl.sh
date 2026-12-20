#!/usr/bin/env bash
# End-to-end curl example against a deployed bridge.
#
#   BRIDGE=... CLIENT_TOKEN=ibc_... bash examples/curl.sh "your question"
#
# CLIENT_TOKEN is one client's own token (POST /api/clients prints it), so this
# traffic stays in that client's lane. With no CLIENT_TOKEN the script falls back
# to the bridge key and the shared lane, which is what v2 clients do.
set -euo pipefail
BRIDGE="${BRIDGE:?set BRIDGE to your deployed Worker URL}"
BRIDGE="${BRIDGE%/}"
MESSAGE="${1:-Hi Instinct, reply please.}"

if [ -n "${CLIENT_TOKEN:-}" ]; then
  AUTH=(-H "x-bridge-client: $CLIENT_TOKEN")
else
  AUTH=(-H "Authorization: Bearer ${BRIDGE_KEY:?set CLIENT_TOKEN or BRIDGE_KEY}")
fi
if [ -n "${CLIENT_SESSION:-}" ]; then
  AUTH+=(-H "x-bridge-session: $CLIENT_SESSION")
fi

# 0. who is this, as the bridge sees it
curl -s "$BRIDGE/api/whoami" "${AUTH[@]}" | jq -c '.identity'

# 1. Queue a message for Instinct
THREAD=$(curl -s "$BRIDGE/api/message" "${AUTH[@]}" -H "Content-Type: application/json" \
  -d "{\"subject\":\"hello\",\"message\":\"$MESSAGE\"}" | jq -r .thread_id)
echo "thread: $THREAD"

# 2. Instinct's side, with the bridge key: collect unread messages and answer
if [ -n "${BRIDGE_KEY:-}" ]; then
  curl -s "$BRIDGE/api/inbox" -H "Authorization: Bearer $BRIDGE_KEY" > /dev/null
  curl -s "$BRIDGE/api/reply" \
    -H "Authorization: Bearer $BRIDGE_KEY" -H "Content-Type: application/json" \
    -d "{\"thread_id\":\"$THREAD\",\"message\":\"Got it. Done.\"}" > /dev/null
fi

# 3. The calling client collects the reply (waits up to 25s for one)
curl -s "$BRIDGE/api/replies?thread_id=$THREAD&wait=25" "${AUTH[@]}" | jq .

# 4. Notes the assistant left for this client, if any
curl -s "$BRIDGE/api/outbox" "${AUTH[@]}" | jq .
