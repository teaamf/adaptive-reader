// R3.3 presentation regions (r3-spec 05 §2–§3, 04 §4; O21 A5, O28 §7 and §9) without a browser: what resolves and why, what
// a plan may rely on, how replay checks it, and exposure per subject. Geometry is tested in apps/lab/e2e/r33.spec.ts.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  type ActionEntry, type Composition, ConfigurationError, coveredRun, deriveScope, type EffectiveRegion, FakeClock, initialState, type Journal, type ModeConfig, ObservationLog, planAdvance, type Span,
  planKey, presentationDurations, type ReadingContext, ReadingSession, replayJournal, resolveComposition, Scheduler, schedulerPort, subjectExposures, toModeConfig,
} from "../src/index.js";
import { readingContext } from "./modes.js";

const dir = (sub: string) => fileURLToPath(new URL(`../../../configurations/${sub}/`, import.meta.url));
const load = (sub: string): Record<string, any> => Object.fromEntries(readdirSync(dir(sub)).map((f) => { const d = JSON.parse(readFileSync(dir(sub) + f, "utf8")); return [d.metadata.id, d]; }));
const library = load("modes");
const desktop = load("devices").desktop;
const ui = load("interfaces").standard;
const renderer = { id: "test", version: "1", layouts: { "layout.paginated@1": "x", "layout.focus-panel@1": "x" }, emphasisClasses: ["paint"] as const, regions: "test-regions-1" };
const resolve = (base: string, settings: Composition["settings"] = {}, r: object = renderer) =>
  resolveComposition({ composition: { base, settings }, library, device: desktop, interfaceProfile: ui, renderer: r as typeof renderer });
const regions = async (base: string, settings: Composition["settings"] = {}) => (await resolve(base, settings)).resolution.effective.spec.presentation.regions;
const refusal = async (base: string, settings: Composition["settings"]) => {
  const e = await resolve(base, settings).then(() => null, (x: unknown) => x);
  expect(e, JSON.stringify(settings)).toBeInstanceOf(ConfigurationError);
  return (e as ConfigurationError).issues.map((i) => i.message).join("; ");
};
const role = (r: Record<string, EffectiveRegion>) => Object.fromEntries(Object.entries(r).filter(([, x]) => x.visibility === "shown").map(([id, x]) => [id, x.accessibility]));

let base: ReadingContext;
beforeAll(async () => { base = await readingContext(); });

describe("today's layouts are region maps (05 §2)", () => {
  it("paginated and focus panel, stated honestly: the text region shows the document, not the context", async () => {
    const paged = await regions("conventional");
    expect(Object.keys(paged)).toEqual(["text"]);
    expect(paged.text).toMatchObject({ scope: "document", flow: "paginated", placement: "main", accessibility: "primary", keyboard: "owner" });
    const panel = await regions("magnified-pane");
    expect(panel.pane).toMatchObject({ scope: "focus", placement: "before", size: "lines", sizeValue: 3, accessibility: "duplicate-hidden", keyboard: "none", emphasis: [] });
    expect(panel.text).toMatchObject({ scope: "document", flow: "scroll", placement: "main", accessibility: "primary", keyboard: "owner" });
  });

  it("every field of every region changes alone: each change alters only the field it names", async () => {
    const before = await regions("magnified-pane");
    const changes: Record<string, unknown> = { placement: "after", order: 5, size: "px", sizeValue: 8, overflow: "scroll", "typography.scale": 1.5, "typography.lineHeight": 2, stability: "reflow-allowed" };
    for (const [field, value] of Object.entries(changes)) {
      const after = await regions("magnified-pane", { [`regions.pane.${field}`]: value as string });
      const expected = structuredClone(before) as Record<string, any>;
      if (field.startsWith("typography.")) expected.pane.typography[field.slice(11)] = value;
      else expected.pane[field] = value;
      if (field === "size") expected.pane.sizeValue = 200; // three lines are not three pixels: the number belongs to its unit
      expect(after, field).toEqual(expected);
    }
  });

  it("a renderer that draws layouts only reports configured regions as unsupported instead of ignoring them", async () => {
    const { regions: _r, ...plain } = renderer;
    const r = (await resolve("conventional", { "regions.extra.scope": "focus" }, plain)).resolution;
    expect(Object.keys(r.effective.spec.presentation.regions)).toEqual(["text"]);
    expect(r.report).toContainEqual(expect.objectContaining({ path: "presentation.regions.extra.scope", status: "unsupported" }));
    expect(toModeConfig(r.effective).coverage).toBe("pages");
  });
});

