// R3.2a stage-one equivalence (O25 §5, §8), amended for stage two (R3.2b, O27 §4–§5): with the DOM renderer, on both
// shipped devices.
// 1. An independently written table of what each shipped preset executes, taken from the preset files and the
//    specification (inline magnifier reserved → its declared pane fallback; transitions drawn instant), checked for the
//    original documents and for the upgraded, lowered ones. R3.2b oracle change (O21 A1, r3-spec 04 §7): every preset
//    executes timing.wpm@2 with automatic progression enabled; a manual preset keeps the policy's default 250 wpm and
//    controls-only playback start, a paced one its 240 wpm and controls-and-shortcuts; the clock binding `tick` is gone
//    (superseded by the advancement plan); the advancement unit is the navigation step (no binding names another).
// 2. Every legacy composition over the shipped presets: the generic engine's lowered document equals what the
//    v0alpha1 composer (`composeMode`, kept as the reference) produced, and a deterministic sample resolves to the same
//    effective identity, or is refused with the same issues, through both paths.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  canonicalComposition, canonicalHash, type Composition, composeMode, compositionId, compositionName, ConfigurationError, flattenComposition, flattenPresetSettings, lowerMode,
  resolveComposition, resolveConfiguration, SettingsRegistry, upgradeLegacyComposition, upgradeModes,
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
const large = load("preferences")["large-text"];
const PRESETS = Object.keys(library).sort();
const LAYERS = ["word", "phrase", "sentence", "paragraph", "chapter", "page"];

interface Expected { focus: string; context: [string, number, number]; step: string; layout: string; params: Record<string, unknown>; timing: "manual" | "paced"; wpm?: number; emphasis: Record<string, string>; own: string[] }
// From the files (configurations/modes), read by hand. Emphasis: id → background/colour token and transition.
const EXPECTED: Record<string, Expected> = {
  conventional: { focus: "page", context: ["page", 0, 0], step: "page", layout: "layout.paginated", params: { maxLineLengthCh: 66, marginsEm: 2 }, timing: "manual", emphasis: {}, own: ["paraBack", "paraFwd"] },
  phrase: { focus: "phrase", context: ["sentence", 1, 0], step: "phrase", layout: "layout.paginated", params: { maxLineLengthCh: 66, marginsEm: 2 }, timing: "manual", emphasis: { focus: "highlight/instant", rest: "muted/instant" }, own: ["sentBack"] },
  "magnified-pane": { focus: "phrase", context: ["paragraph", 0, 0], step: "phrase", layout: "layout.focus-panel", params: { panelScale: 2.2, panelPosition: "top", maxLineLengthCh: 66 }, timing: "manual", emphasis: { focus: "highlight/instant", rest: "muted/instant" }, own: ["sentBack"] },
  // Reserved inline magnifier: its declared fallback (the pane at 2.2) executes; "animated" is drawn instant.
  "magnified-inline": { focus: "phrase", context: ["paragraph", 0, 0], step: "phrase", layout: "layout.focus-panel", params: { panelScale: 2.2, panelPosition: "top", maxLineLengthCh: 66 }, timing: "manual", emphasis: { focus: "highlight/instant", rest: "muted/instant" }, own: ["sentBack"] },
  "paced-phrase": { focus: "phrase", context: ["sentence", 1, 0], step: "phrase", layout: "layout.paginated", params: { maxLineLengthCh: 66, marginsEm: 2 }, timing: "paced", wpm: 240, emphasis: { focus: "highlight/instant", rest: "muted/instant" }, own: ["sentBack"] },
  "paced-sentence": { focus: "sentence", context: ["paragraph", 0, 0], step: "sentence", layout: "layout.paginated", params: { maxLineLengthCh: 66, marginsEm: 2 }, timing: "paced", wpm: 240, emphasis: { focus: "highlight/instant", rest: "muted/instant" }, own: ["sentBack"] },
  "rsvp-word": { focus: "word", context: ["sentence", 0, 0], step: "word", layout: "layout.focus-panel", params: { panelScale: 3, panelPosition: "top", maxLineLengthCh: 66 }, timing: "paced", wpm: 240, emphasis: { focus: "highlight/instant" }, own: ["sentBack"] },
};

