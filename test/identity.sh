#!/usr/bin/env bash
# Per-client / per-session identity checks against a deployed (or local) bridge.
#
#   BRIDGE_KEY=... BRIDGE=https://instinct-bridge.<sub>.workers.dev bash test/identity.sh
#
# It registers throwaway clients named identity-test-*, exercises the lanes, and
# revokes them at the end. It does not delete rows; the 30-day retention does that.
set -uo pipefail
cd "$(dirname "$0")/.."
KEY=${BRIDGE_KEY:-$(cat .bridge-key 2>/dev/null || true)}
B=${BRIDGE:-}
if [ -z "$KEY" ] || [ -z "$B" ]; then
  echo "Set BRIDGE_KEY and BRIDGE first, e.g."
  echo "  BRIDGE_KEY=... BRIDGE=https://instinct-bridge.<your-subdomain>.workers.dev bash test/identity.sh"
  exit 2
fi
B=${B%/}
pass=0; fail=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; pass=$((pass+1)); else echo "FAIL $1 (got '$2' want '$3')"; fail=$((fail+1)); fi; }
AK=(-H "Authorization: Bearer $KEY" -H 'Content-Type: application/json')
jqr() { jq -r "$1" 2>/dev/null; }
STAMP=$(date +%s)

echo "== 0. admin health and schema"
H=$(curl -s "$B/api/health" -H "Authorization: Bearer $KEY")
check "health ok" "$(echo "$H" | jqr .ok)" "true"
check "schema is v3" "$(echo "$H" | jqr .schema_version)" "3"
BEFORE_M=$(echo "$H" | jqr .total_messages)
BEFORE_R=$(echo "$H" | jqr .total_replies)
BEFORE_O=$(echo "$H" | jqr .total_outbox)

echo "== 1. an old client with no identity still works end to end"
M=$(curl -s -X POST "$B/api/message" "${AK[@]}" -d "{\"from\":\"old client\",\"subject\":\"legacy $STAMP\",\"message\":\"legacy path check\"}")
LT=$(echo "$M" | jqr .thread_id)
check "legacy message accepted" "$(echo "$M" | jqr .ok)" "true"
I=$(curl -s "$B/api/inbox?thread_id=$LT" -H "Authorization: Bearer $KEY")
check "legacy message in inbox" "$(echo "$I" | jqr '.messages[0].thread_id')" "$LT"
check "legacy message has no client" "$(echo "$I" | jqr '.messages[0].client_id')" "null"
curl -s -X POST "$B/api/reply" "${AK[@]}" -d "{\"thread_id\":\"$LT\",\"message\":\"legacy reply ok\"}" > /dev/null
P=$(curl -s "$B/api/replies?thread_id=$LT&wait=5" -H "Authorization: Bearer $KEY")
check "legacy reply readable" "$(echo "$P" | jqr '.replies[0].message')" "legacy reply ok"
O=$(curl -s -X POST "$B/api/outbox" "${AK[@]}" -d "{\"to\":\"old client\",\"message\":\"legacy note ok\"}")
check "legacy note accepted" "$(echo "$O" | jqr '.addressed_to.kind')" "shared"
L1=$(curl -s "$B/api/outbox?to=old%20client" -H "Authorization: Bearer $KEY")
check "legacy note collected by name" "$(echo "$L1" | jqr '.messages[0].message')" "legacy note ok"
L2=$(curl -s "$B/api/outbox?to=old%20client" -H "Authorization: Bearer $KEY")
check "legacy note delivered once" "$(echo "$L2" | jqr .count)" "0"

echo "== 2. register two clients"
A_JSON=$(curl -s -X POST "$B/api/clients" "${AK[@]}" -d "{\"name\":\"identity-test-one-$STAMP\",\"note\":\"identity test\"}")
A_ID=$(echo "$A_JSON" | jqr .client.id); A_TOK=$(echo "$A_JSON" | jqr .token)
B_JSON=$(curl -s -X POST "$B/api/clients" "${AK[@]}" -d "{\"name\":\"identity-test-two-$STAMP\",\"note\":\"identity test\"}")
B_ID=$(echo "$B_JSON" | jqr .client.id); B_TOK=$(echo "$B_JSON" | jqr .token)
check "client one registered" "$(echo "$A_JSON" | jqr .ok)" "true"
check "client two registered" "$(echo "$B_JSON" | jqr .ok)" "true"
check "tokens differ" "$([ "$A_TOK" != "$B_TOK" ] && echo yes)" "yes"
check "token is prefixed" "$(echo "$A_TOK" | cut -c1-4)" "ibc_"
CK_A=(-H "Authorization: Bearer $A_TOK" -H 'Content-Type: application/json')
CK_B=(-H "Authorization: Bearer $B_TOK" -H 'Content-Type: application/json')
W=$(curl -s "$B/api/whoami" -H "Authorization: Bearer $A_TOK")
check "whoami names client one" "$(echo "$W" | jqr .identity.client_id)" "$A_ID"
check "whoami kind is client" "$(echo "$W" | jqr .identity.kind)" "client"
check "wrong key is 401" "$(curl -s -o /dev/null -w '%{http_code}' "$B/api/whoami" -H "Authorization: Bearer ibc_not-a-real-token")" "401"
check "client cannot read the inbox" "$(curl -s -o /dev/null -w '%{http_code}' "$B/api/inbox" "${CK_A[@]}")" "403"

