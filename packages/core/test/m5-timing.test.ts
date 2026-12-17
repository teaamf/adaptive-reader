// M5 acceptance checklist: timing, journal replay and observation (A11, A14). R3.2b port: the v1 pacer is replaced by
// the advancement scheduler (timing.wpm@2, presentation generations, reading-state/2, action-journal/4). Oracle changes
// are marked "R3.2b oracle change" with the ruling; the old assertions are kept in the (unpublished) development notes.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  type Action, type ActionEntry, actionEntries, buildExport, type ConfigResolution, manifestModes, FakeClock, journalFromJsonl, journalToJsonl, makeLayer, ObservationLog,
  observationsFromJsonl, observationsToJsonl, Scheduler, schedulerPort, presentationDurations, type ReadingContext, ReadingSession,
  replayContext, replayJournal, resolveConfiguration, runtimeInfo, type SpanLayer, toModeConfig, intervalDuration, initialState,
  deriveFocus, planAdvance, type TimelineSource, WPM_V2_DEFAULTS,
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
const MODES = ["conventional", "phrase", "rsvp-word", "paced-phrase", "paced-sentence"];

let base: ReadingContext;
let configs: Record<string, ConfigResolution>;
const modesOf = (c: Record<string, ConfigResolution>) => Object.fromEntries(Object.entries(c).map(([id, r]) => [id, { ...toModeConfig(r.effective), effectiveHash: r.effectiveHash }]));

beforeAll(async () => {
  const ctx = await readingContext();
  configs = Object.fromEntries(await Promise.all(MODES.map(async (id) => [id, await resolveConfiguration({ interfaceProfile: ui, modeId: id, library, device: devices.desktop })] as const)));
  // R3.2b: the paginated presets need the computed page map to assess an advancement's coverage (r3-spec 04 §3); the
  // renderer supplies it. Two paragraphs per page here, as a layout would compute one.
  const paragraphs = ctx.layers.paragraph!.spans;
  const page = await makeLayer(ctx.doc, {
    layerKind: "page", origin: "computed", partition: false, nestedIn: null,
    fingerprint: { name: "layout.paginated", version: "1", locale: null, granularity: "page", params: { per: 2 }, runtime: runtimeInfo() },
    spans: paragraphs.filter((_, i) => i % 2 === 0).map((p, i, a) => ({ start: p.start, end: i + 1 < a.length ? a[i + 1]!.start : paragraphs.at(-1)!.end })),
  });
  base = { ...ctx, layers: { ...ctx.layers, page }, modes: modesOf(configs) };
});

/**
 * A session + fake clock + scheduler, as the renderer wires them. `presentAfter` simulates the renderer: on every
 * change it requests a presentation generation and acknowledges it after that many ms (0 = at once; null = never).
 * A later request supersedes an earlier one, as a cancelled animation frame does.
 */
function rig(mode: string, at = 0, ctx = base, presentAfter: number | null = 0) {
  const clock = new FakeClock();
  const session = new ReadingSession(ctx, initialState(ctx, mode, at), undefined, { now: () => clock.now(), sessionId: "s1" });
  const scheduler = new Scheduler(schedulerPort(session), clock);
  const presentedUnits: number[] = [];
  let pending: number | null = null;
  const presentNow = (g: number) => {
    if (g !== pending) return;
    const f = deriveFocus(session.ctx, session.state);
    presentedUnits.push(f?.span.start ?? -1);
    scheduler.acknowledge(g);
  };
  session.subscribe((e) => {
    if (presentAfter === null || (e.kind === "execution" && e.entry.op !== "release")) return;
    const g = (pending = scheduler.requestPresentation());
    if (presentAfter === 0) presentNow(g);
    else clock.setTimer(presentAfter, () => presentNow(g));
  });
  const unit = () => deriveFocus(session.ctx, session.state)!.span;
  const dur = () => {
    const r = planAdvance(session.ctx, session.state);
    if ("unavailable" in r) throw new Error(r.unavailable);
    return r.plan.dwellMs;
  };
  return { clock, session, scheduler, unit, dur, presentedUnits, play: () => session.dispatch({ type: "playback.resume" }) };
}
const timeline = (s: ReadingSession) => actionEntries(s.journal).filter((e) => e.source.kind === "timeline");
const withWpm = (ctx: ReadingContext, id: string, params: Record<string, unknown>): ReadingContext =>
  ({ ...ctx, modes: { ...ctx.modes, [id]: { ...ctx.modes[id]!, timing: { policy: "timing.wpm", version: "2", params: { ...WPM_V2_DEFAULTS, ...params } } } } });