function check(id: string, device: string, spec: any) {
  const x = EXPECTED[id]!;
  expect(spec.selection.focusUnit, `${id}/${device}`).toBe(x.focus);
  expect([spec.context.layer, spec.context.before, spec.context.after]).toEqual(x.context);
  expect(spec.navigation.step).toBe(x.step);
  expect([spec.presentation.layout.policy, spec.presentation.layout.params]).toEqual([x.layout, x.params]);
  expect([spec.timing.policy, spec.timing.version, spec.timing.automatic]).toEqual(["timing.wpm", "2", true]);
  expect(spec.timing.params).toMatchObject({ wpm: x.wpm ?? 250, sentencePauseMs: 0, paragraphPauseMs: 0, rate: "base+delays", scheduling: "presentation" });
  expect(spec.progression).toEqual({ automatic: "enabled", advance: { unit: x.step, count: 1, stopAt: "none" } });
  expect(spec.interaction.playbackStart).toBe(x.timing === "manual" ? "controls-only" : "controls-and-shortcuts");
  expect(Object.values(spec.interaction.bindings).some((b: any) => b.trigger === "clock.unitEnd")).toBe(false);
  expect(Object.fromEntries(Object.entries(spec.presentation.emphasis).map(([k, r]: [string, any]) => [k, `${r.style.background ?? r.style.color}/${r.transition}`]))).toEqual(x.emphasis);
  // paraFwd, paraBack and sentBack are arrow keys: dropped (and reported) on the E Ink device, which has no keyboard.
  const keys = ["paraFwd", "paraBack", "sentBack"];
  for (const b of x.own) {
    if (device === "desktop" || !keys.includes(b)) expect(Object.keys(spec.interaction.bindings), `${id}/${device} binding ${b}`).toContain(b);
    else expect(Object.keys(spec.interaction.bindings), `${id}/${device} binding ${b}`).not.toContain(b);
  }
}

describe("R3.2a/R3.2b: shipped presets execute as specified, before and after upgrade", () => {
  it("every preset on every device, original and upgraded", async () => {
    const up = await upgradeModes(library);
    const presets = Object.fromEntries(Object.entries(up).map(([k, u]) => [k, u.document]));
    for (const id of PRESETS) for (const device of Object.keys(devices)) {
      const original = await resolveConfiguration({ modeId: id, library, device: devices[device], interfaceProfile: ui, renderer: DOM_RENDERER });
      check(id, device, original.effective.spec);
      const lowered = lowerMode(flattenPresetSettings(presets, id).settings, id, library[id].metadata.name);
      const again = await resolveConfiguration({ modeId: id, library: { [id]: lowered }, device: devices[device], interfaceProfile: ui, renderer: DOM_RENDERER });
      check(id, device, again.effective.spec);
      expect(again.effective.spec).toEqual(original.effective.spec);
    }
  });
});

const ALL: Composition[] = [];
for (const base of PRESETS) for (const presentation of [undefined, ...PRESETS]) for (const focus of [undefined, ...LAYERS]) for (const navigation of [undefined, ...LAYERS]) for (const progression of [undefined, ...PRESETS]) {
  const c: Composition = { base };
  if (presentation) c.presentation = presentation;
  if (focus) c.focus = focus;
  if (navigation) c.navigation = navigation;
  if (progression) c.progression = progression;
  ALL.push(c);
}

/** The v0alpha1 path, as it was before R3.2a. */
async function legacyResolve(c0: Composition, device: string, preferences?: unknown) {
  const c = canonicalComposition(library, c0);
  const id = await compositionId(c);
  const common = { device: devices[device], interfaceProfile: ui, renderer: DOM_RENDERER, ...(preferences ? { preferences } : {}) };
  if (id === c.base) return resolveConfiguration({ ...common, modeId: id, library });
  return resolveConfiguration({ ...common, modeId: id, library: { ...library, [id]: composeMode(library, c, id, compositionName(c)) } });
}
// Oracle change (O27 A): compared on the executed configuration (`effective.spec`), not the recorded hash, which also
// covers provenance and now differs for presets that inherit (they execute their lowered representation).
const outcome = async (p: Promise<{ effective: { spec: unknown } }>) => {
  try {
    return await canonicalHash((await p).effective.spec);
  } catch (e) {
    if (e instanceof ConfigurationError) return e.issues.map((i) => `${i.stage} ${i.path} ${i.message}`).sort().join(" | ");
    throw e;
  }
};

