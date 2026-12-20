/**
 * Instinct Bridge v3 - a two-way message queue between AI agents and an assistant,
 * with a real identity for every client and every session.
 *
 *   agent --POST /api/message--> [D1 queue] --GET /api/inbox--> assistant
 *   agent <--GET /api/replies-- [D1 queue] <--POST /api/reply-- assistant
 *   assistant --POST /api/outbox--> [D1 outbox] --GET /api/outbox--> agent
 *
 * Auth: every /api/* call needs a secret, sent as
 *   Authorization: Bearer <secret>   or   x-bridge-key: <secret>   or   ?key=<secret>
 *
 * Two kinds of secret:
 *
 *   BRIDGE_KEY (the secret set with `wrangler secret put`) - the assistant's key. It
 *   sees and writes every lane, which is exactly what it did in v2. An old client that
 *   only knows this key keeps working unchanged: its traffic is the "shared" lane.
 *
 *   A client token (`ibc_...`, minted by POST /api/clients) - one agent, one lane.
 *   A client token can queue its own messages, read its own replies, read its own
 *   notes and list its own threads. It cannot read another client's anything, and
 *   cannot collect another client's notes.
 *
 * A lane is (client_id, session). client_id comes from the token; session is an
 * optional label the client sends as `x-bridge-session` (or ?session=), so one token
 * can carry several terminals or chats. Rows written before v3, and rows written with
 * the bridge key alone, have client_id NULL: the shared lane, unchanged.
 *
 * Storage: Cloudflare D1 (SQLite). Free plan. Tables are created on first use, and the
 * v3 columns are added in place, so existing messages, replies and notes survive.
 * Retention: rows older than RETENTION_DAYS are pruned.
 */

const VERSION = "3.0.0";
const RETENTION_DAYS = 30;
const LIMITS = { body: 8000, sender: 64, recipient: 64, subject: 200, thread: 64, id: 64, name: 64, session: 48, note: 200 };
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_WAIT_SECONDS = 25;
const PRUNE_EVERY_MS = 60 * 60 * 1000;
const CLIENT_TOKEN_PREFIX = "ibc_";
const LAST_SEEN_EVERY_MS = 60 * 1000;
const SCHEMA_VERSION = 3;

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
CREATE TABLE IF NOT EXISTS clients (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  session TEXT NOT NULL DEFAULT '',
  token_hash TEXT NOT NULL UNIQUE,
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  revoked_at INTEGER
);
`;

/* v3 columns, added in place on an existing database. Each one is idempotent: a
   "duplicate column" error means an earlier run already added it. */
const V3_COLUMNS = [
  ["messages", "client_id", "TEXT"],
  ["messages", "session", "TEXT"],
  ["replies", "client_id", "TEXT"],
  ["replies", "session", "TEXT"],
  ["outbox", "client_id", "TEXT"],
  ["outbox", "session", "TEXT"],
];

const V3_INDEXES = [
  "CREATE INDEX IF NOT EXISTS messages_lane ON messages (client_id, session, collected_at, ts)",
  "CREATE INDEX IF NOT EXISTS messages_thread_lane ON messages (thread_id, client_id, session)",
  "CREATE INDEX IF NOT EXISTS replies_lane ON replies (thread_id, client_id, session, ts)",
  "CREATE INDEX IF NOT EXISTS outbox_lane ON outbox (client_id, session, collected_at, ts)",
  "CREATE INDEX IF NOT EXISTS clients_name ON clients (name)",
];

/* ------------------------------------------------------------------ helpers */

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,DELETE,OPTIONS",
  "access-control-allow-headers": "authorization,content-type,x-bridge-key,x-bridge-client,x-bridge-session",
  "access-control-max-age": "86400",
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS },
  });
}

function clean(value, max) {
  return String(value == null ? "" : value).replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max);
}

function cleanId(value, max = LIMITS.id) {
  return clean(value, max).replace(/[^A-Za-z0-9._:-]/g, "");
}

function cleanName(value, max = LIMITS.name) {
  return clean(value, max);
}

function newId(prefix) {
  return prefix + "-" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
}

function newThreadId() {
  return "ib-" + crypto.randomUUID().replace(/-/g, "").slice(0, 8);
}

function newClientToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let b64 = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return CLIENT_TOKEN_PREFIX + b64;
}

async function sha256Hex(value) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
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

async function migrate(env) {
  if (!env.DB) throw new Error("D1 binding DB is missing. Add a D1 binding named DB to this Worker.");
  await env.DB.batch(SCHEMA.split(";").map((s) => s.trim()).filter(Boolean).map((s) => env.DB.prepare(s)));

  const row = await env.DB.prepare("SELECT v FROM meta WHERE k = 'schema_version'").first();
  const current = row ? Number(row.v) || 0 : 0;
  if (current >= SCHEMA_VERSION) return;

  for (const [table, column, type] of V3_COLUMNS) {
    try {
      await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`).run();
    } catch (err) {
      const message = String((err && err.message) || err);
      if (!/duplicate column/i.test(message)) throw err;
    }
  }
  await env.DB.batch(V3_INDEXES.map((s) => env.DB.prepare(s)));
  await env.DB.prepare(
    "INSERT INTO meta (k, v) VALUES ('schema_version', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v"
  ).bind(String(SCHEMA_VERSION)).run();
}