describe("duration policy timing.wpm@2 (base rate over words starting in the interval)", () => {
  it("t = 60 000 × words / wpm", () => {
    const words = base.layers.word!.spans;
    const span = (n: number): [number, number] => [words[0]!.start, words[n - 1]!.end];
    const p = { ...WPM_V2_DEFAULTS, wpm: 240 };
    expect(intervalDuration(base, span(1), p).parts.base).toBe(250);
    expect(intervalDuration(base, span(4), p).parts.base).toBe(1000);
    expect(intervalDuration(base, span(12), p).parts.base).toBe(3000);
  });
});

describe("M5 checklist", () => {
  it("1. the timeline only generates actions; it cannot write reading state", () => {
    const { clock, session, scheduler, play } = rig("rsvp-word");
    // The scheduler's view of state is a frozen copy: writing to it throws, and the session is unaffected.
    const port = schedulerPort(session);
    expect(() => {
      (port.state as { progress: unknown }).progress = null;
    }).toThrow(TypeError);
    play();
    clock.advance(2000);
    const timeline = actionEntries(session.journal).filter((e) => e.source.kind === "timeline");
    expect(timeline.length).toBe(8); // 8 single-word units at 250 ms
    // R3.2b oracle change (O27 §5, 04 §7): the timeline dispatches the plan's own validated transition, not clock.unitEnd.
    expect(timeline.every((e) => e.action.type === "nav.next" && e.source.kind === "timeline" && e.action.payload?.plan === e.source.planKey && e.action.payload?.execution === e.source.executionGeneration)).toBe(true);
    // Every change of position is a journalled action: replay reproduces it exactly.
    expect(replayJournal(session.journal, session.ctx).divergences).toEqual([]);
    scheduler.stop();
  });

  it("2. identical fake-clock inputs produce identical state transitions", () => {
    const script = (r: ReturnType<typeof rig>) => {
      r.play();
      r.clock.advance(1100);
      r.session.dispatch({ type: "nav.previous" });
      r.clock.advance(700);
      r.session.dispatch({ type: "playback.pause" });
      r.clock.advance(5000);
      r.play();
      r.clock.advance(900);
      return r.session;
    };
    const a = script(rig("paced-phrase"));
    const b = script(rig("paced-phrase"));
    expect(a.journal).toEqual(b.journal);
    expect(a.state).toEqual(b.state);
  });

  it("3. pausing preserves the exact reading position", () => {
    const { clock, session, play, dur } = rig("paced-phrase");
    play();
    clock.advance(dur() + 10); // one phrase advanced, 10 ms into the next
    const at = structuredClone(session.state.progress);
    session.dispatch({ type: "playback.pause" });
    const n = session.journal.entries.length;
    clock.advance(60_000);
    expect(session.state.progress).toEqual(at);
    expect(session.journal.entries).toHaveLength(n);
    expect(clock.pending).toBe(0);
  });

  it("4. manual navigation cancels obsolete scheduled advancement", () => {
    const { clock, session, play, dur } = rig("paced-phrase");
    play();
    const first = dur();
    clock.advance(first * 0.9);
    session.dispatch({ type: "nav.next" }, { kind: "input", trigger: "key.ArrowRight" });
    const manual = session.state.progress.start;
    const second = dur();
    clock.advance(first * 0.2); // the old unit's deadline passes: nothing may fire
    expect(session.state.progress.start).toBe(manual);
    clock.advance(second - first * 0.2 - 1); // the new unit's full duration has not elapsed yet
    expect(session.state.progress.start).toBe(manual);
    clock.advance(2);
    expect(session.state.progress.start).toBeGreaterThan(manual);
    expect(timeline(session)).toHaveLength(1);
  });

  it("5. changing speed never skips or duplicates a progression unit", () => {
    const r = rig("rsvp-word");
    const visited = [r.session.state.progress.start];
    r.session.subscribe((e) => {
      if (e.kind === "action" && e.entry.outcome.status === "applied" && e.entry.action.type === "nav.next") visited.push(e.entry.after.progress);
    });
    r.play();
    const speeds = [240, 600, 120, 1200, 300];
    for (const wpm of speeds) {
      r.clock.advance(r.dur() * 2.5); // two and a half units at the current speed
      r.session.replaceContext(withWpm(r.session.ctx, "rsvp-word", { wpm }), `speed:${wpm}`);
    }
    r.clock.advance(5000);
    const words = base.layers.word!.spans.map((w) => w.start);
    const i0 = words.indexOf(visited[0]!);
    expect(visited).toEqual(words.slice(i0, i0 + visited.length)); // consecutive units, none skipped, none repeated
    expect(visited.length).toBeGreaterThan(10);
  });

  it("5b. a speed change keeps the elapsed fraction of the current unit", () => {
    const r = rig("rsvp-word");
    r.play();
    r.clock.advance(100); // 40% of a 250 ms unit
    const at = r.session.state.progress.start;
    r.session.replaceContext(withWpm(r.session.ctx, "rsvp-word", { wpm: 120 }), "speed");
    expect(r.scheduler.describe()).toMatchObject({ dwellMs: 500, remainingMs: 300 }); // 60% of the new 500 ms
    expect(timeline(r.session)).toHaveLength(0);
    expect(r.session.state.progress.start).toBe(at);
    r.clock.advance(299);
    expect(timeline(r.session)).toHaveLength(0);
    r.clock.advance(1);
    expect(timeline(r.session).map((e) => e.source)).toMatchObject([{ continuedFrom: { fraction: 0.4 }, dwellMs: 500 }]);
  });

  // R3.2b oracle change (O27 §4, O21 A1): phrase is no longer a configuration without progression, so a presentation
  // change while playing keeps playing (was: phrase in between paused it). Progress is preserved as before; switching
  // to a configuration with progression explicitly disabled still pauses (system pause), and it does not restart.
  it("6. switching presentations while playing preserves progress and intent", () => {
    const { clock, session, play } = rig("rsvp-word");
    play();
    clock.advance(1300);
    const at = structuredClone(session.state.progress);
    for (const m of ["paced-phrase", "paced-sentence", "phrase", "rsvp-word"]) {
      session.dispatch({ type: "mode.switch", payload: { configuration: m } });
      expect(session.state.progress).toEqual(at);
      expect(session.playback).toBe("playing");
    }
    const ctx = { ...session.ctx, modes: { ...session.ctx.modes, off: { ...session.ctx.modes.phrase!, id: "off", progression: { ...session.ctx.modes.phrase!.progression!, automatic: "disabled" as const } } } };
    session.replaceContext(ctx, "add a disabled configuration");
    session.dispatch({ type: "mode.switch", payload: { configuration: "off" } });
    expect([session.state.intent, session.playback]).toEqual(["idle", "manual"]);
    expect(actionEntries(session.journal).at(-1)).toMatchObject({ action: { type: "playback.pause" }, source: { kind: "system", reason: "progression-disabled" } });
    session.dispatch({ type: "mode.switch", payload: { configuration: "rsvp-word" } });
    expect(session.playback).toBe("paused"); // does not silently restart
  });

  it("7. opening an excursion pauses automatic progression", () => {
    const { clock, session, play } = rig("paced-phrase");
    play();
    clock.advance(500);
    const fn = base.doc.structure.ids.fn1!;
    session.dispatch({ type: "nav.excursion", payload: { kind: "footnote", start: fn.start, end: fn.end } });
    expect(session.playback).toBe("paused");
    const n = session.journal.entries.length;
    clock.advance(30_000);
    expect(session.journal.entries).toHaveLength(n);
  });

  it("8. a hidden document cannot accumulate unseen advancement", () => {
    const { clock, session, play } = rig("rsvp-word");
    play();
    clock.advance(600);
    const at = session.state.progress.start;
    session.setHidden(true);
    clock.advance(10 * 60_000);
    expect(session.state.progress.start).toBe(at);
    expect(actionEntries(session.journal).at(-1)).toMatchObject({ action: { type: "playback.pause" }, source: { kind: "system", reason: "document-hidden" } });
    expect(session.inhibitions).toEqual([{ kind: "hidden", source: "document" }]);
    session.setHidden(false);
    clock.advance(10_000);
    expect(session.state.progress.start).toBe(at); // returning does not resume on its own
    expect([session.playback, session.inhibitions]).toEqual(["paused", []]);
  });

  it("9. replaying the journal reproduces the final reading state (also after a JSON Lines round trip)", async () => {
    const { clock, session, play } = rig("paced-phrase");
    play();
    clock.advance(2500);
    session.dispatch({ type: "nav.previous" });
    session.dispatch({ type: "selection.set", payload: { start: 10, end: 20 } });
    const fn = base.doc.structure.ids.fn1!;
    session.dispatch({ type: "nav.excursion", payload: { kind: "footnote", start: fn.start, end: fn.end } });
    session.dispatch({ type: "nav.next" });
    session.dispatch({ type: "nav.return" });
    session.dispatch({ type: "mode.switch", payload: { configuration: "rsvp-word" } });
    play();
    clock.advance(1000);
    const { manifest } = await exportOf(session);
    const ctx = replayContext(manifest, base.doc, base.layers);
    const replayed = replayJournal(journalFromJsonl(journalToJsonl(session.journal)), ctx, { configurations: manifestModes(manifest), expect: { entries: manifest.files.journal.entries, finalDigest: manifest.finalDigest }, sessionId: "s1" });
    expect(replayed.divergences).toEqual([]);
    expect(replayed.problems).toEqual([]);
    expect(replayed.state).toEqual(session.state);
  });

  it("9b. a tampered journal is detected: replay reports a divergence at the altered entry (N4 oracle, RS-WF-1)", () => {
    const { clock, session, play } = rig("paced-phrase");
    play();
    clock.advance(2500);
    session.dispatch({ type: "nav.previous" });
    const journal = structuredClone(session.journal);
    const i = journal.entries.findIndex((e) => e.kind === "action" && e.action.type === "nav.next" && e.outcome.status === "applied");
    expect(i).toBeGreaterThanOrEqual(0);
    (journal.entries[i] as ActionEntry).action = { type: "nav.previous" }; // altered action, recorded outcome left as it was
    const r = replayJournal(journal, session.ctx);
    expect(r.divergences.map((d) => d.seq)).toContain(journal.entries[i]!.seq);
    expect(replayJournal(session.journal, session.ctx).divergences).toEqual([]); // the untouched journal still replays cleanly
  });

  it("10. page navigation replays correctly with different (or no) page boundaries", async () => {
    const paragraphs = base.layers.paragraph!.spans;
    const pages = (per: number) => makeLayer(base.doc, {
      layerKind: "page", origin: "computed", partition: false, nestedIn: null,
      fingerprint: { name: "layout.paginated", version: "1", locale: null, granularity: "page", params: { per }, runtime: runtimeInfo() },
      spans: paragraphs.filter((_, i) => i % per === 0).map((p, i, a) => ({ start: p.start, end: i + 1 < a.length ? a[i + 1]!.start : paragraphs.at(-1)!.end })),
    });
    const recorded: ReadingContext = { ...base, layers: { ...base.layers, page: await pages(2) } };
    const s = new ReadingSession(recorded, initialState(recorded, "conventional"), undefined, { now: () => 0 });
    for (let i = 0; i < 3; i++) s.dispatch({ type: "nav.next" });
    s.dispatch({ type: "nav.previous" });
    while (s.dispatch({ type: "nav.next" }).status === "applied");
    expect(actionEntries(s.journal).at(-1)!.outcome).toEqual({ status: "boundary", edge: "end" }); // a page turn at the last page
    // Each page step keeps the request as made and records its resolution separately (M5-14).
    expect(actionEntries(s.journal).every((e) => e.resolution?.origin === "computed" && e.resolution.layer === "page" && (typeof e.resolution.to === "number" || e.resolution.edge !== undefined))).toBe(true);
    expect(actionEntries(s.journal).every((e) => e.action.payload === undefined)).toBe(true);
    for (const page of [await pages(3), null]) {
      const layers = { ...base.layers } as Record<string, SpanLayer>;
      if (page) layers.page = page;
      const r = replayJournal(s.journal, { ...base, layers });
      expect(r.divergences).toEqual([]);
      expect(r.state).toEqual(s.state);
    }
    // Steps over stored layers record a "stored" resolution: replay re-derives and checks them.
    const p = new ReadingSession(base, initialState(base, "phrase"), undefined, { now: () => 0 });
    p.dispatch({ type: "nav.next" });
    expect(actionEntries(p.journal)[0]).toMatchObject({ action: { type: "nav.next" }, resolution: { layer: "phrase", origin: "stored" } });
  });

  it("11. action journals and observations export separately as JSON Lines", () => {
    const { clock, session, play } = rig("rsvp-word");
    const log = new ObservationLog("s1", () => clock.now(), () => null);
    log.record("session.start");
    session.subscribe((e) => {
      if (e.kind === "action") log.record("presented", { focus: deriveFocus(session.ctx, session.state)?.span ?? null }, e.entry.seq);
    });
    play();
    clock.advance(1000);
    const j = journalToJsonl(session.journal).trim().split("\n").map((l) => JSON.parse(l));
    const o = observationsToJsonl(log.entries).trim().split("\n").map((l) => JSON.parse(l));
    expect(j[0]).toMatchObject({ schema: "action-journal/4", sessionId: "s1", semantics: { reducer: "reading-reducer/2", timing: ["timing.wpm@2"] } });
    expect(j.slice(1).every((e) => typeof e.seq === "number" && e.kind === "action" && "action" in e && !("type" in e))).toBe(true);
    expect(o.every((x) => x.schema === "observation/4" && !("action" in x))).toBe(true);
    expect(observationsFromJsonl(observationsToJsonl(log.entries))).toEqual(log.entries);
    // An observation links to the journal by seq, never by copying the action.
    expect(o.filter((x) => x.type === "presented").map((x) => x.seq)).toEqual(session.journal.entries.map((e) => e.seq));
  });

  it("12. the session manifest identifies revision, layers, configurations and engine versions", async () => {
    const { session } = rig("rsvp-word");
    const { manifest: m } = await exportOf(session);
    expect(m.document).toMatchObject({ revisionHash: base.doc.revisionHash, sourcePackageHash: base.doc.sourcePackageHash });
    expect(m.layers.map((l) => l.kind).sort()).toEqual(["paragraph", "phrase", "sentence", "word"]);
    expect(m.layers.every((l) => /^[0-9a-f]{64}$/.test(l.spansHash))).toBe(true);
    const r = m.configurations[m.activeConfigurations["rsvp-word"]!]!;
    expect(r.requestedHash).toMatch(/^[0-9a-f]{64}$/);
    expect(r.effectiveHash).toBe(configs["rsvp-word"]!.effectiveHash);
    expect(r.engine.policies["timing.wpm@2"]).toBe("core-scheduler-0.2.0");
    expect(m).toMatchObject({ schema: "session-manifest/3", semantics: { reducer: "reading-reducer/2", plan: "advancement-plan/3", execution: "execution-evidence/2" } });
    expect(r.engine.core).toMatch(/^\d+\.\d+\.\d+$/);
    // Inputs are verified, not trusted: a different layer is refused.
    const tampered = { ...base.layers, word: { ...base.layers.word!, spansHash: "0".repeat(64) } };
    expect(() => replayContext(m, base.doc, tampered)).toThrow(/layer "word"/);
  });

  it("13. presentation duration is reported as such, never as reading time or comprehension", () => {
    const { clock, session, play } = rig("rsvp-word");
    const log = new ObservationLog("s1", () => clock.now(), () => null);
    const present = (seq: number | null) => log.record("presented", { focus: deriveFocus(session.ctx, session.state)?.span ?? null }, seq);
    present(null);
    session.subscribe((e) => {
      if (e.kind === "action") present(e.entry.seq);
    });
    play();
    clock.advance(600);
    log.record("visibility", { visible: false });
    session.setHidden(true);
    clock.advance(30_000);
    log.record("visibility", { visible: true });
    session.setHidden(false);
    present(null);
    clock.advance(400);
    log.record("session.end");
    const d = presentationDurations(log.entries);
    expect(d.map((x) => x.ui_presentation_ms)).toEqual([250, 250, 100, 400]);
    expect(d.map((x) => x.censored)).toEqual([false, false, true, true]); // hidden time excluded, interval censored
    for (const x of d) for (const k of Object.keys(x)) expect(k).not.toMatch(/read|comprehen|attention/i);
  });

  it("14. presentation-driven pacing (default) never advances past a unit that was not presented", () => {
    expect(base.modes["rsvp-word"]!.timing!.params.scheduling).toBe("presentation");
    // A renderer that never presents: nothing advances, however much time passes.
    const stuck = rig("rsvp-word", 0, base, null);
    stuck.play();
    stuck.clock.advance(60_000);
    expect(timeline(stuck.session)).toHaveLength(0);
    expect(stuck.scheduler.describe()).toMatchObject({ phase: "awaiting-acknowledgement" });
    // A slow renderer (100 ms per frame): reading slows to 350 ms per word, and every unit is presented before it ends.
    const slow = rig("rsvp-word", 0, base, 100);
    slow.play();
    slow.clock.advance(1400);
    const ends = timeline(slow.session);
    expect(ends.map((e) => e.t)).toEqual([350, 700, 1050, 1400]);
    for (const e of ends) expect(slow.presentedUnits).toContain((e.source as TimelineSource).plan.interval[0]);
  });

  it("15. clock-driven pacing keeps the target timeline even when the renderer falls behind", () => {
    const r = rig("rsvp-word", 0, withWpm(base, "rsvp-word", { wpm: 240, scheduling: "clock" }), null); // the renderer never presents
    r.play();
    r.clock.advance(1000);
    expect(timeline(r.session).map((e) => e.t)).toEqual([250, 500, 750, 1000]);
    expect(timeline(r.session).every((e) => (e.source as TimelineSource).acknowledgedAt === null)).toBe(true);
  });
});

/** An export of a session made in these tests: every configuration of the rig, fake clock. */
function exportOf(session: ReadingSession, observations: ObservationLog["entries"] = []) {
  return buildExport({
    sessionId: session.journal.sessionId, exportId: "e1", doc: base.doc, layers: base.layers,
    history: Object.entries(configs).map(([modeId, resolution]) => ({ modeId, resolution })), active: configs,
    device: { id: "desktop", capabilities: devices.desktop.spec.capabilities }, clock: "fake", journal: session.journal, observations, status: "completed",
  });
}

// Keep the type import used.
export type { Action, ActionEntry };
