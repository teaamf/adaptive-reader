// R3.5 (O30 §7, r3-spec 03 §3 export/import, O20 §7): portable configuration documents. The oracles are the
// specification's: reconstruction uses only embedded content (a local copy is never substituted), a dependency that is
// missing or does not match its recorded digest refuses the import, the reconstructed request equals the exported one,
// inactive policy parameters survive, requested and effective values are reported apart, and v0alpha1 presets migrate
// with their originals kept. Expected values come from resolving the same composition directly with the full library.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  API_VERSION_V2, applyFragment, applyPreset, applyPresentation, buildLibrary, canonicalHash, checkPresentationDocument, type CompositionLibrary,
  ConfigurationError, CORE_ENGINE_VERSION, exportPortable, flattenComposition, loadSurface, type PortableConfiguration, type PortableReport,
  presentationDocument, type PresetFragmentDoc, type ReadingComposition, type ReadingPresetDoc, readPortable, resolvePortable, resolveReading,
  SettingsRegistry, setValue, surfaceIdentity, upgradeModes,
} from "../src/index.js";

const dir = (sub: string) => fileURLToPath(new URL(`../../../configurations/${sub}/`, import.meta.url));
const load = (sub: string): Record<string, any> =>
  Object.fromEntries(readdirSync(dir(sub)).map((f) => {
    const d = JSON.parse(readFileSync(dir(sub) + f, "utf8"));
    return [d.metadata.id, d];
  }));
const modes = load("modes");
const devices = load("devices");
const ui = load("interfaces").standard;
const surfaces = load("surfaces");
const registry = new SettingsRegistry();
const renderer = { id: "dom", version: "0.4.0", layouts: { "layout.paginated@1": "x", "layout.focus-panel@1": "x" }, regions: "dom-regions-0.1.0", emphasisClasses: ["paint"], emphasisTransitions: ["instant"] } as never;

const fragment = (id: string, settings: Record<string, unknown>, replaces?: PresetFragmentDoc["spec"]["replaces"]): PresetFragmentDoc =>
  ({ apiVersion: API_VERSION_V2, kind: "PresetFragment", metadata: { id }, spec: { ...(replaces ? { replaces } : {}), settings } });
const FRAGMENTS: Record<string, PresetFragmentDoc> = {
  "big-type": fragment("big-type", { "typography.fontSizePx": 22 }),
  "two-sentences": fragment("two-sentences", { "progression.advance.unit": "sentence", "progression.advance.count": 2 }),
};

let presets: Record<string, ReadingPresetDoc>;
let lib: CompositionLibrary;
beforeAll(async () => {
  const up = await upgradeModes(modes);
  presets = Object.fromEntries(Object.entries(up).map(([k, u]) => [k, u.document]));
  lib = await buildLibrary(presets, FRAGMENTS);
});
const ctx = { device: devices.desktop, interfaceProfile: ui, renderer };
const exportOf = (c: ReadingComposition, l = lib) => exportPortable({ registry, library: l, composition: c, originals: modes, ...ctx, metadata: { id: "mine", name: "Mine" } });
const direct = (c: ReadingComposition, l = lib, device = devices.desktop) => resolveReading({ registry, library: l, originals: modes, composition: c, ...ctx, device });
const importOf = (doc: unknown, extra: Record<string, unknown> = {}) => resolvePortable({ registry, doc, ...ctx, ...extra });
const refusal = async (doc: unknown, local?: Parameters<typeof readPortable>[2]): Promise<PortableReport> => {
  const r = await readPortable(doc, registry, local);
  expect(r.library, "refused").toBeUndefined();
  expect(r.report.problems.length).toBeGreaterThan(0);
  return r.report;
};
const messages = (r: PortableReport) => r.problems.map((p) => `${p.path}: ${p.message}`).join("\n");