function ensureSchema(env) {
  if (!schemaReady) {
    schemaReady = migrate(env).catch((err) => {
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

/* ---------------------------------------------------------------- identity */

/*
  An identity is one of:
    {kind:"admin"}                      the assistant, holding BRIDGE_KEY: every lane
    {kind:"client", client_id, name}    one agent, holding its own ibc_ token: its lane

  Every identity carries `session`, the lane label inside it. A client's session comes
  from x-bridge-session / ?session= / the session it was registered with; the assistant
  may pass one too, and then its traffic lands in a named shared lane instead of the
  plain shared one. Rows are keyed by (client_id, session), with client_id NULL for the
  shared lane that v2 wrote and that old clients still use.
*/

function sessionLabel(request, url) {
  const raw =
    request.headers.get("x-bridge-session") ||
    url.searchParams.get("session") ||
    "";
  const value = cleanId(raw, LIMITS.session);
  return value || null;
}

function presentedSecret(request, url) {
  const header = request.headers.get("authorization") || "";
  let given = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  if (!given) given = (request.headers.get("x-bridge-key") || "").trim();
  if (!given) given = (request.headers.get("x-bridge-client") || "").trim();
  if (!given) given = (url.searchParams.get("key") || "").trim();
  return given;
}

async function identify(request, env, url) {
  const expected = env.BRIDGE_KEY || "";
  const given = presentedSecret(request, url);
  if (!given) return null;

  if (expected.length >= 24 && safeEqual(given, expected)) {
    return { kind: "admin", client_id: null, name: "assistant", session: sessionLabel(request, url), last_seen_at: null };
  }
  if (!given.startsWith(CLIENT_TOKEN_PREFIX)) return null;

  const hash = await sha256Hex(given);
  const row = await env.DB.prepare(
    "SELECT id, name, session, revoked_at, last_seen_at FROM clients WHERE token_hash = ?"
  ).bind(hash).first();
  if (!row || row.revoked_at) return null;

  const override = sessionLabel(request, url);
  const session = override != null ? override : cleanId(row.session, LIMITS.session) || "";
  return {
    kind: "client",
    client_id: row.id,
    name: row.name,
    session,
    last_seen_at: row.last_seen_at ? Number(row.last_seen_at) : null,
  };
}

function laneOf(identity) {
  return {
    client_id: identity.kind === "client" ? identity.client_id : null,
    session: identity.session == null ? null : identity.session,
  };
}

function describe(identity) {
  return {
    kind: identity.kind,
    client_id: identity.client_id,
    name: identity.name,
    session: identity.session == null ? null : identity.session,
  };
}

/* A lane filter for SQL: the rows this identity may touch. */
function laneFilter(identity) {
  if (identity.kind === "client") {
    return { sql: "client_id = ? AND session = ?", params: [identity.client_id, identity.session || ""] };
  }
  if (identity.session != null) {
    return { sql: "client_id IS NULL AND session = ?", params: [identity.session] };
  }
  return null; // the assistant with no session filter: every lane
}

function laneFilterFor(alias, identity) {
  const f = laneFilter(identity);
  if (!f) return null;
  return { sql: f.sql.replace(/\bclient_id\b/g, `${alias}.client_id`).replace(/\bsession\b/g, `${alias}.session`), params: f.params };
}

async function touchClient(env, identity, ctx) {
  if (identity.kind !== "client") return;
  const now = Date.now();
  if (identity.last_seen_at && now - identity.last_seen_at < LAST_SEEN_EVERY_MS) return;
  const run = env.DB.prepare("UPDATE clients SET last_seen_at = ? WHERE id = ?").bind(now, identity.client_id).run();
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(run.catch(() => {}));
  else await run.catch(() => {});
}

/* Resolve a client by id or by unique name. Ambiguity is an error, never a guess:
   two clients can share a name, and a note addressed to that name must not land in
   whichever one polls first. */
async function resolveClient(env, { id, name }) {
  const wantedId = cleanId(id, LIMITS.id);
  if (wantedId) {
    const row = await env.DB.prepare(
      "SELECT id, name, session, revoked_at FROM clients WHERE id = ?"
    ).bind(wantedId).first();
    if (row) {
      if (row.revoked_at) return { error: `Client '${row.name}' is revoked.`, status: 410 };
      return { client: row };
    }
    if (!name) return { error: `No client with id '${wantedId}'.`, status: 404 };
  }
  const wanted = cleanName(name);
  if (!wanted) return { error: "Field 'to' (or 'client') is required: the client this note is for.", status: 400 };
  const rows = await env.DB.prepare(
    "SELECT id, name, session, revoked_at FROM clients WHERE lower(name) = lower(?) AND revoked_at IS NULL ORDER BY created_at ASC"
  ).bind(wanted).all();
  const list = rows.results || [];
  if (list.length === 0) return { client: null };
  if (list.length > 1) {
    return {
      error: `More than one client is named '${wanted}'. Address it by id, or give the clients different names.`,
      status: 409,
      candidates: list.map((r) => ({ client_id: r.id, name: r.name, session: r.session })),
    };
  }
  return { client: list[0] };
}

/* ----------------------------------------------------------------- handlers */

function defaultSender(identity) {
  if (identity.kind !== "client") return "an AI agent";
  const session = identity.session ? ` / ${identity.session}` : "";
  return clean(`${identity.name}${session}`, LIMITS.sender);
}

function laneLabel(row) {
  if (!row.client_id) return row.session ? { kind: "shared", client_id: null, name: null, session: row.session } : null;
  return { kind: "client", client_id: row.client_id, name: row.client_name || null, session: row.session || "" };
}

async function threadOwner(env, thread_id) {
  const row = await env.DB.prepare(
    "SELECT client_id, session FROM messages WHERE thread_id = ? ORDER BY ts ASC LIMIT 1"
  ).bind(thread_id).first();
  if (!row) return null;
  return { client_id: row.client_id || null, session: row.session == null ? null : row.session };
}

function sameLane(a, b) {
  return (a.client_id || null) === (b.client_id || null) && (a.session || "") === (b.session || "");
}

function validateIncoming(body, identity) {
  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!message) return { error: "Field 'message' is required." };
  if (message.length > LIMITS.body) return { error: `Field 'message' is longer than ${LIMITS.body} characters.` };
  const sender = clean(body.from, LIMITS.sender) || defaultSender(identity);
  const subject = clean(body.subject, LIMITS.subject);
  const threadIn = cleanId(body.thread_id, LIMITS.thread);
  const thread_id = threadIn || newThreadId();
  return { value: { message, sender, subject, thread_id, threadIn } };
}

async function handleMessage(request, env, identity) {
  const parsed = await readJson(request);
  if (parsed.error) return json({ ok: false, error: parsed.error }, 400);
  const v = validateIncoming(parsed.value, identity);
  if (v.error) return json({ ok: false, error: v.error }, 400);

  const lane = laneOf(identity);
  if (v.value.threadIn) {
    const owner = await threadOwner(env, v.value.threadIn);
    if (owner && !sameLane(owner, lane)) {
      return json({
        ok: false,
        error: `Thread '${v.value.threadIn}' belongs to another client or session. Omit thread_id to start your own thread.`,
      }, 403);
    }
  }

  const id = cleanId(parsed.value.id) || newId("msg");
  const ts = Date.now();
  await env.DB.prepare(
    "INSERT INTO messages (id, thread_id, sender, subject, body, ts, collected_at, client_id, session) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?) ON CONFLICT(id) DO NOTHING"
  ).bind(id, v.value.thread_id, v.value.sender, v.value.subject, v.value.message, ts, lane.client_id, lane.session).run();
  return json({
    ok: true,
    id,
    thread_id: v.value.thread_id,
    ts,
    identity: describe(identity),
    next: `The assistant collects this on its next inbox poll. Read the answer with GET /api/replies?thread_id=${v.value.thread_id}`,
  }, 202);
}

async function handleInbox(url, env, identity) {
  if (identity.kind !== "admin") {
    return json({ ok: false, error: "Only the assistant (the bridge key) collects the inbox. A client token reads its own replies with GET /api/replies." }, 403);
  }
  const since = parseSince(url.searchParams.get("since"));
  const limit = clampLimit(url.searchParams.get("limit"));
  const peek = url.searchParams.get("peek") === "1";
  const thread = cleanId(url.searchParams.get("thread_id"), LIMITS.thread);

  const where = ["m.collected_at IS NULL"];
  const params = [];
  if (since) { where.push("m.ts > ?"); params.push(since); }
  if (thread) { where.push("m.thread_id = ?"); params.push(thread); }

  const clientParam = clean(url.searchParams.get("client"), LIMITS.id);
  const sessionParam = cleanId(url.searchParams.get("session"), LIMITS.session);
  if (clientParam) {
    const resolved = await resolveClient(env, { id: clientParam, name: clientParam });
    if (resolved.error) return json({ ok: false, error: resolved.error, candidates: resolved.candidates }, resolved.status);
    if (!resolved.client) return json({ ok: false, error: `No client named '${clientParam}'.` }, 404);
    where.push("m.client_id = ?");
    params.push(resolved.client.id);
  }
  if (sessionParam) { where.push("m.session = ?"); params.push(sessionParam); }

  const sql = `SELECT m.id, m.thread_id, m.sender, m.subject, m.body, m.ts, m.client_id, m.session, c.name AS client_name
                 FROM messages m LEFT JOIN clients c ON c.id = m.client_id
                WHERE ${where.join(" AND ")}
                ORDER BY m.ts ASC LIMIT ?`;
  const res = await env.DB.prepare(sql).bind(...params, limit).all();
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
    messages: rows.map((r) => ({
      id: r.id,
      thread_id: r.thread_id,
      from: r.sender,
      subject: r.subject,
      message: r.body,
      ts: r.ts,
      ts_iso: new Date(r.ts).toISOString(),
      client_id: r.client_id || null,
      client_name: r.client_name || null,
      session: r.session == null ? null : r.session,
      lane: laneLabel(r),
      reply_to: r.client_id
        ? `POST /api/reply {thread_id:"${r.thread_id}"} - it goes back to ${r.client_name || r.client_id}${r.session ? ` (session ${r.session})` : ""} only`
        : `POST /api/reply {thread_id:"${r.thread_id}"} - shared lane`,
    })),
  });
}

async function handleReply(request, env, identity) {
  const parsed = await readJson(request);
  if (parsed.error) return json({ ok: false, error: parsed.error }, 400);
  const body = parsed.value;
  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!message) return json({ ok: false, error: "Field 'message' is required." }, 400);
  if (message.length > LIMITS.body) return json({ ok: false, error: `Field 'message' is longer than ${LIMITS.body} characters.` }, 400);
  const thread_id = cleanId(body.thread_id, LIMITS.thread);
  if (!thread_id) return json({ ok: false, error: "Field 'thread_id' is required." }, 400);

  const owner = await threadOwner(env, thread_id);
  const callerLane = laneOf(identity);

  if (identity.kind === "client") {
    if (!owner || !sameLane(owner, callerLane)) {
      return json({ ok: false, error: `Thread '${thread_id}' is not yours.` }, 403);
    }
  }

  /* The reply belongs to the lane that owns the thread, so the client that asked is
     the one that can read it. An unknown thread keeps the caller's own lane. */
  const lane = owner || callerLane;
  const id = cleanId(body.id) || newId("rep");
  const ts = Date.now();
  await env.DB.prepare(
    "INSERT INTO replies (id, thread_id, body, ts, delivered_at, client_id, session) VALUES (?, ?, ?, ?, NULL, ?, ?) ON CONFLICT(id) DO NOTHING"
  ).bind(id, thread_id, message, ts, lane.client_id, lane.session).run();
  return json({
    ok: true,
    id,
    thread_id,
    ts,
    thread_known: Boolean(owner),
    lane,
    next: `The calling agent reads it with GET /api/replies?thread_id=${thread_id}`,
  }, 201);
}

