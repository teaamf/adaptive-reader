// R3.2b part 1 (O27 §2 A–D, §6): one authoritative execution representation, an effective report that reconciles with
// what executes, literal object values, structural lock equality, and refusal of malformed historical envelopes.
// Expected behaviour is stated from the ruling, not read back from the implementation.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  API_VERSION_V2, applyPreset, buildLibrary, canonicalHash, canonicalJson, type CompositionLibrary, ConfigurationError, type Journal, type PreferenceSetDoc,
  type ReadingPresetDoc, replayJournal, resolveConfiguration, resolveReading, settingsOfModeSpec, SettingsRegistry, setValue, upgradeModes,
  upgradePreferences, validateV3Envelope,
} from "@reader/core";
import { DOM_RENDERER } from "../src/index.js";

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
let lib: CompositionLibrary;
let presets: Record<string, ReadingPresetDoc>;
beforeAll(async () => {
  presets = Object.fromEntries(Object.entries(await upgradeModes(library)).map(([k, u]) => [k, u.document]));
  lib = await buildLibrary(presets);
});
const person = (settings: Record<string, unknown>): PreferenceSetDoc => ({ apiVersion: API_VERSION_V2, kind: "PreferenceSet", metadata: { id: "me" }, spec: { settings } });
const resolve = (opts: { library?: CompositionLibrary; originals?: Record<string, unknown>; preset?: string; person?: PreferenceSetDoc; device?: string; set?: Record<string, unknown> } = {}) => {
  const l = opts.library ?? lib;
  let c = applyPreset(l, null, opts.preset ?? "phrase");
  for (const [p, v] of Object.entries(opts.set ?? {})) c = setValue(registry, c, p, v);
  return resolveReading({
    registry, library: l, composition: c, device: devices[opts.device ?? "desktop"], interfaceProfile: ui, renderer: DOM_RENDERER,
    ...(opts.originals ? { originals: opts.originals } : {}), ...(opts.person ? { person: opts.person } : {}),
  });
};

describe("O27 A: one authoritative execution representation", () => {
  it("every shipped preset, unmodified, executes its lowered v0alpha2 document, never its v0alpha1 original", async () => {
    for (const id of Object.keys(library)) {
      const r = await resolve({ preset: id, originals: library });
      expect(r.lowered.mode, id).toMatchObject({ apiVersion: "reading.local/v0alpha1", kind: "ReadingMode", metadata: { id } });
      expect((r.lowered.mode as { spec: { extends?: string } }).spec.extends, id).toBeUndefined();
      // What runs is still what the original ran (stage-one behaviour preserved).
      const o = await resolveConfiguration({ modeId: id, library, device: devices.desktop, interfaceProfile: ui, renderer: DOM_RENDERER });
      expect(r.resolution.effective.spec, id).toEqual(o.effective.spec);
    }
  });

  it("a native v0alpha2 preset with no legacy original resolves and executes", async () => {
    const native: ReadingPresetDoc = {
      apiVersion: API_VERSION_V2, kind: "ReadingPreset", metadata: { id: "native-sentence", name: "Native sentence steps" },
      spec: { extends: "phrase", settings: { "focus.unit": "sentence", "navigation.step": "sentence", "context.layer": "paragraph" } },
    };
    const l = await buildLibrary({ ...presets, "native-sentence": native });
    const r = await resolve({ library: l, preset: "native-sentence" }); // no originals at all
    expect(r.resolution.effective.spec.selection.focusUnit).toBe("sentence");
    expect(r.resolution.effective.spec.navigation.step).toBe("sentence");
    expect(r.resolution.effective.spec.presentation.emphasis.focus).toEqual((await resolve({ preset: "phrase" })).resolution.effective.spec.presentation.emphasis.focus); // inherited
    // With originals given, a native preset (no upgradedFrom) needs none; its parent's original is still checked.
    await expect(resolve({ library: l, preset: "native-sentence", originals: library })).resolves.toBeTruthy();
  });

  it("a legacy original that disagrees with its upgraded representation is refused, never executed silently", async () => {
    const edited = structuredClone(library);
    edited.phrase.spec.context.before = 3; // the stored original changed after the upgrade was made
    await expect(resolve({ preset: "phrase", originals: edited })).rejects.toThrow(/preset "phrase" does not match its stored original/);
    // The same holds for a parent in the chain: paced-phrase extends phrase.
    await expect(resolve({ preset: "paced-phrase", originals: edited })).rejects.toThrow(/preset "phrase" does not match/);
    // An upgraded representation edited after the upgrade, still claiming that original (P2-8: was executed
    // silently under the unchanged provenance claim). With the originals, it is refused, never executed.
    const tampered = structuredClone(presets);
    tampered.phrase!.spec.settings["context.before"] = 3;
    const l = await buildLibrary(tampered);
    await expect(resolve({ library: l, preset: "phrase", originals: library })).rejects.toThrow(/preset "phrase" was edited after its upgrade/);
    // Positive control: the unedited upgrade with the same originals resolves.
    await expect(resolve({ preset: "phrase", originals: library })).resolves.toBeTruthy();
    // Without originals there is nothing to check provenance against: the v0alpha2 document is the authority (stated).
    expect((await resolve({ library: l, preset: "phrase" })).resolution.effective.spec.context.before).toBe(3);
  });
});

