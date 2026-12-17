// R3.2b acceptance (O27 §4–§7; r3-spec 02, 04, 06): playback intent and availability, the advancement plan, the
// scheduler's generations and the journal/4 replay evidence. Expected values are stated independently: durations from
// the formula 60 000 · words / wpm with hand-counted words of the fixture, states from the rulings named per test.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  type ActionEntry, actionEntries, type ConfigResolution, FakeClock, initialState, intervalDuration, type Journal, makeLayer, planAdvance, type ReadingContext,
  ObservationLog, presentationDurations, ReadingSession, replayJournal, resolveConfiguration, runtimeInfo, Scheduler, schedulerPort, type SpanLayer, type TimelineSource, toModeConfig,
  validateV4Envelope, WPM_V2_DEFAULTS,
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
const PRESETS = Object.keys(library).sort();

let base: ReadingContext;
let configs: Record<string, Record<string, ConfigResolution>>;
let pagesPer: (n: number) => Promise<SpanLayer>;

beforeAll(async () => {
  const ctx = await readingContext();
  configs = {};
  for (const device of Object.keys(devices)) {
    configs[device] = Object.fromEntries(await Promise.all(PRESETS.map(async (id) => [id, await resolveConfiguration({ interfaceProfile: ui, modeId: id, library, device: devices[device] })] as const)));
  }
  const paragraphs = ctx.layers.paragraph!.spans;
  pagesPer = (per: number) => makeLayer(ctx.doc, {
    layerKind: "page", origin: "computed", partition: false, nestedIn: null,
    fingerprint: { name: "layout.paginated", version: "1", locale: null, granularity: "page", params: { per }, runtime: runtimeInfo() },
    spans: paragraphs.filter((_, i) => i % per === 0).map((p, i, a) => ({ start: p.start, end: i + 1 < a.length ? a[i + 1]!.start : paragraphs.at(-1)!.end })),
  });
  base = { ...ctx, layers: { ...ctx.layers, page: await pagesPer(2) }, modes: modesOf(configs.desktop!) };
});
const modesOf = (c: Record<string, ConfigResolution>) => Object.fromEntries(Object.entries(c).map(([id, r]) => [id, { ...toModeConfig(r.effective), effectiveHash: r.effectiveHash }]));

/**
 * A renderer that requests a generation on every change and acknowledges it (or never). `rendererFirst` subscribes the
 * renderer before the scheduler, as the DOM reader does: it requests at once and acknowledges on the next "frame"
 * (a zero-delay timer), so its request precedes the scheduler's cancel and new plan (P1-1).
 */
function rig(mode: string, ctx = base, ack = true, rendererFirst = false) {
  const clock = new FakeClock();
  const session = new ReadingSession(ctx, initialState(ctx, mode, 0), undefined, { now: () => clock.now(), sessionId: "r32b" });
  let scheduler!: Scheduler;
  if (rendererFirst) session.subscribe((e) => {
    if (e.kind === "execution" && e.entry.op !== "release") return;
    const g = scheduler.requestPresentation();
    clock.setTimer(0, () => scheduler.acknowledge(g));
  });
  scheduler = new Scheduler(schedulerPort(session), clock);
  if (ack && !rendererFirst) session.subscribe((e) => {
    if (e.kind === "execution" && e.entry.op !== "release") return;
    scheduler.acknowledge(scheduler.requestPresentation());
  });
  const timeline = () => actionEntries(session.journal).filter((e) => e.source.kind === "timeline");
  return { clock, session, scheduler, timeline };
}
const variant = (ctx: ReadingContext, id: string, from: string, patch: (m: any) => void): ReadingContext => {
  const m = structuredClone(ctx.modes[from]!) as any;
  m.id = id;
  patch(m);
  return { ...ctx, modes: { ...ctx.modes, [id]: m } };
};
const words = () => base.layers.word!.spans;