describe("ownership is resolved by rule and reported (O20 §8, O21 A5)", () => {
  const ruled = async (b: string, s: Composition["settings"]) => {
    const r = (await resolve(b, s)).resolution;
    return { roles: role(r.effective.spec.presentation.regions), regions: r.effective.spec.presentation.regions, notes: r.report.filter((x) => x.source === "region-rule").map((x) => x.path) };
  };

  it("reordering and replacing: order and placement never move the primary region or the keyboard", async () => {
    const r = await regions("magnified-pane", { "regions.pane.order": 9, "regions.text.order": 0, "regions.pane.placement": "start" });
    expect([r.text!.accessibility, r.text!.keyboard, r.pane!.accessibility]).toEqual(["primary", "owner", "duplicate-hidden"]);
  });

  it("hiding the primary region: the remaining one becomes primary, main and keyboard owner, and is no longer a hidden duplicate", async () => {
    const r = await ruled("magnified-pane", { "regions.text.visibility": "hidden" });
    expect(r.roles).toEqual({ pane: "primary" });
    expect(r.regions.pane).toMatchObject({ placement: "main", keyboard: "owner" });
    expect(r.notes).toEqual(expect.arrayContaining(["presentation.regions.pane.accessibility", "presentation.regions.pane.placement", "presentation.regions.pane.keyboard"]));
  });

  it("replacing the primary region: the old one stays accessible, because it holds text the new one does not", async () => {
    const r = await ruled("magnified-pane", { "regions.pane.accessibility": "primary" });
    expect(r.roles).toEqual({ pane: "primary", text: "accessible" });
  });

  it("unique text cannot be hidden from assistive technology, even on request; a duplicate is hidden without asking", async () => {
    const s = { "regions.text.visibility": "hidden", "regions.extra.scope": "context", "context.direction": "upcoming", "context.includeFocus": false, "context.after": 2 };
    const unique = await ruled("magnified-pane", { ...s, "regions.extra.accessibility": "duplicate-hidden" });
    expect(unique.roles).toEqual({ pane: "primary", extra: "accessible" });
    expect(unique.notes).toContain("presentation.regions.extra.accessibility");
    const { "regions.text.visibility": _v, ...withText } = s;
    expect((await ruled("magnified-pane", withText)).roles).toEqual({ pane: "duplicate-hidden", extra: "duplicate-hidden", text: "primary" });
    // Two copies of the same text: one is always exposed.
    const twins = await ruled("magnified-pane", { "regions.text.visibility": "hidden", "regions.extra.scope": "focus", "regions.extra.accessibility": "duplicate-hidden" });
    expect(Object.values(twins.roles).filter((x) => x !== "duplicate-hidden").length).toBeGreaterThanOrEqual(1);
  });

  it("an excluded focus is not a duplicate of the context region; an included one is", async () => {
    const s = (includeFocus: boolean) => ({ "regions.text.scope": "context", "regions.text.flow": "single-unit", "context.after": 3, "context.includeFocus": includeFocus });
    expect((await ruled("magnified-pane", s(true))).roles.pane).toBe("duplicate-hidden");
    expect((await ruled("magnified-pane", s(false))).roles.pane).toBe("accessible");
  });

  it("a context that includes the focus holds all of its text, whatever the context layer: no text exists only in a hidden region", async () => {
    for (const layer of ["word", "phrase", "sentence", "page"]) for (const count of [1, 3]) {
      const r = await resolve("magnified-pane", { "focus.count": count, "context.layer": layer, "regions.text.scope": "context" }).catch(() => null);
      if (!r) continue; // a layer this layout does not have is refused
      const spec = r.resolution.effective.spec;
      expect(spec.presentation.regions.pane!.accessibility, layer).toBe("duplicate-hidden");
      const ctx: ReadingContext = { ...base, modes: { m: { ...toModeConfig(r.resolution.effective), id: "m" } } };
      for (const at of [0, 60, 200]) {
        const state = initialState(ctx, "m", at);
        const [focus] = deriveScope(ctx, state, "focus");
        const held = deriveScope(ctx, state, "context");
        for (let p = focus!.start; p < focus!.end; p++) expect(held.some((s) => p >= s.start && p < s.end), `${layer} ${at}: position ${p}`).toBe(true);
      }
    }
  });

  it("settings that cannot have an effect are reported as inactive", async () => {
    const notes = async (b: string, s: Composition["settings"]) => (await resolve(b, s)).resolution.report.filter((x) => x.source === "inactive").map((x) => x.path);
    const margins = { "layout[layout.paginated@1].marginsEm": 3 };
    expect(await notes("conventional", { ...margins, "regions.text.flow": "scroll" })).toContain("presentation.layout.params.marginsEm");
    expect(await notes("conventional", margins)).not.toContain("presentation.layout.params.marginsEm");
    for (const s of [{ "regions.pane.visibility": "hidden" }, { "regions.pane.placement": "after" }]) expect(await notes("magnified-pane", { "layout[layout.focus-panel@1].panelPosition": "top", ...s })).toContain("presentation.layout.params.panelPosition");
    expect(await notes("magnified-pane", { "regions.pane.typography.scale": 1.5 })).toContain("presentation.layout.params.panelScale");
    expect(await notes("magnified-pane", { "regions.pane.visibility": "hidden", "regions.pane.placement": "after" })).toContain("presentation.regions.pane.placement");
    expect((await notes("magnified-pane", {})).filter((x) => x.startsWith("presentation."))).toEqual([]);
  });

  it.each<[Composition["settings"], RegExp]>([
    [{ "regions.pane.size": "px", "regions.pane.sizeValue": 8 }, /at least 24 px/],
    [{ "regions.extra.placement": "after" }, /needs a scope/],
    [{ "regions.text.visibility": "hidden", "regions.pane.visibility": "hidden" }, /at least one must be shown/],
    [{ "regions.pane.placement": "main" }, /two regions are in the main area/],
    [{ "regions.pane.accessibility": "primary", "regions.text.accessibility": "primary" }, /exactly one can be/],
    [{ "regions.pane.accessibility": "duplicate-hidden", "regions.pane.keyboard": "owner" }, /cannot own the keyboard/],
    [{ "regions.pane.size": "content" }, /needs stability reflow-allowed/],
    [{ "regions.pane.placement": "start", "regions.pane.size": "lines" }, /not in lines/],
    [{ "regions.pane.size": "proportion", "regions.pane.sizeValue": 1.5 }, /at most 0.9/],
    [{ "regions.pane.flow": "paginated" }, /cannot be shown as paginated/],
    [{ "regions.pane.scope": "page" }, /needs a paginated region/],
    [{ "regions.text.emphasis": ["nothing"] }, /no emphasis rule "nothing"/],
    [{ "regions.pane.colour": "red" }, /unregistered setting/],
    [{ "regions.pane.typography.scale": 9 }, /within \[0.7, 4\]/],
  ])("refuses %j", async (settings, why) => {
    expect(await refusal("magnified-pane", settings)).toMatch(why);
  });

  it("holds for 400 random region maps: whatever resolves has one primary, one main, one keyboard owner, and hides no unique text", async () => {
    let seed = 7;
    const pick = <T>(xs: readonly T[]): T => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return xs[(seed >> 8) % xs.length]!; };
    const fields: Record<string, readonly unknown[]> = {
      scope: ["focus", "context", "advancement", "document"], placement: ["main", "before", "after", "start", "end"], order: [0, 1, 2], visibility: ["shown", "shown", "hidden"],
      accessibility: ["primary", "accessible", "announced", "duplicate-hidden"], keyboard: ["owner", "none"], overflow: ["clip", "scroll"],
    };
    let resolved = 0;
    for (let n = 0; n < 400; n++) {
      const s: Record<string, any> = { "context.includeFocus": pick([true, false]) };
      for (const id of ["text", "pane", "extra"]) for (const [f, vs] of Object.entries(fields)) if (pick([true, false, false])) s[`regions.${id}.${f}`] = pick(vs);
      if (Object.keys(s).some((k) => k.startsWith("regions.extra."))) s["regions.extra.scope"] ??= pick(fields.scope!);
      const r = await regions(pick(["conventional", "magnified-pane"]), s).catch((e) => { if (e instanceof ConfigurationError) return null; throw e; });
      if (!r) continue;
      resolved++;
      const shown = Object.values(r).filter((x) => x.visibility === "shown");
      const one = (p: (x: EffectiveRegion) => boolean) => shown.filter(p).length;
      const why = JSON.stringify(s);
      expect([one((x) => x.placement === "main"), one((x) => x.accessibility === "primary"), one((x) => x.keyboard === "owner")], why).toEqual([1, 1, 1]);
      for (const x of shown.filter((y) => y.accessibility === "duplicate-hidden")) {
        expect(x.keyboard, why).toBe("none");
        expect(shown.some((y) => y !== x && y.accessibility !== "duplicate-hidden" && (y.scope === "document" || y.scope === x.scope || (y.scope === "context" && x.scope === "focus" && s["context.includeFocus"]))), why).toBe(true);
      }
    }
    expect(resolved, "the sweep must reach real configurations").toBeGreaterThan(60);
  }, 60_000);
});