/** A configuration no named mode has: an extra region showing what comes next beside magnified focus, two sentences per advance, a speed, a letter bound to Next, and a retained parameter of an unselected policy. */
const unnamed = (): ReadingComposition => {
  let c = applyPreset(lib, null, "magnified-pane");
  c = applyFragment(registry, lib, c, "two-sentences");
  for (const [p, v] of Object.entries({
    "focus.unit": "sentence", "navigation.step": "sentence",
    "context.layer": "sentence", "context.after": 2, "context.direction": "upcoming", "context.includeFocus": false,
    "regions.coming-up.scope": "context", "regions.coming-up.placement": "end", "regions.coming-up.sizeValue": 0.35, "regions.coming-up.typography.scale": 0.9,
    "timing[timing.wpm@2].wpm": 260,
    "interaction.bindings.letterNext": { trigger: "key.j", action: "nav.next" },
    "layout[layout.paginated@1].maxLineLengthCh": 58, // inactive: the focus panel is the selected layout
  })) c = setValue(registry, c, p, v);
  return c;
};

describe("export and import reconstruct the requested configuration from embedded content alone", () => {
  it("every shipped preset, a composition with fragments, and a configuration no named mode has", async () => {
    const cases: Array<[string, ReadingComposition]> = [
      ...Object.keys(modes).sort().map((m) => [m, applyPreset(lib, null, m)] as [string, ReadingComposition]),
      ["fragments and session", setValue(registry, applyFragment(registry, lib, applyPreset(lib, null, "phrase"), "big-type"), "context.before", 2)],
      ["unnamed", unnamed()],
    ];
    for (const [what, c] of cases) {
      const doc = await exportOf(c);
      // The document is JSON: what travels is the parsed text, not the object.
      const travelled = JSON.parse(JSON.stringify(doc));
      const want = await direct(c);
      const got = await importOf(travelled, { local: { presets: {}, fragments: {} } });
      expect(got.report.problems, what).toEqual([]);
      expect(got.report.reconstruction.status, what).toBe("identical");
      expect(got.report.identities, what).toMatchObject({ composition: { same: true }, requested: { same: true }, effective: { same: true }, contextDiffers: [] });
      expect(got.reading.identities, what).toEqual(want.identities);
      expect(got.reading.resolution.effective.spec, what).toEqual(want.resolution.effective.spec);
      // No local copy was available: every dependency came from the document.
      expect(got.report.dependencies.every((d) => d.status === "embedded" && d.local === "absent"), what).toBe(true);
    }
  }, 60_000); // about 5 s alone (every shipped preset, exported and imported); the default 5 s is too short under load

  it("the document carries no person layer and no surface; neither enters the configuration's identities", async () => {
    const doc = await exportOf(unnamed());
    expect(Object.keys(doc.spec).sort()).toEqual(["composition", "fragments", "originals", "presets", "recorded", "requested"]);
    expect(JSON.stringify(doc)).not.toContain("ControlSurface");
    // A surface's identity is computed from its own document, whatever configuration runs; and the reverse.
    const before = await surfaceIdentity(loadSurface(surfaces.immersive));
    await importOf(JSON.parse(JSON.stringify(doc)));
    expect(await surfaceIdentity(loadSurface(surfaces.immersive))).toEqual(before);
    expect(doc.spec.recorded!.identities.requested).toBe((await direct(unnamed())).identities.requested);
  });

  it("a local document of the same id is compared and reported, never used in place of the embedded one", async () => {
    const c = applyPreset(lib, null, "phrase");
    const doc = JSON.parse(JSON.stringify(await exportOf(c)));
    const edited = structuredClone(presets);
    edited.phrase!.spec.settings["focus.unit"] = "word";
    const got = await importOf(doc, { local: { presets: edited, fragments: {} } });
    expect(got.report.dependencies.find((d) => d.ref === "preset:phrase")).toEqual({ ref: "preset:phrase", status: "embedded", local: "differs" });
    expect(got.report.notes.join("\n")).toContain("preset:phrase differs from the local document of the same id; the embedded content is used");
    expect(got.reading.requested.settings["focus.unit"]).toBe("phrase");
    expect(got.reading.identities).toEqual((await direct(c)).identities);
    const same = await importOf(doc, { local: { presets, fragments: {} } });
    expect(same.report.dependencies.find((d) => d.ref === "preset:phrase")!.local).toBe("same");
  });
});

