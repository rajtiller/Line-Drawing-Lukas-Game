// Local dev server: serves public/ and runs the game API on an in-memory store.
// Run with: npm run dev   then open http://localhost:8888
import http from "node:http";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { handle } from "../netlify/functions/lib/game.mjs";

let seq = 0;
export function createMemoryStore() {
  const map = new Map();
  const nextEtag = () => `etag-${++seq}`;
  return {
    data: map,
    async get(k) { return map.has(k) ? structuredClone(map.get(k).value) : null; },
    async getWithMetadata(k) {
      if (!map.has(k)) return null;
      const entry = map.get(k);
      return { data: structuredClone(entry.value), etag: entry.etag, metadata: {} };
    },
    async setJSON(k, v, o = {}) {
      if (o.onlyIfNew && map.has(k)) return { modified: false };
      if (o.onlyIfMatch != null && map.get(k)?.etag !== o.onlyIfMatch) return { modified: false };
      const etag = nextEtag();
      map.set(k, { value: structuredClone(v), etag });
      return { modified: true, etag };
    },
    async delete(k) { map.delete(k); },
    async list({ prefix = "" } = {}) { return { blobs: [...map.keys()].filter(k => k.startsWith(prefix)).map(key => ({ key })) }; },
  };
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".txt": "text/plain; charset=utf-8",
  ".LICENSE": "text/plain; charset=utf-8",
};
const PUBLIC_DIR = path.resolve(fileURLToPath(new URL("../public", import.meta.url)));

const store = createMemoryStore();
const port = Number(process.env.PORT) || 8888;
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    if (url.pathname.startsWith("/api/")) {
      let text = ""; for await (const c of req) text += c;
      const { status, body } = await handle(store, url.pathname.slice(5), text ? JSON.parse(text) : {});
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      return;
    }
    let rel;
    try { rel = decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname); }
    catch { res.writeHead(400).end("bad request"); return; }
    const file = path.resolve(PUBLIC_DIR, "." + rel);
    if (!file.startsWith(PUBLIC_DIR + path.sep) && file !== PUBLIC_DIR) {
      res.writeHead(403).end("forbidden");
      return;
    }
    try {
      const buf = await readFile(file);
      const ext = path.extname(file);
      res.writeHead(200, { "content-type": MIME[ext] || "application/octet-stream" }).end(buf);
    } catch { res.writeHead(404).end("not found"); }
  }).listen(port, () => console.log(`http://localhost:${port}`));
}