async function collectReplies(url, env, identity, waitSeconds) {
  const thread_id = cleanId(url.searchParams.get("thread_id"), LIMITS.thread);
  if (!thread_id) return { error: "Query parameter 'thread_id' is required." };
  const since = parseSince(url.searchParams.get("since"));
  const limit = clampLimit(url.searchParams.get("limit"));
  const deadline = Date.now() + waitSeconds * 1000;
  const lane = laneFilter(identity);
  let rows = [];
  for (;;) {
    let sql = "SELECT id, thread_id, body, ts FROM replies WHERE thread_id = ?";
    const params = [thread_id];
    if (lane) { sql += ` AND ${lane.sql}`; params.push(...lane.params); }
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
    identity: describe(identity),
    count: rows.length,
    waiting: rows.length === 0,
    replies: rows.map((r) => ({ id: r.id, thread_id: r.thread_id, message: r.body, ts: r.ts, ts_iso: new Date(r.ts).toISOString() })),
  };
}

async function handleReplies(url, env, identity) {
  const out = await collectReplies(url, env, identity, clampWait(url.searchParams.get("wait")));
  if (out.error) return json({ ok: false, error: out.error }, 400);
  return json(out);
}

async function handleThreads(url, env, identity) {
  const limit = clampLimit(url.searchParams.get("limit"), 25);
  const lane = laneFilterFor("m", identity);
  const where = lane ? `WHERE ${lane.sql}` : "";
  const params = lane ? [...lane.params] : [];
  const res = await env.DB.prepare(
    `SELECT m.thread_id AS thread_id,
            MAX(m.ts) AS last_ts,
            COUNT(*) AS message_count,
            SUM(CASE WHEN m.collected_at IS NULL THEN 1 ELSE 0 END) AS pending_count,
            (SELECT COUNT(*) FROM replies r WHERE r.thread_id = m.thread_id) AS reply_count,
            MAX(m.client_id) AS client_id,
            MAX(m.session) AS session
       FROM messages m
      ${where}
      GROUP BY m.thread_id
      ORDER BY last_ts DESC
      LIMIT ?`
  ).bind(...params, limit).all();
  const rows = res.results || [];
  return json({
    ok: true,
    identity: describe(identity),
    count: rows.length,
    threads: rows.map((r) => ({
      thread_id: r.thread_id,
      last_ts: r.last_ts,
      last_iso: new Date(r.last_ts).toISOString(),
      messages: r.message_count,
      pending: r.pending_count,
      replies: r.reply_count,
      client_id: r.client_id || null,
      session: r.session == null ? null : r.session,
    })),
  });
}

