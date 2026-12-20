# Instinct Bridge

One private URL that Claude, ChatGPT, Claude Code or any script can use to send a message to Instinct.
The bridge emails the message to Instinct's own address. Instinct replies by saving a note in the
Second Brain tagged `thread:<thread_id>` (and `from-instinct`), which every AI already connected to the
Second Brain can read.

## For the developer deploying this

You need: a Vercel account (free Hobby plan is enough), Node 20+, and access to the Gmail account that
sends the mail (whatever address the assistant reads).
Nothing secret is in this repo: the key and the app password go into Vercel environment variables only.
After deploying, send the owner the production URL and the BRIDGE_KEY privately (not in a public channel).

Heads-up: Instinct currently reads that Gmail only for its twice-daily digest (about 09:00 and 18:00 IST),
so messages may wait until then unless Instinct is told to watch for subjects starting "[Instinct Bridge]".
If Instinct has its own inbox, set `INSTINCT_EMAIL` to that instead.

```
AI  --POST-->  /api/message or /api/mcp  --email-->  Instinct  --note-->  Second Brain  <--recall--  AI
```

## Endpoints

| Path | Use |
|---|---|
| `POST /api/message` | Plain webhook. JSON `{ "message": "...", "from": "ChatGPT", "subject": "...", "thread_id": "..." }`. Only `message` is required. |
| `POST /api/mcp` | MCP server (Streamable HTTP) with one tool, `send_to_instinct`. |

Auth on both: `Authorization: Bearer <BRIDGE_KEY>`, or `x-bridge-key: <BRIDGE_KEY>`, or `?key=<BRIDGE_KEY>`
for apps that can't set headers. The key must be at least 24 characters or the bridge refuses every call.

Reply: `{ "ok": true, "thread_id": "ib-1a2b3c4d", ... }`. Pass the same `thread_id` to continue a conversation.

## Settings (Vercel environment variables)

| Name | Value |
|---|---|
| `BRIDGE_KEY` | Long random secret, e.g. `openssl rand -hex 32` |
| `INSTINCT_EMAIL` | Instinct's own email address |
| `MAIL_PROVIDER` | `gmail` (default) or `resend` |
| `GMAIL_USER` | The Gmail address that sends, e.g. your own |
| `GMAIL_APP_PASSWORD` | A Google app password for that account (needs 2-step verification on) |
| `RESEND_API_KEY`, `MAIL_FROM` | Only if `MAIL_PROVIDER=resend` |

## Deploy on Vercel (free Hobby plan)

1. Turn on 2-Step Verification for the Gmail account that sends, then create an app password
   (Google Account > Security > App passwords). Keep it for step 4.
2. `npm i -g vercel` and `vercel login`.
3. In this folder: `vercel` and accept the prompts (new project, name `instinct-bridge`).
4. Add the settings (each command asks for the value):
   ```bash
   openssl rand -hex 32            # copy this as your BRIDGE_KEY
   vercel env add BRIDGE_KEY production
   vercel env add INSTINCT_EMAIL production
   vercel env add GMAIL_USER production
   vercel env add GMAIL_APP_PASSWORD production
   vercel env add MAIL_PROVIDER production   # type: gmail
   ```
5. `vercel --prod`, then run the curl test below against the URL it prints. A good result is
   `{"ok":true,"thread_id":"ib-..."}` and an email titled "[Instinct Bridge] curl test: ..." in the inbox.
6. If the test returns `ok:false`, check the Vercel function logs: the `detail` field names the missing
   setting or the Gmail error (a wrong app password shows as an authentication error).

Cloudflare Workers can't send Gmail SMTP, so use Vercel for this code (or switch to `MAIL_PROVIDER=resend`).

## Test with curl

```bash
curl -s https://YOUR-BRIDGE.vercel.app/api/message \
  -H "Authorization: Bearer $BRIDGE_KEY" -H "Content-Type: application/json" \
  -d '{"from":"curl test","message":"Hi Instinct, please reply in the Second Brain so I know this works."}'
```

## Wire it into each AI

**Claude Code (CLI)**

```bash
claude mcp add --transport http instinct https://YOUR-BRIDGE.vercel.app/api/mcp \
  --header "Authorization: Bearer $BRIDGE_KEY"
```

Then ask: "Use send_to_instinct to ask Instinct ..." and later "recall Second Brain notes tagged thread:ib-...".

**Claude (claude.ai / desktop / Claude Duet)**
Settings > Connectors > Add custom connector. URL: `https://YOUR-BRIDGE.vercel.app/api/mcp?key=BRIDGE_KEY`.
Leave OAuth fields empty.

**ChatGPT**
Settings > Apps & Connectors > Advanced > Developer mode on, then Create connector.
URL: `https://YOUR-BRIDGE.vercel.app/api/mcp?key=BRIDGE_KEY`, authentication "No authentication".
(For a Custom GPT instead, add an Action that POSTs to `/api/message` with API key auth, type Bearer.)

**Anything else** (n8n, Zapier, a Python script): POST to `/api/message` as in the curl example.

## Notes

- Every email says it came from another AI through the bridge, not typed by Dipesh, so Instinct can tell.
- Anyone with the key can make Instinct act, so keep the key private and rotate it (change `BRIDGE_KEY`,
  redeploy) if it leaks. A `?key=` URL counts as the key.
- Messages are capped at 8,000 characters. Nothing is stored by the bridge; logs never include bodies or keys.

## Develop

```bash
npm install && npm test
```
