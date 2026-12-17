// R3.3 content selection (O28 §2, §9; r3-spec 05 §1, r12, r13): how much is focal, what the context covers, and whether
// automatic progression is available are separate decisions. Expected spans are read from the fixture's layers by index.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  type Composition, compositionId, compositionName, type ContextDirection, deriveContext, deriveFocus, emphasisRegions, FakeClock, initialState, isPlainPreset, planAdvance,
  type ReadingContext, type ReadingState, ReadingSession, resolveComposition, Scheduler, schedulerPort, type Span, toModeConfig,
} from "../src/index.js";
import { readingContext } from "./modes.js";

const dir = (sub: string) => fileURLToPath(new URL(`../../../configurations/${sub}/`, import.meta.url));
const load = (sub: string): Record<string, any> => Object.fromEntries(readdirSync(dir(sub)).map((f) => { const d = JSON.parse(readFileSync(dir(sub) + f, "utf8")); return [d.metadata.id, d]; }));
const library = load("modes");
const desktop = load("devices").desktop;
const ui = load("interfaces").standard;
const resolve = (composition: Composition) => resolveComposition({ composition, library, device: desktop, interfaceProfile: ui });

let base: ReadingContext;
beforeAll(async () => { base = await readingContext(); });
const at = (ctx: ReadingContext, start: number): ReadingState => { const s = initialState(ctx, "m", 0); return { ...s, progress: { ...s.progress, start } }; };
async function engine(composition: Composition): Promise<ReadingContext> {
  const r = (await resolve(composition)).resolution;
  return { ...base, modes: { m: { ...toModeConfig(r.effective), id: "m", effectiveHash: r.effectiveHash } } };
}
const layer = (k: string): readonly Span[] => base.layers[k as "word"]!.spans;

describe("focus quantity is independent of its granularity and of movement", () => {
  it.each(["word", "phrase", "sentence"])("%s: n consecutive units from the one at the position; fewer at the end", async (unit) => {
    const spans = layer(unit);
    for (const n of [1, 2, 3]) {
      const ctx = await engine({ base: "conventional", focus: unit, settings: { "focus.count": n } });
      expect(deriveFocus(ctx, at(ctx, spans[1]!.start))!.span).toEqual({ start: spans[1]!.start, end: spans[n]!.end });
      expect(deriveFocus(ctx, at(ctx, spans.at(-1)!.start))!.span).toEqual({ start: spans.at(-1)!.start, end: spans.at(-1)!.end });
    }
  });

  it("changing the count moves neither Next nor the timeline, nor changes the time per word", async () => {
    const [one, three] = await Promise.all([1, 3].map((n) => engine({ base: "rsvp-word", settings: { "focus.count": n } })));
    const plan = (c: ReadingContext) => { const r = planAdvance(c, { ...at(c, 0), intent: "playing" }); if (!("plan" in r)) throw new Error(r.unavailable); return [r.plan.interval, r.plan.dwellMs]; };
    expect(plan(three!)).toEqual(plan(one!));
    const step = (c: ReadingContext) => { const s = new ReadingSession(c, initialState(c, "m", 0)); s.dispatch({ type: "nav.next" }); return s.state.progress.start; };
    expect(step(three!)).toBe(step(one!));
    expect(step(one!)).toBe(layer("word")[1]!.start);
  });
});

describe("the context scope", () => {
  const context = async (settings: Composition["settings"], i = 2) => {
    const ctx = await engine({ base: "conventional", focus: "sentence", settings: { "context.layer": "sentence", "context.before": 1, "context.after": 2, ...settings } });
    const s = at(ctx, layer("sentence")[i]!.start);
    return { spans: deriveContext(ctx, s), focus: deriveFocus(ctx, s)!.span };
  };
  const covered = (spans: readonly Span[]) => { const out = new Set<number>(); for (const s of spans) for (let i = s.start; i < s.end; i++) out.add(i); return [...out].sort((a, b) => a - b); };
  const text = (...idx: number[]) => covered(idx.map((i) => layer("sentence")[i]!));

  it.each<[ContextDirection, boolean, number[]]>([
    ["around", true, [1, 2, 3, 4]], ["around", false, [1, 3, 4]],
    ["previous", true, [1, 2]], ["previous", false, [1]],
    ["upcoming", true, [2, 3, 4]], ["upcoming", false, [3, 4]],
  ])("%s, focus included %s", async (direction, includeFocus, expected) => {
    const { spans } = await context({ "context.direction": direction, "context.includeFocus": includeFocus });
    expect(covered(spans)).toEqual(text(...expected));
  });

  it("a context unit that contains the focus is cut at it: upcoming-only leaves out what was already read", async () => {
    const word = layer("word")[2]!;
    const ctx = await engine({ base: "conventional", focus: "word", settings: { "context.layer": "sentence", "context.before": 0, "context.after": 0, "context.direction": "upcoming", "context.includeFocus": false } });
    const sentence = layer("sentence").find((s) => s.start <= word.start && s.end >= word.end)!;
    expect(deriveContext(ctx, at(ctx, word.start))).toEqual([{ start: word.end, end: sentence.end }]);
  });

  it("exclusive context never takes the focus's emphasis, and what it drops counts as the rest", async () => {
    const { spans, focus } = await context({ "context.direction": "upcoming", "context.includeFocus": false });
    const all = [{ start: 0, end: layer("paragraph").at(-1)!.end }];
    const r = emphasisRegions(all, focus, spans);
    expect(covered(r.focus)).toEqual(text(2));
    expect(covered(r.context)).toEqual(text(3, 4));
    expect(covered(r.rest)).toContain(layer("sentence")[1]!.start);
  });
});