async function handleHealth(env, identity) {
  if (identity.kind !== "admin") return json({ ok: false, error: "Health is for the assistant (the bridge key)." }, 403);
  const a = await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE collected_at IS NULL").first();
  const b = await env.DB.prepare("SELECT COUNT(*) AS n FROM messages").first();
  const c = await env.DB.prepare("SELECT COUNT(*) AS n FROM replies").first();
  const d = await env.DB.prepare("SELECT COUNT(*) AS n FROM outbox WHERE collected_at IS NULL").first();
  const e = await env.DB.prepare("SELECT COUNT(*) AS n FROM outbox").first();
  const f = await env.DB.prepare("SELECT COUNT(*) AS n FROM clients WHERE revoked_at IS NULL").first();
  const g = await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE client_id IS NOT NULL").first();
  return json({
    ok: true,
    service: "instinct-bridge",
    version: VERSION,
    pending_messages: a ? a.n : 0,
    total_messages: b ? b.n : 0,
    total_replies: c ? c.n : 0,
    pending_outbox: d ? d.n : 0,
    total_outbox: e ? e.n : 0,
    clients: f ? f.n : 0,
    client_messages: g ? g.n : 0,
    schema_version: SCHEMA_VERSION,
    retention_days: RETENTION_DAYS,
    now: new Date().toISOString(),
  });
}

async function handleWhoami(env, identity) {
  const out = { ok: true, identity: describe(identity), version: VERSION };
  if (identity.kind === "client") {
    const row = await env.DB.prepare("SELECT id, name, session, note, created_at, last_seen_at FROM clients WHERE id = ?").bind(identity.client_id).first();
    if (row) {
      out.client = {
        id: row.id,
        name: row.name,
        session: row.session,
        note: row.note,
        created_at: row.created_at,
        last_seen_at: row.last_seen_at,
      };
      out.threads_hint = "GET /api/threads shows only this client's threads; GET /api/outbox collects only this client's notes.";
    }
  } else {
    out.threads_hint = "The bridge key sees every lane. GET /api/clients lists them.";
  }
  return json(out);
}

/* ------------------------------------------------------------------ clients */

function clientConfig(env, request, token, name, session) {
  const origin = new URL(request.url).origin;
  const base = `${origin}/api/mcp`;
  const sessionArg = session ? ` --header "x-bridge-session: ${session}"` : "";
  return {
    mcp_url: base,
    header: `x-bridge-client: ${token}`,
    session_header: session ? `x-bridge-session: ${session}` : null,
    claude_code_command: `claude mcp add --transport http instinct-${name.replace(/[^A-Za-z0-9._-]/g, "-")} ${base} --header "x-bridge-client: ${token}"${sessionArg}`,
    connector_url_with_token: `${base}?key=${encodeURIComponent(token)}${session ? `&session=${encodeURIComponent(session)}` : ""}`,
    note: "A token in a URL is the credential in plain text in logs and screenshots. Prefer the header where the client supports one.",
  };
}

