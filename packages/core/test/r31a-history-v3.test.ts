// R3.1a / O22 §1–2: complete synthetic v3 session exports from the ORIGINAL baseline (f9b988c), verified through the
// actual historical import path: validateExport (the three files belong together; hashes, counts, stored
// configurations) → replayContext (stored document and layers checked against the manifest) → replayJournal with
// manifestModes (the manifest's effective configurations, converted by the frozen v1 toModeConfig).
//
// Captured by tools/history/capture-baseline.mjs (baseline lab in Chromium; synthetic sessions only). Verification
// reads stored evidence only: no presets are resolved and no content is segmented here.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  type CanonicalDocument, canonicalHash, manifestModes, type Observation, observationsFromJsonl, replayContext, replayJournal, type SessionManifest, type SpanLayer, validateExport,
} from "../src/index.js";
import { manifestModesV3, toModeConfigV1 } from "../src/semantics/v3/index.js";

const dir = fileURLToPath(new URL("../../../fixtures/history-v3/", import.meta.url));
const sha256 = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex");
const SCENARIOS = ["h1-timed-rsvp", "h2-configuration-changes", "h3-computed-pages", "h4-freeze"];

const files = (name: string) => {
  const p = (f: string) => readFileSync(join(dir, name, f), "utf8");
  return {
    manifest: JSON.parse(p("manifest.json")) as SessionManifest,
    journalText: p("journal.jsonl"),
    observationsText: p("observations.jsonl"),
    doc: JSON.parse(p("document.json")) as CanonicalDocument,
    stored: JSON.parse(p("stored-layers.json")) as Record<string, SpanLayer>,
    computed: JSON.parse(p("computed-layers.json")) as Record<string, SpanLayer>,
  };
};

/** The import path an analyst uses on a historical export (as m5-integrity's `check` and the lab's `core`). */
async function importAndReplay(name: string) {
  const f = files(name);
  const v = await validateExport({ manifest: f.manifest, journalText: f.journalText, observationsText: f.observationsText });
  if (!v.journal) return { f, v, r: null };
  const ctx = replayContext(f.manifest, f.doc, f.stored);
  const r = replayJournal(v.journal, ctx, { configurations: manifestModes(f.manifest), expect: { entries: f.manifest.files.journal.entries, finalDigest: f.manifest.finalDigest }, sessionId: f.manifest.sessionId });
  return { f, v, r };
}

