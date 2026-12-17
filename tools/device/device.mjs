// Physical-device workflow for the Android reader app (debug APK, USB or
// wireless ADB). Read-only towards the device except install/start/stop of
// local.reader.app and screenshots. Never roots, resets or deletes user data.
//
//   npm run device -- info                 device, Android, CPU, RAM, display, WebView
//   npm run device -- install              install apps/android's debug APK (keeps app data)
//   npm run device -- start | stop | restart
//   npm run device -- shot <name>          screenshot to scratch/device/<name>.png (git-ignored)
//   npm run device -- logs                 the app's log (console messages, refused requests)
//   npm run device -- features             browser features the reader relies on, measured in the app's WebView
//   npm run device -- eval "<js>" | @file   evaluate in the app's page (see cdp.mjs)
// Pick a device with ANDROID_SERIAL or --serial S when several are attached.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PKG = "local.reader.app";
const args = process.argv.slice(2);
const si = args.indexOf("--serial");
const serial = si >= 0 ? args.splice(si, 2)[1] : process.env.ANDROID_SERIAL;
const sel = serial ? ["-s", serial] : [];
const adb = (...a) => execFileSync("adb", [...sel, ...a], { encoding: "utf8", maxBuffer: 64 << 20 }).trim();
const adbRaw = (...a) => execFileSync("adb", [...sel, ...a], { maxBuffer: 64 << 20 });
const prop = (p) => adb("shell", "getprop", p);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const commands = {
  info() {
    const mem = adb("shell", "cat", "/proc/meminfo").match(/MemTotal:\s+(\d+)/)?.[1];
    const wv = adb("shell", "dumpsys", "webviewupdate").match(/Current WebView package \(name, version\): \((.*)\)/)?.[1];
    const app = adb("shell", "dumpsys", "package", PKG).match(/versionName=(\S+)/)?.[1] ?? "not installed";
    console.log(JSON.stringify({
      serial: adb("get-serialno"), brand: prop("ro.product.brand"), manufacturer: prop("ro.product.manufacturer"), model: prop("ro.product.model"),
      android: prop("ro.build.version.release"), sdk: Number(prop("ro.build.version.sdk")), build: prop("ro.build.display.id"),
      abi: prop("ro.product.cpu.abilist"), ramMB: mem ? Math.round(Number(mem) / 1024) : null,
      display: adb("shell", "wm", "size").replace(/.*: /, ""), density: adb("shell", "wm", "density").replace(/.*: /, ""),
      webview: wv, app,
    }, null, 2));
  },
  install() {
    const apk = join(repo, "apps", "android", "app", "build", "outputs", "apk", "debug", "app-debug.apk");
    console.log(adb("install", "-r", apk)); // -r keeps the app's data (same signing key required)
  },
  start() { console.log(adb("shell", "am", "start", "-W", "-n", `${PKG}/.MainActivity`)); },
  stop() { adb("shell", "am", "force-stop", PKG); console.log("stopped"); },
  async restart() { commands.stop(); await sleep(500); commands.start(); },
  shot(name = new Date().toISOString().replace(/[:.]/g, "-")) {
    const dir = join(repo, "scratch", "device");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${name}.png`);
    writeFileSync(file, adbRaw("exec-out", "screencap", "-p"));
    console.log(file);
  },
  logs() { console.log(adb("logcat", "-d", "-s", "ReaderApp:*")); },
  features() { runCdp(FEATURES); },
  eval(...expr) { runCdp(expr.join(" ")); },
};

const FEATURES = `({ua:navigator.userAgent, platform: window.ReaderPlatform ? JSON.parse(ReaderPlatform.info()) : null,
  structuredClone:typeof structuredClone==="function", customHighlight:typeof Highlight==="function" && !!(window.CSS&&CSS.highlights),
  dvh:CSS.supports("height","100dvh"), colorMix:CSS.supports("color","color-mix(in srgb, red 50%, blue)"), inert:"inert" in HTMLElement.prototype,
  intlSegmenter:typeof Intl.Segmenter==="function", cryptoSubtle:!!(window.crypto&&crypto.subtle), secureContext:isSecureContext,
  indexedDB:typeof indexedDB==="object", screen:[screen.width,screen.height,devicePixelRatio], viewport:[innerWidth,innerHeight],
  mediaUpdateSlow:matchMedia("(update: slow)").matches, mediaMonochrome:matchMedia("(monochrome)").matches,
  pointerCoarse:matchMedia("(pointer: coarse)").matches, anyPointerCoarse:matchMedia("(any-pointer: coarse)").matches, hover:matchMedia("(hover: hover)").matches})`;

function runCdp(expr) {
  execFileSync(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), "cdp.mjs"), ...(serial ? ["--serial", serial] : []), expr], { stdio: "inherit" });
}

const [cmd = "info", ...rest] = args;
if (!commands[cmd]) { console.error(`unknown command ${cmd}; one of ${Object.keys(commands).join(", ")}`); process.exit(2); }
await commands[cmd](...rest);
