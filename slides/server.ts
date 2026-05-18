// Tiny static server for the granite slide deck.
// Run with: bun run server.ts

import { file } from "bun";
import { join, resolve } from "node:path";
import { existsSync, statSync } from "node:fs";

const ROOT = resolve(import.meta.dir);
const PORT = Number(process.env.PORT ?? 4173);
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css":  "text/css; charset=utf-8",
  ".js":   "application/javascript; charset=utf-8",
  ".ts":   "application/javascript; charset=utf-8",
  ".svg":  "image/svg+xml",
  ".png":  "image/png",
  ".jpg":  "image/jpeg",
  ".json": "application/json",
  ".woff2": "font/woff2",
  ".woff":  "font/woff",
};

const server = Bun.serve({
  port: PORT,
  development: false,
  async fetch(req) {
    let url = new URL(req.url);
    let pathname = decodeURIComponent(url.pathname);
    if (pathname === "/" || pathname === "") pathname = "/index.html";

    const candidate = join(ROOT, pathname);
    if (!candidate.startsWith(ROOT)) return new Response("forbidden", { status: 403 });
    if (!existsSync(candidate) || statSync(candidate).isDirectory()) {
      return new Response("not found", { status: 404 });
    }
    const ext = "." + (candidate.split(".").pop() ?? "");
    const f = file(candidate);
    return new Response(f, {
      headers: {
        "content-type": MIME[ext] ?? "application/octet-stream",
        "cache-control": "no-store",
      },
    });
  },
});

console.log(`granite slides -> http://localhost:${server.port}/`);
