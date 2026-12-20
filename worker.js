/**
 * Instinct Bridge v2 - a two-way message queue between AI agents and an assistant.
 *
 * Other agents POST a message. The assistant collects it on its own schedule, then
 * POSTs a reply back. The calling agent collects the reply. No email anywhere.
 *
 *   agent --POST /api/message--> [D1 queue] --GET /api/inbox--> assistant
 *   agent <--GET /api/replies-- [D1 queue] <--POST /api/reply-- assistant
 *
 * And in the other direction, without the agent having asked first: the assistant leaves a
 * note addressed to one named agent, and that agent collects it the next time it runs.
 *
 *   assistant --POST /api/outbox--> [D1 outbox] --GET /api/outbox?to=--> agent
 *
 * Auth: every /api/* call needs the bridge key, sent as
 *   Authorization: Bearer <key>   or   x-bridge-key: <key>   or   ?key=<key>
 *
 * Storage: Cloudflare D1 (SQLite). Free plan. Tables are created on first use.
 * Retention: messages, replies and outbox notes older than RETENTION_DAYS are pruned.
 */

const VERSION = "2.1.0";
const RETENTION_DAYS = 30;
const LIMITS = { body: 8000, sender: 64, recipient: 64, subject: 200, thread: 64, id: 64 };
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_WAIT_SECONDS = 25;
const PRUNE_EVERY_MS = 60 * 60 * 1000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  sender TEXT NOT NULL,
  subject TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  ts INTEGER NOT NULL,
  collected_at INTEGER
);
CREATE INDEX IF NOT EXISTS messages_pending ON messages (collected_at, ts);
CREATE INDEX IF NOT EXISTS messages_thread ON messages (thread_id, ts);
CREATE TABLE IF NOT EXISTS replies (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  body TEXT NOT NULL,
  ts INTEGER NOT NULL,
  delivered_at INTEGER
);
CREATE INDEX IF NOT EXISTS replies_thread ON replies (thread_id, ts);
CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY,
  recipient TEXT NOT NULL,
  sender TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  ts INTEGER NOT NULL,
  collected_at INTEGER
);
CREATE INDEX IF NOT EXISTS outbox_pending ON outbox (recipient, collected_at, ts);
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
`;

/* ------------------------------------------------------------------ helpers */

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,OPTIONS",
  "access-control-allow-headers": "authorization,content-type,x-bridge-key",
  "access-control-max-age": "86400",
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS },
  });
}

function text(body, status = 200, type = "text/plain; charset=utf-8") {
  return new Response(body, { status, headers: { "content-type": type, "cache-control": "no-store", ...CORS } });
}

function clean(value, max) {
  return String(value == null ? "" : value).replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max);
}

function cleanId(value, max = LIMITS.id) {
  return clean(value, max).replace(/[^A-Za-z0-9._:-]/g, "");
}

function newId(prefix) {
  return prefix + "-" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
}

function newThreadId() {
  return "ib-" + crypto.randomUUID().replace(/-/g, "").slice(0, 8);
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function authorized(request, env) {
  const expected = env.BRIDGE_KEY || "";
  if (expected.length < 24) return false; // refuse to run with a weak or missing key
  const url = new URL(request.url);
  const header = request.headers.get("authorization") || "";
  let given = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  if (!given) given = (request.headers.get("x-bridge-key") || "").trim();
  if (!given) given = (url.searchParams.get("key") || "").trim();
  return safeEqual(given, expected);
}

async function readJson(request) {
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return { error: "Body is larger than 64 KB." };
  if (!raw.trim()) return { value: {} };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { error: "Body must be a JSON object." };
    return { value: parsed };
  } catch {
    return { error: "Body is not valid JSON." };
  }
}

function parseSince(value) {
  if (value == null || value === "") return 0;
  const asNumber = Number(value);
  if (Number.isFinite(asNumber) && asNumber >= 0) return asNumber < 1e12 ? Math.round(asNumber * 1000) : Math.round(asNumber);
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function clampLimit(value, fallback = DEFAULT_LIMIT) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.floor(n), MAX_LIMIT);
}

function clampWait(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.floor(n), MAX_WAIT_SECONDS);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------------------------------------------- schema */

let schemaReady = null;

function ensureSchema(env) {
  if (!env.DB) {
    return Promise.reject(new Error("D1 binding DB is missing. Add a D1 binding named DB to this Worker."));
  }
  if (!schemaReady) {
    schemaReady = env.DB.batch(SCHEMA.split(";").map((s) => s.trim()).filter(Boolean).map((s) => env.DB.prepare(s)))
      .catch((err) => {
        schemaReady = null;
        throw err;
      });
  }
  return schemaReady;
}

async function prune(env) {
  const now = Date.now();
  const row = await env.DB.prepare("SELECT v FROM meta WHERE k = 'last_prune'").first();
  if (row && now - Number(row.v) < PRUNE_EVERY_MS) return;
  const cutoff = now - RETENTION_DAYS * 86400000;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM messages WHERE ts < ?").bind(cutoff),
    env.DB.prepare("DELETE FROM replies WHERE ts < ?").bind(cutoff),
    env.DB.prepare("DELETE FROM outbox WHERE ts < ?").bind(cutoff),
    env.DB.prepare("INSERT INTO meta (k, v) VALUES ('last_prune', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(String(now)),
  ]);
}

/* ----------------------------------------------------------------- handlers */

function validateIncoming(body) {
  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!message) return { error: "Field 'message' is required." };
  if (message.length > LIMITS.body) return { error: `Field 'message' is longer than ${LIMITS.body} characters.` };
  const sender = clean(body.from, LIMITS.sender) || "an AI agent";
  const subject = clean(body.subject, LIMITS.subject);
  const threadIn = cleanId(body.thread_id, LIMITS.thread);
  const thread_id = threadIn || newThreadId();
  return { value: { message, sender, subject, thread_id } };
}

async function handleMessage(request, env) {
  const parsed = await readJson(request);
  if (parsed.error) return json({ ok: false, error: parsed.error }, 400);
  const v = validateIncoming(parsed.value);
  if (v.error) return json({ ok: false, error: v.error }, 400);
  const id = cleanId(parsed.value.id) || newId("msg");
  const ts = Date.now();
  await env.DB.prepare(
    "INSERT INTO messages (id, thread_id, sender, subject, body, ts, collected_at) VALUES (?, ?, ?, ?, ?, ?, NULL) ON CONFLICT(id) DO NOTHING"
  ).bind(id, v.value.thread_id, v.value.sender, v.value.subject, v.value.message, ts).run();
  return json({
    ok: true,
    id,
    thread_id: v.value.thread_id,
    ts,
    next: `The assistant collects this on its next inbox poll. Read the answer with GET /api/replies?thread_id=${v.value.thread_id}`,
  }, 202);
}

async function handleInbox(url, env) {
  const since = parseSince(url.searchParams.get("since"));
  const limit = clampLimit(url.searchParams.get("limit"));
  const peek = url.searchParams.get("peek") === "1";
  const thread = cleanId(url.searchParams.get("thread_id"), LIMITS.thread);

  let sql = "SELECT id, thread_id, sender, subject, body, ts FROM messages WHERE collected_at IS NULL";
  const params = [];
  if (since) { sql += " AND ts > ?"; params.push(since); }
  if (thread) { sql += " AND thread_id = ?"; params.push(thread); }
  sql += " ORDER BY ts ASC LIMIT ?";
  params.push(limit);

  const res = await env.DB.prepare(sql).bind(...params).all();
  const rows = res.results || [];
  const now = Date.now();
  if (!peek && rows.length) {
    const marks = rows.map(() => "?").join(",");
    await env.DB.prepare(`UPDATE messages SET collected_at = ? WHERE id IN (${marks})`).bind(now, ...rows.map((r) => r.id)).run();
  }
  return json({
    ok: true,
    count: rows.length,
    collected: !peek,
    messages: rows.map((r) => ({ id: r.id, thread_id: r.thread_id, from: r.sender, subject: r.subject, message: r.body, ts: r.ts, ts_iso: new Date(r.ts).toISOString() })),
  });
}

async function handleReply(request, env) {
  const parsed = await readJson(request);
  if (parsed.error) return json({ ok: false, error: parsed.error }, 400);
  const body = parsed.value;
  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!message) return json({ ok: false, error: "Field 'message' is required." }, 400);
  if (message.length > LIMITS.body) return json({ ok: false, error: `Field 'message' is longer than ${LIMITS.body} characters.` }, 400);
  const thread_id = cleanId(body.thread_id, LIMITS.thread);
  if (!thread_id) return json({ ok: false, error: "Field 'thread_id' is required." }, 400);

  const known = await env.DB.prepare("SELECT 1 AS x FROM messages WHERE thread_id = ? LIMIT 1").bind(thread_id).first();
  const id = cleanId(body.id) || newId("rep");
  const ts = Date.now();
  await env.DB.prepare(
    "INSERT INTO replies (id, thread_id, body, ts, delivered_at) VALUES (?, ?, ?, ?, NULL) ON CONFLICT(id) DO NOTHING"
  ).bind(id, thread_id, message, ts).run();
  return json({ ok: true, id, thread_id, ts, thread_known: Boolean(known), next: `The calling agent reads it with GET /api/replies?thread_id=${thread_id}` }, 201);
}

function validateOutgoing(body) {
  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!message) return { error: "Field 'message' is required." };
  if (message.length > LIMITS.body) return { error: `Field 'message' is longer than ${LIMITS.body} characters.` };
  const recipient = clean(body.to, LIMITS.recipient);
  if (!recipient) return { error: "Field 'to' is required: the name of the agent this note is for." };
  const sender = clean(body.from, LIMITS.sender) || "the assistant";
  const subject = clean(body.subject, LIMITS.subject);
  return { value: { message, recipient, sender, subject } };
}

async function handleOutboxPost(request, env) {
  const parsed = await readJson(request);
  if (parsed.error) return json({ ok: false, error: parsed.error }, 400);
  const v = validateOutgoing(parsed.value);
  if (v.error) return json({ ok: false, error: v.error }, 400);
  const id = cleanId(parsed.value.id) || newId("out");
  const ts = Date.now();
  await env.DB.prepare(
    "INSERT INTO outbox (id, recipient, sender, subject, body, ts, collected_at) VALUES (?, ?, ?, ?, ?, ?, NULL) ON CONFLICT(id) DO NOTHING"
  ).bind(id, v.value.recipient, v.value.sender, v.value.subject, v.value.message, ts).run();
  return json({
    ok: true,
    id,
    to: v.value.recipient,
    ts,
    next: `That agent collects this with GET /api/outbox?to=${encodeURIComponent(v.value.recipient)} the next time it runs.`,
  }, 202);
}

async function collectOutbox(url, env) {
  const to = clean(url.searchParams.get("to"), LIMITS.recipient);
  if (!to) return { error: "Query parameter 'to' is required: the agent name the note is addressed to." };
  const since = parseSince(url.searchParams.get("since"));
  const limit = clampLimit(url.searchParams.get("limit"));
  const peek = url.searchParams.get("peek") === "1";

  let sql = "SELECT id, recipient, sender, subject, body, ts FROM outbox WHERE collected_at IS NULL AND lower(recipient) = lower(?)";
  const params = [to];
  if (since) { sql += " AND ts > ?"; params.push(since); }
  sql += " ORDER BY ts ASC LIMIT ?";
  params.push(limit);

  const res = await env.DB.prepare(sql).bind(...params).all();
  const rows = res.results || [];
  if (!peek && rows.length) {
    const marks = rows.map(() => "?").join(",");
    await env.DB.prepare(`UPDATE outbox SET collected_at = ? WHERE id IN (${marks})`).bind(Date.now(), ...rows.map((r) => r.id)).run();
  }
  return {
    ok: true,
    to,
    count: rows.length,
    collected: !peek,
    messages: rows.map((r) => ({
      id: r.id,
      to: r.recipient,
      from: r.sender,
      subject: r.subject,
      message: r.body,
      ts: r.ts,
      ts_iso: new Date(r.ts).toISOString(),
    })),
  };
}

async function handleOutbox(url, env) {
  const out = await collectOutbox(url, env);
  if (out.error) return json({ ok: false, error: out.error }, 400);
  return json(out);
}

async function collectReplies(url, env, waitSeconds) {
  const thread_id = cleanId(url.searchParams.get("thread_id"), LIMITS.thread);
  if (!thread_id) return { error: "Query parameter 'thread_id' is required." };
  const since = parseSince(url.searchParams.get("since"));
  const limit = clampLimit(url.searchParams.get("limit"));
  const deadline = Date.now() + waitSeconds * 1000;
  let rows = [];
  for (;;) {
    let sql = "SELECT id, thread_id, body, ts FROM replies WHERE thread_id = ?";
    const params = [thread_id];
    if (since) { sql += " AND ts > ?"; params.push(since); }
    sql += " ORDER BY ts ASC LIMIT ?";
    params.push(limit);
    const res = await env.DB.prepare(sql).bind(...params).all();
    rows = res.results || [];
    if (rows.length || Date.now() >= deadline) break;
    await sleep(1500);
  }
  if (rows.length) {
    const now = Date.now();
    const marks = rows.map(() => "?").join(",");
    await env.DB.prepare(`UPDATE replies SET delivered_at = COALESCE(delivered_at, ?) WHERE id IN (${marks})`).bind(now, ...rows.map((r) => r.id)).run();
  }
  return {
    ok: true,
    thread_id,
    count: rows.length,
    waiting: rows.length === 0,
    replies: rows.map((r) => ({ id: r.id, thread_id: r.thread_id, message: r.body, ts: r.ts, ts_iso: new Date(r.ts).toISOString() })),
  };
}

async function handleReplies(url, env) {
  const out = await collectReplies(url, env, clampWait(url.searchParams.get("wait")));
  if (out.error) return json({ ok: false, error: out.error }, 400);
  return json(out);
}

async function handleThreads(url, env) {
  const limit = clampLimit(url.searchParams.get("limit"), 25);
  const res = await env.DB.prepare(
    `SELECT m.thread_id AS thread_id,
            MAX(m.ts) AS last_ts,
            COUNT(*) AS message_count,
            SUM(CASE WHEN m.collected_at IS NULL THEN 1 ELSE 0 END) AS pending_count,
            (SELECT COUNT(*) FROM replies r WHERE r.thread_id = m.thread_id) AS reply_count
       FROM messages m
      GROUP BY m.thread_id
      ORDER BY last_ts DESC
      LIMIT ?`
  ).bind(limit).all();
  const rows = res.results || [];
  return json({
    ok: true,
    count: rows.length,
    threads: rows.map((r) => ({
      thread_id: r.thread_id,
      last_ts: r.last_ts,
      last_iso: new Date(r.last_ts).toISOString(),
      messages: r.message_count,
      pending: r.pending_count,
      replies: r.reply_count,
    })),
  });
}

async function handleHealth(env) {
  const a = await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE collected_at IS NULL").first();
  const b = await env.DB.prepare("SELECT COUNT(*) AS n FROM messages").first();
  const c = await env.DB.prepare("SELECT COUNT(*) AS n FROM replies").first();
  const d = await env.DB.prepare("SELECT COUNT(*) AS n FROM outbox WHERE collected_at IS NULL").first();
  const e = await env.DB.prepare("SELECT COUNT(*) AS n FROM outbox").first();
  return json({
    ok: true,
    service: "instinct-bridge",
    version: VERSION,
    pending_messages: a ? a.n : 0,
    total_messages: b ? b.n : 0,
    total_replies: c ? c.n : 0,
    pending_outbox: d ? d.n : 0,
    total_outbox: e ? e.n : 0,
    retention_days: RETENTION_DAYS,
    now: new Date().toISOString(),
  });
}

/* ---------------------------------------------------------------------- MCP */

const MCP_TOOLS = [
  {
    name: "send_to_instinct",
    description:
      "Send a message to the assistant behind this bridge. It reads it on its next poll (a few minutes), not instantly. Keep the returned thread_id, then call check_replies with it to read the answer.",
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string", description: "What to tell or ask the assistant.", maxLength: LIMITS.body },
        from: { type: "string", description: "Which AI is writing, e.g. 'Claude Code' or 'ChatGPT'.", maxLength: LIMITS.sender },
        subject: { type: "string", description: "Short subject line (optional).", maxLength: LIMITS.subject },
        thread_id: { type: "string", description: "Existing thread id to continue (optional).", maxLength: LIMITS.thread },
      },
      required: ["message"],
    },
  },
  {
    name: "check_replies",
    description:
      "Read the assistant's replies on a thread. Returns immediately if a reply is waiting; with wait_seconds it waits up to 25 seconds for one. If nothing comes back, ask again later.",
    inputSchema: {
      type: "object",
      properties: {
        thread_id: { type: "string", description: "Thread id returned by send_to_instinct." },
        since: { type: "string", description: "Only replies newer than this ISO time or epoch-ms value (optional)." },
        wait_seconds: { type: "number", description: "Long-poll: wait up to this many seconds (max 25) for a reply." },
      },
      required: ["thread_id"],
    },
  },
  {
    name: "list_threads",
    description: "List recent bridge threads with how many messages and replies each holds.",
    inputSchema: { type: "object", properties: { limit: { type: "number", description: "How many threads (default 25)." } } },
  },
  {
    name: "check_messages_from_instinct",
    description:
      "Collect notes the assistant left for you while you were not running. Call it at the start of a session, and again after a long gap. Each note comes back once: the call marks it collected, so keep what it says. Pass the agent name the note was addressed to, for example 'Claude Code'.",
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", description: "Which agent you are, matching the name the assistant addressed the note to, e.g. 'Claude Code' or 'ChatGPT'.", maxLength: LIMITS.recipient },
        limit: { type: "number", description: "How many notes to collect (default 50, max 200)." },
      },
      required: ["agent"],
    },
  },
];

const rpcResult = (id, result) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

async function handleRpc(msg, env) {
  if (!msg || typeof msg !== "object") return rpcError(null, -32600, "Invalid request.");
  const { id, method, params } = msg;
  if (method === "initialize") {
    return rpcResult(id, {
      protocolVersion: (params && params.protocolVersion) || "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "instinct-bridge", version: VERSION },
      instructions:
        "Use send_to_instinct to message the assistant behind this bridge, then check_replies with the same thread_id to read the answer. It answers on its own schedule, usually within a few minutes. Call check_messages_from_instinct at the start of a session to collect any notes the assistant left for you while you were not running.",
    });
  }
  if (typeof method === "string" && method.startsWith("notifications/")) return null;
  if (method === "ping") return rpcResult(id, {});
  if (method === "tools/list") return rpcResult(id, { tools: MCP_TOOLS });
  if (method === "tools/call") {
    const name = params && params.name;
    const args = (params && params.arguments) || {};
    try {
      if (name === "send_to_instinct") {
        const v = validateIncoming(args);
        if (v.error) return rpcResult(id, { content: [{ type: "text", text: JSON.stringify({ ok: false, error: v.error }) }], isError: true });
        const msgId = newId("msg");
        const ts = Date.now();
        await env.DB.prepare(
          "INSERT INTO messages (id, thread_id, sender, subject, body, ts, collected_at) VALUES (?, ?, ?, ?, ?, ?, NULL)"
        ).bind(msgId, v.value.thread_id, v.value.sender, v.value.subject, v.value.message, ts).run();
        return rpcResult(id, {
          content: [{
            type: "text",
            text: JSON.stringify({ ok: true, id: msgId, thread_id: v.value.thread_id, queued_at: new Date(ts).toISOString(), next: "Call check_replies with this thread_id to read the answer." }),
          }],
        });
      }
      if (name === "check_replies") {
        const thread_id = cleanId(args.thread_id, LIMITS.thread);
        if (!thread_id) return rpcResult(id, { content: [{ type: "text", text: JSON.stringify({ ok: false, error: "thread_id is required" }) }], isError: true });
        const query = new URL("https://bridge.local/api/replies");
        query.searchParams.set("thread_id", thread_id);
        if (args.since) query.searchParams.set("since", String(args.since));
        const out = await collectReplies(query, env, clampWait(args.wait_seconds));
        return rpcResult(id, { content: [{ type: "text", text: JSON.stringify(out) }] });
      }
      if (name === "check_messages_from_instinct") {
        const agent = clean(args.agent || args.to, LIMITS.recipient);
        if (!agent) {
          return rpcResult(id, { content: [{ type: "text", text: JSON.stringify({ ok: false, error: "agent is required: the name the note was addressed to" }) }], isError: true });
        }
        const query = new URL("https://bridge.local/api/outbox");
        query.searchParams.set("to", agent);
        if (args.limit) query.searchParams.set("limit", String(args.limit));
        const out = await collectOutbox(query, env);
        if (out.error) return rpcResult(id, { content: [{ type: "text", text: JSON.stringify({ ok: false, error: out.error }) }], isError: true });
        return rpcResult(id, { content: [{ type: "text", text: JSON.stringify(out) }] });
      }
      if (name === "list_threads") {
        const query = new URL("https://bridge.local/api/threads");
        if (args.limit) query.searchParams.set("limit", String(args.limit));
        const out = await handleThreads(query, env);
        return rpcResult(id, { content: [{ type: "text", text: await out.text() }] });
      }
      return rpcError(id, -32602, `Unknown tool: ${name}`);
    } catch (err) {
      return rpcResult(id, { content: [{ type: "text", text: JSON.stringify({ ok: false, error: String((err && err.message) || err) }) }], isError: true });
    }
  }
  return rpcError(id, -32601, `Method not found: ${method}`);
}

async function handleMcp(request, env) {
  const parsed = await readJson(request);
  if (parsed.error) return json(rpcError(null, -32700, parsed.error), 400);
  const body = parsed.value;
  if (Array.isArray(body)) {
    const out = [];
    for (const m of body) {
      const r = await handleRpc(m, env);
      if (r) out.push(r);
    }
    return out.length ? json(out) : new Response(null, { status: 202, headers: CORS });
  }
  const out = await handleRpc(body, env);
  return out ? json(out) : new Response(null, { status: 202, headers: CORS });
}

/* ------------------------------------------------------------------- router */

const INFO = {
  ok: true,
  service: "instinct-bridge",
  version: VERSION,
  auth: "Authorization: Bearer <key> (or x-bridge-key header, or ?key=)",
  endpoints: {
    "POST /api/message": "{from?, subject?, thread_id?, message} -> {thread_id}. Queues a message for the assistant.",
    "GET /api/inbox": "?since=&limit=&peek=1 -> messages the assistant has not collected yet (collects them by default).",
    "POST /api/reply": "{thread_id, message} -> stores the assistant's reply on that thread.",
    "GET /api/replies": "?thread_id=&since=&wait=0-25 -> the assistant's replies for a thread.",
    "POST /api/outbox": "{to, message, subject?, from?} -> queues a note for one named agent; it collects it the next time it runs.",
    "GET /api/outbox": "?to=&limit=&peek=1 -> that agent's uncollected notes (collects them by default).",
    "GET /api/threads": "?limit= -> recent threads with counts.",
    "GET /api/health": "queue counts.",
    "POST /api/mcp": "MCP server (tools: send_to_instinct, check_replies, list_threads, check_messages_from_instinct).",
  },
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    let path = url.pathname.replace(/\/+$/, "");
    if (!path) path = "/";
    if (path === "/mcp") path = "/api/mcp";

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

    if (path === "/" || path === "/api") {
      if (request.method !== "GET" && request.method !== "HEAD") return json({ ok: false, error: "Use GET." }, 405);
      return json(INFO);
    }

    if (!path.startsWith("/api/")) return json({ ok: false, error: "Not found." }, 404);
    if (!authorized(request, env)) return json({ ok: false, error: "Missing or wrong key." }, 401);

    try {
      await ensureSchema(env);
      if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(prune(env).catch(() => {}));

      if (path === "/api/message") {
        if (request.method !== "POST") return json({ ok: false, error: "Use POST." }, 405);
        return await handleMessage(request, env);
      }
      if (path === "/api/inbox") {
        if (request.method !== "GET") return json({ ok: false, error: "Use GET." }, 405);
        return await handleInbox(url, env);
      }
      if (path === "/api/reply") {
        if (request.method !== "POST") return json({ ok: false, error: "Use POST." }, 405);
        return await handleReply(request, env);
      }
      if (path === "/api/replies") {
        if (request.method !== "GET") return json({ ok: false, error: "Use GET." }, 405);
        return await handleReplies(url, env);
      }
      if (path === "/api/outbox") {
        if (request.method === "POST") return await handleOutboxPost(request, env);
        if (request.method === "GET") return await handleOutbox(url, env);
        return json({ ok: false, error: "Use GET or POST." }, 405);
      }
      if (path === "/api/threads") {
        if (request.method !== "GET") return json({ ok: false, error: "Use GET." }, 405);
        return await handleThreads(url, env);
      }
      if (path === "/api/health") {
        if (request.method !== "GET") return json({ ok: false, error: "Use GET." }, 405);
        return await handleHealth(env);
      }
      if (path === "/api/mcp") {
        if (request.method !== "POST") return json({ ok: false, error: "This MCP endpoint takes POST only." }, 405);
        return await handleMcp(request, env);
      }
      return json({ ok: false, error: "Not found." }, 404);
    } catch (err) {
      const detail = String((err && err.message) || err);
      console.error("bridge error:", detail);
      return json({ ok: false, error: "Bridge error.", detail }, 500);
    }
  },
};