echo "== 3. client one sends; the assistant sees whose it is"
M1=$(curl -s -X POST "$B/api/message" "${CK_A[@]}" -d '{"message":"question from client one"}')
TA=$(echo "$M1" | jqr .thread_id)
check "client one message accepted" "$(echo "$M1" | jqr .ok)" "true"
check "message carries client one" "$(echo "$M1" | jqr .identity.client_id)" "$A_ID"
check "sender defaults to the client name" "$(echo "$M1" | jqr .identity.name)" "identity-test-one-$STAMP"
IA=$(curl -s "$B/api/inbox?thread_id=$TA&peek=1" -H "Authorization: Bearer $KEY")
check "assistant inbox sees client one" "$(echo "$IA" | jqr '.messages[0].client_id')" "$A_ID"
check "inbox names the client" "$(echo "$IA" | jqr '.messages[0].client_name')" "identity-test-one-$STAMP"
check "inbox lane is client" "$(echo "$IA" | jqr '.messages[0].lane.kind')" "client"

echo "== 4. the reply goes back to client one only"
R1=$(curl -s -X POST "$B/api/reply" "${AK[@]}" -d "{\"thread_id\":\"$TA\",\"message\":\"answer for client one\"}")
check "reply stored" "$(echo "$R1" | jqr .ok)" "true"
check "reply filed under client one" "$(echo "$R1" | jqr .lane.client_id)" "$A_ID"
check "client one reads its reply" "$(curl -s "$B/api/replies?thread_id=$TA&wait=5" "${CK_A[@]}" | jqr '.replies[0].message')" "answer for client one"
check "client two reads no reply on that thread" "$(curl -s "$B/api/replies?thread_id=$TA&wait=1" "${CK_B[@]}" | jqr .count)" "0"
check "client two cannot reply on that thread" "$(curl -s -o /dev/null -w '%{http_code}' -X POST "$B/api/reply" "${CK_B[@]}" -d "{\"thread_id\":\"$TA\",\"message\":\"hijack\"}")" "403"
check "client two cannot continue that thread" "$(curl -s -o /dev/null -w '%{http_code}' -X POST "$B/api/message" "${CK_B[@]}" -d "{\"thread_id\":\"$TA\",\"message\":\"hijack\"}")" "403"
check "client two's thread list hides it" "$(curl -s "$B/api/threads" "${CK_B[@]}" | jqr "[.threads[].thread_id] | index(\"$TA\")")" "null"
check "client one's thread list has it" "$(curl -s "$B/api/threads" "${CK_A[@]}" | jqr "[.threads[].thread_id] | index(\"$TA\") != null")" "true"
check "admin thread list shows the lane" "$(curl -s "$B/api/threads?limit=200" -H "Authorization: Bearer $KEY" | jqr "[.threads[] | select(.thread_id==\"$TA\")][0].client_id")" "$A_ID"

echo "== 5. a note addressed to client one cannot be collected by client two"
N1=$(curl -s -X POST "$B/api/outbox" "${AK[@]}" -d "{\"to\":\"identity-test-one-$STAMP\",\"subject\":\"note\",\"message\":\"note for client one\"}")
check "note addressed by name" "$(echo "$N1" | jqr '.addressed_to.client_id')" "$A_ID"
check "client two collects nothing" "$(curl -s "$B/api/outbox" "${CK_B[@]}" | jqr .count)" "0"
check "client two cannot name client one's lane" "$(curl -s -o /dev/null -w '%{http_code}' "$B/api/outbox?to=identity-test-one-$STAMP" "${CK_B[@]}")" "403"
check "client one collects its note" "$(curl -s "$B/api/outbox" "${CK_A[@]}" | jqr '.messages[0].message')" "note for client one"
check "client one collects it once" "$(curl -s "$B/api/outbox" "${CK_A[@]}" | jqr .count)" "0"

echo "== 6. a shared-lane note stays out of client lanes"
curl -s -X POST "$B/api/outbox" "${AK[@]}" -d "{\"to\":\"Claude Code\",\"message\":\"shared lane note\"}" > /dev/null
check "client one does not collect shared notes" "$(curl -s "$B/api/outbox" "${CK_A[@]}" | jqr .count)" "0"
check "shared lane collects it by name" "$(curl -s "$B/api/outbox?to=Claude%20Code&limit=200" -H "Authorization: Bearer $KEY" | jqr '[.messages[].message] | index("shared lane note") != null')" "true"

echo "== 7. two clients with the same name are never guessed between"
D_JSON=$(curl -s -X POST "$B/api/clients" "${AK[@]}" -d "{\"name\":\"identity-test-one-$STAMP\",\"note\":\"duplicate name\"}")
D_ID=$(echo "$D_JSON" | jqr .client.id)
check "duplicate name allowed" "$(echo "$D_JSON" | jqr .ok)" "true"
AMB=$(curl -s -o /tmp/amb.json -w '%{http_code}' -X POST "$B/api/outbox" "${AK[@]}" -d "{\"to\":\"identity-test-one-$STAMP\",\"message\":\"ambiguous note\"}")
check "ambiguous name is refused" "$AMB" "409"
check "ambiguity lists the candidates" "$(jq -r '.candidates | length' /tmp/amb.json)" "2"
check "note by id still works" "$(curl -s -X POST "$B/api/outbox" "${AK[@]}" -d "{\"client_id\":\"$A_ID\",\"message\":\"note by id\"}" | jqr '.addressed_to.client_id')" "$A_ID"
check "note by bare client id as to" "$(curl -s -X POST "$B/api/outbox" "${AK[@]}" -d "{\"to\":\"$A_ID\",\"message\":\"note by to-id\"}" | jqr '.addressed_to.client_id')" "$A_ID"
check "note to an unknown client id is refused" "$(curl -s -o /dev/null -w '%{http_code}' -X POST "$B/api/outbox" "${AK[@]}" -d '{"client_id":"cl-nope","message":"x"}')" "404"
curl -s "$B/api/outbox" "${CK_A[@]}" > /dev/null

echo "== 8. sessions inside one client"
S1=$(curl -s -X POST "$B/api/message" -H "Authorization: Bearer $A_TOK" -H 'Content-Type: application/json' -H 'x-bridge-session: tty1' -d '{"message":"from terminal one"}')
TS=$(echo "$S1" | jqr .thread_id)
check "session message accepted" "$(echo "$S1" | jqr .identity.session)" "tty1"
curl -s -X POST "$B/api/reply" "${AK[@]}" -d "{\"thread_id\":\"$TS\",\"message\":\"answer for terminal one\"}" > /dev/null
check "terminal one reads its reply" "$(curl -s "$B/api/replies?thread_id=$TS&wait=5" -H "Authorization: Bearer $A_TOK" -H 'x-bridge-session: tty1' | jqr .count)" "1"
check "the same client without the session cannot" "$(curl -s "$B/api/replies?thread_id=$TS&wait=1" "${CK_A[@]}" | jqr .count)" "0"
curl -s -X POST "$B/api/outbox" "${AK[@]}" -d "{\"client_id\":\"$A_ID\",\"session\":\"tty1\",\"message\":\"note for terminal one\"}" > /dev/null
check "session note is not collected without the session" "$(curl -s "$B/api/outbox" "${CK_A[@]}" | jqr .count)" "0"
check "session note is collected with it" "$(curl -s "$B/api/outbox" -H "Authorization: Bearer $A_TOK" -H 'x-bridge-session: tty1' | jqr '.messages[0].message')" "note for terminal one"

echo "== 9. MCP with a client token is scoped"
MC=$(curl -s -X POST "$B/api/mcp" "${CK_A[@]}" -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}')
check "mcp initialize names the client" "$(echo "$MC" | jqr '.result.instructions | test("identity-test-one")')" "true"
MT=$(curl -s -X POST "$B/api/mcp" "${CK_A[@]}" -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}')
check "mcp tools" "$(echo "$MT" | jqr '.result.tools | length')" "5"
MS=$(curl -s -X POST "$B/api/mcp" "${CK_A[@]}" -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"send_to_instinct","arguments":{"message":"mcp question from client one"}}}')
TM=$(echo "$MS" | jqr '.result.content[0].text' | jqr .thread_id)
check "mcp send ok" "$(echo "$MS" | jqr '.result.content[0].text' | jqr .ok)" "true"
curl -s "$B/api/inbox?thread_id=$TM" -H "Authorization: Bearer $KEY" > /dev/null
curl -s -X POST "$B/api/reply" "${AK[@]}" -d "{\"thread_id\":\"$TM\",\"message\":\"mcp answer for client one\"}" > /dev/null
check "mcp check_replies sees it" "$(curl -s -X POST "$B/api/mcp" "${CK_A[@]}" -d "{\"jsonrpc\":\"2.0\",\"id\":4,\"method\":\"tools/call\",\"params\":{\"name\":\"check_replies\",\"arguments\":{\"thread_id\":\"$TM\",\"wait_seconds\":5}}}" | jqr '.result.content[0].text' | jqr .count)" "1"
check "mcp check_replies for client two sees nothing" "$(curl -s -X POST "$B/api/mcp" "${CK_B[@]}" -d "{\"jsonrpc\":\"2.0\",\"id\":5,\"method\":\"tools/call\",\"params\":{\"name\":\"check_replies\",\"arguments\":{\"thread_id\":\"$TM\"}}}" | jqr '.result.content[0].text' | jqr .count)" "0"
check "mcp identity tool" "$(curl -s -X POST "$B/api/mcp" "${CK_B[@]}" -d '{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"bridge_identity","arguments":{}}}' | jqr '.result.content[0].text' | jqr .identity.client_id)" "$B_ID"
check "mcp list_threads is scoped" "$(curl -s -X POST "$B/api/mcp" "${CK_B[@]}" -d '{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"list_threads","arguments":{"limit":200}}}' | jqr '.result.content[0].text' | jqr "[.threads[].thread_id] | index(\"$TM\")")" "null"