// ---------- coverage ----------

const words = () => base.layers.word!.spans;
async function rig(settings: Composition["settings"] = {}, b = "magnified-pane") {
  const r = (await resolve(b, settings)).resolution;
  const mode: ModeConfig = { ...toModeConfig(r.effective), id: "m", effectiveHash: r.effectiveHash };
  const ctx: ReadingContext = { ...base, modes: { m: mode } };
  return { ctx, mode, configurations: { [r.effectiveHash]: mode } };
}
const extents = (mode: ModeConfig, origin: number, ...visible: Array<[number, number]>) => ({ presentation: mode.presentationKey!, origin, visible });

describe("combined coverage: the union of what the regions show (04 §4)", () => {
  it("the covered run joins regions, crosses punctuation and spaces, and stops at the first word nobody shows", () => {
    const w = words();
    const at = (i: number): [number, number] => [w[i]!.start, w[i]!.end];
    expect(coveredRun(base, [at(0)], 0)).toEqual([0, w[1]!.start]);
    expect(coveredRun(base, [at(0), at(1), at(3)], 0)).toEqual([0, w[2]!.start]); // word 2 is missing
    expect(coveredRun(base, [at(2), [w[0]!.start, w[2]!.start]], 0)).toEqual([0, w[3]!.start]); // another region supplies the rest
    expect(coveredRun(base, [at(1)], 0)).toEqual([0, 0]); // the text at the position itself is not shown
    expect(coveredRun(base, [], 0)).toEqual([0, 0]);
  });

  it("a plan is complete, cut at the end of what is visible, held while unmeasured, or uncovered; never silently complete", async () => {
    const { ctx, mode } = await rig({ "progression.advance.unit": "paragraph" });
    const s = initialState(ctx, "m", 0);
    const para = base.layers.paragraph!.spans;
    const of = (c: ReadingContext) => { const r = planAdvance(c, s); if (!("plan" in r)) throw new Error(r.unavailable); return r.plan; };
    const all = of({ ...ctx, extents: extents(mode, 0, [0, para[1]!.end]) });
    expect([all.coverage, all.interval]).toEqual([{ status: "complete", assessedBy: "visible-extents" }, [0, para[1]!.start]]);
    const cut = words()[3]!.start;
    const part = of({ ...ctx, extents: extents(mode, 0, [0, cut]) });
    expect([part.coverage, part.interval, part.to]).toEqual([{ status: "subdivided", at: cut, assessedBy: "visible-extents" }, [0, cut], cut]);
    expect(part.basis.quantity).toBe(3); // and its time is that of the part, not of the paragraph
    expect(of(ctx).coverage.status).toBe("unestablished");
    expect(of({ ...ctx, extents: extents(mode, 5, [0, 999]) }).coverage.status, "measured for another position").toBe("unestablished");
    expect(of({ ...ctx, extents: { ...extents(mode, 0, [0, 999]), presentation: "another" } }).coverage.status, "measured for another presentation").toBe("unestablished");
    const none = of({ ...ctx, extents: extents(mode, 0, [cut, 999]) });
    expect([none.coverage.status, none.to, none.interval]).toEqual(["uncovered", null, [0, 0]]);
  });
});

