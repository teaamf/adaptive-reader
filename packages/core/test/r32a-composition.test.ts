// R3.2a (O25 §6–§8, r3-spec 03 §3–§5): generic composition. The expected behaviour is the specification's: the
// precedence list of 03 §3, the operations table, declared independence, policy-keyed retention, equal-value overrides
// across rebasing, multi-facet fragments under resetFacet (O21 A6d) and the three identities of 03 §4.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  API_VERSION_V2, applyFragment, applyPreset, applyPresetKeepingChanges, buildLibrary, type CompositionLibrary, ConfigurationError, flattenComposition,
  PolicyRegistry, type PreferenceSetDoc, type PresetFragmentDoc, type ReadingComposition, resetFacet, resetValue, resolveConfiguration, resolveReading,
  SettingsRegistry, setValue, upgradeModes, checkV2, canonicalHash,
} from "../src/index.js";

const dir = (sub: string) => fileURLToPath(new URL(`../../../configurations/${sub}/`, import.meta.url));
const load = (sub: string): Record<string, any> =>
  Object.fromEntries(readdirSync(dir(sub)).map((f) => {
    const d = JSON.parse(readFileSync(dir(sub) + f, "utf8"));
    return [d.metadata.id, d];
  }));
const library = load("modes");
const devices = load("devices");
const ui = load("interfaces").standard;
const registry = new SettingsRegistry();

const fragment = (id: string, settings: Record<string, unknown>, replaces?: PresetFragmentDoc["spec"]["replaces"]): PresetFragmentDoc =>
  ({ apiVersion: API_VERSION_V2, kind: "PresetFragment", metadata: { id }, spec: { ...(replaces ? { replaces } : {}), settings } });
const FRAGMENTS: Record<string, PresetFragmentDoc> = {
  "big-type": fragment("big-type", { "typography.fontSizePx": 22 }),
  // Two facets: typography and emphasis (O21 A6d).
  "bold-focus": fragment("bold-focus", { "typography.fontSizePx": 20, "emphasis.focus": { target: "focus", class: "paint", style: { background: "accent" } } }),
  "line-58": fragment("line-58", { "layout[layout.paginated@1].maxLineLengthCh": 58 }),
};
const person = (settings: Record<string, unknown>): PreferenceSetDoc => ({ apiVersion: API_VERSION_V2, kind: "PreferenceSet", metadata: { id: "me" }, spec: { settings } });

let lib: CompositionLibrary;
beforeAll(async () => {
  const up = await upgradeModes(library);
  lib = await buildLibrary(Object.fromEntries(Object.entries(up).map(([k, u]) => [k, u.document])), FRAGMENTS);
});
const flat = (c: ReadingComposition, p?: PreferenceSetDoc) => flattenComposition(registry, lib, c, p);
const resolve = (c: ReadingComposition, p?: PreferenceSetDoc, device = devices.desktop) =>
  resolveReading({ registry, library: lib, originals: library, composition: c, device, interfaceProfile: ui, ...(p ? { person: p } : {}) });

