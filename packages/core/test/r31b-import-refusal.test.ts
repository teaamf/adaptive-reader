// R3.1b, O23 §3C (O22 §5): unsupported historical data is refused explicitly, never an unexpected exception.
// The well-formed refusal and the frozen v3 interpretation are covered by r31a-frozen-v3 and r31a-history-v3,
// which stay unchanged. R3.2b oracle change: "action-journal/4" was used as an unknown schema; R3.2b defines it, so
// those cases use "action-journal/5" (still unknown); the import message names both supported schemas.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { type Journal, type SessionManifest, replayJournal, validateExport } from "../src/index.js";

const dir = fileURLToPath(new URL("../../../fixtures/history-v3/h1-timed-rsvp/", import.meta.url));
const ctx = { doc: JSON.parse(readFileSync(dir + "document.json", "utf8")), layers: JSON.parse(readFileSync(dir + "stored-layers.json", "utf8")), modes: {} };

describe("R3.1b: malformed history with an unknown schema is refused, not thrown", () => {
  const malformed: Array<[string, unknown]> = [
    ["unknown schema, no initial state", { schema: "action-journal/9", entries: [] }],
    ["no schema, no initial state, no entries", {}],
    ["null journal", null],
    ["a string instead of a journal", "action-journal/3"],
    ["unknown schema, initial state that cannot be copied", { schema: "action-journal/5", initialState: { progress: () => 0 }, entries: [] }],
    ["a schema that is not a string", { schema: { toString: () => { throw new Error("boom"); } }, initialState: null }],
  ];
  for (const [name, journal] of malformed) {
    it(`${name}: refused with a reason`, () => {
      let r: ReturnType<typeof replayJournal> | undefined;
      expect(() => { r = replayJournal(journal as Journal, ctx as never); }).not.toThrow();
      expect(r!.refused).toBe(true);
      expect(r!.problems.join(" ")).toMatch(/unsupported journal schema .*refused/);
      expect(r!.divergences).toEqual([]);
    });
  }

  it("an unknown schema with a usable initial state keeps that state and reports nothing replayed", () => {
    const journal = JSON.parse(readFileSync(dir + "journal.jsonl", "utf8").split("\n")[0]!);
    const r = replayJournal({ ...journal, schema: "action-journal/5", entries: [] }, ctx as never);
    expect(r.refused).toBe(true);
    expect(r.state).toEqual(journal.initialState);
    expect(r.problems).toHaveLength(1);
  });

  it("the import path reports an unknown journal schema as a problem instead of throwing", async () => {
    const manifest: SessionManifest = JSON.parse(readFileSync(dir + "manifest.json", "utf8"));
    const journalText = readFileSync(dir + "journal.jsonl", "utf8").replace('"schema":"action-journal/3"', '"schema":"action-journal/9"');
    const observationsText = readFileSync(dir + "observations.jsonl", "utf8");
    const v = await validateExport({ manifest, journalText, observationsText });
    expect(v.journal).toBeNull();
    expect(v.problems.join(" ")).toMatch(/not an action-journal\/3 or \/4 export \(schema "action-journal\/9"\)/);
  });

  it("a well-formed v3 journal is still replayed, not refused (control)", () => {
    const [head, ...entries] = readFileSync(dir + "journal.jsonl", "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const r = replayJournal({ ...head, entries } as Journal, ctx as never, {});
    expect(r.refused).toBeUndefined();
  });
});