describe("O27 B: the effective report reconciles with the executed configuration", () => {
  it("every executed, resolved or fallback entry reports exactly the executed value, for every preset on every device", async () => {
    for (const id of Object.keys(library)) for (const device of Object.keys(devices)) {
      const r = await resolve({ preset: id, device });
      const executed = settingsOfModeSpec(r.resolution.effective.spec);
      for (const e of r.report) {
        // Upgrader stage two (R3.2b): a legacy timing parameter is carried to the parameter of timing.wpm@2 that runs.
        const carried = /^upgrader stage two: .* this value is carried to (\S+)$/.exec(e.reason ?? "")?.[1];
        if (carried) {
          expect([e.status, e.path.startsWith("timing[timing.manual@1].") || e.path.startsWith("timing[timing.wpm@1].")]).toEqual(["resolved", true]);
          expect(e.effective, `${id}/${device} ${e.path} → ${carried}`).toEqual(executed[carried]);
          expect(carried in executed).toBe(true);
        } else if (["executed", "resolved", "fallback"].includes(e.status)) expect(e.effective, `${id}/${device} ${e.path}`).toEqual(executed[e.path]);
        // A reserved or inactive entry reports, at most, what runs at that path instead; never a value that does not run.
        else if ("effective" in e) expect(e.effective, `${id}/${device} ${e.path}`).toEqual(executed[e.path]);
        if ("executedValue" in e) expect(e.executedValue, `${id}/${device} ${e.path}`).toEqual(executed[e.path]);
        // P3-11 (not circular): "executed" claims the request ran as asked, so the request itself must equal what
        // runs. A request the engine changed must say so (resolved, fallback, adjustments), never "executed".
        if (e.status === "executed" && "requested" in e && e.requested !== undefined && !("adjustments" in e)) {
          expect(canonicalJson(e.requested), `${id}/${device} ${e.path}: executed as requested`).toBe(canonicalJson(executed[e.path]));
        }
      }
    }
  });

  it("a retained parameter of the policy running as a fallback is inactive, with the value the fallback executes beside it", async () => {
    // The reader asks for panelScale 3.5 under the inline magnifier: retained, not applied. What executes is the
    // inline magnifier's declared fallback, the pane at 2.2 (its own declaration).
    const r = await resolve({ preset: "magnified-inline", set: { "layout[layout.focus-panel@1].panelScale": 3.5 } });
    const scale = r.report.find((e) => e.path === "layout[layout.focus-panel@1].panelScale")!;
    expect(scale).toMatchObject({ requested: 3.5, origin: { layer: "session" }, status: "inactive", executedValue: 2.2, executedBy: expect.stringMatching(/declared fallback of layout\.inline-magnify@1/) });
    expect(scale).not.toHaveProperty("effective");
    expect(r.resolution.effective.spec.presentation.layout).toMatchObject({ policy: "layout.focus-panel", params: { panelScale: 2.2 } });
    expect(r.report.find((e) => e.path === "layout.policy")).toMatchObject({ requested: "layout.inline-magnify@1", status: "reserved", effective: "layout.focus-panel@1" });
  });

  it("a nested property the engine changed is an adjustment; the effective value is the whole executed object", async () => {
    const rule = { target: "focus", class: "paint", style: { background: "highlight" }, transition: "animated" };
    const r = await resolve({ preset: "phrase", set: { "emphasis.focus": rule } });
    const e = r.report.find((x) => x.path === "emphasis.focus")!;
    expect(e.status).toBe("fallback"); // the DOM renderer cannot animate: a capability fallback (R3.1b)
    expect(e.effective).toEqual({ ...rule, transition: "instant" }); // the whole rule, never just "instant"
    expect(e.adjustments).toEqual([expect.objectContaining({ property: "transition", requested: "animated", effective: "instant", status: "fallback" })]);
  });
});