describe("R3.2a settings registry", () => {
  it("is generated from the policy registry: a newly registered parameter is a setting with no change to the engine", async () => {
    const extra = new PolicyRegistry(new PolicyRegistry().all().map((d) => (d.name === "layout.paginated" ? { ...d, params: { ...d.params, gutterEm: { type: "number" as const, min: 0, max: 4, default: 1, doc: "test-only parameter" } } } : d)));
    const reg = new SettingsRegistry(extra);
    const path = "layout[layout.paginated@1].gutterEm";
    expect(reg.match(path)?.def).toMatchObject({ facet: "layout", type: { kind: "number", min: 0, max: 4 }, default: 1, deps: ["layout.policy"] });
    const c = setValue(reg, applyPreset(lib, null, "conventional"), path, 2);
    const r = await resolveReading({ registry: reg, library: lib, originals: library, composition: c, device: devices.desktop, interfaceProfile: ui, policies: extra });
    expect(r.resolution.effective.spec.presentation.layout.params.gutterEm).toBe(2);
    expect(r.report.find((e) => e.path === path)).toMatchObject({ status: "executed", owner: "layout.paginated@1", origin: { layer: "session" } });
  });

  it("refuses unregistered paths, wrong types, out-of-range values and settings outside a layer's scope", () => {
    const c = applyPreset(lib, null, "conventional");
    expect(() => setValue(registry, c, "layout.gutter", 1)).toThrow(/unregistered setting/);
    expect(() => setValue(registry, c, "typography.fontSizePx", "big")).toThrow(/must be a number/);
    expect(() => setValue(registry, c, "typography.fontSizePx", 400)).toThrow(/within \[12, 64\]/);
    expect(registry.check("layout.policy", "layout.focus-panel@1", "person")).toEqual(['"layout.policy" cannot be set by personal preferences']);
  });

  it("declares dependencies, including transitive and derived ones, and never infers independence from different paths", () => {
    expect(registry.independent("typography.fontSizePx", "context.before")).toBe(true);
    expect(registry.independent("layout.policy", "layout[layout.focus-panel@1].panelScale")).toBe(false); // selector → its parameter
    expect(registry.independent("focus.unit", "context.layer")).toBe(false); // derived default
    expect(registry.independent("focus.unit", "context.before")).toBe(false); // transitive: before → context.layer → focus.unit
    // R3.2b oracle change (O27 §5, E): the manual step no longer sets the timed interval, so the two are independent at
    // resolution (was false: the coupled step of stage one). The advancement unit derives from the step and its dwell
    // from the timing policy, so it depends on both (a declared, conservative execution interaction).
    expect(registry.independent("navigation.step", "timing.policy")).toBe(true);
    expect(registry.independent("navigation.step", "progression.advance.unit")).toBe(false);
    expect(registry.independent("timing.policy", "progression.advance.unit")).toBe(false);
    expect(registry.independent("focus.unit", "progression.advance.unit")).toBe(true); // independent focus and advancement sizes
  });
});

