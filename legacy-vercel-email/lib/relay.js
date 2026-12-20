// Shared logic for Instinct Bridge: auth, validation, email building, sending.
import crypto from "node:crypto";

export const LIMITS = { message: 8000, from: 64, subject: 120, thread: 64 };

// Constant-time key check. Accepts "Authorization: Bearer <key>",
// "x-bridge-key: <key>" or "?key=<key>" (for connectors that can't set headers).
export function isAuthorized(req, expected = process.env.BRIDGE_KEY) {
  if (!expected || expected.length < 24) return false; // refuse to run with a weak or missing key
  const auth = String(req.headers?.authorization || "");
  let given = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  if (!given) given = String(req.headers?.["x-bridge-key"] || "");
  if (!given) {
    try { given = new URL(req.url, "http://x").searchParams.get("key") || ""; } catch { given = ""; }
  }
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const clean = (v, max) => String(v ?? "").replace(/[\r\n\t]+/g, " ").trim().slice(0, max);

export function validate(body) {
  if (!body || typeof body !== "object") return { error: "Body must be a JSON object." };
  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!message) return { error: "Field 'message' is required." };
  if (message.length > LIMITS.message) return { error: `Field 'message' is longer than ${LIMITS.message} characters.` };
  const from = clean(body.from, LIMITS.from) || "an AI assistant";
  const subject = clean(body.subject, LIMITS.subject);
  let thread_id = clean(body.thread_id, LIMITS.thread).replace(/[^A-Za-z0-9._-]/g, "");
  if (!thread_id) thread_id = "ib-" + crypto.randomBytes(4).toString("hex");
  return { value: { message, from, subject, thread_id } };
}

export function buildEmail({ message, from, subject, thread_id }, now = new Date()) {
  const topic = subject || message.replace(/\s+/g, " ").slice(0, 60) + (message.length > 60 ? "…" : "");
  const replyTags = `"from-instinct" and "thread:${thread_id}"`;
  return {
    subject: `[Instinct Bridge] ${from}: ${topic} (#${thread_id})`,
    text: [
      `This message was relayed to you through Instinct Bridge, Dipesh's webhook for other AIs.`,
      `It was written by another AI (${from}), not typed by Dipesh himself.`,
      ``,
      `From: ${from}`,
      `Thread: ${thread_id}`,
      `Sent: ${now.toISOString()}`,
      ``,
      `----- message -----`,
      message,
      `----- end -----`,
      ``,
      `To reply, save a note in Dipesh's Second Brain with the tags ${replyTags},`,
      `starting with "Reply to ${from} (thread ${thread_id}):".`,
    ].join("\n"),
  };
}

// Mail providers. MAIL_PROVIDER = "gmail" (default) or "resend".
export async function sendMail({ subject, text }, env = process.env, deps = {}) {
  const to = env.INSTINCT_EMAIL;
  if (!to) throw new Error("INSTINCT_EMAIL is not set.");
  const provider = (env.MAIL_PROVIDER || "gmail").toLowerCase();

  if (provider === "gmail") {
    if (!env.GMAIL_USER || !env.GMAIL_APP_PASSWORD) throw new Error("GMAIL_USER and GMAIL_APP_PASSWORD must be set.");
    const nodemailer = deps.nodemailer || (await import("nodemailer")).default;
    const transport = nodemailer.createTransport({
      host: "smtp.gmail.com", port: 465, secure: true,
      auth: { user: env.GMAIL_USER, pass: env.GMAIL_APP_PASSWORD },
    });
    const info = await transport.sendMail({ from: env.GMAIL_USER, to, subject, text });
    return { provider, id: info.messageId };
  }

  if (provider === "resend") {
    if (!env.RESEND_API_KEY || !env.MAIL_FROM) throw new Error("RESEND_API_KEY and MAIL_FROM must be set.");
    const doFetch = deps.fetch || fetch;
    const r = await doFetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: env.MAIL_FROM, to: [to], subject, text }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Resend refused the mail (${r.status}).`);
    return { provider, id: data.id };
  }

  throw new Error(`Unknown MAIL_PROVIDER "${provider}".`);
}

// One call that the HTTP endpoint and the MCP tool both use.
export async function relay(body, env = process.env, deps = {}) {
  const v = validate(body);
  if (v.error) return { status: 400, json: { ok: false, error: v.error } };
  const email = buildEmail(v.value, deps.now);
  try {
    const sent = await (deps.sendMail || sendMail)(email, env, deps);
    return {
      status: 200,
      json: {
        ok: true,
        thread_id: v.value.thread_id,
        provider: sent.provider,
        replies: `Instinct replies in Dipesh's Second Brain: recall with tag "thread:${v.value.thread_id}" (or "from-instinct").`,
      },
    };
  } catch (e) {
    console.error("send failed:", e?.message); // never log the body or keys
    return { status: 502, json: { ok: false, error: "Could not send the message to Instinct.", detail: e?.message } };
  }
}

export async function readJson(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") return JSON.parse(req.body);
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > 64 * 1024) throw new Error("too large"); chunks.push(c); }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}
