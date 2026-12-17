// R2.4 interface profiles (ADR-012). Expected values come from the profile and preset files, the fixture's
// phrase layer and the ADR's reachability table, not from the resolver under test.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  appliesIn, type ConfigResolution, ConfigurationError, initialState, type ModeConfig, type PlaybackStatus, type ReadingContext, ReadingSession, replayJournal,
  resolveComposition, resolveConfiguration, toModeConfig, validateMode, ActionRegistry, WPM_V2_DEFAULTS,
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
const ui = load("interfaces").standard;
const PRESETS = Object.keys(library);
const clone = <T>(v: T): T => structuredClone(v);

const resolve = (modeId: string, opts: { device?: string; ui?: unknown; lib?: Record<string, unknown> } = {}) =>
  resolveConfiguration({ modeId, library: opts.lib ?? library, device: devices[opts.device ?? "desktop"], interfaceProfile: opts.ui ?? ui });
const messages = async (p: Promise<unknown>): Promise<string[]> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof ConfigurationError) return e.issues.map((i) => i.message);
    throw e;
  }
  return [];
};
const statesOf = (r: ConfigResolution): PlaybackStatus[] => (r.effective.spec.timing.automatic ? ["playing", "paused"] : ["manual"]);
/** The action a trigger sends in a state, read from the effective bindings. */
const actionFor = (r: ConfigResolution, trigger: string, state: PlaybackStatus) =>
  Object.values(r.effective.spec.interaction.bindings).filter((b) => b.trigger === trigger && appliesIn(b, state)).map((b) => b.action);