describe("R3.2a stage one: legacy compositions", () => {
  it(`all ${ALL.length} legacy compositions over the shipped presets lower to the document the v0alpha1 composer produced`, async () => {
    const registry = new SettingsRegistry();
    const upgraded = Object.fromEntries(Object.entries(await upgradeModes(library)).map(([k, u]) => [k, u.document]));
    let differ = 0;
    const first: string[] = [];
    for (const c of ALL) {
      const n = canonicalComposition(library, c);
      const id = await compositionId(n);
      if (id === n.base) continue;
      const up = await upgradeLegacyComposition(library, n, registry, upgraded);
      const explicit = flattenComposition(registry, up.library, up.composition);
      const own = Object.fromEntries(Object.entries(explicit.settings).filter(([p]) => !["default", "derived"].includes(explicit.origins[p]!.layer)));
      const ours = lowerMode(own, id, compositionName(n));
      const theirs = composeMode(library, n, id, compositionName(n));
      if (JSON.stringify(sortDeep(ours)) !== JSON.stringify(sortDeep(theirs))) {
        differ++;
        if (first.length < 3) first.push(JSON.stringify(n));
      }
    }
    expect(first, "legacy compositions whose lowered document differs from the v0alpha1 composer").toEqual([]);
    expect(differ).toBe(0);
  }, 600_000);

  it("a deterministic sample resolves to the same effective identity (or the same refusal) through both paths, on both devices, with and without preferences", async () => {
    // Every single-dimension override, plus every 97th composition of the full set (about 400 in all).
    const sample = ALL.filter((c, i) => Object.keys(c).length === 2 || i % 97 === 0);
    const wpm = { apiVersion: "reading.local/v0alpha1", kind: "PreferenceLayer", metadata: { id: "width-50" }, spec: { presentation: { typography: { fontSizePx: 22 }, layout: { params: { maxLineLengthCh: 50 } } } } };
    let compared = 0;
    for (const c of sample) for (const device of Object.keys(devices)) for (const prefs of [undefined, large, wpm]) {
      const a = await outcome(legacyResolve(c, device, prefs));
      const b = await outcome(resolveComposition({ composition: c, library, device: devices[device], interfaceProfile: ui, renderer: DOM_RENDERER, ...(prefs ? { preferences: prefs } : {}) }).then((r) => r.resolution));
      expect(b, `${JSON.stringify(c)} on ${device} with ${prefs ? (prefs as { metadata: { id: string } }).metadata.id : "no preferences"}`).toBe(a);
      compared++;
    }
    expect(compared).toBeGreaterThan(1000);
  }, 600_000);
});

describe("R3.2a review M1: v0alpha1 preference layers are refused as before", () => {
  it("malformed or out-of-range preference layers are refused through both paths, once, as ConfigurationError", async () => {
    const layer = (spec: unknown) => ({ apiVersion: "reading.local/v0alpha1", kind: "PreferenceLayer", metadata: { id: "x" }, spec });
    const c: Composition = { base: "phrase", focus: "word" };
    for (const [spec, message] of [
      [{ bogus: 1 }, /unknown property "bogus"/],
      [{ timing: { params: { foo: 1 } } }, /"foo"/],
      [{ presentation: { layout: { params: { maxLineLengthCh: 500 } } } }, /must be within \[20, 120\] \(got 500\)/],
    ] as const) {
      const old = await outcome(legacyResolve(c, "desktop", layer(spec)));
      const neu = await resolveComposition({ composition: c, library, device: devices.desktop, interfaceProfile: ui, renderer: DOM_RENDERER, preferences: layer(spec) }).then(() => null, (e: unknown) => e);
      expect(old).toMatch(message);
      expect(neu).toBeInstanceOf(ConfigurationError);
      const issues = (neu as ConfigurationError).issues.map((i) => i.message);
      expect(issues.filter((m) => message.test(m)), JSON.stringify(spec)).toHaveLength(1);
    }
  });
});

function sortDeep(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortDeep);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sortDeep(x)]));
  return v;
}
