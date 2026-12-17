// Loads the offline build once into a dedicated browser profile so the
// service worker and its cache are in place, then checks that the reader
// starts from that profile with the server stopped and the network off.
// Usage: node apps/pwa/prime.mjs <browser.exe> <profile-dir>   (PORT selects the port; default 5179)
// Used by install-windows.ps1. Chromium-based browsers only (Brave, Edge, Chrome).
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const [browser, profile] = process.argv.slice(2);
if (!browser || !profile) { console.error("usage: prime.mjs <browser.exe> <profile-dir>"); process.exit(2); }
const require = createRequire(fileURLToPath(new URL("../lab/package.json", import.meta.url)));
const { chromium } = require("@playwright/test");
const port = Number(process.env.PORT ?? 5179);
const url = `http://127.0.0.1:${port}/app/index.html`;
// The cache name of the build being installed: an update is in place only when this cache is the one in use.
const swSource = readFileSync(new URL("./dist/sw.js", import.meta.url), "utf8");
const cacheMatch = /const CACHE = "(reader-[^"]+)"/.exec(swSource);
const filesMatch = /const FILES = (\[[^\]]*\])/.exec(swSource);
if (!cacheMatch || !filesMatch) { console.error("prime: dist/sw.js does not have the expected CACHE and FILES lines (was it built by apps/pwa/vite.config.ts?)"); process.exit(2); }
const cacheName = cacheMatch[1];
const fileCount = JSON.parse(filesMatch[1]).length;
/** The reader's caches in this profile (other caches of the origin are not ours) and how many files each holds, read without creating any. */
const cachesIn = (page) => page.evaluate(async () => Object.fromEntries(await Promise.all((await caches.keys()).filter((k) => k.startsWith("reader-")).map(async (k) => [k, (await (await caches.open(k)).keys()).length]))));
/** Polls in Node (an async page predicate would be a promise, always true for waitForFunction). */
async function until(what, check, ms) {
  const end = Date.now() + ms;
  for (;;) { const v = await check(); if (v.ok) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(v)}`); await new Promise((r) => setTimeout(r, 500)); }
}

const server = spawn(process.execPath, [fileURLToPath(new URL("./serve.mjs", import.meta.url))], { stdio: ["ignore", "pipe", "inherit"] });
await new Promise((ok, no) => { server.stdout.once("data", ok); server.once("exit", (c) => no(new Error(`server exited ${c} (is port ${port} in use? stop the lab dev server)`))); });
let ctx;
try {
  ctx = await chromium.launchPersistentContext(profile, { executablePath: browser, headless: true });
  const page = ctx.pages()[0] ?? await ctx.newPage();
  await page.goto(url);
  // An earlier install answers at once from its own cache: ask for the new worker and wait until it has cached this build
  // (it activates when no page of the old one is open, at the latest on the next start). Updating needs no data cleared.
  await page.evaluate(async () => { const reg = await navigator.serviceWorker.ready; await reg.update().catch(() => {}); });
  await until("the new build to be cached", async () => {
    const c = await cachesIn(page);
    const installing = await page.evaluate(async () => !!(await navigator.serviceWorker.getRegistration())?.installing);
    return { ok: c[cacheName] === fileCount && !installing, caches: c, installing };
  }, 120_000);
  await ctx.close();
  // Started again with no page of the old build open: the new worker takes over and removes the old cache.
  ctx = await chromium.launchPersistentContext(profile, { executablePath: browser, headless: true });
  const again = ctx.pages()[0] ?? await ctx.newPage();
  await again.goto(url);
  await until("the new build to be in use", async () => {
    const c = await cachesIn(again);
    const ready = await again.evaluate(() => !!navigator.serviceWorker.controller && !!window.__lab?.reader);
    if (ready && Object.keys(c).length > 1) await again.reload();
    return { ok: ready && Object.keys(c).join() === cacheName, caches: c };
  }, 60_000);
  const cached = (await cachesIn(again))[cacheName];
  console.log(`build ${cacheName}`);
  console.log(`installed: ${cached} files cached in ${profile}`);
  await ctx.close();
} finally {
  server.kill();
}
// Check: server stopped, network off.
ctx = await chromium.launchPersistentContext(profile, { executablePath: browser, headless: true, offline: true });
const page = ctx.pages()[0] ?? await ctx.newPage();
await page.goto(url);
await page.waitForFunction(() => !!window.__lab?.reader, null, { timeout: 60_000 });
const inUse = await cachesIn(page);
const text = (await page.evaluate(() => document.querySelector("[data-testid=reader]")?.textContent?.slice(0, 40))) ?? "(no text)";
if (Object.keys(inUse).join() !== cacheName || inUse[cacheName] !== fileCount) {
  console.error(`offline check FAILED: the profile holds ${JSON.stringify(inUse)}, not ${cacheName} with ${fileCount} files (it started, showing: ${text})`);
  process.exitCode = 1;
} else console.log("offline check: reader started with no server and no network:", text);
await ctx.close();