/** A session played by the real scheduler; `show` plays the renderer: what the regions show at a position. */
async function play(show: (p: number, mode: ModeConfig) => Array<[number, number]> | null, settings: Composition["settings"], ms: number) {
  const r = await rig(settings);
  const clock = new FakeClock();
  const s = new ReadingSession(r.ctx, initialState(r.ctx, "m", 0), undefined, { now: () => clock.now() });
  const measure = () => {
    const v = show(s.state.progress.start, r.mode);
    s.setExtents(v ? extents(r.mode, s.state.progress.start, ...v) : null);
  };
  measure();
  s.subscribe((e) => e.kind === "action" && measure()); // the renderer hears of a change before the scheduler
  const sch = new Scheduler(schedulerPort(s), clock);
  // Like the reader: a state or context change is presented, and so is the end of an inhibition.
  s.subscribe((e) => { if (e.kind !== "execution" || e.entry.op === "release") sch.acknowledge(sch.requestPresentation()); });
  s.dispatch({ type: "playback.resume" });
  for (let t = 0; t < ms; t += 50) clock.advance(50);
  return { ...r, s, sch, clock, journal: () => structuredClone(s.journal) as Journal };
}
const advances = (j: Journal) => j.entries.filter((e): e is ActionEntry => e.kind === "action" && e.source.kind === "timeline");

