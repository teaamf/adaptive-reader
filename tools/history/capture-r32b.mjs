// O29 §2: capture complete synthetic action-journal/4 exports with advancement-plan/2 from the accepted R3.2b checkpoint
// (c1654ac, engine 0.7.0). The same method as capture-baseline.mjs, which stays as it was: its hash is in the v3 provenance.
//
//   node tools/history/capture-r32b.mjs
//
// 1. Extracts the baseline commit (git archive) into a temp sandbox: the working tree is never served.
// 2. Links node_modules (workspace packages → the sandbox's own baseline packages).
// 3. Serves the baseline lab on a dedicated 127.0.0.1 port and drives tools/history/capture-r32b.spec.ts in Chromium.
// 4. Copies the baseline configuration source documents (the requested side) and writes provenance + SHA256SUMS.
// Refuses to overwrite an existing fixtures/history-v4-plan2/: historical evidence is captured once (byte-exact afterwards).
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { linkNodeModules, repoRoot as repo, run as runAsync, sha, startLabServer, treeIdentity, writeJson } from "../o13/sandbox.mjs";

const BASE = "c1654ac";
const PORT = 5196;
const out = join(repo, "fixtures/history-v4-plan2");
if (existsSync(out)) { console.error(`${relative(repo, out)} exists: historical evidence is not recaptured over itself`); process.exit(2); }

const git = (...a) => { const p = spawnSync("git", a, { cwd: repo, encoding: "utf8" }); if (p.status !== 0) throw new Error(`git ${a.join(" ")}: ${p.stderr}`); return p.stdout.trim(); };
const commit = git("rev-parse", `${BASE}^{commit}`);
const tree = git("rev-parse", `${BASE}^{tree}`);

const box = mkdtempSync(join(tmpdir(), "hist-"));
let server = null;
let status = 1;
try {
  const tar = join(box, "..", `${box.split(sep).at(-1)}.tar`);
  git("archive", "--format=tar", "-o", tar, commit);
  // Relative names: GNU tar would read "C:" in an absolute Windows path as a remote host.
  const x = spawnSync("tar", ["-xf", relative(join(box, ".."), tar), "-C", relative(join(box, ".."), box)], { cwd: join(box, ".."), encoding: "utf8" });
  if (x.status !== 0) throw new Error(`tar: ${x.stderr}`);
  rmSync(tar);
  linkNodeModules(box);
  const identity = treeIdentity(box);
  // The capture spec is the only file added to the baseline tree; it calls nothing but the baseline lab.
  mkdirSync(join(box, "tools/history"), { recursive: true });
  cpSync(join(repo, "tools/history/capture-r32b.spec.ts"), join(box, "tools/history/capture-r32b.spec.ts"));
  writeFileSync(join(box, "tools/history/playwright.capture.config.mjs"), `import { defineConfig, devices } from "@playwright/test";
export default defineConfig({ testDir: ".", testMatch: "capture-r32b.spec.ts", workers: 1, retries: 0, timeout: 180_000, reporter: [["list"]],
  use: { baseURL: "http://127.0.0.1:${PORT}", viewport: { width: 1000, height: 700 } },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1000, height: 700 } } }] });
`);
  server = await startLabServer(box, PORT);
  mkdirSync(out, { recursive: true });
  const run = await runAsync("npx", ["playwright", "test", "-c", "playwright.capture.config.mjs"], { cwd: join(box, "tools/history"), env: { ...process.env, HISTORY_OUT: out } });
  process.stdout.write(run.stdout ?? "");
  process.stderr.write(run.stderr ?? "");
  if (run.status !== 0) throw new Error(`capture run failed (exit ${run.status})`);
  // Requested side: the baseline's configuration source documents (mode presets, interface profiles, devices,
  // schemas), byte for byte, from the baseline tree.
  cpSync(join(box, "configurations"), join(out, "requested-sources"), { recursive: true });
  writeJson(join(out, "provenance.json"), {
    schema: "history-v4-plan2-provenance/1",
    baseCommit: commit, baseTree: tree, capturedAt: new Date().toISOString(),
    method: "git archive of the base commit into a temp sandbox; its lab served by a dedicated Vite server on 127.0.0.1; scenarios driven in Chromium by tools/history/capture-r32b.spec.ts (the only added file); exports from window.__lab.exports()",
    sandboxIdentity: { files: identity.files, treeSha256: identity.treeSha256, installedLockSha256: identity.installedLockSha256, versions: identity.versions },
    captureSpecSha256: sha(readFileSync(join(repo, "tools/history/capture-r32b.spec.ts"))),
    captureToolSha256: sha(readFileSync(new URL(import.meta.url))),
    serverLog: server.log,
    personalData: "none: synthetic sessions on the repository's own fixture document",
  });
  const sums = [];
  const walk = (d) => { for (const n of readdirSync(d).sort()) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else sums.push(`${sha(readFileSync(p))}  ${relative(out, p).split(sep).join("/")}`); } };
  walk(out);
  writeFileSync(join(out, "SHA256SUMS"), sums.sort((a, b) => (a.slice(66) < b.slice(66) ? -1 : 1)).join("\n") + "\n");
  console.log(`captured ${sums.length} files into ${relative(repo, out)}`);
  status = 0;
} catch (e) {
  console.error(String(e?.stack ?? e));
} finally {
  if (server) await server.close();
  if (status !== 0 && existsSync(out) && !readdirSync(out).length) rmSync(out, { recursive: true });
  if (process.env.HISTORY_KEEP) console.log(`sandbox kept: ${box}`); else rmSync(box, { recursive: true, force: true });
}
process.exit(status);
