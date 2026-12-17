// Builds the shared reader (apps/lab) for the Android wrapper and assembles a
// debug APK, or with --release an unsigned release APK (dev.adaptivereader.app).
// Usage: node apps/android/build.mjs [--skip-web] [--offline] [--release]
// The APK names its source (O34): versionName ends with +<commit>, and with
// "-modified" when files that go into it differ from that commit. A modified
// build is for testing on this machine, not for distribution.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const lab = join(here, "..", "lab");
const out = join(here, "app", "src", "main", "assets", "web");
const win = process.platform === "win32";
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: "inherit", shell: win });
const git = (args) => execFileSync("git", args, { cwd: here, encoding: "utf8" }).trim();
// Everything that is built into the APK: the reader, its engine, its data and the wrapper.
const INPUTS = ["apps/lab", "packages", "configurations", "corpus", "fixtures", "apps/android", "package.json", "package-lock.json"];
const commit = git(["rev-parse", "--short=7", "HEAD"]);
const changed = git(["status", "--porcelain", "--", ...INPUTS.map((p) => `:/${p}`)]);
const source = changed ? `${commit}-modified` : commit;
console.log(`APK source: ${source}${changed ? ` (uncommitted changes:\n${changed})` : ""}`);

if (!process.argv.includes("--skip-web")) {
  rmSync(out, { recursive: true, force: true });
  run("npx", ["vite", "build", "--base", "./", "--outDir", out, "--emptyOutDir"], lab);
}

// Use a Gradle distribution already in the local cache (no wrapper download).
const gradle = process.env.GRADLE ?? (() => {
  const dists = join(homedir(), ".gradle", "wrapper", "dists");
  const names = existsSync(dists) ? readdirSync(dists).filter((n) => /^gradle-9\.\d+(\.\d+)?-bin$/.test(n)).sort().reverse() : [];
  for (const n of names) for (const h of readdirSync(join(dists, n))) {
    const bin = join(dists, n, h, n.replace(/-bin$/, ""), "bin", win ? "gradle.bat" : "gradle");
    if (existsSync(bin)) return bin;
  }
  throw new Error("No cached Gradle 9 distribution; set GRADLE to a gradle executable.");
})();
const release = process.argv.includes("--release");
if (release && changed) throw new Error("A release APK must be built from committed sources only.");
run(gradle, ["--no-daemon", ...(process.argv.includes("--offline") ? ["--offline"] : []), `-PreaderSource=${source}`, release ? "assembleRelease" : "assembleDebug"], here);
console.log(`APK built from ${source}`);
console.log("APK:", release
  ? join(here, "app", "build", "outputs", "apk", "release", "app-release-unsigned.apk")
  : join(here, "app", "build", "outputs", "apk", "debug", "app-debug.apk"));