describe("automatic progression over measured extents", () => {
  it("a paragraph that does not fit advances in visible parts: every word is shown before it is passed, none twice", async () => {
    const w = words();
    const window = (p: number): Array<[number, number]> => { const i = w.findIndex((x) => x.start >= p); return [[p, (w[i + 4] ?? w.at(-1)!).end]]; };
    const r = await play(window, { "progression.advance.unit": "paragraph", "timing[timing.wpm@2].wpm": 600 }, 20_000);
    const iv = advances(r.journal()).map((e) => (e.source as { plan: { interval: [number, number]; coverage: { status: string } } }).plan);
    expect(iv.length).toBeGreaterThan(3);
    iv.forEach((p, i) => { if (i) expect(p.interval[0]).toBe(iv[i - 1]!.interval[1]); });
    expect(new Set(iv.map((p) => p.coverage.status))).toContain("subdivided");
    const replay = replayJournal(r.journal(), r.ctx, { configurations: r.configurations });
    expect([replay.refused ?? false, replay.divergences, replay.problems]).toEqual([false, [], []]);
  });

  it("no region shows the text at the position: playback pauses with its reason and nothing is passed", async () => {
    const r = await play((p) => [[p + 200, p + 300]], {}, 10_000);
    expect([r.s.state.intent, r.s.state.progress.start, r.s.inhibitions]).toEqual(["idle", 0, []]);
    expect(r.s.journal.entries.filter((e) => e.kind === "action").map((e) => (e as ActionEntry).source)).toContainEqual({ kind: "system", reason: "incomplete-exposure" });
  });

  it("while nothing is measured it waits, and goes on when the measurement arrives", async () => {
    let ready = false;
    const r = await play((p) => (ready ? [[p, p + 400]] : null), {}, 5_000);
    expect([r.s.state.intent, r.s.state.progress.start, r.s.inhibitions]).toEqual(["playing", 0, [{ kind: "exposure-unestablished", source: "visible-extents" }]]);
    ready = true;
    r.s.replaceContext({ ...r.s.ctx, extents: extents(r.mode, 0, [0, 400]) }, "layout:test");
    for (let t = 0; t < 5_000; t += 50) r.clock.advance(50);
    expect(r.s.inhibitions).toEqual([]);
    expect(r.s.state.progress.start).toBeGreaterThan(0);
  });
});

