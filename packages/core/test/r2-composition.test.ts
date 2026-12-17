// R2.1–R2.3: composition of reading dimensions (ADR-011). The required tests of the migration plan, each
// named. Expected values come from the preset files themselves (read independently here), not from the
// composition code.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  type Composition, composeMode, compositionId, ConfigurationError, FakeClock, initialState, isProgressionBinding, Scheduler, schedulerPort,
  PolicyRegistry, type ReadingContext, ReadingSession, resetDimension, resolveComposition, resolveConfiguration, toModeConfig,
} from "../src/index.js";
import { readingContext } from "./modes.js";

const dir = (sub: string) => fileURLToPath(new URL(`../../../configurations/${sub}/`, import.meta.url));
const load = (sub: string): Record<string, any> =>
  Object.fromEntries(readdirSync(dir(sub)).map((f) => {
    const d = JSON.parse(readFileSync(dir(sub) + f, "utf8"));
    return [d.metadata.id, d];
  }));
const library = load("modes");
const devices = load("devices");
/** The interface profile every resolution uses (ADR-012): shared gestures, keys and on-screen controls. */
const ui = load("interfaces").standard;
const raw = (id: string) => library[id].spec;
const wpm120 = { apiVersion: "reading.local/v0alpha1", kind: "PreferenceLayer", metadata: { id: "wpm-120" }, spec: { timing: { params: { wpm: 120 } } } };

const resolve = (composition: Composition, device = devices.desktop, preferences?: unknown, policies?: PolicyRegistry) =>
  resolveComposition({ interfaceProfile: ui, composition, library, device, ...(preferences ? { preferences } : {}), ...(policies ? { policies } : {}) });
// R3.1b oracle change (F-AUD-6): the inline magnifier is reserved; test 6 needs a policy that executes where the device
// allows it, so it uses a registry in which the inline magnifier is treated as implemented.
const IMPLEMENTED_INLINE = new PolicyRegistry(new PolicyRegistry().all().map(({ status, ...d }) => (d.name === "layout.inline-magnify" ? d : { ...d, ...(status ? { status } : {}) })));