describe("R3.2a composition operations", () => {
  it("independent changes commute and leave every unrelated setting as it was", () => {
    const base = applyPreset(lib, null, "phrase");
    const before = flat(base);
    const changes: Array<[string, unknown]> = [["typography.fontSizePx", 24], ["context.after", 2], ["layout[layout.paginated@1].marginsEm", 3], ["typography.lineHeight", 1.8]];
    let compared = 0;
    for (const [a, va] of changes) for (const [b, vb] of changes) {
      if (!registry.independent(a, b)) continue;
      compared++;
      const ab = setValue(registry, setValue(registry, base, a, va), b, vb);
      const ba = setValue(registry, setValue(registry, base, b, vb), a, va);
      expect(flat(ab)).toEqual(flat(ba));
      for (const [p, v] of Object.entries(flat(ab).settings)) if (p !== a && p !== b) expect(v, p).toEqual(before.settings[p]);
    }
    expect(compared, "independent pairs compared").toBeGreaterThanOrEqual(12); // all 4×4 except the 4 self-pairs if independent
  });

  it("a change touches only its path and the paths that depend on it", () => {
    const plain = applyPreset(lib, null, "rsvp-word");
    const c = setValue(registry, plain, "focus.unit", "phrase");
    const a = flat(plain).settings;
    const b = flat(c).settings;
    const changed = Object.keys(b).filter((p) => JSON.stringify(a[p]) !== JSON.stringify(b[p]));
    expect(changed.every((p) => p === "focus.unit" || registry.dependsOn(p).has("focus.unit"))).toBe(true);
  });

  it("conflicting operations follow the declared order: the later writer of a path wins", () => {
    const c0 = applyPreset(lib, null, "conventional");
    const setThenFragment = applyFragment(registry, lib, setValue(registry, c0, "typography.fontSizePx", 30), "big-type");
    const fragmentThenSet = setValue(registry, applyFragment(registry, lib, c0, "big-type"), "typography.fontSizePx", 30);
    expect(flat(setThenFragment).settings["typography.fontSizePx"]).toBe(22); // the fragment removed the earlier set
    expect(flat(fragmentThenSet).settings["typography.fontSizePx"]).toBe(30);
    expect(setThenFragment.set).toEqual({});
  });

  it("precedence: default < preset < fragment < persistent preference < session < research lock, each origin reported", () => {
    const p = "typography.fontSizePx";
    const c0 = applyPreset(lib, null, "conventional");
    expect(flat(c0).origins[p]).toEqual({ layer: "default", source: "registry" });
    const c1 = applyFragment(registry, lib, c0, "big-type");
    expect([flat(c1).settings[p], flat(c1).origins[p]]).toEqual([22, { layer: "fragment", source: "big-type" }]);
    expect([flat(c1, person({ [p]: 24 })).settings[p], flat(c1, person({ [p]: 24 })).origins[p]!.layer]).toEqual([24, "person"]);
    const c2 = setValue(registry, c1, p, 30);
    expect([flat(c2, person({ [p]: 24 })).settings[p], flat(c2, person({ [p]: 24 })).origins[p]!.layer]).toEqual([30, "session"]); // O20 §7: session beats preference
    const locked: ReadingComposition = { ...c1, research: { locks: { [p]: 22 } } };
    expect([flat(locked).settings[p], flat(locked).origins[p]!.layer]).toEqual([22, "research-lock"]);
    expect(() => flat({ ...c2, research: { locks: { [p]: 22 } } })).toThrow(ConfigurationError); // a lower layer contradicts the lock
  });

  it("persistent preferences never silently override a session modification, and apply again after reset", async () => {
    const me = person({ "typography.fontSizePx": 24 });
    const c = setValue(registry, applyPreset(lib, null, "phrase"), "typography.fontSizePx", 30);
    expect((await resolve(c, me)).resolution.effective.spec.presentation.typography.fontSizePx, "session beats persistent preference").toBe(30);
    expect((await resolve(resetValue(c, "typography.fontSizePx"), me)).resolution.effective.spec.presentation.typography.fontSizePx).toBe(24);
  });

  it("policy-keyed retention: an inactive policy's parameters stay requested, are reported inactive, and apply when it is selected again", async () => {
    const pane = "layout[layout.focus-panel@1].panelScale";
    let c = setValue(registry, applyPreset(lib, null, "phrase"), pane, 3.5);
    let r = await resolve(c);
    expect(r.requested.settings[pane], "parameter retained while its policy is inactive").toBe(3.5);
    expect(r.report.find((e) => e.path === pane)).toMatchObject({ status: "inactive", owner: "layout.focus-panel@1" });
    expect(r.resolution.effective.spec.presentation.layout.policy).toBe("layout.paginated");
    c = setValue(registry, c, "layout.policy", "layout.focus-panel@1");
    r = await resolve(c);
    expect(r.resolution.effective.spec.presentation.layout).toMatchObject({ policy: "layout.focus-panel", params: { panelScale: 3.5 } });
    c = setValue(registry, c, "layout.policy", "layout.paginated@1");
    expect((await resolve(c)).requested.settings[pane]).toBe(3.5); // still retained
    // Timing: a rate set under manual timing is retained and executes once the composition is rebased on a timed preset.
    const t = setValue(registry, applyPreset(lib, null, "phrase"), "timing[timing.wpm@1].wpm", 300);
    expect((await resolve(t)).report.find((e) => e.path === "timing[timing.wpm@1].wpm")!.status).toBe("inactive");
    expect((await resolve(applyPresetKeepingChanges(lib, t, "paced-phrase"))).resolution.effective.spec.timing.params.wpm).toBe(300);
  });

  it("an explicit override equal to the inherited value is kept, changes the composition identity only, and survives rebasing", async () => {
    const plain = applyPreset(lib, null, "phrase"); // phrase: context.before = 1
    const equal = setValue(registry, plain, "context.before", 1);
    const [a, b] = [await resolve(plain), await resolve(equal)];
    expect(b.identities.composition).not.toBe(a.identities.composition);
    expect(b.identities.requested).toBe(a.identities.requested);
    expect(b.identities.effective, "equal override leaves the effective identity unchanged").toBe(a.identities.effective);
    expect(b.resolution.effective.spec).toEqual(a.resolution.effective.spec);
    // rsvp-word has context.before = 0: the kept override still says 1; without it the new base's 0 applies.
    expect((await resolve(applyPresetKeepingChanges(lib, equal, "rsvp-word"))).resolution.effective.spec.context.before, "kept equal override survives rebasing").toBe(1);
    expect((await resolve(applyPresetKeepingChanges(lib, plain, "rsvp-word"))).resolution.effective.spec.context.before).toBe(0);
  });

  it("applyPreset replaces fragments and modifications but keeps research locks", () => {
    const c = { ...setValue(registry, applyFragment(registry, lib, applyPreset(lib, null, "phrase"), "big-type"), "context.after", 2), research: { locks: { "focus.unit": "phrase" } } };
    const next = applyPreset(lib, c, "conventional");
    expect([next.base.preset, next.fragments, next.set, next.research]).toEqual(["conventional", [], {}, { locks: { "focus.unit": "phrase" } }]);
  });

  it("resetFacet keeps a multi-facet fragment's other facets, removes single-facet fragments, and removes whole fragments only on request", () => {
    let c = applyFragment(registry, lib, applyPreset(lib, null, "phrase"), "bold-focus");
    c = applyFragment(registry, lib, c, "line-58");
    c = setValue(registry, c, "typography.lineHeight", 2);
    const reset = resetFacet(registry, lib, c, "typography");
    expect(reset.fragments, "multi-facet fragment kept with the facet omitted").toEqual([{ id: "bold-focus", digest: lib.digests["fragment:bold-focus"], omitFacets: ["typography"] }, { id: "line-58", digest: lib.digests["fragment:line-58"] }]);
    expect(reset.set).toEqual({});
    const s = flat(reset).settings;
    expect(s["typography.fontSizePx"]).toBe(18); // back to the default
    expect(s["emphasis.focus"]).toEqual(FRAGMENTS["bold-focus"]!.spec.settings["emphasis.focus"]); // unrelated facet kept
    expect(s["layout[layout.paginated@1].maxLineLengthCh"]).toBe(58);
    expect(resetFacet(registry, lib, c, "typography", { removeWholeFragments: true }).fragments.map((f) => f.id)).toEqual(["line-58"]);
    expect(resetFacet(registry, lib, c, "layout").fragments.map((f) => f.id)).toEqual(["bold-focus"]); // wholly in layout: removed
  });
});

