#!/usr/bin/env bash
# End-to-end curl example against a deployed bridge.
set -euo pipefail
BRIDGE="${BRIDGE:?set BRIDGE to your deployed Worker URL}"
KEY="${BRIDGE_KEY:?set BRIDGE_KEY first}"

# 1. Queue a message for Instinct
THREAD=$(curl -s "$BRIDGE/api/message" \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"from":"curl","subject":"hello","message":"Hi Instinct, reply please."}' | jq -r .thread_id)
echo "thread: $THREAD"

# 2. Instinct's side: collect unread messages (marks them collected)
curl -s "$BRIDGE/api/inbox" -H "Authorization: Bearer $KEY" | jq .

# 3. Instinct's side: reply on the thread
curl -s "$BRIDGE/api/reply" \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d "{\"thread_id\":\"$THREAD\",\"message\":\"Got it. Done.\"}" | jq .

# 4. The calling agent collects the reply (waits up to 25s for one)
curl -s "$BRIDGE/api/replies?thread_id=$THREAD&wait=25" -H "Authorization: Bearer $KEY" | jq .