describe("Play from every shipped preset, without replacing the presentation (O27 §4, O21 A1, r8/r9)", () => {
  it("each shipped preset on each shipped device opens idle, offers Play on its control, and plays in place", () => {
    for (const device of Object.keys(devices)) {
      const ctx = { ...base, modes: modesOf(configs[device]!) };
      for (const id of PRESETS) {
        const { session, clock, timeline } = rig(id, ctx);
        expect([`${device}/${id}`, session.state.intent, session.playback]).toEqual([`${device}/${id}`, "idle", "paused"]);
        clock.advance(10_000);
        expect(timeline(), `${device}/${id}: no autoplay on open`).toEqual([]);
        expect(session.input("control.playPause"), `${device}/${id}`).toMatchObject({ status: "applied" });
        expect([session.state.intent, session.state.activeConfiguration]).toEqual(["playing", id]);
        clock.advance(60_000);
        expect(timeline().length, `${device}/${id}: it advances`).toBeGreaterThan(0);
        expect(session.state.activeConfiguration).toBe(id);
      }
    }
  });

  it("with the renderer hearing changes first (as in the DOM reader), Next and Previous while playing keep playing", () => {
    // P1-1: the renderer's request precedes the scheduler's cancel entry; it must still start the new plan.
    const { session, clock, timeline } = rig("rsvp-word", base, true, true);
    session.dispatch({ type: "playback.resume" });
    clock.advance(1000);
    const before = timeline().length;
    session.dispatch({ type: "nav.next" });
    session.dispatch({ type: "nav.previous" });
    clock.advance(1000);
    expect(session.state.intent).toBe("playing");
    expect(timeline().length).toBeGreaterThan(before + 2);
  });

  it("mixed inhibitions: hidden and obstructed together; showing again keeps the obstruction and never resumes", () => {
    const { session, clock, timeline } = rig("rsvp-word");
    session.dispatch({ type: "playback.resume" });
    session.setObstructed("sheet:contents", true);
    session.setHidden(true);
    expect(session.inhibitions.map((i) => `${i.kind}:${i.source}`).sort()).toEqual(["hidden:document", "obstructed:sheet:contents"].sort());
    expect(session.state.intent).toBe("idle"); // hidden pauses (02 §3)
    session.setHidden(false);
    expect(session.inhibitions.map((i) => `${i.kind}:${i.source}`)).toEqual(["obstructed:sheet:contents"]);
    expect(session.dispatch({ type: "playback.resume" }).status).toBe("applied"); // obstruction lets Play record intent
    clock.advance(5000);
    expect(timeline()).toEqual([]);
    session.setObstructed("sheet:contents", false);
    clock.advance(1000);
    expect(timeline().length).toBeGreaterThan(0);
  });

  it("explicit disablement of the running configuration while playing pauses with its reason; re-enabling does not resume", () => {
    const { session, clock, timeline } = rig("phrase");
    session.dispatch({ type: "playback.resume" });
    clock.advance(2000);
    const n = timeline().length;
    const off = structuredClone(session.ctx.modes.phrase!) as any;
    off.progression.automatic = "disabled";
    session.replaceContext({ ...session.ctx, modes: { ...session.ctx.modes, phrase: off } }, "progression off");
    expect([session.state.intent, session.playback]).toEqual(["idle", "manual"]);
    expect(actionEntries(session.journal).at(-1)).toMatchObject({ source: { kind: "system", reason: "progression-disabled" } });
    session.replaceContext({ ...session.ctx, modes: { ...session.ctx.modes, phrase: base.modes.phrase! } }, "progression on");
    clock.advance(5000);
    expect([session.playback, timeline().length]).toEqual(["paused", n]);
  });

  it("restoring a session saved while playing never autoplays (02 §4)", () => {
    const saved = { ...initialState(base, "paced-phrase", 0), intent: "playing" as const };
    const s = new ReadingSession(base, saved);
    expect([s.state.intent, s.playback]).toEqual(["idle", "paused"]);
  });

  it("pausing and resuming keeps the configured speed and the retained pacing", () => {
    const ctx = variant(base, "fast", "phrase", (m) => { m.timing.params.wpm = 400; });
    const { session, clock, timeline } = rig("fast", ctx);
    session.dispatch({ type: "playback.resume" });
    clock.advance(10_000);
    session.dispatch({ type: "playback.pause" });
    session.dispatch({ type: "playback.resume" });
    clock.advance(10_000);
    expect(new Set(timeline().map((e) => (e.source as TimelineSource).plan.wpm))).toEqual(new Set([400]));
    expect((session.ctx.modes.fast!.timing!.params as { wpm: number }).wpm).toBe(400);
  });

  it("explicit disablement and later restoration: disabled is manual, restoring makes Play available but never resumes", () => {
    const ctx = variant(variant(base, "off", "phrase", (m) => { m.progression.automatic = "disabled"; }), "on", "phrase", () => {});
    const { session, clock, timeline } = rig("off", ctx);
    expect([session.playback, session.dispatch({ type: "playback.resume" }).status]).toEqual(["manual", "rejected"]);
    expect((session.ctx.modes.off!.timing!.params as { wpm: number }).wpm).toBe(250); // retained while disabled
    session.dispatch({ type: "mode.switch", payload: { configuration: "on" } });
    clock.advance(10_000);
    expect([session.playback, timeline().length]).toEqual(["paused", 0]);
  });
});

