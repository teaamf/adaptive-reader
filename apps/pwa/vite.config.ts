// Offline installable build of the shared reader (apps/lab) for Windows (or any
// Chromium browser). Platform-specific parts live only here: a web app
// manifest, an icon and a service worker that precaches every file of the
// build. The lab's source and its dev server are unchanged.
//
// Build:  npx vite build --config ../pwa/vite.config.ts       (from apps/lab)
// Serve:  node ../pwa/serve.mjs  then open http://127.0.0.1:5179/app/ and Install.
//
// The app is served under /app/ on the dev server's origin (127.0.0.1:5179) so
// it shares that origin's localStorage and IndexedDB: saved positions,
// preferences and configurations from earlier browser reading are already there.
// The service worker's scope is /app/, so it never intercepts the dev server.
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { notices } from "../lab/notices";

const lab = fileURLToPath(new URL("../lab", import.meta.url));
const repo = fileURLToPath(new URL("../..", import.meta.url));
const base = "/app/";

const icon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="96" fill="#f7f1e3"/><rect x="128" y="120" width="256" height="24" rx="12" fill="#2b2b2b"/><rect x="128" y="196" width="256" height="24" rx="12" fill="#2b2b2b"/><rect x="128" y="272" width="200" height="24" rx="12" fill="#2b2b2b"/><rect x="96" y="340" width="320" height="60" rx="16" fill="#2b2b2b"/></svg>\n`;

// READER_EDITION=release builds the public edition: its own name here, and (in install-windows.ps1 -Release) its own
// port, browser profile and shortcuts, so it never shares storage with a development install on the same computer.
const release = process.env.READER_EDITION === "release";
const appName = release ? "Adaptive Reader" : "Reader";

const manifest = {
  name: appName,
  short_name: appName,
  description: release ? "Adaptive Reader: an offline reader that adapts how text is presented." : "Adaptive reading system: personal evaluation build (R3.6).",
  start_url: `${base}index.html`,
  scope: base,
  display: "standalone",
  background_color: "#f7f1e3",
  theme_color: "#f7f1e3",
  icons: [{ src: "icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" }],
};

function offlineApp(): Plugin {
  return {
    name: "reader-offline-app",
    apply: "build",
    transformIndexHtml(html) {
      return html
        .replace("<title>Reading Lab</title>", `<title>${appName}</title>\n    <link rel="manifest" href="manifest.webmanifest" />\n    <link rel="icon" href="icon.svg" type="image/svg+xml" />`)
        .replace("</body>", `  <script src="register-sw.js"></script>\n  </body>`);
    },
    generateBundle(_options, bundle) {
      const files = ["./", "index.html", "manifest.webmanifest", "icon.svg", "register-sw.js", ...Object.keys(bundle).filter((f) => f !== "index.html")].sort();
      const version = JSON.stringify(Object.keys(bundle).sort()).length.toString(36) + "-" + Date.now().toString(36);
      this.emitFile({ type: "asset", fileName: "manifest.webmanifest", source: JSON.stringify(manifest, null, 2) + "\n" });
      this.emitFile({ type: "asset", fileName: "icon.svg", source: icon });
      this.emitFile({ type: "asset", fileName: "register-sw.js", source: REGISTER });
      this.emitFile({ type: "asset", fileName: "sw.js", source: sw(version, files) });
    },
  };
}

// External file (the page's CSP forbids inline scripts in a production build only
// by convention; keeping it external also keeps the lab's index.html unchanged).
const REGISTER = `if ("serviceWorker" in navigator && !window.ReaderPlatform) {
  navigator.serviceWorker.register("sw.js", { scope: "./" }).catch((e) => console.error("offline app: service worker refused", e));
}
`;

// Cache-first for every file of this build; a new build installs a new cache in
// the background and takes over when all reader windows are closed (no
// skipWaiting, so a running reader never mixes files from two builds).
const sw = (version: string, files: string[]) => `const CACHE = "reader-${version}";
const FILES = ${JSON.stringify(files)};
self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith("reader-") && k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin || !url.pathname.startsWith(${JSON.stringify(base)})) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(e.request, { ignoreSearch: e.request.mode === "navigate" });
    if (hit) return hit;
    if (e.request.mode === "navigate") { const index = await cache.match("index.html"); if (index) return index; }
    return fetch(e.request);
  })());
});
`;

export default defineConfig({
  root: lab,
  base,
  plugins: [react(), notices(), offlineApp()],
  build: { outDir: fileURLToPath(new URL("./dist", import.meta.url)), emptyOutDir: true, chunkSizeWarningLimit: 1024 },
  server: { fs: { allow: [repo] } },
});