describe("R2.4 interface profiles (ADR-012)", () => {
  it("1. F-R1-7: in every preset, on every device and in every state, the right tap and the Next control mean next", async () => {
    for (const device of Object.keys(devices)) {
      for (const id of PRESETS) {
        const r = await resolve(id, { device });
        for (const s of statesOf(r)) {
          expect([id, device, s, actionFor(r, "tap.right", s)]).toEqual([id, device, s, ["nav.next"]]);
          expect([id, device, s, actionFor(r, "control.next", s)]).toEqual([id, device, s, ["nav.next"]]);
          expect([id, device, s, actionFor(r, "tap.left", s)]).toEqual([id, device, s, ["nav.previous"]]);
        }
      }
    }
  });

  it("1b. no preset file binds a physical input to playback: progression owns only its clock", () => {
    for (const [id, doc] of Object.entries(library)) {
      for (const b of Object.values(doc.spec.interaction?.bindings ?? {}) as Array<{ trigger: string; action: string }>) {
        if (b.action.startsWith("playback.")) throw new Error(`${id} binds ${b.trigger} to ${b.action}`);
      }
    }
  });

  it("2. one trigger under disjoint states: pause while playing, resume while paused; overlapping states are refused", async () => {
    const r = await resolve("paced-phrase");
    for (const t of ["tap.center", "key.Space", "control.playPause"]) {
      expect(actionFor(r, t, "playing")).toEqual(["playback.pause"]);
      expect(actionFor(r, t, "paused")).toEqual(["playback.resume"]);
    }
    const overlapping = clone(ui);
    delete overlapping.spec.bindings.tapPause.when; // now applies in every state, including paused
    expect(await messages(resolve("paced-phrase", { ui: overlapping }))).toContain('trigger "tap.center" already bound by "tapPause" in an overlapping playback state');
  });

  it("2b. through the engine: the centre tap toggles playback and the right tap steps one phrase, also while playing", async () => {
    const base = await readingContext();
    const r = await resolve("paced-phrase");
    const ctx: ReadingContext = { ...base, modes: { "paced-phrase": { ...toModeConfig(r.effective), effectiveHash: r.effectiveHash } } };
    const phrases = base.layers.phrase!.spans;
    let t = 0;
    const s = new ReadingSession(ctx, initialState(ctx, "paced-phrase"), undefined, { now: () => t++ });
    expect(s.playback).toBe("paused");
    s.input("tap.right");
    expect([s.state.progress.start, s.playback]).toEqual([phrases[1]!.start, "paused"]); // next, not resume (F-R1-7)
    s.input("tap.center");
    expect(s.playback).toBe("playing");
    s.input("tap.right");
    expect([s.state.progress.start, s.playback]).toEqual([phrases[2]!.start, "playing"]);
    s.input("key.Space");
    expect(s.playback).toBe("paused");
    s.input("control.playPause");
    expect(s.playback).toBe("playing");
    s.input("control.previous");
    expect(s.state.progress.start).toBe(phrases[1]!.start);
    // 6. The session replays without divergence; the journal names the triggers the reader used.
    const replay = replayJournal(s.journal, ctx);
    expect(replay).toMatchObject({ divergences: [], problems: [] });
    expect(replay.state).toEqual(s.state);
    expect(s.journal.entries.map((e) => (e.kind === "action" && e.source.kind === "input" ? e.source.trigger : null)).filter(Boolean))
      .toEqual(["tap.right", "tap.center", "tap.right", "key.Space", "control.playPause", "control.previous"]);
  });

  // R3.2b oracle change (O21 A1, U13, O27 §4): a manual preset can play, started only by the on-screen control
  // (interaction.playbackStart: controls-only). Was: every playback binding left out as inapplicable. Now the shortcuts
  // that would *start* playback are left out and reported inactive; the pause bindings and the control are kept.
  it("2c. under a manual preset only the on-screen control starts playback; shortcuts that would start it are reported inactive", async () => {
    const r = await resolve("phrase");
    const playback = Object.entries(r.effective.spec.interaction.bindings).filter(([, b]) => b.action.startsWith("playback.")).map(([id]) => id).sort();
    expect(playback).toEqual(["controlPause", "controlResume", "spacePause", "tapPause"]);
    const left = r.report.filter((e) => e.source === "inactive").map((e) => e.path.split(".").at(-1)).sort();
    expect(left).toEqual(["enterResume", "spaceResume", "tapResume"]);
    const base = await readingContext();
    const ctx: ReadingContext = { ...base, modes: { phrase: { ...toModeConfig(r.effective), effectiveHash: r.effectiveHash } } };
    const s = new ReadingSession(ctx, initialState(ctx, "phrase"));
    expect(s.input("tap.center")).toBeNull(); // paused: the centre tap does not start playback
    expect(s.input("key.Space")).toBeNull();
    expect(s.input("control.playPause")).toMatchObject({ status: "applied" });
    expect(s.playback).toBe("playing");
    expect(s.input("tap.center")).toMatchObject({ status: "applied" }); // playing: it pauses
    expect(s.playback).toBe("paused");
  });

  it("3. reachability per state: each required action needs an on-screen control; devices that cannot use one refuse", async () => {
    // From the ADR's table: manual needs back and forward; automatic needs back (both states), pause, resume.
    const cases: Array<[string, string, string]> = [
      ["controlNext", "phrase", 'a forward step (nav.next, manual) has no on-screen control on device "desktop": keys, switches and tap zones may not be the only way (ADR-012)'],
      ["controlPause", "rsvp-word", 'pause (playback.pause, playing) has no on-screen control on device "desktop": keys, switches and tap zones may not be the only way (ADR-012)'],
      ["controlResume", "rsvp-word", 'resume (playback.resume, paused) has no on-screen control on device "desktop": keys, switches and tap zones may not be the only way (ADR-012)'],
    ];
    for (const [without, mode, message] of cases) {
      const p = clone(ui);
      delete p.spec.bindings[without];
      expect([without, await messages(resolve(mode, { ui: p }))]).toEqual([without, [message]]);
    }
    // R3.2b oracle change (O21 A1): phrase can play, so its backward step needs a control in every state it has (was:
    // manual only), and a profile without the pause control no longer serves it (was: pause not required).
    const noBack = clone(ui);
    delete noBack.spec.bindings.controlPrevious;
    expect((await messages(resolve("phrase", { ui: noBack }))).sort()).toEqual(["manual", "paused", "playing"].map((st) => `a backward step (nav.previous, ${st}) has no on-screen control on device "desktop": keys, switches and tap zones may not be the only way (ADR-012)`));
    const noPause = clone(ui);
    delete noPause.spec.bindings.controlPause;
    expect(await messages(resolve("phrase", { ui: noPause }))).toEqual(['pause (playback.pause, playing) has no on-screen control on device "desktop": keys, switches and tap zones may not be the only way (ADR-012)']);
    // A device with neither pointer nor keyboard cannot use any control: everything is unreachable.
    const none = clone(devices["eink-touch"]);
    none.metadata.id = "no-input";
    none.spec.capabilities["input.pointer"] = false;
    const m = await messages(resolveConfiguration({ modeId: "rsvp-word", library, device: none, interfaceProfile: ui }));
    expect(m).toEqual(expect.arrayContaining([
      'no backward path is reachable with the inputs of device "no-input"',
      'pause is not reachable with the inputs of device "no-input"',
      'resume is not reachable with the inputs of device "no-input"',
    ]));
  });

  it("3b. controls work with a pointer or a keyboard: a keyboard-only device keeps them", async () => {
    const keyboardOnly = clone(devices.desktop);
    keyboardOnly.metadata.id = "keyboard-only";
    keyboardOnly.spec.capabilities["input.pointer"] = false;
    const r = await resolveConfiguration({ modeId: "rsvp-word", library, device: keyboardOnly, interfaceProfile: ui });
    expect(actionFor(r, "control.playPause", "playing")).toEqual(["playback.pause"]);
    expect(actionFor(r, "tap.right", "paused")).toEqual([]); // dropped: no pointer
  });

  it("4. a mode cannot take a profile input or reuse a profile binding id", async () => {
    const lib = clone(library);
    lib["paced-phrase"].spec.interaction.bindings.fwd = { trigger: "tap.right", action: "playback.resume" }; // the old F-R1-7 binding
    expect(await messages(resolve("paced-phrase", { lib }))).toContain('trigger "tap.right" already bound by "fwd"'); // reported on the profile's tapNext, which comes second
    const lib2 = clone(library);
    lib2.phrase.spec.interaction.bindings.tapNext = { trigger: "key.n", action: "nav.next" };
    expect(await messages(resolve("phrase", { lib: lib2 }))).toContain('binding id "tapNext" is also defined by interface profile "standard"');
  });

  it("5. composition keeps the profile: pacing added to phrase changes no input except adding pause and resume", async () => {
    const manual = await resolve("phrase");
    const paced = await resolveComposition({ composition: { base: "phrase", progression: "rsvp-word" }, library, device: devices.desktop, interfaceProfile: ui });
    for (const t of ["tap.right", "tap.left", "key.ArrowRight", "key.ArrowLeft", "control.next", "control.previous"]) {
      expect([t, actionFor(paced.resolution, t, "paused")]).toEqual([t, actionFor(manual, t, "manual")]);
    }
  });

  it("identity: the profile is recorded in the effective configuration and in the requested hash", async () => {
    const a = await resolve("phrase");
    expect(a.effective.resolvedFrom.interface).toBe("standard");
    const other = clone(ui);
    other.metadata.id = "other";
    const b = await resolve("phrase", { ui: other });
    expect(b.requestedHash).not.toBe(a.requestedHash);
    // R3.2b oracle change (O21 A1): without a profile, phrase (which can now play) first lacks a pause binding (was: the
    // forward control was the first missing requirement).
    const none = await messages(resolveConfiguration({ modeId: "phrase", library, device: devices.desktop }));
    expect(none).toContain("automatic progression requires a binding to playback.pause");
  });

  it("review 1: a way back from an excursion is required, with a control, in the state an excursion leaves", async () => {
    const noControl = clone(ui);
    delete noControl.spec.bindings.controlReturn;
    // R3.2b oracle change (O21 A1): an excursion in phrase now leaves it paused, not manual.
    expect(await messages(resolve("phrase", { ui: noControl }))).toEqual(['a way back from an excursion (nav.return, paused) has no on-screen control on device "desktop": keys, switches and tap zones may not be the only way (ADR-012)']);
    expect(await messages(resolve("rsvp-word", { ui: noControl }))).toEqual(['a way back from an excursion (nav.return, paused) has no on-screen control on device "desktop": keys, switches and tap zones may not be the only way (ADR-012)']);
    const none = clone(noControl);
    delete none.spec.bindings.keyReturn;
    expect(await messages(resolve("phrase", { ui: none }))).toContain('no way back from an excursion (nav.return) is reachable with the inputs of device "desktop"');
  });

  it("review 2: controls are a closed set, and a control sends only the action its name says", async () => {
    const odd = clone(ui);
    odd.spec.bindings.extra = { trigger: "control.zzz", action: "nav.previous" };
    expect(await messages(resolve("phrase", { ui: odd }))).toEqual(['unknown trigger "control.zzz"']);
    const lying = clone(ui);
    lying.spec.bindings.controlNext = { trigger: "control.next", action: "nav.previous" };
    expect(await messages(resolve("phrase", { ui: lying }))).toEqual(['control "control.next" can only send nav.next, not nav.previous']);
  });

  // R3.2b oracle change (r3-spec 04 §7, R3-F5): the clock binding is superseded at upgrade; one that could never have
  // advanced is still refused, by stage two, with its own reason (was: "automatic timing needs a binding for clock.unitEnd").
  it("review 5: a legacy clock binding that never applies while playing is refused", async () => {
    const lib = clone(library);
    lib["paced-phrase"].spec.interaction.bindings.tick.when = ["paused"];
    expect(await messages(resolve("paced-phrase", { lib }))).toEqual(["clock.unitEnd is bound only outside playing, so the legacy timeline could never advance"]);
  });

  it("review 6: a clash caused by a preference is attributed to the preference layer", async () => {
    const pref = { apiVersion: "reading.local/v0alpha1", kind: "PreferenceLayer", metadata: { id: "my-taps" }, spec: { interaction: { bindings: { r: { trigger: "tap.right", action: "playback.resume" } } } } };
    try {
      await resolveConfiguration({ modeId: "paced-phrase", library, device: devices.desktop, interfaceProfile: ui, preferences: pref });
      throw new Error("expected a ConfigurationError");
    } catch (e) {
      expect((e as ConfigurationError).issues).toContainEqual(expect.objectContaining({ source: "preferences:my-taps", message: 'trigger "tap.right" already bound by "r"' }));
    }
  });

  it("review 8: replay refuses an input entry whose trigger was not bound to that action in that state", async () => {
    const base = await readingContext();
    const r = await resolve("paced-phrase");
    const ctx: ReadingContext = { ...base, modes: { "paced-phrase": toModeConfig(r.effective) } };
    let t = 0;
    const s = new ReadingSession(ctx, initialState(ctx, "paced-phrase"), undefined, { now: () => t++ });
    s.input("tap.center"); // resume (paused)
    s.input("tap.center"); // pause (playing)
    expect(replayJournal(s.journal, ctx).problems).toEqual([]);
    const forged = clone(s.journal);
    const second = forged.entries[1]!;
    if (second.kind !== "action") throw new Error("expected an action entry");
    second.source = { kind: "input", trigger: "tap.right" }; // tap.right never sends pause
    expect(replayJournal(forged, ctx).problems).toEqual(['entry 1: input "tap.right" is not bound to playback.pause in configuration "paced-phrase" while playing']);
  });

  it("validateMode (engine check) allows one trigger only under disjoint states", async () => {
    const ctx = await readingContext();
    const registry = new ActionRegistry();
    const base: ModeConfig = { id: "m", focus: { layer: "phrase" }, context: { layer: "sentence", before: 0, after: 0 }, navigation: { step: "phrase" }, timing: { policy: "timing.wpm", version: "2", params: { ...WPM_V2_DEFAULTS } }, progression: { automatic: "enabled", advance: { unit: "phrase", count: 1, stopAt: "none" } }, bindings: {
      back: { trigger: "tap.left", action: "nav.previous" },
      p: { trigger: "tap.center", action: "playback.pause", when: ["playing"] },
      r: { trigger: "tap.center", action: "playback.resume", when: ["paused"] },
    } };
    expect(validateMode(base, ctx, registry)).toEqual([]);
    const clash = { ...base, bindings: { ...base.bindings, r: { trigger: "tap.center", action: "playback.resume", when: ["paused", "playing"] as PlaybackStatus[] } } };
    expect(validateMode(clash, ctx, registry)).toEqual(['binding "r": trigger "tap.center" is bound twice']);
  });
});

beforeAll(() => {
  expect(PRESETS.length).toBe(7);
});