describe("Automatic progression is an explicit setting (O28 §2)", () => {
  it("off: Play is refused, speed and durations are kept; on again: idle, never playing by itself", async () => {
    const speed = { "timing[timing.wpm@2].wpm": 400 };
    const on = await resolve({ base: "rsvp-word", settings: speed });
    const off = await resolve({ base: "rsvp-word", settings: { ...speed, "progression.automatic": "disabled" } });
    expect(off.resolution.effective.spec.timing).toEqual(on.resolution.effective.spec.timing);
    expect(off.resolution.effective.spec.timing.params.wpm).toBe(400);
    const m = (r: typeof on) => ({ ...toModeConfig(r.resolution.effective), id: "m", effectiveHash: r.resolution.effectiveHash });
    const clock = new FakeClock();
    const ctx = { ...base, modes: { m: m(on) } };
    const s = new ReadingSession(ctx, initialState(ctx, "m", 0), undefined, { now: () => clock.now() });
    const sch = new Scheduler(schedulerPort(s), clock);
    s.subscribe((e) => { if (e.kind !== "execution") sch.acknowledge(sch.requestPresentation()); });
    s.dispatch({ type: "playback.resume" });
    clock.advance(160);
    const place = s.state.progress.start;
    expect(place).toBeGreaterThan(0);
    s.replaceContext({ ...s.ctx, modes: { m: m(off) } }, "reconfigure");
    expect([s.state.intent, s.playback]).toEqual(["idle", "manual"]);
    expect(s.dispatch({ type: "playback.resume" }).status).toBe("rejected");
    clock.advance(10_000);
    expect(s.state.progress.start).toBe(place);
    s.replaceContext({ ...s.ctx, modes: { m: m(on) } }, "reconfigure");
    clock.advance(10_000);
    expect([s.state.intent, s.playback, s.state.progress.start]).toEqual(["idle", "paused", place]);
    s.dispatch({ type: "playback.resume" });
    clock.advance(160);
    expect(s.state.progress.start).toBeGreaterThan(place);
  });

  it("works on every shipped preset and leaves everything but progression unchanged", async () => {
    for (const id of Object.keys(library)) {
      const plain = (await resolve({ base: id })).resolution.effective.spec;
      const off = (await resolve({ base: id, settings: { "progression.automatic": "disabled" } })).resolution.effective.spec;
      expect(off.progression.automatic, id).toBe("disabled");
      for (const k of ["selection", "context", "presentation", "navigation", "timing"] as const) expect(off[k], `${id} ${k}`).toEqual(plain[k]);
    }
  });
});

describe("a session speed on a style that selects a legacy timing policy (found in R3.3)", () => {
  const wpm = { apiVersion: "reading.local/v0alpha1", kind: "PreferenceLayer", metadata: { id: "fast" }, spec: { timing: { params: { wpm: 600 } } } };
  const speed = async (composition: Composition, preferences?: unknown) => (await resolveComposition({ composition, library, device: desktop, interfaceProfile: ui, ...(preferences ? { preferences } : {}) })).resolution.effective.spec.timing.params.wpm;
  it.each([["conventional", "timing[timing.wpm@2].wpm"], ["rsvp-word", "timing[timing.wpm@2].wpm"], ["rsvp-word", "timing[timing.wpm@1].wpm"]])("%s with %s: it executes, and outranks the person's preference", async (base, path) => {
    expect(await speed({ base, settings: { [path]: 400 } })).toBe(400);
    expect(await speed({ base, settings: { [path]: 400 } }, wpm)).toBe(400);
    expect(await speed({ base }, wpm)).toBe(600);
  });
});

describe("settings in a composition", () => {
  it("are part of its identity and name whatever their order; none leaves the preset itself", async () => {
    const a = { base: "phrase", settings: { "focus.count": 2, "context.direction": "upcoming" } };
    const b = { base: "phrase", settings: { "context.direction": "upcoming", "focus.count": 2 } };
    expect(await compositionId(a)).toBe(await compositionId(b));
    expect(await compositionId(a)).not.toBe(await compositionId({ base: "phrase", settings: { "focus.count": 2 } }));
    expect(compositionName(a)).toBe("phrase · modified (context.direction: upcoming, focus.count: 2)");
    expect(isPlainPreset({ base: "phrase", settings: {} })).toBe(true);
  });
  it("an unknown path or a value of the wrong type is refused", async () => {
    await expect(resolve({ base: "phrase", settings: { "focus.colour": 1 } })).rejects.toThrow(/unregistered setting/);
    await expect(resolve({ base: "phrase", settings: { "context.includeFocus": "no" } })).rejects.toThrow(/true or false/);
  });
});