describe("a document that cannot reconstruct its configuration is refused, never repaired", () => {
  it("a preset of the chain that is not embedded is refused even when a local copy exists", async () => {
    // paced-sentence extends paced-phrase: drop the parent from the document.
    const doc = JSON.parse(JSON.stringify(await exportOf(applyPreset(lib, null, "paced-sentence")))) as PortableConfiguration;
    expect(Object.keys(doc.spec.presets).sort()).toEqual(["paced-phrase", "paced-sentence", "phrase"]);
    delete doc.spec.presets["paced-phrase"];
    const r = await refusal(doc, { presets, fragments: {} });
    expect(messages(r)).toContain('preset "paced-phrase" is needed by the base preset\'s chain and is not embedded; a local copy is never used in its place');
    expect(r.dependencies).toContainEqual({ ref: "preset:paced-phrase", status: "missing", local: "available" });
    await expect(importOf(doc, { local: { presets, fragments: {} } })).rejects.toThrow(ConfigurationError);
  });

  it("an embedded preset or fragment changed after export does not match its recorded digest", async () => {
    const doc = JSON.parse(JSON.stringify(await exportOf(unnamed()))) as PortableConfiguration;
    const tampered = structuredClone(doc);
    (tampered.spec.presets["magnified-pane"] as ReadingPresetDoc).spec.settings["focus.unit"] = "word";
    expect(messages(await refusal(tampered))).toMatch(/embedded preset "magnified-pane" does not match the digest the composition records/);
    // A hand-written document has no record of the export: the composition's own digest still covers its base preset.
    const handWritten = structuredClone(tampered);
    delete handWritten.spec.recorded;
    delete handWritten.spec.requested;
    expect(messages(await refusal(handWritten))).toMatch(/embedded preset "magnified-pane" does not match the digest the composition records/);
    const tamperedFragment = structuredClone(doc);
    tamperedFragment.spec.fragments["two-sentences"]!.spec.settings["progression.advance.count"] = 3;
    expect(messages(await refusal(tamperedFragment))).toMatch(/embedded fragment "two-sentences" does not match the digest/);
    // A preset the base extends: the composition records no digest for it, the record of the export does.
    const parent = structuredClone(doc);
    const phrase = parent.spec.presets.phrase as ReadingPresetDoc;
    delete phrase.metadata.upgradedFrom; // no provenance to catch it: only the recorded digest can
    delete parent.spec.originals!.phrase;
    phrase.spec.settings["context.before"] = 5;
    expect(messages(await refusal(parent))).toMatch(/the embedded preset:phrase does not match the digest recorded at export/);
    const unrecorded = structuredClone(parent);
    delete unrecorded.spec.recorded;
    delete unrecorded.spec.requested;
    // Without a record nothing covers the parent: it imports, and the report says so.
    const loose = await readPortable(unrecorded, registry);
    expect(loose.report.problems).toEqual([]);
    expect(loose.report.notes).toContain("no record of the export: the presets the base extends are not covered by a digest");
    const missingFragment = structuredClone(doc);
    delete missingFragment.spec.fragments["two-sentences"];
    expect(messages(await refusal(missingFragment))).toMatch(/fragment "two-sentences" is applied by the composition and is not embedded/);
  });

  it("an unsupported version or kind is refused with the versions this engine reads; an unknown setting by the registry", async () => {
    const doc = JSON.parse(JSON.stringify(await exportOf(applyPreset(lib, null, "phrase"))));
    const future = await refusal({ ...doc, apiVersion: "reading.local/v1" });
    expect(future.format).toEqual({ apiVersion: "reading.local/v1", kind: "PortableConfiguration", supported: false, reason: 'version "reading.local/v1" is not one this engine reads (reading.local/v0alpha2); no migration from it is defined' });
    expect((await refusal({ ...doc, kind: "ReadingPreset" })).format.supported).toBe(false);
    const unknown = structuredClone(doc);
    unknown.spec.composition.set["regions.coming-up.wobble"] = 1;
    expect(messages(await refusal(unknown))).toContain('/spec/composition/set/regions.coming-up.wobble: unregistered setting "regions.coming-up.wobble"');
    const extra = structuredClone(doc);
    extra.spec.surface = surfaces.standard;
    expect(messages(await refusal(extra))).toContain('unknown property "surface"');
  });

  it("an upgraded preset whose original is missing or edited is refused (provenance is checked, never executed)", async () => {
    const doc = JSON.parse(JSON.stringify(await exportOf(applyPreset(lib, null, "phrase")))) as PortableConfiguration;
    const noOriginal = structuredClone(doc);
    delete noOriginal.spec.originals;
    await expect(importOf(noOriginal)).rejects.toThrow(/records an original that is not available to check/);
    const edited = structuredClone(doc);
    (edited.spec.originals!.phrase as { metadata: { name: string } }).metadata.name = "Renamed";
    await expect(importOf(edited)).rejects.toThrow(/does not match its stored original/);
  });
});