describe("R2.1–R2.3 composition (ADR-011)", () => {
  // Oracle change (O27 A; r32b-notes §oracle changes): was "same id, same effective hash". An unmodified composition now
  // executes its lowered v0alpha2 representation, so its recorded hash (which also covers provenance, `resolvedFrom`)
  // differs for presets that inherit. What executes is asserted unchanged: same id and the same effective spec.
  it("a composition that overrides nothing is its base preset (same id, same executed configuration)", async () => {
    for (const id of ["conventional", "phrase", "rsvp-word", "paced-sentence"]) {
      const c = await resolve({ base: id });
      const p = await resolveConfiguration({ interfaceProfile: ui, modeId: id, library, device: devices.desktop });
      expect(c.id).toBe(id);
      expect(c.resolution.effective.spec).toEqual(p.effective.spec);
    }
  });

  it("1. changing presentation preserves progression and speed (and the preferred speed)", async () => {
    const before = await resolve({ base: "rsvp-word" }, devices.desktop, wpm120);
    const after = await resolve({ base: "rsvp-word", presentation: "phrase" }, devices.desktop, wpm120);
    const e = after.resolution.effective.spec;
    // Presentation now phrase's: paginated layout, phrase's emphasis rules, sentence context with one before.
    expect(e.presentation.layout.policy).toBe(raw("phrase").presentation.layout.policy);
    expect(Object.keys(e.presentation.emphasis).sort()).toEqual(Object.keys(raw("phrase").presentation.emphasis).sort());
    expect(e.context).toMatchObject(raw("phrase").context);
    // Progression, speed, focus and navigation unchanged.
    expect(e.timing).toEqual(before.resolution.effective.spec.timing);
    expect(e.timing.params.wpm).toBe(120);
    expect(e.selection).toEqual(before.resolution.effective.spec.selection);
    expect(e.navigation).toEqual(before.resolution.effective.spec.navigation);
    const prog = (s: typeof e) => Object.values(s.interaction.bindings).filter(isProgressionBinding).map((b) => `${b.trigger}>${b.action}`).sort();
    expect(prog(e)).toEqual(prog(before.resolution.effective.spec));
  });

  it("1. (F-R1-1) automatic pacing survives a change of presentation in either direction", async () => {
    for (const [base, presentation] of [["rsvp-word", "conventional"], ["paced-phrase", "rsvp-word"], ["paced-sentence", "magnified-pane"]] as const) {
      const r = await resolve({ base, presentation });
      expect([base, presentation, r.resolution.effective.spec.timing.automatic]).toEqual([base, presentation, true]);
    }
  });

  it("2. changing progression preserves presentation, focus and navigation", async () => {
    const before = await resolve({ base: "magnified-pane" });
    const after = await resolve({ base: "magnified-pane", progression: "paced-phrase" });
    const [b, a] = [before.resolution.effective.spec, after.resolution.effective.spec];
    expect(a.presentation).toEqual(b.presentation);
    expect(a.context).toEqual(b.context);
    expect(a.selection).toEqual(b.selection);
    expect(a.navigation).toEqual(b.navigation);
    expect(a.timing).toMatchObject({ policy: raw("paced-phrase").timing.policy, automatic: true });
    // And back to a manual preset's progression. R3.2b oracle change (O21 A1, U13): progression stays available (was:
    // automatic false and every progression binding gone); playback starts only from the on-screen control, and the
    // legacy clock binding is gone everywhere.
    const manual = await resolve({ base: "rsvp-word", progression: "phrase" });
    const spec = manual.resolution.effective.spec;
    expect([spec.timing.automatic, spec.progression.automatic, spec.interaction.playbackStart]).toEqual([true, "enabled", "controls-only"]);
    const starts = Object.values(spec.interaction.bindings).filter((b) => isProgressionBinding(b) && b.action === "playback.resume").map((b) => b.trigger);
    expect(starts).toEqual(["control.playPause"]);
    expect(Object.values(spec.interaction.bindings).some((b) => b.trigger === "clock.unitEnd")).toBe(false);
  });

  it("3. changing focus does not change navigation granularity", async () => {
    const r = await resolve({ base: "phrase", focus: "sentence" });
    expect(r.resolution.effective.spec.selection.focusUnit).toBe("sentence");
    expect(r.resolution.effective.spec.navigation.step).toBe(raw("phrase").navigation.step);
    const n = await resolve({ base: "phrase", navigation: "sentence" });
    expect(n.resolution.effective.spec.selection.focusUnit).toBe(raw("phrase").selection.focusUnit);
  });

  it("4. resetting one setting leaves the other overrides intact", async () => {
    const c: Composition = { base: "rsvp-word", presentation: "phrase", focus: "phrase", navigation: "sentence", progression: "paced-phrase" };
    for (const d of ["presentation", "focus", "navigation", "progression"] as const) {
      const r = resetDimension(c, d);
      expect(r[d]).toBeUndefined();
      for (const other of ["presentation", "focus", "navigation", "progression"] as const) if (other !== d) expect(r[other]).toBe(c[other]);
    }
    const reset = await resolve(resetDimension(c, "presentation"));
    const spec = reset.resolution.effective.spec;
    expect(spec.presentation.layout.policy).toBe(raw("rsvp-word").presentation.layout.policy); // the base's again
    expect([spec.selection.focusUnit, spec.navigation.step]).toEqual(["phrase", "sentence"]); // untouched
  });

  it("5. saving and reopening a custom preset reproduces its effective configuration", async () => {
    const c: Composition = { base: "phrase", progression: "rsvp-word", focus: "word" };
    const saved = await resolve(c);
    const stored = JSON.parse(JSON.stringify({ composition: saved.composition, effectiveHash: saved.resolution.effectiveHash }));
    const reopened = await resolve(stored.composition);
    expect([reopened.id, reopened.resolution.effectiveHash]).toEqual([saved.id, stored.effectiveHash]);
    // Field order and empty overrides do not change identity.
    expect(await compositionId({ focus: "word", progression: "rsvp-word", base: "phrase", presentation: "" } as Composition)).toBe(saved.id);
    // The configuration's name says what it is made of.
    expect(reopened.resolution.effective.metadata.name).toBe("phrase · modified (focus: word, progression: rsvp-word)");
  });

  it("6. a device fallback never overwrites the requested composition", async () => {
    const c: Composition = { base: "phrase", presentation: "magnified-inline" };
    const eink = await resolve(c, devices["eink-touch"], undefined, IMPLEMENTED_INLINE);
    expect(eink.composition).toEqual(c); // the request as made
    expect(eink.resolution.effective.spec.presentation.layout.policy).toBe(raw("magnified-inline").presentation.layout.fallback.policy);
    expect(eink.resolution.report.some((r) => r.source === "capability-fallback")).toBe(true);
    const desktop = await resolve(eink.composition, devices.desktop, undefined, IMPLEMENTED_INLINE); // the same request on a capable device
    expect(desktop.resolution.effective.spec.presentation.layout.policy).toBe(raw("magnified-inline").presentation.layout.policy);
    expect(desktop.id).toBe(eink.id); // one composition, two effective configurations
    expect(desktop.resolution.effectiveHash).not.toBe(eink.resolution.effectiveHash);
  });

  // R3.2b oracle change (O21 A1, O27 §4): a manual preset is idle intent with progression enabled, not disabled
  // progression. Starting at manual phrase is "paused" (Play available, was "manual"), and a change while playing to a
  // composition whose progression comes from a manual preset keeps playing at that preset's retained default speed
  // (was "manual": nothing runs). Only an explicit `progression.automatic: disabled` stops it (system pause). Recorded as
  // finding F-R32B-1: the legacy composition's "by hand" progression no longer means "no automatic progression".
  it("7. configuration changes never start playback; a change while playing keeps playing unless progression is disabled", async () => {
    const base = await readingContext();
    const compose = async (c: Composition) => {
      const r = await resolve(c);
      return [r.id, { ...toModeConfig(r.resolution.effective), effectiveHash: r.resolution.effectiveHash }] as const;
    };
    const entries = await Promise.all([{ base: "phrase" }, { base: "phrase", progression: "paced-phrase" }, { base: "rsvp-word", presentation: "phrase" }, { base: "rsvp-word", progression: "phrase" }].map(compose));
    const ctx: ReadingContext = { ...base, modes: Object.fromEntries(entries) };
    const [manualId, pacedId, rsvpPhraseId, rsvpManualId] = entries.map(([id]) => id);
    const clock = new FakeClock();
    const s = new ReadingSession(ctx, initialState(ctx, manualId!), undefined, { now: () => clock.now() });
    new Scheduler(schedulerPort(s), clock);
    expect(s.playback).toBe("paused");
    s.dispatch({ type: "mode.switch", payload: { configuration: pacedId } }); // idle → another configuration: paused, not playing
    expect(s.playback).toBe("paused");
    clock.advance(10_000);
    expect(s.state.progress.start).toBe(0);
    s.dispatch({ type: "playback.resume" });
    s.dispatch({ type: "mode.switch", payload: { configuration: rsvpPhraseId } }); // automatic → automatic: the reader's choice stands
    expect(s.playback).toBe("playing");
    s.dispatch({ type: "mode.switch", payload: { configuration: rsvpManualId } }); // a manual preset's progression: still playing
    expect([s.playback, (ctx.modes[rsvpManualId!]!.timing!.params as { wpm: number }).wpm]).toEqual(["playing", 250]);
    const off = { ...ctx.modes[rsvpManualId!]!, id: "off", progression: { ...ctx.modes[rsvpManualId!]!.progression!, automatic: "disabled" as const } };
    s.replaceContext({ ...s.ctx, modes: { ...s.ctx.modes, off } }, "disabled variant");
    s.dispatch({ type: "mode.switch", payload: { configuration: "off" } }); // explicitly disabled: a system pause
    expect([s.state.intent, s.playback]).toEqual(["idle", "manual"]);
  });

  it("a combination that breaks a guarantee is refused with the resolver's reasons; an unknown source is refused", async () => {
    await expect(resolve({ base: "phrase", focus: "no-such-layer" })).rejects.toBeInstanceOf(ConfigurationError);
    expect(() => composeMode(library, { base: "phrase", presentation: "nope" }, "x", "x")).toThrow(/unknown preset "nope"/);
  });

  it("review 1: manual progression for a paced preset restores its forward tap; without any forward input it is refused", async () => {
    const r = await resolve({ base: "paced-phrase", progression: "phrase" });
    const tapRight = Object.values(r.resolution.effective.spec.interaction.bindings).find((b) => b.trigger === "tap.right");
    expect(tapRight).toEqual(ui.spec.bindings.tapNext); // since ADR-012 the profile's: the right tap is "next" everywhere
    // rsvp-word with manual progression: the profile's forward inputs serve it on both devices (F-R1-7).
    await expect(resolve({ base: "rsvp-word", progression: "phrase" })).resolves.toBeTruthy();
    await expect(resolve({ base: "rsvp-word", progression: "phrase" }, devices["eink-touch"])).resolves.toBeTruthy();
    // Without any pointer forward input (tap, swipe, control), E Ink has no way forward and is refused.
    const noForward = structuredClone(ui);
    for (const k of ["tapNext", "swipeNext", "controlNext"]) delete noForward.spec.bindings[k];
    await expect(resolveComposition({ interfaceProfile: noForward, composition: { base: "rsvp-word", progression: "phrase" }, library, device: devices["eink-touch"] })).rejects.toThrow(/no forward step is reachable/);
  });

  it("review 8: an override that changes nothing is dropped, so equivalent compositions are one configuration", async () => {
    for (const c of [{ base: "rsvp-word", presentation: "rsvp-word" }, { base: "phrase", focus: raw("phrase").selection.focusUnit }, { base: "paced-sentence", progression: "paced-phrase" }] as Composition[]) {
      const r = await resolve(c);
      expect([c, r.id]).toEqual([c, c.base]);
    }
  });

  it("review 9a: focus owns the whole selection (a base count does not leak into another unit)", () => {
    const lib = structuredClone(library);
    lib.phrase.spec.selection = { focusUnit: "phrase", count: 3 };
    expect(composeMode(lib, { base: "phrase", focus: "sentence" }, "x", "x").spec.selection).toEqual({ focusUnit: "sentence" });
  });
});