echo "== 10. MCP with the bridge key is unchanged"
ML=$(curl -s -X POST "$B/api/mcp" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}')
check "legacy mcp initialize" "$(echo "$ML" | jqr '.result.serverInfo.name')" "instinct-bridge"
MLS=$(curl -s -X POST "$B/api/mcp" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"send_to_instinct","arguments":{"message":"legacy mcp question","from":"Claude Code"}}}')
check "legacy mcp send" "$(echo "$MLS" | jqr '.result.content[0].text' | jqr .ok)" "true"
TL=$(echo "$MLS" | jqr '.result.content[0].text' | jqr .thread_id)
check "legacy mcp message is shared lane" "$(curl -s "$B/api/inbox?thread_id=$TL&peek=1" -H "Authorization: Bearer $KEY" | jqr '.messages[0].client_id')" "null"
curl -s "$B/api/inbox?thread_id=$TL" -H "Authorization: Bearer $KEY" > /dev/null

echo "== 11. revoking a client kills its token"
check "revoke" "$(curl -s -X POST "$B/api/clients/$B_ID/revoke" "${AK[@]}" | jqr .revoked)" "$B_ID"
check "revoked token is 401" "$(curl -s -o /dev/null -w '%{http_code}' "$B/api/whoami" -H "Authorization: Bearer $B_TOK")" "401"
A_TOK2=$(curl -s -X POST "$B/api/clients/$A_ID/rotate" "${AK[@]}" | jqr .token)
check "rotate client one" "$(echo "$A_TOK2" | cut -c1-4)" "ibc_"
check "old client one token is dead" "$(curl -s -o /dev/null -w '%{http_code}' "$B/api/whoami" -H "Authorization: Bearer $A_TOK")" "401"

echo "== 12. the directory"
DL=$(curl -s "$B/api/clients" -H "Authorization: Bearer $KEY")
check "directory lists clients" "$(echo "$DL" | jqr "[.clients[].client_id] | index(\"$A_ID\") != null")" "true"
check "directory never shows tokens" "$(echo "$DL" | jqr '.clients[0] | has("token")')" "false"
check "client cannot list clients" "$(curl -s -o /dev/null -w '%{http_code}' "$B/api/clients" -H "Authorization: Bearer $A_TOK2")" "403"

echo "== 13. nothing was lost"
H2=$(curl -s "$B/api/health" -H "Authorization: Bearer $KEY")
check "messages only grew" "$([ "$(echo "$H2" | jqr .total_messages)" -gt "$BEFORE_M" ] && echo yes)" "yes"
check "replies only grew" "$([ "$(echo "$H2" | jqr .total_replies)" -gt "$BEFORE_R" ] && echo yes)" "yes"
check "notes only grew" "$([ "$(echo "$H2" | jqr .total_outbox)" -gt "$BEFORE_O" ] && echo yes)" "yes"

echo
echo "RESULT: $pass passed, $fail failed"
exit $([ "$fail" -eq 0 ] && echo 0 || echo 1)
