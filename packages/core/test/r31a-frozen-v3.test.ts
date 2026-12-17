// R3.1a (O20 §10, r19; O21 U7; r3-spec 06 §1A, §3): the frozen v3 semantics closure and replay dispatch by schema.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { initialState, type Journal, type ReadingContext, ReadingSession, replayJournal } from "../src/index.js";
import { replayJournalV3 } from "../src/semantics/v3/index.js";
import { readingContext } from "./modes.js";

const v3Dir = fileURLToPath(new URL("../src/semantics/v3/", import.meta.url));
const srcDir = fileURLToPath(new URL("../src/", import.meta.url));
const goldenDir = fileURLToPath(new URL("../../../fixtures/golden-v3/", import.meta.url));
const storedDir = fileURLToPath(new URL("../../../fixtures/history-v3/h1-timed-rsvp/", import.meta.url));
// Hash of the text with LF line ends, so a checkout's line-ending conversion is not mistaken for an edit.
const textHash = (path: string) => createHash("sha256").update(readFileSync(path, "utf8").replace(/\r\n/g, "\n")).digest("hex");
const pinned = () => readFileSync(v3Dir + "FROZEN.sha256", "utf8").trim().split("\n").map((l) => l.split(/\s+/) as [string, string]);

// A live context, only for constructing a fresh v3 journal in the refusal test (not historical verification).
let base: ReadingContext;
beforeAll(async () => {
  base = await readingContext();
});

describe("R3.1a frozen v3 semantics closure", () => {
  it("every frozen file matches its pinned hash (an edit to historical semantics is detected)", () => {
    const rows = pinned();
    expect(rows.length).toBe(10);
    for (const [h, f] of rows) expect(textHash(v3Dir + f), f).toBe(h);
  });

  it("frozen files import (and re-export) only each other, unchanged foundations (anchors, segmentation, content, text, hash) or types", () => {
    for (const [, f] of pinned()) {
      const text = readFileSync(v3Dir + f, "utf8");
      expect(text, `${f} uses a dynamic import()`).not.toMatch(/(?<![\w$.])import\s*\(/);
      for (const m of text.matchAll(/^(?:import|export)\s+(type\s+)?[^;]*?from\s+"([^"]+)";/gms)) {
        const [, typeOnly, spec] = m as unknown as [string, string | undefined, string];
        const inside = spec.startsWith("./") || spec.startsWith("../state/") || spec.startsWith("../timing/");
        const foundation = /^\.\.\/\.\.\/\.\.\/(anchors|segmentation|content|text)\/|^\.\.\/\.\.\/\.\.\/hash\.js$/.test(spec);
        const typeImportFromLive = !!typeOnly && spec.startsWith("../../") ; // e.g. EffectiveConfiguration (type only)
        expect(inside || foundation || typeImportFromLive, `${f} imports "${spec}"`).toBe(true);
      }
    }
  });

  it("live replay no longer imports the live pacer or focus derivation (06 §1A: no live duration in history checks)", () => {
    const session = readFileSync(srcDir + "state/session.ts", "utf8");
    expect(session).not.toMatch(/from "\.\.\/timing\/pacer\.js"/);
    expect(session).not.toMatch(/from "\.\/selectors\.js"/);
    expect(session).toMatch(/from "\.\.\/semantics\/v3\/index\.js"/);
  });

  it("live replay dispatches a v3 journal to the frozen replay (same result on every non-page golden journal; a dispatch check, not an independent oracle)", async () => {
    for (const f of readFileSync(goldenDir + "SHA256SUMS", "utf8").trim().split("\n").map((l) => l.split(/\s+/)[1]!)) {
      const g = JSON.parse(readFileSync(goldenDir + f, "utf8"));
      const ctx = { doc: JSON.parse(readFileSync(storedDir + "document.json", "utf8")), layers: JSON.parse(readFileSync(storedDir + "stored-layers.json", "utf8")), modes: {} }; // stored historical evidence, never re-segmented
      if (g.computedLayers.page) continue; // pages need the computed layer; covered by r31a-golden-v3
      const opts = { configurations: g.configurations, expect: g.expect };
      expect(replayJournal(g.journal, ctx, opts), f).toEqual(replayJournalV3(g.journal, ctx as never, opts));
    }
  });

  it("a journal with a missing or unknown schema is refused, not reinterpreted (06 §3)", () => {
    const s = new ReadingSession(base, initialState(base, "phrase"), undefined, { now: () => 0 });
    s.dispatch({ type: "nav.next" });
    // R3.2b oracle change: "action-journal/4" was the example of an unknown schema; R3.2b defines it, so the example is
    // now "action-journal/5". A v3-shaped journal relabelled as /4 is still refused, by the v4 envelope check.
    for (const schema of [undefined, "action-journal/5", "action-journal/2"]) {
      const j = { ...structuredClone(s.journal), schema } as unknown as Journal;
      const r = replayJournal(j, base);
      expect(r.problems.join(" "), String(schema)).toMatch(/unsupported journal schema .*refused/);
      expect(r.state).toEqual(s.journal.initialState); // nothing was replayed
    }
    const relabelled = { ...structuredClone(s.journal), schema: "action-journal/4" } as Record<string, unknown>;
    delete relabelled.semantics;
    const r4 = replayJournal(relabelled, base);
    expect([r4.refused, r4.problems.join(" ")]).toEqual([true, expect.stringMatching(/malformed action-journal\/4 envelope/)]);
    expect(r4.state).toEqual(s.journal.initialState);
  });
});