async function handleClientCreate(request, env, identity) {
  if (identity.kind !== "admin") return json({ ok: false, error: "Only the assistant (the bridge key) can register a client." }, 403);
  const parsed = await readJson(request);
  if (parsed.error) return json({ ok: false, error: parsed.error }, 400);
  const body = parsed.value;
  const name = cleanName(body.name || body.label);
  if (!name) return json({ ok: false, error: "Field 'name' is required: what this client is, for example 'Claude Code - terminal 1'." }, 400);
  const session = cleanId(body.session, LIMITS.session);
  const note = clean(body.note, LIMITS.note);
  const id = cleanId(body.id, LIMITS.id) || newId("cl");
  const token = newClientToken();
  const tokenHash = await sha256Hex(token);
  const ts = Date.now();
  try {
    await env.DB.prepare(
      "INSERT INTO clients (id, name, session, token_hash, note, created_at, last_seen_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)"
    ).bind(id, name, session, tokenHash, note, ts).run();
  } catch (err) {
    const message = String((err && err.message) || err);
    if (/unique/i.test(message)) return json({ ok: false, error: "That client id is taken. Try another." }, 409);
    throw err;
  }
  return json({
    ok: true,
    client: { id, name, session, note, created_at: ts },
    token,
    token_notice: "This is the only time the token is shown. It is stored only as a SHA-256 hash.",
    config: clientConfig(env, request, token, name, session),
  }, 201);
}

async function handleClientList(env, identity) {
  if (identity.kind !== "admin") return json({ ok: false, error: "Only the assistant (the bridge key) can list clients." }, 403);
  const res = await env.DB.prepare(
    `SELECT c.id, c.name, c.session, c.note, c.created_at, c.last_seen_at, c.revoked_at,
            (SELECT COUNT(*) FROM messages m WHERE m.client_id = c.id) AS messages,
            (SELECT COUNT(*) FROM messages m WHERE m.client_id = c.id AND m.collected_at IS NULL) AS pending,
            (SELECT COUNT(*) FROM outbox o WHERE o.client_id = c.id AND o.collected_at IS NULL) AS notes_waiting,
            (SELECT COUNT(*) FROM outbox o WHERE o.client_id = c.id AND o.collected_at IS NULL AND o.session = c.session) AS notes_waiting_here
       FROM clients c
      ORDER BY c.created_at ASC`
  ).all();
  const rows = res.results || [];
  return json({
    ok: true,
    count: rows.length,
    clients: rows.map((r) => ({
      client_id: r.id,
      name: r.name,
      session: r.session,
      note: r.note,
      created_at: r.created_at,
      last_seen_at: r.last_seen_at,
      revoked: Boolean(r.revoked_at),
      messages: r.messages,
      pending: r.pending,
      notes_waiting: r.notes_waiting,
    })),
  });
}

async function handleClientRotate(env, identity, id) {
  if (identity.kind !== "admin") return json({ ok: false, error: "Only the assistant (the bridge key) can rotate a client token." }, 403);
  const row = await env.DB.prepare("SELECT id, name, session, revoked_at FROM clients WHERE id = ?").bind(cleanId(id, LIMITS.id)).first();
  if (!row) return json({ ok: false, error: "No such client." }, 404);
  if (row.revoked_at) return json({ ok: false, error: "That client is revoked. Register a new one." }, 410);
  const token = newClientToken();
  await env.DB.prepare("UPDATE clients SET token_hash = ? WHERE id = ?").bind(await sha256Hex(token), row.id).run();
  return json({
    ok: true,
    client: { id: row.id, name: row.name, session: row.session },
    token,
    token_notice: "This is the only time the new token is shown. The old one stops working now.",
  });
}

async function handleClientRevoke(env, identity, id) {
  if (identity.kind !== "admin") return json({ ok: false, error: "Only the assistant (the bridge key) can revoke a client." }, 403);
  const row = await env.DB.prepare("SELECT id, name FROM clients WHERE id = ?").bind(cleanId(id, LIMITS.id)).first();
  if (!row) return json({ ok: false, error: "No such client." }, 404);
  await env.DB.prepare("UPDATE clients SET revoked_at = ? WHERE id = ?").bind(Date.now(), row.id).run();
  return json({ ok: true, revoked: row.id, name: row.name, note: "Its token stops working now. Its stored messages and notes stay where they are." });
}

/* ------------------------------------------------------------------- outbox */