describe("version compatibility and migration reports", () => {
  it("v0alpha1 presets in a document are upgraded on import, with the original kept and the migration reported", async () => {
    const c = applyFragment(registry, lib, applyPreset(lib, null, "paced-sentence"), "big-type");
    const doc = JSON.parse(JSON.stringify(await exportOf(c))) as PortableConfiguration;
    const old = structuredClone(doc);
    old.spec.presets = { "paced-sentence": modes["paced-sentence"], "paced-phrase": modes["paced-phrase"], phrase: modes.phrase };
    delete old.spec.originals;
    const got = await importOf(old);
    expect(got.report.migrations.map((m) => [m.document, m.from, m.to])).toEqual([
      ["preset:paced-phrase", "reading.local/v0alpha1 ReadingMode", "reading.local/v0alpha2 ReadingPreset"],
      ["preset:paced-sentence", "reading.local/v0alpha1 ReadingMode", "reading.local/v0alpha2 ReadingPreset"],
      ["preset:phrase", "reading.local/v0alpha1 ReadingMode", "reading.local/v0alpha2 ReadingPreset"],
    ]);
    expect(got.report.migrations[0]!.note).toMatch(/original is kept \(digest [0-9a-f]{12}\)/);
    expect(got.report.reconstruction.status).toBe("identical");
    expect(got.reading.identities).toEqual((await direct(c)).identities);
  });

  it("a different engine, registry or reconstruction is reported with what differs, not hidden", async () => {
    const doc = JSON.parse(JSON.stringify(await exportOf(unnamed()))) as PortableConfiguration;
    doc.spec.recorded!.engine = "0.7.0";
    doc.spec.recorded!.registry = "0".repeat(64);
    doc.spec.requested!["focus.count"] = 3;
    const got = await importOf(doc);
    expect(got.report.engine).toEqual({ exported: "0.7.0", here: CORE_ENGINE_VERSION, same: false });
    expect(got.report.registry.same).toBe(false);
    expect(got.report.reconstruction).toEqual({ status: "differs", differences: [{ path: "focus.count", recorded: 3, here: 1 }] });
    expect(got.report.identities!.contextDiffers).toContain(`engine: exported by 0.7.0, here ${CORE_ENGINE_VERSION}`);
  });

  it("a hand-written document without records imports, and says there is nothing to compare", async () => {
    const doc = JSON.parse(JSON.stringify(await exportOf(applyPreset(lib, null, "conventional")))) as PortableConfiguration;
    delete doc.spec.recorded;
    delete doc.spec.requested;
    const got = await importOf(doc);
    expect(got.report.reconstruction.status).toBe("not-recorded");
    expect(got.report.identities!.requested).toMatchObject({ recorded: null, same: null });
  });

  it("another device: the request is identical, the effective configuration is compared and the context named", async () => {
    const doc = JSON.parse(JSON.stringify(await exportOf(applyPreset(lib, null, "phrase"))));
    const got = await importOf(doc, { device: devices["eink-touch"] });
    expect(got.report.identities!.requested.same).toBe(true);
    expect(got.report.identities!.contextDiffers).toEqual(["device: exported on desktop, here eink-touch"]);
    expect(got.reading.identities.effective).toBe((await direct(applyPreset(lib, null, "phrase"), lib, devices["eink-touch"])).identities.effective);
  });
});

