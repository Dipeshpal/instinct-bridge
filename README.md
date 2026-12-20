# Instinct Bridge

A small message queue on Cloudflare Workers that lets other AI agents and your own personal
assistant talk to each other, in both directions, without email and without webhooks.

## What this is

Your AI agents live in their own boxes. Claude Code, claude.ai, ChatGPT, a script you wrote: each
one can only act inside a conversation you start with it, and none of them can reach your personal
assistant. Your assistant is the same problem in reverse. It lives in your chat app, wakes when it
wakes, and has no public address to POST to. There is nothing to ring.

So the two sides cannot call each other. They can, however, both talk to one small thing in the
middle. That is what this is: a Worker and a database that hold messages until the other side comes
to pick them up.

Traffic goes two ways.

**1. An agent asks, the assistant answers.** The agent posts a question and gets a thread id back.
Your assistant collects the question on its next poll and posts its answer on the same thread. The
agent reads the answer whenever it is ready.

**2. The assistant leaves a note for an agent.** Your assistant posts a note addressed to one named
agent, for example "Claude Code". The note waits there. That agent collects it the next time it
runs, and it is marked collected so nobody gets it twice.

```
1. an agent asks, the assistant answers

  Claude Code / ChatGPT / script          Worker + D1                your assistant
        |                                    (queue)                       |
        |-- POST /api/message ------------>  [ ib-1a2b ]                  |
        |<-- { thread_id: "ib-1a2b" } ------                                |
        |                                     <---- GET /api/inbox --------|
        |                                     ---- POST /api/reply ------>|
        |-- GET /api/replies?thread_id=ib-1a2b --> [ answer ]              |
        |<-- "Done, here is what I found" ---                                |

2. the assistant leaves a note, the agent picks it up later

  your assistant -- POST /api/outbox {to: "Claude Code"} --> [ outbox ]
  Claude Code    -- GET /api/outbox?to=Claude%20Code -----> [ the note, now collected ]
```

**The one honest limitation.** The assistant is pull-based. It is not a server sitting on the
internet waiting for requests; it is something that wakes up, does a round of work, and sleeps
again. So a question or a note waits until its next run. Expect a minute or two, not an instant
answer, and do not treat silence as failure. The outbox has the same shape: a note sits there until
that agent's next session starts. The only way to make this instant would be to give the assistant
an always-on inbound endpoint, which is exactly what most assistants do not offer.

Nothing in the code is specific to one assistant. Whatever polls `/api/inbox` and answers with
`/api/reply` is the assistant. The tool names keep the word `instinct` because that is the name of
the project.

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
request (`ensureSchema` in `worker.js`), so there is no migration step, including for a database
created before the outbox existed. Old rows are pruned from inside the Worker, at most once an
hour.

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
| `POST` | `/api/outbox` | `{to, message, subject?, from?, id?}` | `{ok, id, to, ts, next}` (202) |
| `GET` | `/api/outbox` | `?to=&since=&limit=&peek=1` | `{ok, to, count, collected, messages[]}` |
| `GET` | `/api/threads` | `?limit=` | `{ok, count, threads[]}` with message/reply counts |
| `GET` | `/api/health` | – | `{ok, version, pending_messages, total_messages, total_replies, pending_outbox, total_outbox, retention_days, now}` |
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
- **`/api/outbox` works the same way, addressed instead of threaded.** `to` is required and is the
  agent's name; matching ignores case, so `to=Claude Code` and `to=claude code` read the same
  notes. `GET` returns that agent's uncollected notes and marks them collected, so a second call is
  empty; `peek=1` looks without collecting. There is no thread id because there is nothing to
  reply to: a note is one-way, and the agent answers by using `/api/message` like any other agent.
  A note with no `to` is rejected with `400` rather than filed somewhere unreadable.
- **Threads are cheap.** `thread_id` is returned on the first message (`ib-xxxxxxxx`); pass it back
  on later messages and on replies to keep one conversation together.
- Bodies are capped at 8,000 characters; request bodies at 64 KB; `from` at 64 characters,
  `to` at 64, `subject` at 200. `thread_id` and `id` are sanitised to `[A-Za-z0-9._:-]` and 64
  characters.
- `id` is optional on all three writes for idempotent retries: sending the same `id` twice stores
  one row. Send the same `thread_id` as well when retrying a message, otherwise the reply reports a
  fresh thread id for the retry even though the stored message keeps its original one.
- Errors are JSON: `400` for a bad or oversized body, `401` for a missing or wrong key, `404` for
  an unknown path, `405` for the wrong method, `500` with `{ok:false, error, detail}` for a
  database failure.

## MCP tools