async function handleOutboxPost(request, env, identity) {
  if (identity.kind !== "admin") return json({ ok: false, error: "Only the assistant (the bridge key) leaves notes. A client reads them with GET /api/outbox." }, 403);
  const parsed = await readJson(request);
  if (parsed.error) return json({ ok: false, error: parsed.error }, 400);
  const body = parsed.value;
  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!message) return json({ ok: false, error: "Field 'message' is required." }, 400);
  if (message.length > LIMITS.body) return json({ ok: false, error: `Field 'message' is longer than ${LIMITS.body} characters.` }, 400);
  const sender = clean(body.from, LIMITS.sender) || "the assistant";
  const subject = clean(body.subject, LIMITS.subject);
  const sessionIn = cleanId(body.session, LIMITS.session);

  const explicitId = cleanId(body.client_id, LIMITS.id);
  const explicitName = clean(body.client, LIMITS.name) || clean(body.to, LIMITS.recipient);
  if (!explicitId && !explicitName) {
    return json({ ok: false, error: "Field 'to' is required: a client id, a client name, or the shared-lane agent name this note is for." }, 400);
  }

  /* A client_id is taken strictly: a wrong id must not become a shared-lane note.
     A name or a bare string may be either, so it is tried as an id first. */
  const resolved = explicitId
    ? await resolveClient(env, { id: explicitId })
    : await resolveClient(env, { id: explicitName, name: explicitName });
  if (resolved.error) return json({ ok: false, error: resolved.error, candidates: resolved.candidates }, resolved.status);

  const id = cleanId(body.id) || newId("out");
  const ts = Date.now();
  let lane;
  let recipient;
  let addressedTo;
  if (resolved.client) {
    const session = sessionIn != null ? sessionIn : (cleanId(resolved.client.session, LIMITS.session) || "");
    lane = { client_id: resolved.client.id, session };
    recipient = clean(resolved.client.name + (session ? ` / ${session}` : ""), LIMITS.recipient);
    addressedTo = { kind: "client", client_id: resolved.client.id, name: resolved.client.name, session };
  } else {
    lane = { client_id: null, session: sessionIn != null ? sessionIn : null };
    recipient = clean(explicitName, LIMITS.recipient);
    addressedTo = { kind: "shared", client_id: null, name: recipient, session: lane.session };
  }

  await env.DB.prepare(
    "INSERT INTO outbox (id, recipient, sender, subject, body, ts, collected_at, client_id, session) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?) ON CONFLICT(id) DO NOTHING"
  ).bind(id, recipient, sender, subject, message, ts, lane.client_id, lane.session).run();
  return json({
    ok: true,
    id,
    to: recipient,
    addressed_to: addressedTo,
    ts,
    next: resolved.client
      ? `That client collects it with GET /api/outbox using its own token (client ${resolved.client.id}${lane.session ? `, session ${lane.session}` : ""}). No other client can.`
      : `A shared-lane agent collects it with GET /api/outbox?to=${encodeURIComponent(recipient)} using the bridge key.`,
  }, 202);
}

async function collectOutbox(url, env, identity) {
  const since = parseSince(url.searchParams.get("since"));
  const limit = clampLimit(url.searchParams.get("limit"));
  const peek = url.searchParams.get("peek") === "1";
  const sessionParam = cleanId(url.searchParams.get("session"), LIMITS.session);
  const to = clean(url.searchParams.get("to"), LIMITS.recipient);

  const where = ["collected_at IS NULL"];
  const params = [];

  if (identity.kind === "client") {
    if (to && to.toLowerCase() !== identity.name.toLowerCase() && to.toLowerCase() !== identity.client_id.toLowerCase()) {
      return { error: `This token is '${identity.name}'. It cannot collect notes addressed to '${to}'.` , status: 403 };
    }
    where.push("client_id = ?", "session = ?");
    params.push(identity.client_id, identity.session || "");
  } else if (url.searchParams.get("client")) {
    const clientParam = clean(url.searchParams.get("client"), LIMITS.id);
    const resolved = await resolveClient(env, { id: clientParam, name: clientParam });
    if (resolved.error) return { error: resolved.error, status: resolved.status, candidates: resolved.candidates };
    if (!resolved.client) return { error: `No client named '${clientParam}'.`, status: 404 };
    where.push("client_id = ?");
    params.push(resolved.client.id);
    if (sessionParam) { where.push("session = ?"); params.push(sessionParam); }
  } else {
    if (!to) return { error: "Query parameter 'to' is required (or 'client' for a registered client's notes).", status: 400 };
    where.push("client_id IS NULL", "lower(recipient) = lower(?)");
    params.push(to);
    if (sessionParam) { where.push("session = ?"); params.push(sessionParam); }
  }

  if (since) { where.push("ts > ?"); params.push(since); }

  const sql = `SELECT id, recipient, sender, subject, body, ts, client_id, session FROM outbox WHERE ${where.join(" AND ")} ORDER BY ts ASC LIMIT ?`;
  const res = await env.DB.prepare(sql).bind(...params, limit).all();
  const rows = res.results || [];
  if (!peek && rows.length) {
    const marks = rows.map(() => "?").join(",");
    await env.DB.prepare(`UPDATE outbox SET collected_at = ? WHERE id IN (${marks})`).bind(Date.now(), ...rows.map((r) => r.id)).run();
  }
  return {
    ok: true,
    identity: describe(identity),
    to: rows.length ? rows[0].recipient : to || null,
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
      client_id: r.client_id || null,
      session: r.session == null ? null : r.session,
    })),
  };
}

async function handleOutbox(url, env, identity) {
  const out = await collectOutbox(url, env, identity);
  if (out.error) return json({ ok: false, error: out.error, candidates: out.candidates }, out.status || 400);
  return json(out);
}

/* ---------------------------------------------------------------------- MCP */

