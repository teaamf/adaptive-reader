// R3.1a VERIFICATION of the golden v3 evidence (O20 §3, §10; r3-spec 06 §1B–D; isolated by O22 §2).
//
// Historical verification depends only on stored historical evidence: the 14 golden journals and their
// configurations (fixtures/golden-v3/, captured at f9b988c by r31a-golden-v3-capture.test.ts), and the canonical
// document and stored layers captured from the baseline lab (fixtures/history-v3/h1-timed-rsvp/), whose layer
// hashes must equal those each golden journal recorded. It never resolves contemporary presets and never
// re-segments content, so a change to live presets, configuration conversion or segmentation cannot reinterpret it.
// Shared foundation kept shared: makeLayer (layer hashing) rebuilds the computed page layer from its stored spans,
// and its compatibility is checked against the page-layer hash the journals recorded.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { type CanonicalDocument, type JournalV3 as Journal, makeLayer, type ModeConfig, type ReadingContext, replayJournal, runtimeInfo, type SpanLayer, type StateDigestV3 as StateDigest } from "../src/index.js";

const goldenDir = fileURLToPath(new URL("../../../fixtures/golden-v3/", import.meta.url));
const contextDir = fileURLToPath(new URL("../../../fixtures/history-v3/h1-timed-rsvp/", import.meta.url));
const sha256 = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex");

interface Golden {
  schema: "golden-v3/1";
  scenario: string;
  configurations: Record<string, ModeConfig>;
  computedLayers: Record<string, { start: number; end: number }[]>;
  journal: Journal;
  expect: { entries: number; finalDigest: StateDigest };
}

const SCENARIOS = [
  "s1-rsvp-word-play", "s2-paced-phrase-play", "s2b-paced-sentence-play", "s3-focus-sentence-step-word", "s4-focus-word-step-sentence",
  "timed-pages", "t1-obstruction-hold", "t2-obstruction-while-paused", "t3-step-during-hold", "t4-resume-during-hold",
  "hidden-while-playing", "end-of-document", "mode-switch-during-play", "manual-excursion-focus",
];
const read = (name: string): Golden => JSON.parse(readFileSync(goldenDir + `${name}.json`, "utf8"));
const storedDoc = (): CanonicalDocument => JSON.parse(readFileSync(contextDir + "document.json", "utf8"));
const storedLayers = (): Record<string, SpanLayer> => JSON.parse(readFileSync(contextDir + "stored-layers.json", "utf8"));

/** Replay context from stored historical evidence only: stored document and layers, the page map rebuilt from stored spans. */
async function historicalContext(g: Golden): Promise<ReadingContext> {
  const doc = storedDoc();
  const all = storedLayers();
  const layers: Record<string, SpanLayer> = {};
  for (const k of Object.keys(g.journal.initialLayers)) if (all[k]) layers[k] = all[k]!;
  if (g.computedLayers.page) {
    layers.page = await makeLayer(doc, {
      layerKind: "page", origin: "computed", partition: false, nestedIn: null,
      fingerprint: { name: "layout.paginated", version: "1", locale: null, granularity: "page", params: { per: 2 }, runtime: runtimeInfo() },
      spans: g.computedLayers.page,
    });
  }
  return { doc, layers: layers as ReadingContext["layers"], modes: {} };
}