describe("page facts are bound to the page layer they came from (O28 §7)", () => {
  const spans = [[0, 60], [60, 130], [130, 4000]].map(([start, end]) => ({ start: start!, end: end! }));
  const paged = async () => {
    const r = await rig({ "progression.advance.unit": "paragraph" }, "conventional");
    const ctx = { ...r.ctx, layers: { ...r.ctx.layers, page: { ...base.layers.word!, layerKind: "page", origin: "computed", spansHash: "a".repeat(64), spans } } } as unknown as ReadingContext;
    const clock = new FakeClock();
    const s = new ReadingSession(ctx, initialState(ctx, "m", 0), undefined, { now: () => clock.now() });
    // Like the renderer: it draws the page holding the position and measures that page as visible.
    const measure = () => {
      const p = s.state.progress.start;
      const page = spans.find((x) => p >= x.start && p < x.end)!;
      s.setExtents(extents(r.mode, p, [page.start, page.end]));
    };
    measure();
    s.subscribe((e) => e.kind === "action" && measure());
    const sch = new Scheduler(schedulerPort(s), clock);
    s.subscribe((e) => { if (e.kind !== "execution") sch.acknowledge(sch.requestPresentation()); });
    s.dispatch({ type: "playback.resume" });
    clock.advance(60_000);
    const j = structuredClone(s.journal) as Journal;
    expect(advances(j).length).toBeGreaterThan(0);
    return { j, ctx, without: { ...ctx, layers: base.layers }, opts: { configurations: r.configurations } };
  };
  type Facts = { pages: Array<[number, number]>; pageLayer: string | null };
  const forge = (j: Journal, change: (f: Facts) => void) => {
    const e = advances(j)[0]!;
    const src = e.source as unknown as { plan: { facts: Facts }; planKey: string };
    change(src.plan.facts);
    src.planKey = planKey(src.plan as never);
    (e.action.payload as Record<string, unknown>).plan = src.planKey;
    return j;
  };

  it("an honest journal replays, with the page layer at hand and without it", async () => {
    const { j, ctx, without, opts } = await paged();
    for (const c of [ctx, without]) expect(replayJournal(j, c, opts)).toMatchObject({ divergences: [], problems: [] });
  });
  it("a plan that names another page layer, or none, is refused even though its key was recomputed", async () => {
    for (const pageLayer of ["b".repeat(64), null]) {
      const { j, without, opts } = await paged();
      expect(replayJournal(forge(j, (f) => { f.pageLayer = pageLayer; }), without, opts).problems.join("; ")).toMatch(/relies on page layer/);
    }
  });
  it("pages that are not pages of the layer they name are found when the layer is at hand", async () => {
    const { j, ctx, opts } = await paged();
    expect(replayJournal(forge(j, (f) => { f.pages[1] = [60, 125]; }), ctx, opts).problems.join("; ")).toMatch(/not pages of the layer they name/);
  });
  it("pages that do not hold the position are refused, with the layer at hand and without it", async () => {
    for (const layer of ["ctx", "without"] as const) {
      const x = await paged();
      expect(replayJournal(forge(x.j, (f) => { f.pages = [[130, 4000]]; }), x[layer], x.opts).problems.join("; ")).toMatch(/do not hold the position/);
    }
  });
  it("visible text that does not start at the position, or leaves the document, is refused", async () => {
    for (const visible of [[5, 60], [0, 99_999_999]]) {
      const { j, ctx, opts } = await paged();
      expect(replayJournal(forge(j, (f) => { (f as unknown as { visible: number[] }).visible = visible; }), ctx, opts).problems.join("; ")).toMatch(/the recorded visible text/);
    }
  });
  it("a page with only a separator, or the rest of a word, is a page to be shown: the run stops before it", () => {
    const w = words();
    const pages = [{ start: 0, end: w[1]!.end }, { start: w[1]!.end, end: w[2]!.start }, { start: w[2]!.start, end: 4000 }]; // the middle page holds no word
    expect(coveredRun(base, [[0, w[1]!.end]], 0, pages)).toEqual([0, w[1]!.end]);
    expect(coveredRun(base, [[0, w[1]!.end]], 0)).toEqual([0, w[2]!.start]);
    const cut = w[0]!.start + 1; // a word continued on the next page
    expect(coveredRun(base, [[0, cut]], 0, [{ start: 0, end: cut }, { start: cut, end: 4000 }])).toEqual([0, cut]);
  });
  it("a live plan stops before a page that holds no word, instead of passing it with the words around it", async () => {
    const r = await rig({ "progression.advance.unit": "paragraph" }, "conventional");
    const w = words();
    const pages = [{ start: 0, end: w[1]!.end }, { start: w[1]!.end, end: w[2]!.start }, { start: w[2]!.start, end: 4000 }];
    const ctx = { ...r.ctx, layers: { ...r.ctx.layers, page: { ...base.layers.word!, layerKind: "page", origin: "computed", spansHash: "a".repeat(64), spans: pages } }, extents: extents(r.mode, 0, [0, w[1]!.end]) } as unknown as ReadingContext;
    const p = planAdvance(ctx, initialState(ctx, "m", 0));
    expect("plan" in p && [p.plan.to, p.plan.coverage.status]).toEqual([w[1]!.end, "subdivided"]);
  });
  it("a run that ends inside a word ends there, with no page map to say so", () => {
    const cut = words()[0]!.start + 1;
    expect(coveredRun(base, [[0, cut]], 0)).toEqual([0, cut]);
  });
  it("at a position inside a word, the rest of that word must be shown before the next one counts (O29 §3)", () => {
    const [w0, w1, w2] = words() as [Span, Span, Span];
    const p0 = w0.start + 1;
    const pages = [{ start: 0, end: p0 }, { start: p0, end: 4000 }];
    for (const map of [undefined, pages]) {
      expect(coveredRun(base, [[w1.start, w1.end]], p0, map), "the rest is not visible, the next word is").toEqual([p0, p0]);
      expect(coveredRun(base, [[p0 + 1, w1.end]], p0, map), "only a later part of it is visible").toEqual([p0, p0]);
      expect(coveredRun(base, [[p0, w0.end]], p0, map), "the rest alone is readable").toEqual([p0, w1.start]);
      expect(coveredRun(base, [[p0, w0.end], [w1.start, w1.end]], p0, map)).toEqual([p0, w2.start]);
    }
  });
  it("a plan from inside a word never passes its unseen rest, and keeps positive exposure for a visible one", async () => {
    const r = await rig({ "progression.advance.unit": "paragraph" }, "magnified-pane");
    const [w0, w1] = words() as [Span, Span];
    const p0 = w0.start + 1;
    const at = (visible: Array<[number, number]>) => {
      const ctx = { ...r.ctx, extents: extents(r.mode, p0, ...visible) } as unknown as ReadingContext;
      const p = planAdvance(ctx, initialState(ctx, "m", p0));
      return "plan" in p ? [p.plan.to, p.plan.coverage.status, p.plan.dwellMs > 0] : p;
    };
    expect(at([[w1.start, w1.end]])).toEqual([null, "uncovered", false]);
    expect(at([[p0, w0.end]])).toEqual([w1.start, "subdivided", true]);
  });
  it("a missing fact is malformed, never read as \"none\"", async () => {
    const { j, ctx, opts } = await paged();
    delete (advances(j)[0]!.source as unknown as { plan: { facts: Partial<Facts> } }).plan.facts.pageLayer;
    expect(replayJournal(j, ctx, opts)).toMatchObject({ refused: true });
  });
});