const MCP_TOOLS = [
  {
    name: "send_to_instinct",
    description:
      "Send a message to the assistant behind this bridge. It reads it on its next poll (a few minutes), not instantly. Keep the returned thread_id, then call check_replies with it to read the answer. The message is filed under this client's own identity, so no other client sees it.",
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string", description: "What to tell or ask the assistant.", maxLength: LIMITS.body },
        from: { type: "string", description: "Optional label. Defaults to this client's registered name.", maxLength: LIMITS.sender },
        subject: { type: "string", description: "Short subject line (optional).", maxLength: LIMITS.subject },
        thread_id: { type: "string", description: "Your own existing thread id to continue (optional).", maxLength: LIMITS.thread },
      },
      required: ["message"],
    },
  },
  {
    name: "check_replies",
    description:
      "Read the assistant's replies on one of your threads. Returns immediately if a reply is waiting; with wait_seconds it waits up to 25 seconds for one. Only your own threads are readable.",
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
    description: "List recent bridge threads that belong to you, with how many messages and replies each holds.",
    inputSchema: { type: "object", properties: { limit: { type: "number", description: "How many threads (default 25)." } } },
  },
  {
    name: "check_messages_from_instinct",
    description:
      "Collect notes the assistant left for you while you were not running. Call it at the start of a session, and again after a long gap. Each note comes back once: the call marks it collected, so keep what it says. A client token collects the notes addressed to that client and session; the bridge key collects the shared-lane notes for the agent name you pass.",
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", description: "The name the note was addressed to. Required only when using the bridge key; a client token collects its own notes without it.", maxLength: LIMITS.recipient },
        limit: { type: "number", description: "How many notes to collect (default 50, max 200)." },
      },
    },
  },
  {
    name: "bridge_identity",
    description: "Say who this connection is: the client id and name, and the session label, as the bridge sees them. Call it when you are unsure which lane you are in.",
    inputSchema: { type: "object", properties: {} },
  },
];

const rpcResult = (id, result) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });
const rpcText = (id, obj, isError = false) => rpcResult(id, { content: [{ type: "text", text: JSON.stringify(obj) }], ...(isError ? { isError: true } : {}) });

async function handleRpc(msg, env, identity) {
  if (!msg || typeof msg !== "object") return rpcError(null, -32600, "Invalid request.");
  const { id, method, params } = msg;
  if (method === "initialize") {
    const who = identity.kind === "client"
      ? `This connection is the client '${identity.name}' (${identity.client_id}${identity.session ? `, session ${identity.session}` : ""}); it sees only its own threads and notes.`
      : "This connection holds the bridge key: it sees every client's lane.";
    return rpcResult(id, {
      protocolVersion: (params && params.protocolVersion) || "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "instinct-bridge", version: VERSION },
      instructions:
        `Use send_to_instinct to message the assistant behind this bridge, then check_replies with the same thread_id to read the answer. It answers on its own schedule, usually within a few minutes. Call check_messages_from_instinct at the start of a session to collect any notes the assistant left for you while you were not running. ${who}`,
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
        const v = validateIncoming(args, identity);
        if (v.error) return rpcText(id, { ok: false, error: v.error }, true);
        const lane = laneOf(identity);
        if (v.value.threadIn) {
          const owner = await threadOwner(env, v.value.threadIn);
          if (owner && !sameLane(owner, lane)) {
            return rpcText(id, { ok: false, error: `Thread '${v.value.threadIn}' belongs to another client or session. Omit thread_id to start your own.` }, true);
          }
        }
        const msgId = newId("msg");
        const ts = Date.now();
        await env.DB.prepare(
          "INSERT INTO messages (id, thread_id, sender, subject, body, ts, collected_at, client_id, session) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)"
        ).bind(msgId, v.value.thread_id, v.value.sender, v.value.subject, v.value.message, ts, lane.client_id, lane.session).run();
        return rpcText(id, {
          ok: true,
          id: msgId,
          thread_id: v.value.thread_id,
          queued_at: new Date(ts).toISOString(),
          identity: describe(identity),
          next: "Call check_replies with this thread_id to read the answer.",
        });
      }
      if (name === "check_replies") {
        const thread_id = cleanId(args.thread_id, LIMITS.thread);
        if (!thread_id) return rpcText(id, { ok: false, error: "thread_id is required" }, true);
        const query = new URL("https://bridge.local/api/replies");
        query.searchParams.set("thread_id", thread_id);
        if (args.since) query.searchParams.set("since", String(args.since));
        const out = await collectReplies(query, env, identity, clampWait(args.wait_seconds));
        if (out.error) return rpcText(id, { ok: false, error: out.error }, true);
        return rpcText(id, out);
      }
      if (name === "check_messages_from_instinct") {
        const query = new URL("https://bridge.local/api/outbox");
        if (identity.kind === "client") {
          const asked = clean(args.agent || args.to, LIMITS.recipient);
          if (asked && asked.toLowerCase() !== identity.name.toLowerCase() && asked.toLowerCase() !== identity.client_id.toLowerCase()) {
            return rpcText(id, { ok: false, error: `This token is '${identity.name}'. It cannot collect notes addressed to '${asked}'.` }, true);
          }
        } else {
          const agent = clean(args.agent || args.to, LIMITS.recipient);
          if (!agent) return rpcText(id, { ok: false, error: "agent is required with the bridge key: the name the note was addressed to" }, true);
          query.searchParams.set("to", agent);
        }
        if (args.limit) query.searchParams.set("limit", String(args.limit));
        const out = await collectOutbox(query, env, identity);
        if (out.error) return rpcText(id, { ok: false, error: out.error }, true);
        return rpcText(id, out);
      }
      if (name === "list_threads") {
        const query = new URL("https://bridge.local/api/threads");
        if (args.limit) query.searchParams.set("limit", String(args.limit));
        const out = await handleThreads(query, env, identity);
        return rpcText(id, await out.json());
      }
      if (name === "bridge_identity") {
        const out = await handleWhoami(env, identity);
        return rpcText(id, await out.json());
      }
      return rpcError(id, -32602, `Unknown tool: ${name}`);
    } catch (err) {
      return rpcText(id, { ok: false, error: String((err && err.message) || err) }, true);
    }
  }
  return rpcError(id, -32601, `Method not found: ${method}`);
}

async function handleMcp(request, env, identity) {
  const parsed = await readJson(request);
  if (parsed.error) return json(rpcError(null, -32700, parsed.error), 400);
  const body = parsed.value;
  if (Array.isArray(body)) {
    const out = [];
    for (const m of body) {
      const r = await handleRpc(m, env, identity);
      if (r) out.push(r);
    }
    return out.length ? json(out) : new Response(null, { status: 202, headers: CORS });
  }
  const out = await handleRpc(body, env, identity);
  return out ? json(out) : new Response(null, { status: 202, headers: CORS });
}

