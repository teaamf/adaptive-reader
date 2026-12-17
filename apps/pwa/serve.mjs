// Serves apps/pwa/dist at http://127.0.0.1:5179/app/ so the reader can be
// installed (or updated) as an offline app from Edge or Chrome. Needed only for
// installing and updating; the installed app then runs without it.
// Stop the lab dev server first: both use port 5179 (the same origin keeps the
// reading data of earlier browser sessions).
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("./dist", import.meta.url));
const port = Number(process.env.PORT ?? 5179);
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".webmanifest": "application/manifest+json", ".svg": "image/svg+xml", ".txt": "text/plain; charset=utf-8", ".xml": "application/xml", ".xhtml": "application/xhtml+xml" };
if (!existsSync(join(root, "index.html"))) throw new Error("Build first: npm run app:pwa");

createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (path === "/" ) { res.writeHead(302, { location: "/app/" }); return res.end(); }
  if (!path.startsWith("/app/")) { res.writeHead(404); return res.end(); }
  const rel = normalize(path.slice(5) || "index.html");
  const file = join(root, rel);
  if (rel.startsWith("..") || !file.startsWith(root) || !existsSync(file) || !statSync(file).isFile()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream", "cache-control": "no-cache" });
  createReadStream(file).pipe(res);
}).listen(port, "127.0.0.1", () => console.log(`Offline app at http://127.0.0.1:${port}/app/ — open it in Edge or Chrome and choose Install. Ctrl+C to stop.`));