describe("inactive parameters survive, and requested and effective stay apart", () => {
  it("a parameter of an unselected policy is retained through export and import, reported inactive, and executes when its policy is selected", async () => {
    const doc = JSON.parse(JSON.stringify(await exportOf(unnamed())));
    const got = await importOf(doc);
    const entry = got.reading.report.find((e) => e.path === "layout[layout.paginated@1].maxLineLengthCh")!;
    expect([entry.requested, entry.status]).toEqual([58, "inactive"]);
    expect(got.composition.set["layout[layout.paginated@1].maxLineLengthCh"]).toBe(58);
    // Selected again after the import: the retained value is the one that runs.
    const paged = await importOf(doc, { set: { "layout.policy": "layout.paginated@1" } });
    const now = paged.reading.report.find((e) => e.path === "layout[layout.paginated@1].maxLineLengthCh")!;
    expect([now.status, now.effective]).toEqual(["executed", 58]);
    expect(paged.reading.resolution.effective.spec.presentation.layout.params.maxLineLengthCh).toBe(58);
    expect(paged.report.notes).toContain("1 session change(s) made here on top of the imported composition");
    expect(paged.reading.identities.composition).not.toBe(got.reading.identities.composition);
  });

  it("a value the renderer cannot execute is reported with its request and what runs instead, after the round trip", async () => {
    let c = applyPreset(lib, null, "phrase");
    c = setValue(registry, c, "emphasis.focus", { target: "focus", class: "paint", style: { background: "highlight" }, transition: "animated" });
    const got = await importOf(JSON.parse(JSON.stringify(await exportOf(c))));
    const e = got.reading.report.find((x) => x.path === "emphasis.focus")!;
    expect(e.adjustments).toEqual([expect.objectContaining({ property: "transition", requested: "animated", effective: "instant" })]);
    expect(got.reading.requested.settings["emphasis.focus"]).toMatchObject({ transition: "animated" });
  });
});