describe("R3.2a resolution: identities and report", () => {
  // Oracle change (O27 A, recorded in r32b-notes): an unmodified composition no longer resolves as its v0alpha1 original;
  // it executes its lowered v0alpha2 representation like any composition. What it executes is unchanged (same effective
  // identity and spec). Its recorded identity, which also covers provenance (`resolvedFrom`), changes for presets that
  // inherit, because the lowered document has no `extends` chain.
  it("an unmodified composition executes its lowered representation: same effective identity and spec as its original", async () => {
    for (const id of ["conventional", "rsvp-word", "paced-sentence"]) {
      const r = await resolve(applyPreset(lib, null, id));
      const p = await resolveConfiguration({ modeId: id, library, device: devices.desktop, interfaceProfile: ui });
      expect([r.lowered.modeId, r.identities.effective]).toEqual([id, await canonicalHash(p.effective.spec)]);
      expect(r.resolution.effective.spec).toEqual(p.effective.spec);
      expect(r.lowered.mode).toMatchObject({ metadata: { id }, spec: expect.not.objectContaining({ extends: expect.anything() }) });
    }
  });

  it("reports ownership, origin and execution status of every requested path", async () => {
    const r = await resolve(applyPreset(lib, null, "magnified-inline"));
    const e = (p: string) => r.report.find((x) => x.path === p)!;
    expect(e("layout.policy")).toMatchObject({ status: "reserved", effective: "layout.focus-panel@1", origin: { layer: "preset", source: "magnified-inline" } });
    expect(e("layout[layout.inline-magnify@1].scale")).toMatchObject({ status: "reserved", owner: "layout.inline-magnify@1" });
    expect(e("layout[layout.focus-panel@1].panelScale")).toMatchObject({ status: "inactive", origin: { layer: "preset", source: "magnified-pane" } });
    expect(e("context.layer")).toMatchObject({ status: "executed", origin: { layer: "preset", source: "magnified-pane" } });
    expect(e("focus.count")).toMatchObject({ status: "executed", origin: { layer: "default" } });
    expect(e("progression.automatic").status).toBe("executed"); // R3.2b oracle change: executed from stage two (was retained)
    expect(e("interaction.bindings.keyNext")).toMatchObject({ origin: { layer: "interface", source: "standard" }, reachability: "predicted" });
    // R3.2b oracle change (O27 §4): a manual preset can play, so the playing-only Pause binding executes (was inactive).
    expect(e("interaction.bindings.tapPause")).toMatchObject({ status: "executed" });
  });

  it("a derived default reports its origin", async () => {
    const fr = { ...lib, fragments: { ...lib.fragments, "no-context-layer": fragment("no-context-layer", { "context.layer": null }) } };
    const lib2 = await buildLibrary(fr.presets, fr.fragments);
    const c = applyFragment(registry, lib2, applyPreset(lib2, null, "rsvp-word"), "no-context-layer");
    const f = flattenComposition(registry, lib2, c);
    expect([f.settings["context.layer"], f.origins["context.layer"]]).toEqual(["word", { layer: "derived", source: "focus.unit" }]);
  });

  it("a focus count set in a composition executes (R3.3 oracle change, r13: was refused until R3.3)", async () => {
    const r = await resolve(setValue(registry, applyPreset(lib, null, "phrase"), "focus.count", 2));
    expect(r.resolution.effective.spec.selection).toEqual({ focusUnit: "phrase", count: 2 });
    expect(() => setValue(registry, applyPreset(lib, null, "phrase"), "focus.count", 65)).toThrow(/within \[1, 64\]/);
  });

  it("never silently drops a missing fragment; reports a preset changed since the composition was made", async () => {
    const c = applyFragment(registry, lib, applyPreset(lib, null, "phrase"), "big-type");
    await expect(resolveReading({ registry, library: { ...lib, fragments: {} }, originals: library, composition: c, device: devices.desktop, interfaceProfile: ui })).rejects.toThrow(/unknown fragment "big-type"/);
    const stale = { ...c, base: { ...c.base, digest: "0".repeat(64) } };
    expect((await resolve(stale)).notes).toEqual(['preset "phrase" has changed since this composition was made; its current content applies']);
  });
  it("refuses malformed v0alpha2 documents: envelope by schema, settings by the registry", async () => {
    const c = applyPreset(lib, null, "phrase");
    await expect(resolve({ ...c, extra: 1 } as unknown as ReadingComposition)).rejects.toThrow(/unknown property "extra"/);
    await expect(resolve({ ...c, set: { "typography.fontSizePx": null } })).rejects.toThrow(/must not be null/);
    await expect(resolve({ ...c, set: { "layout.gutter": 1 } })).rejects.toThrow(/unregistered setting "layout.gutter"/);
    await expect(resolve(c, person({ "layout.policy": "layout.focus-panel@1" }))).rejects.toThrow(/cannot be set by personal preferences/);
    const bad = { ...lib.presets.phrase!, spec: { settings: { "focus.unit": 3 } } };
    expect(checkV2("ReadingPreset", bad, registry, "preset:phrase").map((i) => i.message)).toEqual(["must be a layer kind"]);
    await expect(upgradeModes({ phrase: bad }, registry)).rejects.toThrow(/must be a layer kind/);
    expect(checkV2("PresetFragment", { ...FRAGMENTS["big-type"]!, spec: { replaces: ["colour"], settings: {} } }, registry, "f")[0]!.message).toMatch(/must be equal to one of the allowed values/);
  });
});