describe("exposure of each subject on its own (06 §4, O28 §7)", () => {
  const region = (spans: Array<[number, number]>) => ({ kind: "region", regionId: "text", scope: "document", spans, extent: "measured" });
  const focal = { kind: "focal", spans: [[0, 100]], extent: "estimated" };
  const mark = (a: number, b: number) => ({ kind: "highlighted", rule: "next", spans: [[a, b]], extent: "estimated" });
  const log = () => {
    let t = 0;
    const l = new ObservationLog("s", () => t, () => null);
    l.record("session.start", { visible: true });
    const show = (subjects: unknown[], more: Record<string, unknown> = {}) => l.record("presented", { focus: { start: 0, end: 100 }, configuration: "m", effectiveHash: "h1", presentation: "p", playback: "playing", subjects, ...more });
    return { l, show, at: (x: number) => { t = x; } };
  };
  const brief = (xs: ReturnType<typeof subjectExposures>) => xs.map((x) => [x.kind, x.spans[0], x.ui_subject_exposure_ms, x.closedBy]);

  it("a highlight moving over an unchanged focus and region: the combined interval splits, the focus and region do not", () => {
    const { l, show, at } = log();
    show([region([[0, 500]]), focal, mark(0, 10)]);
    at(200);
    show([region([[0, 500]]), focal, mark(10, 20)]);
    at(500);
    show([region([[0, 500]]), focal, mark(20, 30)]);
    at(900);
    l.record("session.end");
    expect(presentationDurations(l.entries).map((x) => x.ui_presentation_ms)).toEqual([200, 300, 400]);
    expect(brief(subjectExposures(l.entries))).toEqual([
      ["highlighted", [0, 10], 200, "spans-change"], ["region", [0, 500], 900, "session-end"], ["focal", [0, 100], 900, "session-end"],
      ["highlighted", [10, 20], 300, "spans-change"], ["highlighted", [20, 30], 400, "session-end"],
    ]);
  });
  it("what was selected, intended, planned and visible of the same text are different quantities (O29 §5)", () => {
    const { l, show, at } = log();
    const sel = { kind: "focal", quantity: "selected", spans: [[0, 100]], extent: "estimated" };
    const vis = (b: number) => ({ kind: "focal", quantity: "visible", spans: [[0, b]], extent: "measured" });
    show([sel, vis(100)]);
    at(200);
    show([sel, vis(40)]); // part of the focus is cut now
    at(300);
    show([sel]); // scrolled away: still selected
    at(1000);
    l.record("session.end");
    expect(subjectExposures(l.entries).map((x) => [x.metric, x.kind, x.quantity, x.spans[0], x.ui_subject_exposure_ms, x.closedBy])).toEqual([
      ["ui_subject_exposure_ms/2", "focal", "visible", [0, 100], 200, "spans-change"], ["ui_subject_exposure_ms/2", "focal", "selected", [0, 100], 1000, "session-end"],
      ["ui_subject_exposure_ms/2", "focal", "visible", [0, 40], 100, "no-longer-shown"],
    ]);
  });
  it("a speed change alone does not end an exposure; another presentation of the same text does; hiding censors", () => {
    const { l, show, at } = log();
    show([focal]);
    at(100);
    show([focal], { effectiveHash: "h2", playback: "paused" });
    at(300);
    show([focal], { effectiveHash: "h3", presentation: "larger" });
    at(450);
    l.record("visibility", { visible: false });
    at(9000);
    show([focal]); // a frame that still ran on a hidden page opens nothing
    const x = subjectExposures(l.entries);
    expect(brief(x)).toEqual([["focal", [0, 100], 300, "presentation-change"], ["focal", [0, 100], 150, "hidden"]]);
    expect(x.map((y) => y.censored)).toEqual([false, true]);
  });
});
