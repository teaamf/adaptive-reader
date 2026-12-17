// R3.1b, R3-F7: presets are data. The catalogue (configurations/catalogue.json) and the preset files agree, so adding
// a preset is a data change; a reserved preset is not offered to readers (F-AUD-6).
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PolicyRegistry, validateCatalogue } from "../src/index.js";

const root = fileURLToPath(new URL("../../../configurations/", import.meta.url));
const catalogue = JSON.parse(readFileSync(root + "catalogue.json", "utf8")) as { kind: string; spec: { presets: Array<{ id: string; readerName: string; offered: boolean; status?: string }> } };
const modes = Object.fromEntries(readdirSync(root + "modes").map((f) => { const d = JSON.parse(readFileSync(root + "modes/" + f, "utf8")); return [d.metadata.id, d]; }));

describe("R3.1b preset catalogue", () => {
  it("lists every preset file exactly once, and nothing else", () => {
    expect(catalogue.kind).toBe("PresetCatalogue");
    const ids = catalogue.spec.presets.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids].sort()).toEqual(Object.keys(modes).sort());
  });
  it("gives every preset a reader-facing name", () => {
    for (const p of catalogue.spec.presets) expect(p.readerName.trim().length, p.id).toBeGreaterThan(0);
  });
  it("does not offer a preset whose layout is a reserved policy, and marks it reserved", () => {
    const policies = new PolicyRegistry();
    const layoutOf = (id: string): { policy: string; version: string } | undefined => modes[id]?.spec.presentation?.layout ?? (modes[id]?.spec.extends ? layoutOf(modes[id].spec.extends) : undefined);
    for (const p of catalogue.spec.presets) {
      const l = layoutOf(p.id)!;
      const reserved = policies.get(l.policy, l.version)?.status === "reserved";
      expect({ offered: p.offered, status: p.status }, p.id).toEqual(reserved ? { offered: false, status: "reserved" } : { offered: true, status: undefined });
    }
  });
  it("O25 §2: the shipped catalogue validates with no problems; bad references and malformed entries are reported, not hidden", () => {
    expect(validateCatalogue(catalogue, Object.keys(modes)).problems).toEqual([]);
    const bad = { kind: "PresetCatalogue", spec: { presets: [
      { id: "conventional", readerName: "Classic pages", offered: true },
      { id: "missing", readerName: "Gone", offered: true },
      { id: "phrase", offered: "yes" },
      { id: "conventional", readerName: "Again", offered: true },
    ] } };
    const r = validateCatalogue(bad, ["conventional", "phrase", "rsvp-word"]);
    expect(r.entries.map((e) => e.id)).toEqual(["conventional"]);
    expect(r.problems.map((p) => p.message)).toEqual([
      'refers to preset "missing", which does not exist',
      "entry has no reader-facing name",
      "entry does not say whether it is offered",
      'lists preset "conventional" twice',
      'preset "rsvp-word" is not in the catalogue, so no interface lists it',
    ]);
    expect(validateCatalogue({ kind: "Other" }, []).problems).toHaveLength(1);
  });
});