describe("presentation documents: regions discovered, added, removed and changed as data", () => {
  it("any region id can be added and changed; removing it from the document removes it; the layout's own regions can only be hidden", async () => {
    const c = unnamed();
    const doc = presentationDocument(registry, lib, c, { id: "my-presentation" });
    expect(checkPresentationDocument(registry, doc)).toEqual([]);
    expect(doc.spec.replaces).toEqual(["layout", "regions", "typography", "emphasis"]);
    expect(Object.keys(doc.spec.settings).filter((p) => p.startsWith("regions.coming-up."))).toEqual(["regions.coming-up.placement", "regions.coming-up.scope", "regions.coming-up.sizeValue", "regions.coming-up.typography.scale"]);
    const regionsOf = async (x: ReadingComposition, l: CompositionLibrary) => Object.keys((await direct(x, l)).resolution.effective.spec.presentation.regions).sort();
    expect(await regionsOf(c, lib)).toEqual(["coming-up", "pane", "text"]);
    // Add one more region and change one field of another, as data.
    const more = structuredClone(doc);
    more.metadata.id = "more";
    Object.assign(more.spec.settings, { "regions.glossary-strip.scope": "focus", "regions.glossary-strip.placement": "after", "regions.glossary-strip.size": "px", "regions.glossary-strip.sizeValue": 80, "regions.coming-up.placement": "start" });
    const added = await applyPresentation(registry, lib, c, more);
    expect(await regionsOf(added.composition, added.library)).toEqual(["coming-up", "glossary-strip", "pane", "text"]);
    expect((await direct(added.composition, added.library)).resolution.effective.spec.presentation.regions["coming-up"]!.placement).toBe("start");
    // Remove both added regions: a document without them replaces the regions facet whole.
    const fewer = structuredClone(doc);
    fewer.metadata.id = "fewer";
    for (const p of Object.keys(fewer.spec.settings)) if (p.startsWith("regions.coming-up.")) delete fewer.spec.settings[p];
    const removed = await applyPresentation(registry, added.library, added.composition, fewer);
    expect(await regionsOf(removed.composition, removed.library)).toEqual(["pane", "text"]);
    // The layout policy's template regions exist while that layout is selected; hiding is how to take one away.
    const hide = structuredClone(fewer);
    hide.metadata.id = "hide";
    hide.spec.settings["regions.pane.visibility"] = "hidden";
    const hidden = await applyPresentation(registry, removed.library, removed.composition, hide);
    expect((await direct(hidden.composition, hidden.library)).resolution.effective.spec.presentation.regions.pane!.visibility).toBe("hidden");
  });

  it("applying another configuration's presentation changes the presentation facets only", async () => {
    const source = unnamed();
    const target = setValue(registry, applyPreset(lib, null, "rsvp-word"), "timing[timing.wpm@2].wpm", 330);
    const doc = presentationDocument(registry, lib, source, { id: "borrowed" });
    const out = await applyPresentation(registry, lib, target, JSON.parse(JSON.stringify(doc)));
    const facetOf = (p: string, v: unknown) => registry.facetOf(p, v)!;
    const split = (s: Record<string, unknown>, keep: boolean) => Object.fromEntries(Object.entries(s).filter(([p, v]) => ["layout", "regions", "typography", "emphasis"].includes(facetOf(p, v)) === keep));
    const got = flattenComposition(registry, out.library, out.composition).settings;
    expect(split(got, true)).toEqual(split(flattenComposition(registry, lib, source).settings, true));
    expect(split(got, false)).toEqual(split(flattenComposition(registry, lib, target).settings, false));
    // And it travels: the result exports and imports like any composition.
    const back = await importOf(JSON.parse(JSON.stringify(await exportOf(out.composition, out.library))));
    expect(back.report.reconstruction.status).toBe("identical");
    expect(back.reading.identities).toEqual((await direct(out.composition, out.library)).identities);
  });

  it("a presentation document may not set anything but presentation, nor take a fragment's id with other content", async () => {
    const bad = fragment("sneaky", { "regions.x.scope": "focus", "timing[timing.wpm@2].wpm": 900 }, ["regions", "timing"]);
    const issues = checkPresentationDocument(registry, bad).map((i) => i.message);
    expect(issues).toEqual([
      "a presentation document replaces only layout, regions, typography, emphasis; not timing",
      '"timing[timing.wpm@2].wpm" is a timing setting: a presentation document sets only layout, regions, typography, emphasis',
    ]);
    await expect(applyPresentation(registry, lib, applyPreset(lib, null, "phrase"), bad)).rejects.toThrow(ConfigurationError);
    expect(checkPresentationDocument(registry, fragment("bad-id", { "regions.Bad.scope": "focus" })).map((i) => i.message)).toEqual(['unregistered setting "regions.Bad.scope"']);
    await expect(applyPresentation(registry, lib, applyPreset(lib, null, "phrase"), fragment("big-type", { "typography.fontSizePx": 30 }))).rejects.toThrow(/a different fragment "big-type" is already part of this configuration/);
  });
});

it("the registry digest is the same for equal registries and changes with what the registry declares", async () => {
  const { registryDigest } = await import("../src/index.js");
  expect(await registryDigest(registry)).toBe(await registryDigest(new SettingsRegistry()));
  expect(await registryDigest(registry)).toMatch(/^[0-9a-f]{64}$/);
  // F10: one changed default must change the digest.
  class ChangedDefault extends SettingsRegistry {
    override all() { return super.all().map((d) => (d.path === "focus.count" ? { ...d, default: 9 } : d)); }
  }
  expect(await registryDigest(new ChangedDefault())).not.toBe(await registryDigest(registry));
});

