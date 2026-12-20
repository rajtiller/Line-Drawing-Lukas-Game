// Netlify Function: every /api/<action> request goes through game.handle().
import { getStore } from "@netlify/blobs";
import { handle } from "./lib/game.mjs";

export default async (req, context) => {
  const action = context.params?.action ?? new URL(req.url).pathname.split("/").pop();
  let body = {};
  if (req.method === "POST") {
    const text = await req.text();
    if (text.length > 60000) return Response.json({ error: "Request too large." }, { status: 413 });
    try { body = JSON.parse(text || "{}"); } catch { return Response.json({ error: "Bad request." }, { status: 400 }); }
  } else if (req.method !== "GET") {
    return Response.json({ error: "Method not allowed." }, { status: 405 });
  }
  const store = getStore({ name: "line-drawing-games", consistency: "strong" });
  const { status, body: out } = await handle(store, action, body);
  return Response.json(out, { status, headers: { "Cache-Control": "no-store" } });
};

export const config = { path: "/api/:action" };
