// M3: configuration resolution and serialisation (A10, A13 + review checklist).
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  canonicalJson, ConfigurationError, type ConfigResolution, exportDocument, initialState, mergeModeSpec, type ModeSpec, paragraphLayer, phraseLayer,
  PolicyRegistry, type ReadingContext, ReadingSession, resolveConfiguration, sentenceLayer, toModeConfig, wordLayer,
} from "../src/index.js";
import { cpOffsetOf, ingestFixture } from "./helpers.js";

const dir = (sub: string) => fileURLToPath(new URL(`../../../configurations/${sub}/`, import.meta.url));
const load = (sub: string) =>
  Object.fromEntries(readdirSync(dir(sub)).map((f) => {
    const doc = JSON.parse(readFileSync(dir(sub) + f, "utf8"));
    return [doc.metadata.id as string, doc];
  }));

const library = load("modes");
const devices = load("devices");
/** The interface profile every resolution uses (ADR-012): shared gestures, keys and on-screen controls. */
const ui = load("interfaces").standard;
const prefs = load("preferences");
const clone = <T>(v: T): T => structuredClone(v);

/** The standard profile without the named bindings (ADR-012: inputs live in the profile, not in modes). */
const uiWithout = (...ids: string[]) => {
  const p = clone(ui);
  for (const id of ids) delete p.spec.bindings[id];
  return p;
};

// R3.1b oracle change (F-AUD-6, r3-spec 03 §5): the inline magnifier is now `reserved` and never executes. The tests
// below that need a policy which executes where the device allows it use `IMPLEMENTED_INLINE`, a registry in which it
// is treated as implemented, so they keep checking what they were written for (device reasons, ITT, merging).
const IMPLEMENTED_INLINE = new PolicyRegistry(new PolicyRegistry().all().map(({ status, ...d }) => (d.name === "layout.inline-magnify" ? d : { ...d, ...(status ? { status } : {}) })));
async function resolve(modeId: string, opts: { device?: string; preferences?: unknown; lib?: Record<string, unknown>; ui?: unknown; policies?: PolicyRegistry } = {}) {
  return resolveConfiguration({ interfaceProfile: opts.ui ?? ui, modeId, library: opts.lib ?? library, device: devices[opts.device ?? "desktop"], ...(opts.preferences ? { preferences: opts.preferences } : {}), ...(opts.policies ? { policies: opts.policies } : {}) });
}

async function issuesOf(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    if (e instanceof ConfigurationError) return e.issues;
    throw e;
  }
  throw new Error("expected a ConfigurationError");
}

/** Recursively reverse key order: same JSON meaning, different text. */
function reorder(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(reorder);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, reorder(x)]));
  return v;
}