describe("R3.5 review: the record of the export is compared whenever there is one", () => {
  it("a request edited to agree, or a missing request, is still compared with the identity recorded at export (F7)", async () => {
    const doc = JSON.parse(JSON.stringify(await exportOf(unnamed()))) as PortableConfiguration;
    const noRequest = structuredClone(doc);
    delete noRequest.spec.requested;
    expect((await readPortable(noRequest, registry)).report.reconstruction).toEqual({ status: "identical", differences: [] });
    const editedRecord = structuredClone(noRequest);
    editedRecord.spec.recorded!.identities.ownRequest = "0".repeat(64);
    const r = (await readPortable(editedRecord, registry)).report;
    expect(r.reconstruction.status).toBe("differs");
    expect(r.notes).toContain("the reconstruction's identity differs from the one recorded at export; the document records no request to show which settings differ");
    const agreeing = structuredClone(doc);
    agreeing.spec.recorded!.identities.ownRequest = "0".repeat(64);
    const a = (await readPortable(agreeing, registry)).report;
    expect(a.reconstruction.status).toBe("differs");
    expect(a.notes).toContain("the recorded request agrees with the reconstruction, but the identity recorded at export does not: the request or the record was edited");
  });

  it("a parent preset changed with its recorded digest edited to match: the composition identity holds, and the report says the request does not (F8)", async () => {
    // Presets without provenance (hand-written v0alpha2), so that only digests can tell a changed parent.
    const bare = Object.fromEntries(Object.entries(presets).map(([k, p]) => {
      const d = structuredClone(p);
      delete d.metadata.upgradedFrom;
      return [k, d];
    }));
    const bareLib = await buildLibrary(bare, FRAGMENTS);
    const c = applyFragment(registry, bareLib, applyPreset(bareLib, null, "magnified-pane"), "two-sentences");
    const doc = JSON.parse(JSON.stringify(await exportPortable({ registry, library: bareLib, composition: c, ...ctx, metadata: { id: "mine", name: "Mine" } }))) as PortableConfiguration;
    expect(doc.spec.originals).toBeUndefined();
    const phrase = doc.spec.presets.phrase as ReadingPresetDoc;
    phrase.spec.settings["navigation.step"] = "word"; // magnified-pane does not set it: it reaches the request
    expect(messages(await refusal(doc))).toMatch(/the embedded preset:phrase does not match the digest recorded at export/);
    doc.spec.recorded!.digests["preset:phrase"] = (await buildLibrary({ phrase }, {})).digests["preset:phrase"]!;
    delete doc.spec.requested;
    const got = await importOf(doc);
    expect(got.report.identities!.composition.same).toBe(true);
    expect(got.report.identities!.requested.same).toBe(false);
    expect(got.report.reconstruction.status).toBe("differs");
    expect(got.report.notes).toContain("the composition identity is as recorded but the requested configuration is not: a preset the base extends, or the registry, is not what it was at export");
  });

  it("an original no preset of the chain was upgraded from is ignored and reported, and refuses nothing (F9)", async () => {
    const doc = JSON.parse(JSON.stringify(await exportOf(applyPreset(lib, null, "phrase")))) as PortableConfiguration;
    doc.spec.originals!.stray = { apiVersion: "reading.local/v0alpha1", kind: "ReadingMode", metadata: { id: "stray" }, spec: { broken: true } };
    const got = await importOf(doc);
    expect(got.report.notes).toContain("the original of preset:stray is embedded but no preset in the chain was upgraded from it; ignored");
    expect(got.reading.identities).toEqual((await direct(applyPreset(lib, null, "phrase"))).identities);
  });
});