describe("live configuration conversion (O27 §5: focus is independent of advancement, not lost)", () => {
  it("each shipped preset's resolved focus unit reaches the live configuration, independently of its advancement unit", () => {
    // Independent oracle: the presets' own documents say which unit is focal (selection.focusUnit, inherited when absent).
    const own = (id: string): string => library[id]!.spec.selection?.focusUnit ?? own(library[id]!.spec.extends);
    for (const id of PRESETS) expect([id, base.modes[id]!.focus.layer]).toEqual([id, own(id)]);
    expect(new Set(PRESETS.map((id) => base.modes[id]!.focus.layer)).size).toBeGreaterThan(1); // not all one unit
  });
});

describe("advancement and duration (O27 §5; r3-spec 04 §1–§2)", () => {
  it("at 240 WPM a word interval gets 250 ms whether the focus is a word, a phrase or a sentence", () => {
    for (const focus of ["word", "phrase", "sentence"] as const) {
      const ctx = variant(base, "x", "rsvp-word", (m) => {
        m.focus = { layer: focus };
        m.timing.params = { ...WPM_V2_DEFAULTS, wpm: 240 };
        m.progression.advance.unit = "word";
      });
      const r = planAdvance(ctx, initialState(ctx, "x", 0));
      if ("unavailable" in r) throw new Error(r.unavailable);
      expect([focus, r.plan.interval, r.plan.dwellMs]).toEqual([focus, [words()[0]!.start, words()[1]!.start], 250]);
    }
  });

  it("the default rate is base WPM plus pauses; the normalised average is a separate policy without them", () => {
    // The first sentence of the fixture ends inside the first interval of a sentence-unit plan.
    const ctx = variant(base, "s", "rsvp-word", (m) => {
      m.timing.params = { ...WPM_V2_DEFAULTS, wpm: 240, sentencePauseMs: 400 };
      m.progression.advance.unit = "sentence";
    });
    const r = planAdvance(ctx, initialState(ctx, "s", 0));
    if ("unavailable" in r) throw new Error(r.unavailable);
    const sentence = base.layers.sentence!.spans[0]!;
    const n = words().filter((w) => w.start >= sentence.start && w.start < sentence.end).length;
    expect(r.plan.durationParts.base).toBe((60_000 * n) / 240);
    expect(r.plan.dwellMs).toBe((60_000 * n) / 240 + 400);
    const avg = variant(ctx, "a", "s", (m) => { m.timing.params.rate = "normalised-average"; });
    const ra = planAdvance(avg, initialState(avg, "a", 0));
    if ("unavailable" in ra) throw new Error(ra.unavailable);
    expect(ra.plan.durationParts.delays).toEqual([]);
  });

  it("independent manual and automatic step sizes: Next moves a phrase, the timeline a word", () => {
    const ctx = variant(base, "m", "rsvp-word", (m) => {
      m.navigation = { step: "phrase" };
      m.progression.advance.unit = "word";
    });
    const { session, clock, timeline } = rig("m", ctx);
    session.dispatch({ type: "nav.next" });
    const phrase1 = base.layers.phrase!.spans[1]!.start;
    expect(session.state.progress.start).toBe(phrase1);
    session.dispatch({ type: "playback.resume" });
    clock.advance(250);
    const next = words().find((w) => w.start > phrase1)!.start;
    expect([timeline().length, session.state.progress.start]).toEqual([1, next]);
  });

  it("a readable fragment gets at least one word's time; an interval with no word start and no readable text gets none", () => {
    const p = { ...WPM_V2_DEFAULTS, wpm: 240 };
    const w = words()[5]!;
    const fragment = intervalDuration(base, [w.start + 1, w.end], p); // the rest of a word: no word starts in it
    expect([fragment.quantity, fragment.readable, fragment.dwellMs]).toEqual([0, true, 250]);
    const gap = intervalDuration(base, [words()[0]!.end, words()[1]!.start], p); // the space between two words
    expect([gap.quantity, gap.readable, gap.dwellMs]).toEqual([0, false, 0]);
  });

  it("a paginated plan stops at the visible page end (subdivision), and the next plan starts there", () => {
    const ctx = variant(base, "pg", "paced-sentence", (m) => { m.progression.advance.unit = "paragraph"; m.progression.advance.count = 3; });
    const r = planAdvance(ctx, initialState(ctx, "pg", 0));
    if ("unavailable" in r) throw new Error(r.unavailable);
    const page0 = base.layers.page!.spans[0]!;
    expect([r.plan.coverage, r.plan.to]).toEqual([{ status: "subdivided", at: page0.end, assessedBy: "page-map" }, page0.end]);
  });

  it("without a page map a paginated plan is unestablished: the inhibition is raised, and the page map resolves it", async () => {
    const { page: _p, ...stored } = base.layers;
    const ctx = { ...base, layers: stored };
    const { session, clock, timeline } = rig("paced-phrase", ctx);
    session.dispatch({ type: "playback.resume" });
    expect(session.inhibitions).toEqual([{ kind: "exposure-unestablished", source: "page-map" }]);
    clock.advance(10_000);
    expect(timeline()).toEqual([]);
    session.replaceContext({ ...ctx, layers: { ...stored, page: base.layers.page! } }, "layout");
    expect(session.inhibitions).toEqual([]);
    clock.advance(10_000);
    expect(timeline().length).toBeGreaterThan(0);
  });

  it("a layout change during the dwell supersedes the plan; the new one waits for its own acknowledgement", async () => {
    const { session, clock, scheduler, timeline } = rig("paced-sentence", base, false);
    session.dispatch({ type: "playback.resume" });
    scheduler.acknowledge(scheduler.requestPresentation());
    const first = scheduler.describe()!;
    clock.advance(first.dwellMs / 2);
    const page = await pagesPer(1); // the first page now ends earlier: the plan's interval changes
    session.replaceContext({ ...session.ctx, layers: { ...session.ctx.layers, page } }, "relayout");
    const second = scheduler.describe()!;
    expect([second.executionGeneration, second.phase]).toEqual([first.executionGeneration + 1, "awaiting-acknowledgement"]);
    expect(session.journal.entries.filter((e) => e.kind === "execution" && e.op === "cancel")).toMatchObject([{ executionGeneration: first.executionGeneration, reason: "superseded", presentationGeneration: 1, dwellMs: first.dwellMs }]);
    clock.advance(60_000);
    expect(timeline()).toEqual([]);
    scheduler.acknowledge(scheduler.requestPresentation());
    clock.advance(second.dwellMs);
    expect(timeline()).toHaveLength(1);
  });

  it("stopAt chapter: the plan ends at the next chapter start, and arriving there pauses with its reason", async () => {
    // The fixture has no chapter layer: a computed one starts a second chapter at the third paragraph.
    const paragraphs = base.layers.paragraph!.spans;
    const at = paragraphs[2]!.start;
    const chapter = await makeLayer(base.doc, {
      layerKind: "chapter", origin: "computed", partition: false, nestedIn: null,
      fingerprint: { name: "test.chapters", version: "1", locale: null, granularity: "chapter", params: { at }, runtime: runtimeInfo() },
      spans: [{ start: paragraphs[0]!.start, end: at }, { start: at, end: paragraphs.at(-1)!.end }],
    });
    const ctx = variant({ ...base, layers: { ...base.layers, chapter } }, "c", "rsvp-word", (m) => { m.progression.advance = { unit: "sentence", count: 16, stopAt: "chapter" }; });
    const startWord = words().filter((w) => w.start < at).at(-3)!.start;
    const r = planAdvance(ctx, { ...initialState(ctx, "c", 0), progress: { ...initialState(ctx, "c", 0).progress, start: startWord } });
    if ("unavailable" in r) throw new Error(r.unavailable);
    expect(r.plan.to).toBe(at);
    const { session, clock } = rig("c", ctx);
    session.dispatch({ type: "nav.goto", payload: { start: startWord } });
    session.dispatch({ type: "playback.resume" });
    clock.advance(60_000);
    expect([session.state.progress.start, session.state.intent]).toEqual([at, "idle"]);
    expect(actionEntries(session.journal).at(-1)).toMatchObject({ action: { type: "playback.pause" }, source: { kind: "system", reason: "chapter-boundary" } });
  });

  it("reaching the document end pauses with its reason", () => {
    const ctx = variant(base, "w", "rsvp-word", () => {});
    const { session, clock } = rig("w", ctx);
    session.dispatch({ type: "nav.goto", payload: { start: words().at(-2)!.start } });
    session.dispatch({ type: "playback.resume" });
    clock.advance(10_000);
    expect(session.state.intent).toBe("idle");
    expect(actionEntries(session.journal).at(-1)).toMatchObject({ action: { type: "playback.pause" }, source: { kind: "system", reason: "end-of-document" } });
  });
});