describe("the shipped configurations", () => {
  it.each(Object.keys(library))("%s resolves on desktop", async (id) => {
    const r = await resolve(id);
    expect(r.effectiveHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("A10 requested → effective, with a resolution report", () => {
  it("inline magnification degrades to the stable pane on E Ink, and says why", async () => {
    const r = await resolve("magnified-inline", { device: "eink-touch", policies: IMPLEMENTED_INLINE });
    expect(r.effective.spec.presentation.layout.policy).toBe("layout.focus-panel");
    const entry = r.report.find((e) => e.path === "presentation.layout")!;
    expect(entry).toMatchObject({ source: "capability-fallback", requested: "layout.inline-magnify@1", effective: "layout.focus-panel@1" });
    expect(entry.reason).toMatch(/display\.refresh must be fast \(device: slow\)/);
  });

  it("animated emphasis becomes static, and keyboard bindings are dropped, each reported", async () => {
    const r = await resolve("magnified-inline", { device: "eink-touch" });
    expect(r.effective.spec.presentation.emphasis.focus!.transition).toBe("instant");
    expect(r.report).toContainEqual(expect.objectContaining({ path: "presentation.emphasis.focus.transition", requested: "animated", effective: "instant", source: "capability-fallback" }));
    const dropped = r.report.filter((e) => e.source === "capability-drop").map((e) => e.path);
    // Keys come from the interface profile (ADR-012) and from the mode (sentBack); E Ink has no keyboard.
    // R3.2b oracle change (O21 A1, U13): magnified-inline can play, so the profile's playback keys are dropped too, the
    // centre-tap resume is inactive (only the on-screen control starts playback) and pause/resume controls are kept.
    expect(dropped.sort()).toEqual(["enterResume", "keyNext", "keyPrevious", "keyReturn", "pageDown", "pageUp", "sentBack", "spacePause", "spaceResume"].map((k) => `interaction.bindings.${k}`));
    expect(r.report.filter((e) => e.source === "inactive").map((e) => e.path)).toEqual(["interaction.bindings.tapResume"]);
    expect(Object.keys(r.effective.spec.interaction.bindings).sort()).toEqual(["controlNext", "controlPause", "controlPrevious", "controlResume", "controlReturn", "swipeNext", "swipePrevious", "tapNext", "tapPause", "tapPrevious"]);
  });

  it("records assigned and effective identities separately (ITT)", async () => {
    const desktop = await resolve("magnified-inline", { policies: IMPLEMENTED_INLINE });
    const eink = await resolve("magnified-inline", { device: "eink-touch", policies: IMPLEMENTED_INLINE });
    expect(desktop.requestedHash).toBe(eink.requestedHash); // same assignment…
    expect(desktop.effectiveHash).not.toBe(eink.effectiveHash); // …different experience
    expect(desktop.effective.spec.presentation.layout.policy).toBe("layout.inline-magnify");
  });

  it("R3.1b: the reserved inline magnifier never executes, even on a capable device, and the report says it is reserved", async () => {
    const r = await resolve("magnified-inline");
    expect(r.effective.spec.presentation.layout.policy).toBe("layout.focus-panel");
    const entry = r.report.find((e) => e.path === "presentation.layout")!;
    expect(entry).toMatchObject({ source: "reserved", status: "reserved", requested: "layout.inline-magnify@1", effective: "layout.focus-panel@1" });
    expect(entry.reason).toMatch(/reserved: not implemented/);
  });

  it("a known feature that is unavailable with no declared fallback fails explicitly", async () => {
    const lib = clone(library);
    delete lib["magnified-inline"].spec.presentation.layout.fallback;
    const issues = await issuesOf(resolve("magnified-inline", { device: "eink-touch", lib }));
    expect(issues).toContainEqual(expect.objectContaining({ stage: "capability", message: expect.stringMatching(/no usable fallback/) }));
  });
});

describe("checklist: invalid configurations are rejected, never rescued by fallback", () => {
  it("rejects unknown properties", async () => {
    const lib = clone(library);
    lib.phrase.spec.selection.focusUnitt = "word";
    const issues = await issuesOf(resolve("phrase", { lib }));
    expect(issues).toContainEqual(expect.objectContaining({ stage: "schema", message: 'unknown property "focusUnitt"' }));
  });

  it("rejects unknown actions, triggers and policy identifiers", async () => {
    const lib = clone(library);
    lib.phrase.spec.interaction.bindings.warp = { trigger: "tap.center", action: "nav.warp" };
    lib.phrase.spec.interaction.bindings.odd = { trigger: "tap.middle", action: "nav.next" };
    lib.phrase.spec.presentation.layout = { policy: "layout.scrolly", version: "1" };
    const msgs = (await issuesOf(resolve("phrase", { lib }))).map((i) => i.message).join("\n");
    expect(msgs).toMatch(/unknown action "nav.warp"/);
    expect(msgs).toMatch(/unknown trigger "tap.middle"/);
    expect(msgs).toMatch(/unknown layout policy "layout.scrolly@1"/);
  });

  it("rejects an invalid fallback even when the primary would have worked", async () => {
    const lib = clone(library);
    lib["magnified-inline"].spec.presentation.layout.fallback = { policy: "layout.nope", version: "1" };
    const issues = await issuesOf(resolve("magnified-inline", { lib })); // desktop: primary is fine
    expect(issues).toContainEqual(expect.objectContaining({ stage: "semantic", message: expect.stringMatching(/layout\.nope/) }));
  });

  it("detects circular and missing references", async () => {
    const lib = clone(library);
    lib.phrase.spec.extends = "magnified-inline";
    const circular = await issuesOf(resolve("magnified-inline", { lib }));
    expect(circular[0]).toMatchObject({ stage: "reference", message: expect.stringMatching(/circular reference: magnified-inline → magnified-pane → phrase → magnified-inline/) });
    const lib2 = clone(library);
    lib2["magnified-pane"].spec.extends = "ghost";
    expect((await issuesOf(resolve("magnified-pane", { lib: lib2 })))[0]!.message).toMatch(/unknown configuration "ghost"/);
  });

  it("validates parameters against their supported ranges", async () => {
    const lib = clone(library);
    lib["magnified-pane"].spec.presentation.layout.params = { panelScale: 9, panelPosition: "left" };
    const msgs = (await issuesOf(resolve("magnified-pane", { lib }))).map((i) => `${i.path} ${i.message}`).join("\n");
    expect(msgs).toMatch(/panelScale must be within \[1, 4\] \(got 9\)/);
    expect(msgs).toMatch(/panelPosition must be one of top, after, center/); // R3.1b: "after" added, "center" its alias
  });

  it("a child that switches policy replaces the inherited reference instead of merging its parameters", async () => {
    const r = await resolve("magnified-inline", { policies: IMPLEMENTED_INLINE });
    expect(r.effective.spec.presentation.layout).toEqual({ policy: "layout.inline-magnify", version: "1", params: { scale: 1.6, maxLineLengthCh: 66 } });
    // Same policy in the child: parameters merge as usual.
    const lib = clone(library);
    lib["magnified-pane"].spec.presentation.layout = { policy: "layout.focus-panel", version: "1", params: { panelPosition: "center" } };
    lib.phrase.spec.presentation.layout = { policy: "layout.focus-panel", version: "1", params: { panelScale: 3 } };
    const m = await resolve("magnified-pane", { lib });
    // R3.1b oracle change (F-AUD-16, r15): "center" is accepted as the alias of "after", and the report says so.
    expect(m.effective.spec.presentation.layout.params).toMatchObject({ panelScale: 3, panelPosition: "after" });
    expect(m.report).toContainEqual(expect.objectContaining({ path: "presentation.layout.params.panelPosition", requested: "center", effective: "after", source: "alias", status: "resolved" }));
  });

  it("switching policy also drops the inherited fallback and requirements", async () => {
    const lib = clone(library);
    // Base declares a fallback and a requirement for its own policy…
    lib["magnified-pane"].spec.presentation.layout = {
      policy: "layout.focus-panel", version: "1", requires: { animation: true }, fallback: { policy: "layout.paginated", version: "1" },
    };
    // …the child switches policy and declares neither.
    lib["magnified-inline"].spec.presentation.layout = { policy: "layout.paginated", version: "1" };
    const r = await resolve("magnified-inline", { lib, device: "eink-touch" }); // eink has no animation
    expect(r.effective.spec.presentation.layout.policy).toBe("layout.paginated");
    expect(r.report.some((e) => e.path === "presentation.layout")).toBe(false); // no inherited requirement or fallback was applied
  });

  it("effective configurations are immutable after hashing", async () => {
    const r = await resolve("phrase");
    expect(Object.isFrozen(r.effective.spec.presentation.typography)).toBe(true);
    expect(() => { (r.effective.spec.presentation.typography as Record<string, unknown>).fontSizePx = 40; }).toThrow(TypeError);
    expect(() => { r.report.push(r.report[0]!); }).toThrow(TypeError);
  });

  it("keeps engine and policy implementation versions outside the configuration hash", async () => {
    const r = await resolve("magnified-pane");
    expect(r.engine).toMatchObject({ core: expect.any(String), schema: "reading.local/v0alpha1", policies: { "layout.focus-panel@1": expect.any(String), "timing.wpm@2": expect.any(String) } }); // R3.2b: manual@1 executes as wpm@2
    const { PolicyRegistry } = await import("../src/index.js");
    const upgraded = new PolicyRegistry(new PolicyRegistry().all().map((d) => ({ ...d, implementation: "2.0.0" })));
    const r2 = await resolveConfiguration({ interfaceProfile: ui, modeId: "magnified-pane", library, device: devices.desktop, policies: upgraded });
    expect(r2.effectiveHash).toBe(r.effectiveHash); // same configuration…
    expect(r2.engine.policies["layout.focus-panel@1"]).toBe("2.0.0"); // …different executing code, recorded separately
    expect(r2.engine).not.toEqual(r.engine);
  });

  it("rejects geometry-changing styles in paint emphasis (ADR-009)", async () => {
    const lib = clone(library);
    lib.phrase.spec.presentation.emphasis.focus.style.scale = 1.4;
    const msgs = (await issuesOf(resolve("phrase", { lib }))).map((i) => i.message).join("\n");
    expect(msgs).toMatch(/"scale" changes geometry and is not allowed in paint emphasis/);
  });

  it("rejects configurations without an accessible backward path, including on the actual device", async () => {
    // Every backward input removed, from the mode and from the interface profile.
    const lib = clone(library);
    delete lib.phrase.spec.interaction.bindings.sentBack;
    const noBack = uiWithout("tapPrevious", "swipePrevious", "keyPrevious", "pageUp", "controlPrevious");
    expect((await issuesOf(resolve("phrase", { lib, ui: noBack })))[0]).toMatchObject({ stage: "accessibility", message: "no binding reaches nav.previous (backward path required)" });

    // Only keyboard backs remain (sentBack, keyPrevious, pageUp). Since ADR-012 that is refused everywhere:
    // a key may not be the only way back (O9). On E Ink there is no way back at all.
    const keyboardOnly = uiWithout("tapPrevious", "swipePrevious", "controlPrevious");
    const onDesktop = await issuesOf(resolve("phrase", { ui: keyboardOnly }));
    // R3.2b oracle change (O21 A1): phrase can play, so the requirement holds in all three of its states (was: manual only).
    expect(onDesktop.map((i) => i.message).sort()).toEqual(["manual", "paused", "playing"].map((st) => `a backward step (nav.previous, ${st}) has no on-screen control on device "desktop": keys, switches and tap zones may not be the only way (ADR-012)`));
    const onEink = await issuesOf(resolve("phrase", { ui: keyboardOnly, device: "eink-touch" }));
    expect(onEink[0]).toMatchObject({ stage: "accessibility", message: expect.stringMatching(/no backward path is reachable .* "eink-touch"/) });
  });

  it("requires a pause binding for automatic progression", async () => {
    // A profile with no playback inputs, so that the mode's own bindings are all there is.
    const noPlayback = uiWithout("tapPause", "tapResume", "spacePause", "spaceResume", "enterResume", "controlPause", "controlResume");
    const lib = clone(library);
    lib.phrase.spec.timing = { policy: "timing.wpm", version: "1", params: { wpm: 220 } };
    expect((await issuesOf(resolve("phrase", { lib, ui: noPlayback })))[0]!.message).toMatch(/requires a binding to playback.pause/);
    lib.phrase.spec.interaction.bindings.pause = { trigger: "key.Space", action: "playback.pause", when: ["playing"] };
    // R3.2b oracle change (r3-spec 04 §7): the clock binding is no longer required (the advancement plan replaces it;
    // was: "needs a binding for clock.unitEnd" here). A legacy tick is accepted and superseded.
    lib.phrase.spec.interaction.bindings.tick = { trigger: "clock.unitEnd", action: "nav.next" };
    // Pause alone is not enough: the reader must also be able to resume (R2 review, finding 1).
    expect((await issuesOf(resolve("phrase", { lib, ui: noPlayback })))[0]!.message).toMatch(/resume is not reachable/);
    lib.phrase.spec.interaction.bindings.resume = { trigger: "key.Space", action: "playback.resume", when: ["paused"] };
    // Keys alone are not enough either: pause and resume need an on-screen control (ADR-012, O9).
    expect((await issuesOf(resolve("phrase", { lib, ui: noPlayback }))).map((i) => i.message)).toEqual([
      'pause (playback.pause, playing) has no on-screen control on device "desktop": keys, switches and tap zones may not be the only way (ADR-012)',
      'resume (playback.resume, paused) has no on-screen control on device "desktop": keys, switches and tap zones may not be the only way (ADR-012)',
    ]);
    lib.phrase.spec.interaction.bindings.button = { trigger: "control.playPause", action: "playback.pause", when: ["playing"] };
    lib.phrase.spec.interaction.bindings.button2 = { trigger: "control.playPause", action: "playback.resume", when: ["paused"] };
    const r = await resolve("phrase", { lib, ui: noPlayback });
    expect(r.effective.spec.timing).toMatchObject({ policy: "timing.wpm", automatic: true, params: { wpm: 220, sentencePauseMs: 0 } });
    lib.phrase.spec.timing.params.wpm = 5;
    // The only issue left is the rate (review of ADR-012, finding 9: not passing by issue order).
    expect(await issuesOf(resolve("phrase", { lib, ui: noPlayback }))).toEqual([expect.objectContaining({ path: "/spec/timing/params.wpm", message: "must be within [30, 1200] (got 5)" })]);
  });
});

describe("checklist: defaults, preferences and explanations", () => {
  it("resolves documented defaults deterministically and reports each one", async () => {
    const a = await resolve("phrase");
    const b = await resolve("phrase");
    expect(a).toEqual(b);
    expect(a.effective.spec.presentation.typography).toMatchObject({ fontSizePx: 18, lineHeight: 1.5, fontFamily: "system-ui" });
    expect(a.effective.spec.presentation.layout.params).toEqual({ maxLineLengthCh: 66, marginsEm: 2 });
    for (const p of ["presentation.typography.fontSizePx", "presentation.layout.params.maxLineLengthCh", "selection.count", "presentation.emphasis.focus.transition"]) {
      expect(a.report).toContainEqual(expect.objectContaining({ path: p, source: "default" }));
    }
  });

  it("applies user preferences and reports them", async () => {
    const r = await resolve("phrase", { preferences: prefs["large-text"] });
    expect(r.effective.spec.presentation.typography).toMatchObject({ fontSizePx: 24, lineHeight: 1.8, letterSpacingEm: 0.12, wordSpacingEm: 0.16 });
    expect(r.report).toContainEqual(expect.objectContaining({ path: "presentation.typography.fontSizePx", effective: 24, source: "preference" }));
    expect(r.effective.resolvedFrom.preferences).toBe("large-text");
  });

  it("ADR-013: preferences may set layout parameters (text width), never the layout policy", async () => {
    const width = (params: unknown, extra: Record<string, unknown> = {}) => ({ ...clone(prefs["large-text"]), metadata: { id: "width" }, spec: { presentation: { layout: { params, ...extra } } } });
    for (const mode of ["conventional", "magnified-pane", "rsvp-word"]) {
      const r = await resolve(mode, { preferences: width({ maxLineLengthCh: 50 }) });
      expect(r.effective.spec.presentation.layout.params.maxLineLengthCh, mode).toBe(50);
      expect(r.report).toContainEqual(expect.objectContaining({ path: "presentation.layout.params.maxLineLengthCh", effective: 50, source: "preference" }));
    }
    const policy = await issuesOf(resolve("conventional", { preferences: width({}, { policy: "layout.focus-panel", version: "1" }) }));
    expect(policy[0]).toMatchObject({ stage: "schema", message: expect.stringMatching(/unknown property "policy"/) });
    const range = await issuesOf(resolve("conventional", { preferences: width({ maxLineLengthCh: 500 }) }));
    expect(range[0]).toMatchObject({ stage: "semantic", path: expect.stringMatching(/maxLineLengthCh/), message: expect.stringMatching(/within \[20, 120\]/) });
    // Only the text width: no other layout parameter, even one the policy declares (P2-6).
    for (const other of [{ marginsEm: 0 }, { panelScale: 2 }]) {
      const refused = await issuesOf(resolve("magnified-pane", { preferences: width(other) }));
      expect(refused[0]).toMatchObject({ stage: "schema", message: expect.stringMatching(/unknown property/) });
    }
  });

  it("preferences cannot bypass accessibility constraints or ranges", async () => {
    const tiny = { ...clone(prefs["large-text"]), spec: { presentation: { typography: { fontSizePx: 8 } } } };
    const t = await issuesOf(resolve("phrase", { preferences: tiny }));
    expect(t[0]).toMatchObject({ source: "preferences:large-text", message: expect.stringMatching(/within \[12, 64\]/) });

    // Preferences patch the mode's bindings (the profile's come later, ADR-012). Here the mode holds the
    // only way back, a control, and the preference would turn it into a forward step.
    const lib = clone(library);
    lib.phrase.spec.interaction.bindings.back = { trigger: "control.previous", action: "nav.previous" };
    const noBackUi = uiWithout("tapPrevious", "swipePrevious", "keyPrevious", "pageUp", "controlPrevious");
    const noBack = { ...clone(prefs["large-text"]), spec: { interaction: { bindings: {
      back: { trigger: "swipe.down", action: "nav.next" }, sentBack: { trigger: "key.ArrowUp", action: "nav.next" },
    } } } };
    await expect(resolve("phrase", { lib, ui: noBackUi })).resolves.toBeDefined(); // without the preference: fine
    const nb = await issuesOf(resolve("phrase", { lib, ui: noBackUi, preferences: noBack }));
    expect(nb[0]).toMatchObject({ stage: "accessibility", source: "preferences:large-text", message: "preferences would remove the only backward path" });

    const outOfScope = { ...clone(prefs["large-text"]), spec: { presentation: { layout: { policy: "layout.paginated", version: "1" } } } };
    // Still refused at the schema stage. Since ADR-013 a preference may set layout *parameters*, so the refusal
    // now names the policy rather than the whole layout object.
    expect((await issuesOf(resolve("phrase", { preferences: outOfScope })))[0]).toMatchObject({ stage: "schema", message: 'unknown property "policy"' });
  });

  it("explains every requested-to-effective difference", async () => {
    for (const [mode, device] of [["magnified-inline", "eink-touch"], ["phrase", "desktop"], ["conventional", "eink-touch"]] as const) {
      const r: ConfigResolution = await resolve(mode, { device, preferences: prefs["large-text"] });
      // Requested = merged mode chain (no preferences); every effective leaf that differs must be explained.
      const chain = r.effective.resolvedFrom.modes.map((id) => library[id].spec as ModeSpec);
      const flat = (v: unknown, p = ""): Record<string, unknown> =>
        v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length
          ? Object.assign({}, ...Object.entries(v).map(([k, x]) => flat(x, p ? `${p}.${k}` : k))) : { [p]: v };
      const req = flat(chain.reduce<ModeSpec>((acc, sp) => mergeModeSpec(acc, sp), {}));
      const eff = flat(r.effective.spec);
      for (const [path, value] of Object.entries(eff)) {
        if (path === "timing.automatic") continue; // derived from the policy, not configurable
        if (value && typeof value === "object" && Object.keys(value).length === 0) continue; // empty container (e.g. a policy with no parameters)
        if (canonicalJson(req[path] ?? null) === canonicalJson(value)) continue;
        const explained = r.report.some((e) => path === e.path || path.startsWith(`${e.path}.`) || e.path.startsWith(`${path}.`));
        expect(explained, `${mode}/${device}: ${path} = ${JSON.stringify(value)} is unexplained`).toBe(true);
      }
      for (const [path] of Object.entries(req)) {
        if (path === "extends" || path.includes(".fallback") || path.includes(".requires")) continue;
        if (!(path in eff) && !r.report.some((e) => path === e.path || path.startsWith(`${e.path}.`))) {
          throw new Error(`${mode}/${device}: requested ${path} vanished without explanation`);
        }
      }
    }
  });
});

describe("A13 + checklist: hashing, export and import", () => {
  it("identical hashes regardless of JSON property order", async () => {
    const a = await resolve("magnified-inline");
    const shuffled = Object.fromEntries(Object.entries(library).reverse().map(([k, v]) => [k, reorder(v)]));
    const b = await resolveConfiguration({ interfaceProfile: ui, modeId: "magnified-inline", library: shuffled, device: reorder(devices.desktop) });
    expect(b.effectiveHash).toBe(a.effectiveHash);
    expect(b.requestedHash).toBe(a.requestedHash);
    expect(exportDocument(reorder(library.phrase))).toBe(exportDocument(library.phrase));
  });

  it("export → re-import yields the same configuration and hashes", async () => {
    const original = await resolve("magnified-pane", { preferences: prefs["large-text"] });
    const reimported = Object.fromEntries(Object.entries(library).map(([k, v]) => [k, JSON.parse(exportDocument(v))]));
    const again = await resolveConfiguration({ interfaceProfile: ui, modeId: "magnified-pane", library: reimported, device: JSON.parse(exportDocument(devices.desktop)), preferences: JSON.parse(exportDocument(prefs["large-text"])) });
    expect(again).toEqual(original);
    expect(JSON.parse(exportDocument(original.effective))).toEqual(original.effective);
  });
});

describe("checklist: switching effective configurations preserves reading position", () => {
  let ctx: ReadingContext;
  beforeAll(async () => {
    const doc = await ingestFixture("multilingual/rev1.html");
    const word = await wordLayer(doc);
    const sentence = await sentenceLayer(doc);
    const modes = Object.fromEntries(await Promise.all(["conventional", "phrase", "magnified-pane"].map(async (id) => {
      const m = toModeConfig((await resolve(id)).effective);
      return [m.id, m] as const;
    })));
    ctx = { doc, layers: { word, sentence, paragraph: await paragraphLayer(doc), phrase: await phraseLayer(doc, word, sentence) }, modes };
  });

  it("the shared engine executes all three resolved configurations with zero drift", () => {
    const at = cpOffsetOf(ctx.doc, "latitude");
    const s = new ReadingSession(ctx, initialState(ctx, "phrase", at));
    for (let i = 0; i < 30; i++) s.dispatch({ type: "mode.switch", payload: { configuration: ["conventional", "magnified-pane", "phrase"][i % 3]! } });
    expect(s.state.progress.start).toBe(at);
    expect(s.input("tap.right")!.status).toBe("applied"); // bindings come from the configuration files
    expect(s.input("swipe.right")!.status).toBe("applied");
    expect(s.state.progress.start).toBeLessThanOrEqual(at);
  });
});
