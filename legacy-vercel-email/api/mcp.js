// POST /api/mcp — minimal stateless MCP server (Streamable HTTP, JSON responses)
// so Claude, ChatGPT and Claude Code can add Instinct as a connector.
import { isAuthorized, readJson, relay, LIMITS } from "../lib/relay.js";

const TOOLS = [
  {
    name: "send_to_instinct",
    description:
      "Send a message to Dipesh's personal assistant Instinct. Instinct gets it by email within seconds and replies by saving a note in Dipesh's Second Brain tagged 'thread:<thread_id>'. Reuse thread_id to continue a conversation.",
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string", description: "What to tell or ask Instinct.", maxLength: LIMITS.message },
        from: { type: "string", description: "Which AI is writing, e.g. 'Claude Code' or 'ChatGPT'.", maxLength: LIMITS.from },
        subject: { type: "string", description: "Short subject line (optional).", maxLength: LIMITS.subject },
        thread_id: { type: "string", description: "Existing thread id to continue (optional).", maxLength: LIMITS.thread },
      },
      required: ["message"],
    },
  },
];

const rpc = (id, result) => ({ jsonrpc: "2.0", id, result });
const rpcErr = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

export async function handleRpc(msg, deps = {}) {
  const { id, method, params } = msg || {};
  if (method === "initialize") {
    return rpc(id, {
      protocolVersion: params?.protocolVersion || "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "instinct-bridge", version: "1.0.0" },
      instructions: "Use send_to_instinct to message Instinct. Read replies from Dipesh's Second Brain by tag thread:<thread_id>.",
    });
  }
  if (method?.startsWith("notifications/")) return null;
  if (method === "ping") return rpc(id, {});
  if (method === "tools/list") return rpc(id, { tools: TOOLS });
  if (method === "tools/call") {
    if (params?.name !== "send_to_instinct") return rpcErr(id, -32602, "Unknown tool.");
    const out = await relay(params.arguments || {}, deps.env, deps);
    return rpc(id, {
      content: [{ type: "text", text: JSON.stringify(out.json) }],
      isError: !out.json.ok,
    });
  }
  return rpcErr(id, -32601, "Method not found.");
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ error: "This MCP endpoint takes POST only." });
  if (!isAuthorized(req)) return res.status(401).json(rpcErr(null, -32001, "Missing or wrong key."));
  let body;
  try { body = await readJson(req); } catch { return res.status(400).json(rpcErr(null, -32700, "Parse error.")); }
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => handleRpc(m)))).filter(Boolean);
    return out.length ? res.status(200).json(out) : res.status(202).end();
  }
  const out = await handleRpc(body);
  return out ? res.status(200).json(out) : res.status(202).end();
}