describe("R3.1a golden v3 evidence (synthetic; verification from stored historical evidence only)", () => {
  const sums = () => Object.fromEntries(readFileSync(goldenDir + "SHA256SUMS", "utf8").trim().split("\n").map((l) => l.split(/\s+/)).map(([h, f]) => [f!, h!]));

  it("every golden file is present and byte-identical to its recorded SHA-256", () => {
    const s = sums();
    expect(Object.keys(s).sort()).toEqual(SCENARIOS.map((x) => `${x}.json`).sort());
    for (const [f, h] of Object.entries(s)) expect(sha256(readFileSync(goldenDir + f)), f).toBe(h);
  });

  it("the stored historical layers are the ones every golden journal recorded (no re-segmentation is needed or used)", async () => {
    const all = storedLayers();
    for (const name of SCENARIOS) {
      const g = read(name);
      for (const [k, h] of Object.entries(g.journal.initialLayers)) {
        if (k === "page") expect((await historicalContext(g)).layers.page?.spansHash, `${name}: computed page layer rebuilt from stored spans`).toBe(h);
        else expect(all[k]?.spansHash, `${name}: stored layer ${k}`).toBe(h);
      }
    }
  });

  // Independent oracle (O20 §10, r3-spec 06 §1D): durations worked out by hand from the fixture text, not
  // from the implementation. timing.wpm@1 at 240 wpm, sentence pause 0 → 60 000 / 240 = 250 ms per word.
  //   "The" = 1 word → 250; "Rabbit" → 250; "Hole" → 250                                  (S1, focus = step)
  //   "The Rabbit Hole Fixture" = 4 words → 1000; "Alice was beginning" = 3 → 750; "to get very tired" = 4 → 1000 (phrases)
  //   S3: each one-word step is timed by the whole sentence "The Rabbit Hole Fixture" → 1000, 1000, 1000
  //       (three words in 3 s = 60 wpm effective: the historical defect, preserved as recorded)
  //   S4: each sentence-long step is timed by its first word → 250 (a 4-word sentence traversed in 250 ms)
  const handCalculated: Record<string, Array<[string, number, number, number]>> = {
    "s1-rsvp-word-play": [["The", 0, 3, 250], ["Rabbit", 4, 10, 250], ["Hole", 11, 15, 250]],
    "s2-paced-phrase-play": [["The Rabbit Hole Fixture", 0, 23, 1000], ["Alice was beginning", 25, 44, 750], ["to get very tired", 45, 62, 1000]],
    "s3-focus-sentence-step-word": [["The Rabbit Hole Fixture", 0, 23, 1000], ["The Rabbit Hole Fixture", 0, 23, 1000], ["The Rabbit Hole Fixture", 0, 23, 1000]],
    "s4-focus-word-step-sentence": [["The", 0, 3, 250], ["Alice", 25, 30, 250], ["She", 101, 104, 250]],
  };
  for (const [name, rows] of Object.entries(handCalculated)) {
    it(`${name}: the first timed units carry the hand-calculated durations`, () => {
      const g = read(name);
      const cps = Array.from(storedDoc().text);
      const tl = g.journal.entries.flatMap((e) => (e.kind === "action" && e.source.kind === "timeline" ? [e.source] : []));
      expect(tl.slice(0, rows.length).map((s) => [cps.slice(s.unit.start, s.unit.end).join(""), s.unit.start, s.unit.end, s.durationMs])).toEqual(rows);
    });
  }
  it("s3 and s4 record the historical incorrect timing: progress per timed entry is one word (S3) and one sentence (S4)", () => {
    const steps = (name: string) => read(name).journal.entries.flatMap((e) => (e.kind === "action" && e.source.kind === "timeline" ? [e.after.progress] : []));
    expect(steps("s3-focus-sentence-step-word").slice(0, 3)).toEqual([4, 11, 16]); // The→Rabbit→Hole→Fixture, 1000 ms each
    expect(steps("s4-focus-word-step-sentence").slice(0, 2)).toEqual([25, 101]); // a whole sentence per 250 ms
  });

  for (const name of SCENARIOS) {
    it(`${name}: replays with no divergence or problem, reproducing the recorded final state`, async () => {
      const g = read(name);
      const r = replayJournal(g.journal, await historicalContext(g), { configurations: g.configurations, expect: g.expect, sessionId: g.journal.sessionId });
      // The full problem text goes in the message: Vitest truncates long strings in its own diff text, and the O13 harness matches the reason.
      expect(r.problems.join(" | "), `problems: ${r.problems.join(" | ")}`).toBe("");
      expect(r.problems).toEqual([]);
      expect(r.divergences).toEqual([]);
      expect(g.journal.entries.length).toBeGreaterThan(0);
    });
  }
});