describe("observation/3 subjects (O27 §6; r3-spec 06 §4)", () => {
  it("a change of the highlighted or advancement subject closes the interval even when focus, configuration and playback are unchanged", () => {
    let t = 0;
    const log = new ObservationLog("s", () => t, () => null);
    const key = { focus: { start: 0, end: 20 }, configuration: "c", effectiveHash: "h", playback: "playing" };
    const subjects = (adv: [number, number]) => [{ kind: "focal", spans: [[0, 20]], extent: "estimated" }, { kind: "advancement", spans: [adv], extent: "estimated" }];
    log.record("presented", { ...key, subjects: subjects([0, 4]) });
    t += 250;
    log.record("presented", { ...key, subjects: subjects([4, 9]) }); // the plan moved on inside the same focal unit
    t += 250;
    log.record("presented", { ...key, subjects: subjects([4, 9]) }); // a repaint: the interval continues
    t += 100;
    log.record("session.end");
    const d = presentationDurations(log.entries);
    expect(d.map((x) => [x.metric, x.ui_presentation_ms, x.closedBy])).toEqual([["ui_presentation_ms/4", 250, "subject-change"], ["ui_presentation_ms/4", 350, "session-end"]]);
    expect(d[0]!.subjects).toEqual(subjects([0, 4]));
  });
});