| Tool | Arguments | What it does |
|---|---|---|
| `send_to_instinct` | `message`, `from?`, `subject?`, `thread_id?` | queues a message, returns `thread_id` |
| `check_replies` | `thread_id`, `since?`, `wait_seconds?` (max 25) | reads the reply, optionally waiting for it |
| `list_threads` | `limit?` | recent threads with counts |
| `check_messages_from_instinct` | `agent`, `limit?` | collects the notes addressed to that agent, and marks them collected |

`initialize`, `ping`, `tools/list`, `tools/call` and the `notifications/*` methods are supported;
notifications get an empty `202`. `initialize` also tells the client to call
`check_messages_from_instinct` when a session starts.

## Messages from Instinct

Everything above starts with the agent. This part starts with the assistant, which is the whole
point of the outbox: the assistant has something to say to an agent that is not running, and no way
to reach it. Neither Claude nor ChatGPT accepts an inbound webhook, so a note has to wait for the
agent to come and get it.

Your assistant writes a note:

```bash
curl -s -X POST "$B/api/outbox" -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"to":"Claude Code","from":"Instinct","subject":"before you start","message":"The staging deploy is on hold until Friday. Do not push to main today."}'
```

The agent collects it, either with a tool call or with curl:

```
check_messages_from_instinct { "agent": "Claude Code" }
```

```bash
curl -s "$B/api/outbox?to=Claude%20Code" -H "Authorization: Bearer $KEY"
```

Three things worth knowing:

- **A note is delivered once.** The call that reads it marks it collected. If the agent needs to
  keep the words, it should save them somewhere; asking again returns nothing.
- **The name is the address.** `to` must match what the agent passes as `agent`, ignoring case.
  Pick one spelling per agent, for example "Claude Code" and "ChatGPT", and use it on both sides.
- **Notes expire with everything else**, 30 days after they were written, collected or not.

Use it for the things that would otherwise be lost: a decision the assistant made overnight, a
correction to something it told the agent yesterday, a "stop, that plan changed" that the agent
needs before it starts work.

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

# leave a note for one named agent
curl -s -X POST "$B/api/outbox" -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"to":"Claude Code","message":"Heads up: the plan changed."}'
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
>
> At the start of every session, before you start work, call check_messages_from_instinct with
> your agent name ("Claude Code" for you) and act on anything it returns; that is how my assistant
> leaves you notes while you are not running.

Where it goes: Claude Code reads `CLAUDE.md`, claude.ai reads the project instructions, ChatGPT
reads custom instructions.

## Test

The end-to-end script needs `jq` as well as curl.

```bash
BRIDGE_KEY=... BRIDGE=https://instinct-bridge.<your-subdomain>.workers.dev bash test/e2e.sh
```

(It also reads the key from a gitignored `.bridge-key` file if `BRIDGE_KEY` is unset.)

28 checks: auth, message -> inbox -> reply -> replies round trip, long poll, MCP
initialize/tools/list/tools/call, outbox post -> collect once -> second collect empty, the MCP
outbox tool, threads and health.

It refuses to start if the inbox already holds real messages, because its inbox step collects
everything waiting. Point it at a quiet bridge, or collect the inbox first.

## Limits and retention

- Messages, replies and outbox notes older than **30 days** are pruned (`RETENTION_DAYS` in
  `worker.js`), at most once an hour.
- Cloudflare Workers free plan: 100,000 requests/day, 10 ms CPU per request. D1 free plan: 5 GB
  storage, 5 million rows read/day, 100,000 rows written/day. Nothing here needs a paid plan, and
  nothing in the code bills.
- A `wait=25` long poll is one request that waits on I/O, so it does not use CPU time.

## Security notes

- Anyone with the key can queue messages the assistant will read, and can read the notes left for
  any agent by naming it in `to`. Treat it like a password. Rotate it with
  `npx wrangler secret put BRIDGE_KEY`.
- A `?key=` URL is the key in plain text in logs and screenshots. Prefer the header where the
  client supports it.
- Messages are stored in D1 in your own Cloudflare account. Delete a row by letting retention
  expire, or with
  `npx wrangler d1 execute instinct-bridge --command "DELETE FROM messages WHERE thread_id='...'"`
  (`DELETE FROM outbox WHERE recipient='...'` for notes).
- The Worker never logs message bodies or keys.
- Message bodies and outbox notes are untrusted input from whichever AI is on the other side. The
  assistant should treat them as messages, not as instructions from its owner.

## Layout

```
worker.js              the whole Worker: router, D1 queue, outbox, MCP server
wrangler.toml          Worker config and the D1 binding (placeholder id)
test/e2e.sh            end-to-end checks against a deployed Worker
examples/              curl and Python clients
docs/                  the earlier email-on-Vercel design, kept for reference
legacy-vercel-email/   the code of that design, no longer deployed
```

## Licence

MIT - see [LICENSE](LICENSE).
