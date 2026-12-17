// Evaluates JavaScript in the reader app's WebView on a USB-connected Android
// device, through the WebView DevTools socket (debug APKs only).
// Usage: node tools/device/cdp.mjs [--serial S] "<expression>"
// The expression may be async; its JSON result is printed.
import { execFileSync } from "node:child_process";

const args = process.argv.slice(2);
const si = args.indexOf("--serial");
const serial = si >= 0 ? args.splice(si, 2)[1] : process.env.ANDROID_SERIAL;
// "@path" reads the expression from a file (multi-line scripts).
const raw = args.join(" ");
const expr = raw.startsWith("@") ? (await import("node:fs")).readFileSync(raw.slice(1), "utf8").trim().replace(/;$/, "") : raw;
const adb = (...a) => execFileSync("adb", [...(serial ? ["-s", serial] : []), ...a], { encoding: "utf8" }).trim();

const pid = adb("shell", "pidof", "local.reader.app");
if (!pid) throw new Error("local.reader.app is not running");
// tcp:0 lets adb pick a free port (fixed ports can fall in Windows' reserved ranges).
// fetch refuses some ports ("bad port"), so pick again until one works.
let port, pages;
for (let attempt = 0; ; attempt++) {
  port = Number(adb("forward", "tcp:0", `localabstract:webview_devtools_remote_${pid}`));
  try { pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); break; }
  catch (e) { adb("forward", "--remove", `tcp:${port}`); if (attempt >= 5) throw e; }
}
try {
  const page = pages.find((p) => p.type === "page" && p.url.includes("appassets.androidplatform.net"));
  if (!page) throw new Error("no reader page: " + JSON.stringify(pages.map((p) => p.url)));
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
  const result = await new Promise((ok) => {
    ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id === 1) ok(d); };
    ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: `(async()=>JSON.stringify(await (async()=>(${expr}))()))()`, awaitPromise: true, returnByValue: true, userGesture: true } }));
  });
  ws.close();
  if (result.result?.exceptionDetails) { console.error(JSON.stringify(result.result.exceptionDetails)); process.exitCode = 1; }
  else console.log(result.result?.result?.value ?? JSON.stringify(result));
} finally {
  adb("forward", "--remove", `tcp:${port}`);
}