describe("journal/4 replay evidence (O27 §6; r3-spec 06 §5)", () => {
  const recorded = () => {
    const r = rig("rsvp-word");
    r.session.dispatch({ type: "playback.resume" });
    r.clock.advance(600);
    r.session.setObstructed("sheet:settings", true);
    r.clock.advance(1000);
    r.session.setObstructed("sheet:settings", false);
    r.clock.advance(600);
    r.scheduler.stop();
    return r.session;
  };
  const tamper = (s: ReadingSession, f: (j: Journal) => void) => {
    const j = structuredClone(s.journal);
    f(j);
    return replayJournal(j, s.ctx);
  };
  const firstTimeline = (j: Journal) => j.entries.find((e): e is ActionEntry => e.kind === "action" && e.source.kind === "timeline")!;

  it("an honest journal replays with no problem and no divergence; execution entries never change state", () => {
    const s = recorded();
    expect(validateV4Envelope(s.journal)).toEqual([]);
    const r = replayJournal(s.journal, s.ctx);
    expect([r.problems, r.divergences, r.semantics]).toEqual([[], [], "v4"]);
    // The obstruction cancels the pending execution (journalled with its reason); stopping cancels the last one.
    expect(s.journal.entries.filter((e) => e.kind === "execution").map((e) => `${(e as { op: string }).op}${"reason" in e && (e as { op: string }).op === "cancel" ? `:${(e as { reason: string }).reason}` : ""}`)).toEqual(["inhibit", "cancel:inhibited", "release", "cancel:stopped"]);
  });

  it("each consequential field is checked: plan, plan key, dwell, generation, acknowledgement, inhibition order", () => {
    const s = recorded();
    const cases: Array<[string, (j: Journal) => void, RegExp]> = [
      ["interval", (j) => { const src = firstTimeline(j).source as TimelineSource; src.plan.interval = [0, 999]; }, /recorded plan does not have the recorded key|recorded plan differs/],
      ["plan key", (j) => { (firstTimeline(j).source as TimelineSource).planKey = "plan:0000000000000000"; }, /does not have the recorded key|timeline action does not/],
      ["dwell", (j) => { (firstTimeline(j).source as TimelineSource).dwellMs = 10; }, /dwell 10 ms is not the plan's/],
      ["fired early", (j) => { (firstTimeline(j).source as TimelineSource).startedAt += 100; }, /before its dwell .* elapsed|did not start at the acknowledgement/],
      ["no acknowledgement", (j) => { const src = firstTimeline(j).source as TimelineSource; src.acknowledgedAt = null; src.presentationGeneration = null; }, /without an acknowledgement/],
      ["generation reused", (j) => {
        const tl = j.entries.filter((e): e is ActionEntry => e.kind === "action" && e.source.kind === "timeline");
        const g = (tl[0]!.source as TimelineSource).executionGeneration;
        (tl[1]!.source as TimelineSource).executionGeneration = g;
        tl[1]!.action = { ...tl[1]!.action, payload: { ...tl[1]!.action.payload, execution: g } };
      }, /execution generation \d+ used twice/],
      ["release without inhibit", (j) => { j.entries = j.entries.filter((e) => !(e.kind === "execution" && e.op === "inhibit")).map((e, i) => ({ ...e, seq: i })); }, /released, but it is not active/],
    ];
    for (const [name, f, re] of cases) {
      const r = tamper(s, f);
      expect([name, [...r.problems, ...r.divergences.map((d) => JSON.stringify(d))].join(" ")]).toEqual([name, expect.stringMatching(re)]);
    }
  });

  it("an advance recorded while an inhibition was active is refused: the reducer rejects it under the replayed inhibitions", () => {
    // P2-7: the tamper keeps time order and every other check intact (the release is removed, not moved), so
    // the only thing that can catch it is the reducer refusing a timeline advance while an inhibition is active.
    const s = recorded();
    let at = -1;
    const r = tamper(s, (j) => {
      const rel = j.entries.findIndex((e) => e.kind === "execution" && e.op === "release");
      j.entries.splice(rel, 1);
      j.entries.forEach((e, i) => { e.seq = i; });
      at = j.entries.findIndex((e, i) => i >= rel && e.kind === "action" && e.source.kind === "timeline");
    });
    expect(at).toBeGreaterThan(0);
    // Nothing up to and including that entry is a problem; later entries are consequences of the rejected step.
    expect(r.problems.filter((p) => Number(/^entry (\d+)/.exec(p)?.[1] ?? -1) <= at)).toEqual([]);
    expect(r.divergences[0]).toMatchObject({ seq: at, expectedStatus: "applied", gotStatus: "rejected" });
  });

  it("an honest rate change during a dwell replays with no problem; a forged continuation is refused", () => {
    // P1-2 / P2-3. The speed changes half-way through an acknowledged dwell (04 §5: the elapsed fraction is kept).
    const ctx = variant(base, "r", "rsvp-word", () => {});
    const fast = variant(ctx, "r2", "r", (m) => { m.timing.params.wpm = 500; });
    const { session, clock, scheduler } = rig("r", fast);
    session.dispatch({ type: "playback.resume" });
    clock.advance(100);
    session.replaceContext({ ...session.ctx, modes: { ...session.ctx.modes, r: { ...session.ctx.modes.r2!, id: "r" } } }, "speed");
    clock.advance(1000);
    scheduler.stop();
    const tl = actionEntries(session.journal).filter((e) => e.source.kind === "timeline");
    const cont = tl.find((e) => (e.source as TimelineSource).continuedFrom);
    expect(cont, "the first advance continues the cancelled execution").toBeTruthy();
    const honest = replayJournal(session.journal, session.ctx);
    expect([honest.problems, honest.divergences]).toEqual([[], []]);
    // Forged: an earlier start with a matching larger fraction is refused, because the start must follow from the
    // fraction and the fraction from the cancelled execution; and a continuation of an execution never cancelled.
    const forge = (f: (s: TimelineSource) => void) => tamper(session, (j) => {
      const e = j.entries.find((x): x is ActionEntry => x.kind === "action" && x.source.kind === "timeline" && Boolean((x.source as TimelineSource).continuedFrom))!;
      f(e.source as TimelineSource);
    }).problems.join(" ");
    expect(forge((s) => { s.startedAt -= 50; })).toMatch(/does not follow from its recorded fraction/);
    expect(forge((s) => { s.continuedFrom = { executionGeneration: 99, fraction: s.continuedFrom!.fraction }; })).toMatch(/was not a started execution just cancelled for a rate change/);
  });

  it("malformed v4 envelopes are refused before replay, never thrown", () => {
    const s = recorded();
    const pagesX = structuredClone(s.journal) as any;
    pagesX.entries.find((e: any) => e.kind === "action" && e.source.kind === "timeline").source.plan.facts = { pages: "x" };
    const excursionNull = structuredClone(s.journal) as any;
    excursionNull.initialState.excursions = [null];
    const badContinuation = structuredClone(s.journal) as any;
    badContinuation.entries.find((e: any) => e.kind === "action" && e.source.kind === "timeline").source.continuedFrom = "x";
    for (const bad of [{ ...s.journal, semantics: { reducer: "reading-reducer/9" } }, { ...s.journal, entries: "x" }, { ...s.journal, initialState: null }, pagesX, excursionNull, badContinuation]) {
      let r: ReturnType<typeof replayJournal> | undefined;
      expect(() => { r = replayJournal(bad, s.ctx); }).not.toThrow();
      expect(r!.refused).toBe(true);
    }
  });
});
