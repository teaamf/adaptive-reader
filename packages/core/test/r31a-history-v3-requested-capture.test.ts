// R3.1a / O22 §1 (review finding: the requested side of preference-changed configurations was not stored).
// DERIVATION, run once with HISTORY_REQUESTED_WRITE=1; skipped otherwise. It writes fixtures/history-v3/requested/
// <scenario>.json: for every stored configuration, the requested document the baseline lab hashed —
// { modes: extends-chain of mode documents, preferences: preference layer or null, interface: interface profile }.
//
// Inputs are stored baseline evidence only: the mode and interface documents from requested-sources/, and the
// preference layer rebuilt by the baseline lab's rule (apps/lab/src/load.ts `preferenceLayer` at f9b988c: large-text
// spec, then font size, line length and, for timed modes, wpm, merged in that order; id from the same parts). A
// document is written ONLY if canonicalHash(document) equals the requestedHash the baseline recorded, so each stored
// document is proven identical to what was hashed. Verification (r31a-history-v3.test.ts) recomputes that hash.
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { canonicalHash, mergePatch, type SessionManifest } from "../src/index.js";

const WRITE = process.env.HISTORY_REQUESTED_WRITE === "1";
const dir = fileURLToPath(new URL("../../../fixtures/history-v3/", import.meta.url));
const SCENARIOS = ["h1-timed-rsvp", "h2-configuration-changes", "h3-computed-pages", "h4-freeze"];
const docs = (sub: string): Record<string, any> =>
  Object.fromEntries(readdirSync(join(dir, "requested-sources", sub)).map((f) => { const d = JSON.parse(readFileSync(join(dir, "requested-sources", sub, f), "utf8")); return [d.metadata.id, d]; }));

/** The baseline lab's preference layer for a recorded layer id (load.ts at f9b988c). */
function preferenceLayer(id: string, large: { spec: unknown }) {
  let spec: unknown = {};
  const parts = id.split(/-(?=large-text|font-|width-|wpm-)/);
  if (parts.includes("large-text")) spec = large.spec;
  for (const p of parts) {
    const n = Number(p.split("-")[1]);
    if (p.startsWith("font-")) spec = mergePatch(spec, { presentation: { typography: { fontSizePx: n } } });
    if (p.startsWith("width-")) spec = mergePatch(spec, { presentation: { layout: { params: { maxLineLengthCh: n } } } });
  }
  for (const p of parts) if (p.startsWith("wpm-")) spec = mergePatch(spec, { timing: { params: { wpm: Number(p.slice(4)) } } });
  return { apiVersion: "reading.local/v0alpha1", kind: "PreferenceLayer", metadata: { id }, spec };
}

describe.skipIf(!WRITE)("R3.1a historical requested documents (HISTORY_REQUESTED_WRITE=1 only)", () => {
  it("derives every requested document and writes it only when it hashes to the recorded requestedHash", async () => {
    const modes = docs("modes");
    const interfaces = docs("interfaces");
    const large = docs("preferences")["large-text"];
    mkdirSync(join(dir, "requested"), { recursive: true });
    for (const name of SCENARIOS) {
      const m: SessionManifest = JSON.parse(readFileSync(join(dir, name, "manifest.json"), "utf8"));
      const out: Record<string, { modeId: string; document: unknown }> = {};
      for (const c of Object.values(m.configurations)) {
        const from = (c.effective as { resolvedFrom: { modes: string[]; preferences: string | null; interface: string | null } }).resolvedFrom;
        const document = {
          modes: from.modes.map((id) => modes[id]),
          preferences: from.preferences ? preferenceLayer(from.preferences, large) : null,
          interface: from.interface ? interfaces[from.interface] : null,
        };
        expect(await canonicalHash(document), `${name} ${c.modeId} (${from.preferences ?? "no preferences"})`).toBe(c.requestedHash);
        out[c.requestedHash] = { modeId: c.modeId, document };
      }
      writeFileSync(join(dir, "requested", `${name}.json`), JSON.stringify({ schema: "history-v3-requested/1", scenario: name, derivation: "r31a-history-v3-requested-capture.test.ts; each document verified: canonicalHash(document) = recorded requestedHash", requested: out }, null, 1) + "\n");
    }
  });
});
