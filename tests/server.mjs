// Local dev server: serves public/ and runs the game API on an in-memory store.
// Run with: npm run dev   then open http://localhost:8888
import http from "node:http";
import { readFile } from "node:fs/promises";
import { handle } from "../netlify/functions/lib/game.mjs";

const data = new Map();
const store = {
  async get(k) { return data.has(k) ? structuredClone(data.get(k)) : null; },
  async setJSON(k, v, o = {}) { if (o.onlyIfNew && data.has(k)) return { modified: false }; data.set(k, structuredClone(v)); return { modified: true }; },
  async delete(k) { data.delete(k); },
  async list({ prefix = "" } = {}) { return { blobs: [...data.keys()].filter(k => k.startsWith(prefix)).map(key => ({ key })) }; },
};

const port = Number(process.env.PORT) || 8888;
http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname.startsWith("/api/")) {
    let text = ""; for await (const c of req) text += c;
    const { status, body } = await handle(store, url.pathname.slice(5), text ? JSON.parse(text) : {});
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    return;
  }
  try { res.writeHead(200, { "content-type": "text/html" }).end(await readFile(new URL("../public/index.html", import.meta.url))); }
  catch { res.writeHead(404).end("not found"); }
}).listen(port, () => console.log(`http://localhost:${port}`));