describe("O27 C: object values are literal replacements, in requests and in execution", () => {
  it("a personal binding that omits an inherited optional property executes without it", async () => {
    // A binding id of the interface profile would collide (refused); a preset binding is the inherited value here.
    const p = await resolve({ preset: "phrase", person: person({ "interaction.bindings.sentBack": { trigger: "key.ArrowUp", action: "nav.previous" } }) });
    // phrase's sentBack carries payload {granularity: "sentence"}; the literal personal binding replaces it whole.
    expect(library.phrase.spec.interaction.bindings.sentBack.payload).toEqual({ granularity: "sentence" });
    expect(p.resolution.effective.spec.interaction.bindings.sentBack).toEqual({ trigger: "key.ArrowUp", action: "nav.previous" });
    expect(p.requested.settings["interaction.bindings.sentBack"]).toEqual(p.resolution.effective.spec.interaction.bindings.sentBack);
  });

  it("a v0alpha1 preference binding migrates only as a complete binding; a partial merge patch is refused with a reason", async () => {
    const v1 = (bindings: Record<string, unknown>) => ({ apiVersion: "reading.local/v0alpha1", kind: "PreferenceLayer", metadata: { id: "p" }, spec: { interaction: { bindings } } });
    const ok = await upgradePreferences(v1({ sentBack: { trigger: "key.ArrowUp", action: "nav.previous" } }), registry);
    expect(ok.document.spec.settings["interaction.bindings.sentBack"]).toEqual({ trigger: "key.ArrowUp", action: "nav.previous" });
    expect(ok.notes.join(" ")).toMatch(/replaces the inherited binding whole/);
    await expect(upgradePreferences(v1({ sentBack: { trigger: "key.ArrowUp" } }), registry)).rejects.toThrow(ConfigurationError);
    await expect(upgradePreferences(v1({ sentBack: { when: ["paused"] } }), registry)).rejects.toThrow(/partial patch/);
  });
});

describe("O27 D: research locks compare structurally", () => {
  it("an equal object with a different property order agrees with the lock; a different object conflicts", async () => {
    const rule = { target: "focus", class: "paint", style: { background: "highlight" } };
    const reordered = { style: { background: "highlight" }, class: "paint", target: "focus" }; // phrase's own rule, reordered
    let c = applyPreset(lib, null, "phrase");
    c = { ...c, research: { locks: { "emphasis.focus": reordered } } };
    const r = await resolveReading({ registry, library: lib, composition: c, device: devices.desktop, interfaceProfile: ui });
    expect(r.resolution.effective.spec.presentation.emphasis.focus).toEqual((await resolve({ preset: "phrase" })).resolution.effective.spec.presentation.emphasis.focus);
    const other = { ...c, research: { locks: { "emphasis.focus": { ...rule, style: { color: "accent" } } } } };
    await expect(resolveReading({ registry, library: lib, composition: other, device: devices.desktop, interfaceProfile: ui })).rejects.toThrow(/research lock .* conflicts with preset/);
    expect(await canonicalHash(rule)).toBe(await canonicalHash(reordered)); // the equality used
  });
});

describe("O27 §6: malformed recognised historical envelopes are refused before frozen replay", () => {
  const golden = (): Journal => JSON.parse(readFileSync(fileURLToPath(new URL("../../../fixtures/golden-v3/s1-rsvp-word-play.json", import.meta.url)), "utf8")).journal;
  const ctx = () => {
    const d = fileURLToPath(new URL("../../../fixtures/history-v3/h1-timed-rsvp/", import.meta.url));
    return { doc: JSON.parse(readFileSync(d + "document.json", "utf8")), layers: JSON.parse(readFileSync(d + "stored-layers.json", "utf8")), modes: {} };
  };
  const breakages: Array<[string, (j: any) => void, RegExp]> = [
    ["entries not a list", (j) => { j.entries = {}; }, /entries: not a list/],
    ["an entry that is not an object", (j) => { j.entries[0] = 7; }, /entries\[0\]: not an object/],
    ["an action without a type", (j) => { j.entries[0].action = {}; }, /entries\[0\]\.action/],
    ["a timeline source without a unit", (j) => { const e = j.entries.find((x: any) => x.source?.kind === "timeline"); delete e.source.unit; }, /timeline source without a unit/],
    ["a digest with a non-numeric progress", (j) => { j.entries[0].after.progress = "12"; }, /after\.progress/],
    ["an initial state without progress", (j) => { delete j.initialState.progress; }, /initialState\.progress/],
    ["an unknown playback status", (j) => { j.initialState.playbackStatus = "running"; }, /initialState\.playbackStatus/],
    ["layer history of the wrong type", (j) => { j.initialLayers = []; }, /initialLayers: not an object/],
    ["a payload that is not an object", (j) => { j.entries[0].action.payload = "x"; }, /payload: not an object/],
  ];
  it("the golden journal itself is well formed and replays (positive control)", () => {
    expect(validateV3Envelope(golden())).toEqual([]);
    const r = replayJournal(golden(), ctx());
    expect(r.refused).toBeUndefined();
  });
  for (const [name, mutate, problem] of breakages) {
    it(`refused, without an exception: ${name}`, () => {
      const j = golden();
      mutate(j);
      const r = replayJournal(j, ctx());
      expect(r.refused).toBe(true);
      expect(r.problems.join(" ")).toMatch(problem);
      expect(r.problems[0]).toMatch(/malformed action-journal\/3 envelope/);
    });
  }
  it("an accessor that throws is reported, not propagated", () => {
    const j = golden() as any;
    Object.defineProperty(j, "entries", { get() { throw new Error("boom"); } });
    expect(() => replayJournal(j, ctx())).not.toThrow();
    expect(replayJournal(j, ctx()).refused).toBe(true);
  });
});
