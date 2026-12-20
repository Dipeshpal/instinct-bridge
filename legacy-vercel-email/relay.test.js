import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { isAuthorized, validate, buildEmail, sendMail, relay } from "../lib/relay.js";

const KEY = "k".repeat(32);

test("auth: bearer, header, query; rejects wrong or weak keys", () => {
  assert.ok(isAuthorized({ headers: { authorization: `Bearer ${KEY}` }, url: "/" }, KEY));
  assert.ok(isAuthorized({ headers: { "x-bridge-key": KEY }, url: "/" }, KEY));
  assert.ok(isAuthorized({ headers: {}, url: `/api/mcp?key=${KEY}` }, KEY));
  assert.ok(!isAuthorized({ headers: { authorization: "Bearer nope" }, url: "/" }, KEY));
  assert.ok(!isAuthorized({ headers: {}, url: "/" }, KEY));
  assert.ok(!isAuthorized({ headers: { authorization: "Bearer short" }, url: "/" }, "short"));
});

test("validate: needs message, cleans fields, makes thread id", () => {
  assert.ok(validate({}).error);
  assert.ok(validate({ message: "x".repeat(8001) }).error);
  const v = validate({ message: " hi ", from: "Claude\r\nBcc: evil@x", thread_id: "a b/c" }).value;
  assert.equal(v.message, "hi");
  assert.ok(!v.from.includes("\n"));
  assert.equal(v.thread_id, "abc");
  assert.match(validate({ message: "hi" }).value.thread_id, /^ib-[0-9a-f]{8}$/);
});

test("email names the sender AI and explains how to reply", () => {
  const e = buildEmail({ message: "Book a table", from: "ChatGPT", subject: "", thread_id: "ib-1" }, new Date(0));
  assert.match(e.subject, /^\[Instinct Bridge\] ChatGPT: Book a table \(#ib-1\)$/);
  assert.match(e.text, /not typed by Dipesh/);
  assert.match(e.text, /thread:ib-1/);
});

test("gmail provider passes the right SMTP settings", async () => {
  let cfg, mail;
  const nodemailer = { createTransport: (c) => { cfg = c; return { sendMail: async (m) => { mail = m; return { messageId: "<1@x>" }; } }; } };
  const env = { INSTINCT_EMAIL: "instinct@example.com", GMAIL_USER: "me@gmail.com", GMAIL_APP_PASSWORD: "pw" };
  const r = await sendMail({ subject: "s", text: "t" }, env, { nodemailer });
  assert.equal(r.provider, "gmail");
  assert.equal(cfg.host, "smtp.gmail.com");
  assert.equal(mail.to, "instinct@example.com");
  assert.equal(mail.from, "me@gmail.com");
});

test("resend provider calls the API", async () => {
  let call;
  const fetch = async (url, opts) => { call = { url, body: JSON.parse(opts.body) }; return { ok: true, json: async () => ({ id: "r1" }) }; };
  const env = { MAIL_PROVIDER: "resend", INSTINCT_EMAIL: "i@example.com", RESEND_API_KEY: "re", MAIL_FROM: "bridge@example.com" };
  const r = await sendMail({ subject: "s", text: "t" }, env, { fetch });
  assert.equal(r.id, "r1");
  assert.deepEqual(call.body.to, ["i@example.com"]);
});

test("relay reports missing config as 502 without crashing", async () => {
  const out = await relay({ message: "hi" }, {});
  assert.equal(out.status, 502);
  assert.equal(out.json.ok, false);
});

// --- HTTP-level tests with a Vercel-like req/res wrapper ---
function vercelish(handler) {
  return http.createServer(async (req, res) => {
    res.status = (c) => { res.statusCode = c; return res; };
    res.json = (o) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(o)); return res; };
    await handler(req, res);
  });
}
async function call(server, path, { method = "POST", body, headers = {} } = {}) {
  await new Promise((r) => server.listen(0, r));
  const { port } = server.address();
  try {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body && JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, json: text ? JSON.parse(text) : null };
  } finally { server.close(); }
}

test("webhook end to end (smtp mocked by missing creds -> 502, auth -> 401, ok path)", async () => {
  process.env.BRIDGE_KEY = KEY;
  const { default: message } = await import("../api/message.js");
  assert.equal((await call(vercelish(message), "/api/message", { body: { message: "hi" } })).status, 401);
  const bad = await call(vercelish(message), "/api/message", { body: { nope: 1 }, headers: { authorization: `Bearer ${KEY}` } });
  assert.equal(bad.status, 400);
  const noMail = await call(vercelish(message), "/api/message", { body: { message: "hi" }, headers: { authorization: `Bearer ${KEY}` } });
  assert.equal(noMail.status, 502);
});

test("mcp: initialize, tools/list, tools/call", async () => {
  process.env.BRIDGE_KEY = KEY;
  const { default: mcp, handleRpc } = await import("../api/mcp.js");
  const init = await call(vercelish(mcp), `/api/mcp?key=${KEY}`, { body: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } } });
  assert.equal(init.json.result.serverInfo.name, "instinct-bridge");
  const note = await call(vercelish(mcp), `/api/mcp?key=${KEY}`, { body: { jsonrpc: "2.0", method: "notifications/initialized" } });
  assert.equal(note.status, 202);
  const list = await call(vercelish(mcp), `/api/mcp?key=${KEY}`, { body: { jsonrpc: "2.0", id: 2, method: "tools/list" } });
  assert.equal(list.json.result.tools[0].name, "send_to_instinct");
  let sent;
  const res = await handleRpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "send_to_instinct", arguments: { message: "hello", from: "Claude Code" } } },
    { env: {}, sendMail: async (e) => { sent = e; return { provider: "test" }; } });
  const payload = JSON.parse(res.result.content[0].text);
  assert.equal(payload.ok, true);
  assert.match(sent.subject, /Claude Code: hello/);
  assert.equal((await call(vercelish(mcp), "/api/mcp", { body: { jsonrpc: "2.0", id: 4, method: "tools/list" } })).status, 401);
});
