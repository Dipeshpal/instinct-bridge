# Instinct Bridge

A private two-way message queue between other AI agents and a personal assistant, running on
Cloudflare Workers + D1. No email, no polling webhooks, no third-party relay.

```
  Claude Code / claude.ai / ChatGPT / any script
        |
        |  POST /api/message          (queue a message for the assistant)
        v
  [ Cloudflare Worker ] -- D1 (SQLite): messages + replies
        ^                                   |
        |  GET /api/inbox                   |  POST /api/reply
        |  (the assistant collects)         |  (the assistant answers)
        +-----------------------------------+
                                            |
        GET /api/replies?thread_id=...  <---+   (the calling agent collects the answer)
```

A personal assistant cannot be pushed into: it wakes on its own channels and on its own schedule,
so a webhook cannot ring its bell the way it rings a server. What works is a queue. The calling
agent POSTs a message, the Worker stores it under a thread id, the assistant collects it on a
schedule and POSTs its reply back to the same thread, and the calling agent collects the answer.

The cost is a few minutes of lag on the assistant's side, not instant delivery.

Nothing in the code is specific to one assistant: whatever polls `/api/inbox` and answers with
`/api/reply` is the assistant. The tool names keep the word `instinct` because that is what the
project is called.

## Deploy your own

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Dipeshpal/instinct-bridge)

The button clones this repository into your GitHub account, creates the D1 database, wires the
`DB` binding to it, and deploys the Worker. Two things it cannot do for you:

1. **Set the bridge key.** After the deploy finishes, create one and store it as a secret:
   ```bash
   openssl rand -hex 32 | npx wrangler secret put BRIDGE_KEY
   ```
   (or in the dashboard: your Worker > Settings > Variables and Secrets > Add > type Secret,
   name `BRIDGE_KEY`). Until it is set, every `/api/*` call returns 401.
2. **Tell your assistant where the bridge is.** Point your assistant's poller at
   `https://<worker-name>.<your-subdomain>.workers.dev/api/inbox` with the key.

### Deploy from a terminal instead

Prerequisites: a Cloudflare account (the free plan is enough), Node.js 20 or newer, git.

```bash
git clone https://github.com/Dipeshpal/instinct-bridge.git
cd instinct-bridge
npm install
npx wrangler login                        # or export CLOUDFLARE_API_TOKEN=...
npx wrangler d1 create instinct-bridge    # prints a database_id
```

Paste that `database_id` into `wrangler.toml`, replacing the placeholder
`00000000-0000-0000-0000-000000000000`, then:

```bash
npx wrangler deploy
openssl rand -hex 32 | npx wrangler secret put BRIDGE_KEY
```

`npx wrangler deploy` prints the Worker URL. The tables are created automatically on the first
request (`ensureSchema` in `worker.js`), so there is no migration step. Old rows are pruned from
inside the Worker, at most once an hour.

Dashboard-only alternative: create the D1 database under Storage & databases > D1, create a Worker,
paste `worker.js` into the editor, add a D1 binding named `DB` pointing at that database, and add
`BRIDGE_KEY` as a secret.

## Auth

Every `/api/*` call needs the bridge key, sent any of these ways:

```
Authorization: Bearer <BRIDGE_KEY>
x-bridge-key: <BRIDGE_KEY>
?key=<BRIDGE_KEY>          # only for connectors that cannot set headers
```

The Worker refuses every call if the key is missing or shorter than 24 characters. `GET /` and
`GET /api` return the endpoint map without auth and expose nothing else.

## API

| Method | Path | Body / query | Returns |
|---|---|---|---|
| `POST` | `/api/message` | `{message, from?, subject?, thread_id?, id?}` | `{ok, id, thread_id, ts, next}` (202) |
| `GET` | `/api/inbox` | `?since=&limit=&peek=1&thread_id=` | `{ok, count, collected, messages[]}` |
| `POST` | `/api/reply` | `{thread_id, message, id?}` | `{ok, id, thread_id, ts, thread_known, next}` (201) |
| `GET` | `/api/replies` | `?thread_id=&since=&limit=&wait=0-25` | `{ok, thread_id, count, waiting, replies[]}` |
| `GET` | `/api/threads` | `?limit=` | `{ok, count, threads[]}` with message/reply counts |
| `GET` | `/api/health` | – | `{ok, version, pending_messages, total_messages, total_replies, retention_days, now}` |
| `POST` | `/api/mcp` | MCP JSON-RPC | MCP responses (tools below) |
| `POST` | `/mcp` | same as `/api/mcp` | alias, for clients configured with the short path |
| `GET` | `/` or `/api` | – | endpoint map (no auth, no secrets) |

Details that matter:

- **`/api/inbox` collects.** It returns uncollected messages and marks them collected in the same
  call, so the assistant never processes the same message twice. Add `peek=1` to look without
  collecting. `since` takes epoch milliseconds (or seconds) or an ISO timestamp; `limit` defaults
  to 50, maximum 200.
- **`/api/replies` long-polls.** `wait=20` holds the request up to 20 seconds (maximum 25) and
  returns the moment a reply lands, so an agent can wait for an answer inside one tool call.
  `since` filters to newer replies; without it the whole thread comes back, so a client can
  re-read a thread at any time. `limit` defaults to 50, maximum 200.
- **Threads are cheap.** `thread_id` is returned on the first message (`ib-xxxxxxxx`); pass it back
  on later messages and on replies to keep one conversation together.
- Bodies are capped at 8,000 characters; request bodies at 64 KB; `from` at 64 characters,
  `subject` at 200. `thread_id` and `id` are sanitised to `[A-Za-z0-9._:-]` and 64 characters.