describe("O31 §2: a valid import is not a verified restoration", () => {
  it("an untouched export is a verified restoration; a hand-written document is a new configuration", async () => {
    const doc = JSON.parse(JSON.stringify(await exportOf(unnamed()))) as PortableConfiguration;
    expect((await readPortable(doc, registry)).report.restoration.status).toBe("verified");
    const hand = structuredClone(doc);
    delete hand.spec.recorded;
    delete hand.spec.requested;
    const r = (await readPortable(hand, registry)).report;
    expect(r.problems).toEqual([]);
    expect(r.restoration.status).toBe("new-configuration");
    // Adopting a new configuration needs no acceptance: there is no record for it to differ from.
    await expect(importOf(hand, { adopt: { acceptDifferences: false } })).resolves.toBeDefined();
  });

  it("a document whose request differs from its record resolves for checking, and is adopted only with explicit acceptance", async () => {
    const doc = JSON.parse(JSON.stringify(await exportOf(unnamed()))) as PortableConfiguration;
    doc.spec.requested!["focus.count"] = 3; // the record says one thing, the reconstruction another
    const checked = await importOf(doc);
    expect(checked.report.restoration.status).toBe("differs");
    await expect(importOf(doc, { adopt: { acceptDifferences: false } })).rejects.toThrow(/adopted only with explicit acceptance/);
    const adopted = await importOf(doc, { adopt: { acceptDifferences: true } });
    expect(adopted.report.restoration.status).toBe("differs");
    // A verified one is adopted without acceptance.
    const clean = JSON.parse(JSON.stringify(await exportOf(unnamed())));
    await expect(importOf(clean, { adopt: { acceptDifferences: false } })).resolves.toBeDefined();
  });

  it("a composition changed in a way that leaves the request as it was is not verified (closure P2-3)", async () => {
    const doc = JSON.parse(JSON.stringify(await exportOf(unnamed()))) as PortableConfiguration;
    const value = doc.spec.requested!["focus.count"];
    (doc.spec.composition as { research?: unknown }).research = { locks: { "focus.count": value } }; // same value, but now locked
    const r = await importOf(doc);
    expect(r.report.reconstruction.status).toBe("identical");
    expect(r.report.restoration.status).toBe("differs");
    await expect(importOf(doc, { adopt: { acceptDifferences: false } })).rejects.toThrow(/adopted only with explicit acceptance/);
  });

  it("the registry digest covers every declarative property of a setting, prose excepted", async () => {
    const { registryDigest } = await import("../src/index.js");
    const base = await registryDigest(registry);
    const changed = (f: (d: any) => any) => {
      class Changed extends SettingsRegistry { override all() { return super.all().map((d) => (d.path === "focus.count" ? f(d) : d)); } }
      return registryDigest(new Changed());
    };
    for (const change of [(d: any) => ({ ...d, facet: "typography" }), (d: any) => ({ ...d, deps: [...d.deps, "focus.unit"] }), (d: any) => ({ ...d, substantive: !d.substantive }), (d: any) => ({ ...d, requires: { x: true } })]) {
      expect(await changed(change)).not.toBe(base);
    }
    // P3-8: every declared property except the prose, not only the four above.
    const sample = registry.all().find((d) => d.path === "focus.count")! as unknown as Record<string, unknown>;
    const keys = ["path", "facet", "scope", "type", "default", "derivedFrom", "required", "deps", "requires", "status", "policy", "substantive"];
    const declared = new Set(registry.all().flatMap((d) => Object.keys(d as unknown as Record<string, unknown>)));
    for (const k of declared) if (k !== "doc") expect(keys, `a setting property the digest does not list: ${k}`).toContain(k);
    for (const k of keys) {
      const v = sample[k];
      const other = Array.isArray(v) ? [...v, "x.changed"] : typeof v === "boolean" ? !v : typeof v === "number" ? v + 1 : v === undefined || v === null ? "x.changed" : typeof v === "object" ? { changed: true } : `${String(v)}-changed`;
      expect(await changed((d: any) => ({ ...d, [k]: other })), k).not.toBe(base);
    }
    expect(await changed((d: any) => ({ ...d, doc: "different words" }))).toBe(base);
  });
});
