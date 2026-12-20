// POST /api/message  — plain webhook any AI or script can call.
import { isAuthorized, readJson, relay } from "../lib/relay.js";

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "GET") return res.status(200).json({ ok: true, service: "instinct-bridge", usage: "POST JSON {from, subject?, thread_id?, message} with Authorization: Bearer <key>" });
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Use POST." });
  if (!isAuthorized(req)) return res.status(401).json({ ok: false, error: "Missing or wrong key." });
  let body;
  try { body = await readJson(req); } catch { return res.status(400).json({ ok: false, error: "Body is not valid JSON." }); }
  const out = await relay(body);
  return res.status(out.status).json(out.json);
}