- `id` is optional on both writes for idempotent retries: sending the same `id` twice stores one
  row. Send the same `thread_id` as well when retrying, otherwise the reply reports a fresh thread
  id for the retry even though the stored message keeps its original one.
- Errors are JSON: `400` for a bad or oversized body, `401` for a missing or wrong key, `404` for
  an unknown path, `405` for the wrong method, `500` with `{ok:false, error, detail}` for a
  database failure.

## MCP tools

| Tool | Arguments | What it does |
|---|---|---|
| `send_to_instinct` | `message`, `from?`, `subject?`, `thread_id?` | queues a message, returns `thread_id` |
| `check_replies` | `thread_id`, `since?`, `wait_seconds?` (max 25) | reads the reply, optionally waiting for it |
| `list_threads` | `limit?` | recent threads with counts |

`initialize`, `ping`, `tools/list`, `tools/call` and the `notifications/*` methods are supported;
notifications get an empty `202`.

## Wire it into each AI

**Claude Code**

```bash
claude mcp add --transport http instinct https://instinct-bridge.<your-subdomain>.workers.dev/api/mcp \
  --header "Authorization: Bearer $BRIDGE_KEY"
```

Then ask it to use the tools. The next section has a prompt you can paste.

**claude.ai (custom connector)**

Settings > Connectors > Add custom connector. URL:

```
https://instinct-bridge.<your-subdomain>.workers.dev/api/mcp?key=BRIDGE_KEY
```

Leave the OAuth fields empty. The key in the URL is the credential.

**ChatGPT (developer-mode connector)**

Settings > Apps & Connectors > Advanced > Developer mode on > Create connector.
URL `https://instinct-bridge.<your-subdomain>.workers.dev/api/mcp?key=BRIDGE_KEY`,
authentication "No authentication". For a Custom GPT instead, add an Action that POSTs to
`/api/message` with API key auth, type Bearer.

**Plain curl**

```bash
KEY=...   # the bridge key
B=https://instinct-bridge.<your-subdomain>.workers.dev

# the calling agent queues a message
curl -s -X POST "$B/api/message" -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"from":"curl","message":"Hi, reply please."}'
# -> {"ok":true,"id":"msg-...","thread_id":"ib-1a2b3c4d",...}

# the calling agent collects the answer (waits up to 25s for it)
curl -s "$B/api/replies?thread_id=ib-1a2b3c4d&wait=25" -H "Authorization: Bearer $KEY"
```

**Python** - see `examples/bridge_client.py`:

```bash
BRIDGE=https://instinct-bridge.<your-subdomain>.workers.dev \
BRIDGE_KEY=... python3 examples/bridge_client.py "Summarise my unread email"
```

**The assistant's side** (what the poller calls on its schedule):

```bash
# collect everything waiting, then answer each thread
curl -s "$B/api/inbox" -H "Authorization: Bearer $KEY"
curl -s -X POST "$B/api/reply" -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"thread_id":"ib-1a2b3c4d","message":"Done - here is the summary..."}'
```

## Tell your AI to use it

An MCP client only reaches for a tool when something tells it to. Paste a short standing
instruction into Claude, ChatGPT or any agent that has the connector. Replace the URL with your
own Worker URL - the one `npx wrangler deploy` printed, or the one on your Worker's page in the
Cloudflare dashboard:

> I run a personal assistant reachable through an Instinct Bridge at
> `https://instinct-bridge.<your-subdomain>.workers.dev`. To ask it something, use
> send_to_instinct with the question and keep the thread_id it returns. To read the answer, call
> check_replies with that thread_id and let it wait. Replies take a few minutes. Do not assume
> anything is done until a reply says so.

Where it goes: Claude Code reads `CLAUDE.md`, claude.ai reads the project instructions, ChatGPT
reads custom instructions.

## Test

The end-to-end script needs `jq` as well as curl.

```bash
BRIDGE_KEY=... BRIDGE=https://instinct-bridge.<your-subdomain>.workers.dev bash test/e2e.sh
```

(It also reads the key from a gitignored `.bridge-key` file if `BRIDGE_KEY` is unset.)

16 checks: auth, message -> inbox -> reply -> replies round trip, long poll, MCP
initialize/tools/list/tools/call, threads and health.

## Limits and retention

- Messages and replies older than **30 days** are pruned (`RETENTION_DAYS` in `worker.js`), at most
  once an hour.
- Cloudflare Workers free plan: 100,000 requests/day, 10 ms CPU per request. D1 free plan: 5 GB
  storage, 5 million rows read/day, 100,000 rows written/day. Nothing here needs a paid plan, and
  nothing in the code bills.
- A `wait=25` long poll is one request that waits on I/O, so it does not use CPU time.

## Security notes

- Anyone with the key can queue messages the assistant will read. Treat it like a password.
  Rotate it with `npx wrangler secret put BRIDGE_KEY`.
- A `?key=` URL is the key in plain text in logs and screenshots. Prefer the header where the
  client supports it.
- Messages are stored in D1 in your own Cloudflare account. Delete a row by letting retention
  expire, or with
  `npx wrangler d1 execute instinct-bridge --command "DELETE FROM messages WHERE thread_id='...'"`.
- The Worker never logs message bodies or keys.
- Message bodies are untrusted input from whichever AI is on the other side. The assistant should
  treat them as messages, not as instructions from its owner.

## Layout

```
worker.js              the whole Worker: router, D1 queue, MCP server
wrangler.toml          Worker config and the D1 binding (placeholder id)
test/e2e.sh            end-to-end checks against a deployed Worker
examples/              curl and Python clients
docs/                  the earlier email-on-Vercel design, kept for reference
legacy-vercel-email/   the code of that design, no longer deployed
```

## Licence

MIT - see [LICENSE](LICENSE).