describe("R3.1a historical v3 exports (synthetic, captured from the baseline lab)", () => {
  it("every file is present and byte-identical to its recorded SHA-256", () => {
    const sums = Object.fromEntries(readFileSync(join(dir, "SHA256SUMS"), "utf8").trim().split("\n").map((l) => l.split(/\s+/)).map(([h, f]) => [f!, h!]));
    const onDisk: string[] = [];
    const walk = (d: string) => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else onDisk.push(relative(dir, p).split(sep).join("/")); } };
    walk(dir);
    expect(onDisk.filter((f) => f !== "SHA256SUMS").sort()).toEqual(Object.keys(sums).sort());
    for (const [f, h] of Object.entries(sums)) expect(sha256(readFileSync(join(dir, f))), f).toBe(h);
    const prov = JSON.parse(readFileSync(join(dir, "provenance.json"), "utf8"));
    expect(prov.baseCommit).toMatch(/^f9b988c/);
  });

  for (const name of SCENARIOS) {
    it(`${name}: validates, rebuilds its context from stored evidence and replays with no problem or divergence`, async () => {
      const { f, v, r } = await importAndReplay(name);
      expect(v.problems.join(" | "), `validation problems: ${v.problems.join(" | ")}`).toBe("");
      expect(r!.problems.join(" | "), `problems: ${r!.problems.join(" | ")}`).toBe("");
      expect(r!.divergences).toEqual([]);
      expect(f.manifest.schema).toBe("session-manifest/2");
      expect(v.journal!.schema).toBe("action-journal/3");
      expect(v.observations.length).toBe(f.manifest.files.observations.records);
    });
    it(`${name}: carries the requested and effective configuration evidence`, () => {
      const f = files(name);
      const sources = new Set(readdirSync(join(dir, "requested-sources/modes")).map((n) => JSON.parse(readFileSync(join(dir, "requested-sources/modes", n), "utf8")).metadata.id));
      for (const c of Object.values(f.manifest.configurations)) {
        expect(c.requestedHash, c.modeId).toMatch(/^[0-9a-f]{64}$/);
        expect(sources.has(c.modeId), `baseline source document for ${c.modeId}`).toBe(true);
        expect(c.effective, c.modeId).toBeTruthy();
      }
      expect(f.manifest.layers.map((l) => l.kind).sort()).toEqual(Object.keys(f.stored).sort());
    });
    it(`${name}: every stored configuration's requested document is stored and hashes to its recorded requestedHash`, async () => {
      const f = files(name);
      const req = JSON.parse(readFileSync(join(dir, "requested", `${name}.json`), "utf8")).requested as Record<string, { modeId: string; document: { modes: Array<{ metadata: { id: string } }>; preferences: unknown; interface: unknown } }>;
      const source = (sub: string, id: string) => JSON.parse(readFileSync(join(dir, "requested-sources", sub, `${id}.json`), "utf8"));
      for (const c of Object.values(f.manifest.configurations)) {
        const r = req[c.requestedHash];
        expect(r?.modeId, `${c.modeId}: requested document stored`).toBe(c.modeId);
        expect(await canonicalHash(r!.document), `${c.modeId}: requested document hash`).toBe(c.requestedHash);
        for (const d of r!.document.modes) expect(d, `${c.modeId}: mode document ${d.metadata.id} is the baseline source`).toEqual(source("modes", d.metadata.id));
        const from = (c.effective as unknown as { resolvedFrom: { modes: string[]; interface: string | null } }).resolvedFrom;
        expect(r!.document.modes.map((d) => d.metadata.id)).toEqual(from.modes);
        if (from.interface) expect(r!.document.interface).toEqual(source("interfaces", from.interface));
      }
    });
  }

  it("the import path converts manifest configurations with the frozen v1 semantics (O22 §2)", () => {
    for (const name of SCENARIOS) {
      const m = files(name).manifest;
      expect(manifestModes(m)).toEqual(manifestModesV3(m.configurations));
      for (const [h, c] of Object.entries(m.configurations)) expect(manifestModes(m)[h]).toEqual({ ...toModeConfigV1(c.effective), effectiveHash: h });
    }
    expect(() => manifestModes({ ...files("h1-timed-rsvp").manifest, schema: "session-manifest/9" as never })).toThrow(/unsupported manifest schema "session-manifest\/9"/);
  });

  it("the scenarios cover timed progression, configuration changes, computed-page navigation and freeze", async () => {
    const entries = (name: string) => files(name).journalText.trim().split("\n").slice(1).map((l) => JSON.parse(l));
    const timed = entries("h1-timed-rsvp").filter((e) => e.kind === "action" && e.source.kind === "timeline");
    expect(timed.length).toBeGreaterThanOrEqual(4);
    expect(timed.every((e) => e.source.durationMs === 250)).toBe(true); // 240 wpm, one word per unit: hand value
    const h2 = files("h2-configuration-changes");
    expect(new Set(Object.values(h2.manifest.configurations).map((c) => c.modeId)).size).toBeLessThan(Object.keys(h2.manifest.configurations).length); // a mode with more than one effective configuration (speed change)
    expect(entries("h2-configuration-changes").some((e) => e.kind === "context" && e.reason === "reconfigure")).toBe(true);
    const h3 = files("h3-computed-pages");
    expect(h3.manifest.computedLayers).toContain("page");
    expect(entries("h3-computed-pages").some((e) => e.kind === "action" && e.resolution?.origin === "computed" && e.outcome.status === "applied")).toBe(true);
    expect(entries("h3-computed-pages").some((e) => e.kind === "context" && e.layers?.page)).toBe(true); // relayout: a new page layer
    expect(h3.computed.page?.spans.length).toBeGreaterThan(0);
    // The stored computed page layer is the one in force at export: the last page-layer hash the journal recorded.
    const pageHashes = [JSON.parse(h3.journalText.split("\n")[0]!).initialLayers?.page, ...entries("h3-computed-pages").filter((e) => e.kind === "context" && e.layers && "page" in e.layers).map((e) => e.layers.page)].filter((h) => h !== undefined);
    expect(h3.computed.page?.spansHash).toBe(pageHashes.at(-1));
  });

  // Freeze, as the baseline engine handled it (packages/dom reader.ts at f9b988c): a page-lifecycle "freeze" is
  // observed and treated like hiding (system pause, no unseen progression); "resume" makes it visible again and
  // does not restart playback.
  it("h4-freeze: the freeze is observed, answered by a journalled system pause, and no timed step happens until after resume", () => {
    const f = files("h4-freeze");
    const obs: Observation[] = observationsFromJsonl(f.observationsText);
    const life = obs.filter((o) => o.type === "lifecycle").map((o) => [o.payload.event, o.tMono] as const);
    expect(life.map(([e]) => e)).toEqual(["freeze", "resume"]);
    const [[, tFreeze], [, tResume]] = life as unknown as [[string, number], [string, number]];
    const entries = f.journalText.trim().split("\n").slice(1).map((l) => JSON.parse(l));
    const pause = entries.find((e) => e.kind === "action" && e.action.type === "playback.pause");
    expect(pause?.source.kind).toBe("system");
    expect(pause?.t).toBe(tFreeze);
    expect(entries.filter((e) => e.kind === "action" && e.source.kind === "timeline" && e.t > tFreeze)).toEqual([]);
    expect((f.manifest.finalDigest as unknown as { playback: string }).playback).toBe("paused"); // a v3 digest (session-manifest/2)
    expect(tResume).toBeGreaterThan(tFreeze);
  });
});