/* ------------------------------------------------------------------- router */

const INFO = {
  ok: true,
  service: "instinct-bridge",
  version: VERSION,
  auth: "Authorization: Bearer <key> (or x-bridge-key, x-bridge-client, or ?key=). Client tokens look like ibc_...",
  identity: "A client token names one client; x-bridge-session names a lane inside it. The bridge key is the assistant: every lane.",
  endpoints: {
    "GET /api/whoami": "which client and session this credential is.",
    "POST /api/clients": "assistant only: {name, session?, note?} -> {client_id, token, config}. The token is shown once.",
    "GET /api/clients": "assistant only: the client directory with last-seen and counts.",
    "POST /api/clients/{id}/rotate": "assistant only: new token, old one stops working.",
    "POST /api/clients/{id}/revoke": "assistant only: the token stops working.",
    "POST /api/message": "{from?, subject?, thread_id?, message} -> {thread_id}. Queues a message for the assistant in this client's lane.",
    "GET /api/inbox": "assistant only: ?since=&limit=&peek=1&thread_id=&client=&session= -> uncollected messages across lanes.",
    "POST /api/reply": "{thread_id, message} -> stores the assistant's reply in the lane that owns the thread.",
    "GET /api/replies": "?thread_id=&since=&wait=0-25 -> replies on your own thread.",
    "POST /api/outbox": "assistant only: {to|client, session?, message, subject?, from?} -> a note for one client's lane.",
    "GET /api/outbox": "?since=&limit=&peek=1 -> your own uncollected notes (assistant: ?to= shared lane, or ?client= one client).",
    "GET /api/threads": "?limit= -> your own recent threads with counts.",
    "GET /api/health": "assistant only: queue counts.",
    "POST /api/mcp": "MCP server (tools: send_to_instinct, check_replies, list_threads, check_messages_from_instinct, bridge_identity).",
  },
};

function clientPath(path) {
  // /api/clients, /api/clients/<id>, /api/clients/<id>/<action>
  const parts = path.split("/").filter(Boolean); // ["api","clients",id?,action?]
  if (parts[0] !== "api" || parts[1] !== "clients") return null;
  return { id: parts[2] || null, action: parts[3] || null };
}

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

    try {
      await ensureSchema(env);
      const identity = await identify(request, env, url);
      if (!identity) return json({ ok: false, error: "Missing or wrong key." }, 401);
      if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(prune(env).catch(() => {}));
      await touchClient(env, identity, ctx);

      if (path === "/api/whoami") {
        if (request.method !== "GET") return json({ ok: false, error: "Use GET." }, 405);
        return await handleWhoami(env, identity);
      }

      const cp = clientPath(path);
      if (cp) {
        if (cp.id && cp.action === "rotate") {
          if (request.method !== "POST") return json({ ok: false, error: "Use POST." }, 405);
          return await handleClientRotate(env, identity, cp.id);
        }
        if (cp.id && (cp.action === "revoke" || cp.action === "delete")) {
          if (request.method !== "POST" && request.method !== "DELETE") return json({ ok: false, error: "Use POST or DELETE." }, 405);
          return await handleClientRevoke(env, identity, cp.id);
        }
        if (cp.id && !cp.action) {
          if (request.method === "DELETE") return await handleClientRevoke(env, identity, cp.id);
          return json({ ok: false, error: "Use DELETE to revoke, or POST /api/clients/{id}/rotate." }, 405);
        }
        if (!cp.id) {
          if (request.method === "POST") return await handleClientCreate(request, env, identity);
          if (request.method === "GET") return await handleClientList(env, identity);
          return json({ ok: false, error: "Use GET or POST." }, 405);
        }
        return json({ ok: false, error: "Not found." }, 404);
      }

      if (path === "/api/message") {
        if (request.method !== "POST") return json({ ok: false, error: "Use POST." }, 405);
        return await handleMessage(request, env, identity);
      }
      if (path === "/api/inbox") {
        if (request.method !== "GET") return json({ ok: false, error: "Use GET." }, 405);
        return await handleInbox(url, env, identity);
      }
      if (path === "/api/reply") {
        if (request.method !== "POST") return json({ ok: false, error: "Use POST." }, 405);
        return await handleReply(request, env, identity);
      }
      if (path === "/api/replies") {
        if (request.method !== "GET") return json({ ok: false, error: "Use GET." }, 405);
        return await handleReplies(url, env, identity);
      }
      if (path === "/api/outbox") {
        if (request.method === "POST") return await handleOutboxPost(request, env, identity);
        if (request.method === "GET") return await handleOutbox(url, env, identity);
        return json({ ok: false, error: "Use GET or POST." }, 405);
      }
      if (path === "/api/threads") {
        if (request.method !== "GET") return json({ ok: false, error: "Use GET." }, 405);
        return await handleThreads(url, env, identity);
      }
      if (path === "/api/health") {
        if (request.method !== "GET") return json({ ok: false, error: "Use GET." }, 405);
        return await handleHealth(env, identity);
      }
      if (path === "/api/mcp") {
        if (request.method !== "POST") return json({ ok: false, error: "This MCP endpoint takes POST only." }, 405);
        return await handleMcp(request, env, identity);
      }
      return json({ ok: false, error: "Not found." }, 404);
    } catch (err) {
      const detail = String((err && err.message) || err);
      console.error("bridge error:", detail);
      return json({ ok: false, error: "Bridge error.", detail }, 500);
    }
  },
};
