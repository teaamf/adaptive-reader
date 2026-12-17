// M5.1 integrity increment (ADR-010 integrity amendment, m5-review M5-2…M5-18). Each test names the
// finding it guards. Expected values come from the fixture text, the schedule formula or hand-built
// observation logs, not from the code under test. R3.2b port: the pacer's acknowledgement by (configuration, unit) is
// replaced by presentation generations (r3-spec 04 §6); oracle changes are marked "R3.2b oracle change".
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  type ActionEntry, actionEntries, ActionRegistry, buildExport, type ConfigResolution, deriveFocus, FakeClock, initialState, type Journal, journalFromJsonl,
  makeLayer, manifestModes, ObservationLog, Scheduler, schedulerPort, presentationDurations, WPM_V2_DEFAULTS, type ReadingContext, ReadingSession, replayContext, replayJournal,
  resolveConfiguration, runtimeInfo, type SessionExport, toModeConfig, validateExport,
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
const MODES = ["conventional", "phrase", "rsvp-word", "paced-phrase"];

let base: ReadingContext;
let configs: Record<string, ConfigResolution>;
const modesOf = (c: Record<string, ConfigResolution>) => Object.fromEntries(Object.entries(c).map(([id, r]) => [id, { ...toModeConfig(r.effective), effectiveHash: r.effectiveHash }]));

beforeAll(async () => {
  const ctx = await readingContext();
  configs = Object.fromEntries(await Promise.all(MODES.map(async (id) => [id, await resolveConfiguration({ interfaceProfile: ui, modeId: id, library, device: devices.desktop })] as const)));
  // The paginated presets need the computed page map to assess coverage (r3-spec 04 §3): two paragraphs per page.
  const paragraphs = ctx.layers.paragraph!.spans;
  const page = await makeLayer(ctx.doc, {
    layerKind: "page", origin: "computed", partition: false, nestedIn: null,
    fingerprint: { name: "layout.paginated", version: "1", locale: null, granularity: "page", params: { per: 2 }, runtime: runtimeInfo() },
    spans: paragraphs.filter((_, i) => i % 2 === 0).map((p, i, a) => ({ start: p.start, end: i + 1 < a.length ? a[i + 1]!.start : paragraphs.at(-1)!.end })),
  });
  base = { ...ctx, layers: { ...ctx.layers, page }, modes: modesOf(configs) };
});

function rig(mode: string, ctx = base) {
  const clock = new FakeClock();
  const session = new ReadingSession(ctx, initialState(ctx, mode), undefined, { now: () => clock.now(), sessionId: "s1" });
  const scheduler = new Scheduler(schedulerPort(session), clock);
  const present = () => scheduler.acknowledge(scheduler.requestPresentation());
  session.subscribe((e) => (e.kind !== "execution" || e.entry.op === "release") && present());
  return { clock, session, scheduler, present, play: () => session.dispatch({ type: "playback.resume" }) };
}
const withTiming = (ctx: ReadingContext, params: Record<string, unknown>): ReadingContext =>
  ({ ...ctx, modes: { ...ctx.modes, "rsvp-word": { ...ctx.modes["rsvp-word"]!, timing: { policy: "timing.wpm", version: "2", params: { ...WPM_V2_DEFAULTS, ...params } } } } });

const exportOf = (session: ReadingSession, opts: { exportId?: string; history?: Record<string, ConfigResolution>; observations?: ObservationLog["entries"] } = {}) =>
  buildExport({
    sessionId: session.journal.sessionId, exportId: opts.exportId ?? "e1", doc: base.doc, layers: session.ctx.layers,
    history: Object.entries({ ...configs, ...(opts.history ?? {}) }).map(([modeId, resolution]) => ({ modeId, resolution })), active: configs,
    device: { id: "desktop", capabilities: devices.desktop.spec.capabilities }, clock: "fake", journal: session.journal, observations: opts.observations ?? [], status: "completed",
  });

/** Replay an export the way an analyst would: validate the files, then replay with history and expectations. */
async function check(x: SessionExport) {
  const v = await validateExport({ manifest: x.manifest, journalText: x.journalText, observationsText: x.observationsText });
  if (!v.journal) return { problems: v.problems, divergences: [] };
  const ctx = replayContext(x.manifest, base.doc, base.layers);
  const r = replayJournal(v.journal, ctx, { configurations: manifestModes(x.manifest), expect: { entries: x.manifest.files.journal.entries, finalDigest: x.manifest.finalDigest }, sessionId: x.manifest.sessionId });
  return { problems: [...v.problems, ...r.problems], divergences: r.divergences };
}

/** Rewrite one export's journal and re-hash it in the manifest, as someone with write access to both could. */
async function rewrite(x: SessionExport, edit: (j: Journal) => void): Promise<SessionExport> {
  const j = journalFromJsonl(x.journalText) as Journal;
  edit(j);
  const header = JSON.parse(x.journalText.split("\n")[0]!);
  const journalText = [JSON.stringify({ ...header, initialState: j.initialState, initialConfigurations: j.initialConfigurations, initialLayers: j.initialLayers }), ...j.entries.map((e) => JSON.stringify(e))].join("\n") + "\n";
  const { sha256Hex } = await import("../src/hash.js");
  return { ...x, journalText, manifest: { ...x.manifest, files: { ...x.manifest.files, journal: { ...x.manifest.files.journal, sha256: await sha256Hex(journalText) } } } };
}

function session1() {
  const r = rig("paced-phrase");
  r.play();
  r.clock.advance(2500);
  r.session.dispatch({ type: "nav.previous" });
  r.session.dispatch({ type: "selection.set", payload: { start: 10, end: 20 } });
  r.session.dispatch({ type: "focus.set", payload: { start: 30, end: 40 } });
  r.session.dispatch({ type: "focus.clear" });
  r.session.dispatch({ type: "nav.next" });
  return r;
}

describe("journal integrity (M5-2, M5-3, M5-14)", () => {
  it("an honest export validates and replays with no problem and no divergence", async () => {
    const x = await exportOf(session1().session);
    expect(await check(x)).toEqual({ problems: [], divergences: [] });
  });

  it("M5-2: a request cannot carry a destination; a stored-layer step whose recorded result was edited is detected", async () => {
    const r = rig("phrase");
    expect(r.session.dispatch({ type: "nav.next", payload: { resolvedTo: 500 } })).toMatchObject({ status: "rejected" });
    const s = session1();
    const x = await exportOf(s.session);
    const phraseSteps = s.session.journal.entries.filter((e): e is ActionEntry => e.kind === "action" && e.action.type === "nav.next" && e.outcome.status === "applied");
    const i = phraseSteps.at(-1)!.seq;
    const end = base.layers.phrase!.spans.at(-1)!.start;
    // Edited destination and state together, re-hashed: the stored layer re-derives a different step.
    const forged = await rewrite(x, (j) => {
      const e = j.entries[i] as ActionEntry;
      e.resolution = { ...e.resolution!, to: end };
      e.after = { ...e.after, progress: end };
    });
    const c = await check(forged);
    expect(c.divergences.map((d) => d.seq)).toContain(i);
    // Relabelled "computed" to force the jump: refused as a problem, and the step still diverges.
    const relabelled = await rewrite(x, (j) => {
      const e = j.entries[i] as ActionEntry;
      e.resolution = { layer: "phrase", origin: "computed", to: end };
      e.after = { ...e.after, progress: end };
    });
    const c2 = await check(relabelled);
    expect(c2.problems.join(" ")).toMatch(/not a computed-layer step/);
    expect(c2.divergences.map((d) => d.seq)).toContain(i);
  });

  it("M5-3: reordered, retimed, truncated or rewritten journals are detected even when re-hashed", async () => {
    const x = await exportOf(session1().session);
    const swapped = await rewrite(x, (j) => {
      const [a, b] = [j.entries[1]!, j.entries[2]!];
      j.entries[1] = b;
      j.entries[2] = a;
    });
    expect((await check(swapped)).problems.join(" ")).toMatch(/out of order/);
    const retimed = await rewrite(x, (j) => {
      j.entries[3]!.t = 1e9;
    });
    expect((await check(retimed)).problems.join(" ")).toMatch(/goes backwards/);
    const truncated = await rewrite(x, (j) => {
      j.entries.pop();
    });
    expect((await check(truncated)).problems.join(" ")).toMatch(/entries|final state/);
    // Selection and focus are part of the state digest now: rewriting their payloads diverges.
    const reselected = await rewrite(x, (j) => {
      const e = j.entries.find((e): e is ActionEntry => e.kind === "action" && e.action.type === "selection.set")!;
      e.action = { type: "selection.set", payload: { start: 50, end: 60 } };
    });
    expect((await check(reselected)).divergences.length).toBeGreaterThan(0);
    const refocused = await rewrite(x, (j) => {
      const e = j.entries.find((e): e is ActionEntry => e.kind === "action" && e.action.type === "focus.set")!;
      e.action = { type: "focus.set", payload: { start: 31, end: 40 } };
    });
    expect((await check(refocused)).divergences.length).toBeGreaterThan(0);
  });

  it("M5-14: the request keeps its granularity and the resolution is recorded beside it; replay uses it for computed layers", async () => {
    const paragraphs = base.layers.paragraph!.spans;
    const page = await makeLayer(base.doc, {
      layerKind: "page", origin: "computed", partition: false, nestedIn: null,
      fingerprint: { name: "layout.paginated", version: "1", locale: null, granularity: "page", params: { per: 2 }, runtime: runtimeInfo() },
      spans: paragraphs.filter((_, i) => i % 2 === 0).map((p, i, a) => ({ start: p.start, end: i + 1 < a.length ? a[i + 1]!.start : paragraphs.at(-1)!.end })),
    });
    const ctx: ReadingContext = { ...base, layers: { ...base.layers, page } };
    const s = new ReadingSession(ctx, initialState(ctx, "phrase"), undefined, { now: () => 0 });
    s.dispatch({ type: "nav.next", payload: { granularity: "page" } });
    const e = actionEntries(s.journal)[0]!;
    expect(e.action).toEqual({ type: "nav.next", payload: { granularity: "page" } });
    expect(e.resolution).toEqual({ layer: "page", origin: "computed", to: page.spans[1]!.start });
    const r = replayJournal(s.journal, base); // no page layer at replay
    expect(r).toMatchObject({ divergences: [], problems: [] });
    expect(r.state).toEqual(s.state);
  });
});

describe("session identity and configuration history (M5-4, M5-5, M5-18)", () => {
  it("M5-4: files from another session or another export of the same session are refused", async () => {
    const a = session1();
    const x1 = await exportOf(a.session, { exportId: "e1" });
    a.session.dispatch({ type: "nav.next" });
    const x2 = await exportOf(a.session, { exportId: "e2" }); // same session, later point in its history
    const mixed = await validateExport({ manifest: x1.manifest, journalText: x2.journalText, observationsText: x1.observationsText });
    expect(mixed.problems.join(" ")).toMatch(/hash differs|export "e2"/);
    // The export identity alone, with every hash and count consistent (F9): only the header differs.
    const relabelled = await rewrite(x1, () => {});
    const [head, ...rest] = relabelled.journalText.split("\n");
    const journalText = [JSON.stringify({ ...JSON.parse(head!), exportId: "e2" }), ...rest].join("\n");
    const { sha256Hex } = await import("../src/hash.js");
    const files = { ...relabelled.manifest.files, journal: { ...relabelled.manifest.files.journal, sha256: await sha256Hex(journalText) } };
    const onlyExport = await validateExport({ manifest: { ...relabelled.manifest, files }, journalText, observationsText: relabelled.observationsText });
    expect(onlyExport.problems).toEqual(['journal belongs to export "e2", the manifest to "e1"']);
    const other = rig("phrase");
    const log = new ObservationLog("someone-else", () => 0, () => null);
    log.record("session.start");
    const y = await exportOf(other.session, { observations: log.entries });
    expect((await validateExport({ manifest: y.manifest, journalText: y.journalText, observationsText: y.observationsText })).problems.join(" ")).toMatch(/another session/);
    expect(x1.names.journal).toBe(`${base.doc.docId}.s1.e1.journal.jsonl`);
  });

  it("M5-5: configuration changes are journalled in sequence and replayed under the configuration in force at the time", async () => {
    const r = rig("phrase");
    r.session.dispatch({ type: "nav.next" });
    // A configuration change that alters what the reducer reads: the phrase mode now steps by sentence.
    // (Preferences may not change navigation, so this is an edited mode definition, re-resolved.)
    const edited = structuredClone(library);
    edited.phrase.spec.navigation = { step: "sentence" };
    const resolved = await resolveConfiguration({ interfaceProfile: ui, modeId: "phrase", library: edited, device: devices.desktop });
    expect(resolved.effectiveHash).not.toBe(configs.phrase!.effectiveHash);
    r.session.replaceContext({ ...r.session.ctx, modes: { ...r.session.ctx.modes, phrase: { ...toModeConfig(resolved.effective), effectiveHash: resolved.effectiveHash } } }, "configuration");
    r.session.dispatch({ type: "nav.next" });
    r.session.dispatch({ type: "nav.next" });
    const ctxEntry = r.session.journal.entries.find((e) => e.kind === "context")!;
    expect(ctxEntry).toMatchObject({ kind: "context", seq: 1, reason: "configuration", configurations: { phrase: resolved.effectiveHash } });
    const x = await exportOf(r.session, { history: { "phrase-sentence": resolved } });
    expect(Object.keys(x.manifest.configurations)).toEqual(expect.arrayContaining([configs.phrase!.effectiveHash, resolved.effectiveHash]));
    expect(await check(x)).toEqual({ problems: [], divergences: [] });
    // Replaying everything under the final (or the initial) configuration would not reproduce it.
    expect(replayJournal(r.session.journal, base).divergences.length).toBeGreaterThan(0);
    // A history entry whose configuration is missing from the manifest is a problem, not a silent fallback.
    const missing = await exportOf(r.session);
    expect((await check(missing)).problems.join(" ")).toMatch(/not among the recorded configurations/);
  });

  it("M5-18: a stored configuration that does not hash to its key is refused", async () => {
    const x = await exportOf(rig("phrase").session);
    const h = x.manifest.activeConfigurations.phrase!;
    const tampered = structuredClone(x.manifest);
    (tampered.configurations[h]!.effective as { spec: { navigation: { step: string } } }).spec.navigation.step = "sentence";
    const v = await validateExport({ manifest: tampered, journalText: x.journalText, observationsText: x.observationsText });
    expect(v.problems.join(" ")).toMatch(/does not hash/);
  });

  it("an export of a live session describes exactly the files it wrote, even if the session moves while hashing", async () => {
    const r = session1();
    const log = new ObservationLog("s1", () => 0, () => null);
    log.record("session.start");
    const pending = exportOf(r.session, { observations: log.entries });
    r.session.dispatch({ type: "nav.next" }); // the reader keeps reading while the export is hashed
    log.record("lifecycle", { event: "resume", persisted: null });
    const x = await pending;
    const lines = (t: string) => t.trim().split("\n").length - 1; // minus the header record
    expect(x.manifest.files.journal.entries).toBe(lines(x.journalText));
    expect(x.manifest.files.observations.records).toBe(lines(x.observationsText));
    expect(await check(x)).toEqual({ problems: [], divergences: [] });
  });

  it("the manifest carries the data dictionary: time bases, quantities kept apart, authenticity not claimed", async () => {
    const x = await exportOf(rig("phrase").session);
    expect(x.manifest.dataDictionary.guarantees.authenticity).toBe("Not claimed.");
    expect(x.manifest.dataDictionary.quantities["attentive reading time"]).toMatch(/Not measured/);
    expect(x.manifest.status).toEqual({ state: "completed", reason: null, lastCheckpoint: null });
  });
});

describe("presentation intervals (M5-6, M5-7, M5-8)", () => {
  /** A hand-built log: the clock and wall clock advance together unless told otherwise. */
  function logOf() {
    let t = 0;
    let wall = Date.parse("2026-12-07T10:00:00.000Z");
    const log = new ObservationLog("s1", () => t, () => new Date(wall).toISOString());
    const at = (ms: number, wallMs = ms) => {
      t += ms;
      wall += wallMs;
    };
    const key = (unit: number, configuration: string, playback: string) => ({ focus: { start: unit, end: unit + 5 }, configuration, effectiveHash: `h-${configuration}`, playback });
    return { log, at, key };
  }

  it("M5-6: pause and a configuration change close intervals; 100 ms playing, 10 s paused, 1 s manual are three intervals", () => {
    const { log, at, key } = logOf();
    log.record("session.start", { configuration: "rsvp-word", visible: true });
    log.record("presented", { ...key(0, "rsvp-word", "playing"), stateSeq: 0, causeSeq: 0 });
    at(100);
    log.record("state", { seq: 1, ...key(0, "rsvp-word", "paused") }, 1); // pause: same unit, new playback status
    log.record("presented", { ...key(0, "rsvp-word", "paused"), stateSeq: 1, causeSeq: 1 });
    at(10_000);
    log.record("state", { seq: 2, ...key(0, "phrase", "manual") }, 2); // switch to manual phrase presentation
    log.record("presented", { ...key(0, "phrase", "manual"), stateSeq: 2, causeSeq: 2 });
    at(1000);
    log.record("session.end", { reason: "closed" });
    const d = presentationDurations(log.entries);
    expect(d.map((x) => [x.configuration, x.playback, x.ui_presentation_ms, x.closedBy, x.censored])).toEqual([
      ["rsvp-word", "playing", 100, "transition", false],
      ["rsvp-word", "paused", 10_000, "transition", false],
      ["phrase", "manual", 1000, "session-end", true],
    ]);
    expect(d.every((x) => x.metric === "ui_presentation_ms/4" && x.estimated)).toBe(true); // O29 §5: observation/4 records
  });

  it("M5-6: a transition closes the interval at the transition, even before the next presentation", () => {
    const { log, at, key } = logOf();
    log.record("presented", { ...key(0, "rsvp-word", "playing") });
    at(250);
    log.record("state", { seq: 1, ...key(5, "rsvp-word", "playing") }, 1);
    at(16); // the next frame
    log.record("presented", { ...key(5, "rsvp-word", "playing") });
    at(250);
    log.record("session.end");
    expect(presentationDurations(log.entries).map((x) => [x.ui_presentation_ms, x.closedBy])).toEqual([[250, "unit-change"], [250, "session-end"]]);
  });

  it("M5-8: an interval still open when the log ends is censored with the session status, never dropped", () => {
    const { log, at, key } = logOf();
    log.record("presented", { ...key(0, "phrase", "manual") });
    at(4000);
    log.record("state", { seq: 3, ...key(0, "phrase", "manual") }, 3); // a context change that alters nothing shown
    expect(presentationDurations(log.entries)).toMatchObject([{ ui_presentation_ms: 4000, censored: true, closedBy: "in-progress" }]);
    expect(presentationDurations(log.entries, { status: "interrupted" })).toMatchObject([{ closedBy: "interrupted", censored: true }]);
  });

  it("M5-7: freeze closes an interval as suspended; a wall-clock jump the monotonic clock did not see is flagged", () => {
    const { log, at, key } = logOf();
    log.record("presented", { ...key(0, "phrase", "manual") });
    at(1000);
    log.record("lifecycle", { event: "freeze", persisted: null });
    log.record("lifecycle", { event: "resume", persisted: null });
    log.record("presented", { ...key(0, "phrase", "manual") });
    at(1000, 3_600_000); // an hour passes on the wall clock (the device slept), one second on the session clock
    log.record("session.end");
    const d = presentationDurations(log.entries);
    expect(d.map((x) => [x.closedBy, x.censored, x.flags])).toEqual([["suspended", true, []], ["session-end", true, ["clock-gap"]]]);
  });
});

describe("scheduler guarantees (M5-9, M5-10, M5-15, M5-16)", () => {
  const timeline = (s: ReadingSession) => actionEntries(s.journal).filter((e) => e.source.kind === "timeline");

  // R3.2b oracle change (O21 A2, r3-spec 04 §6): acknowledgements are by presentation generation, not by
  // (configuration, unit), so "wrong configuration" and "another unit" become a stale, an early and an unknown generation.
  it("M5-9: duplicate, stale, early, paused and stopped acknowledgements never start or extend a dwell", () => {
    const clock = new FakeClock();
    const session = new ReadingSession(base, initialState(base, "rsvp-word"), undefined, { now: () => clock.now() });
    const early = new Scheduler(schedulerPort(session), clock);
    const before = early.requestPresentation(); // requested before the plan's state existed
    session.dispatch({ type: "playback.resume" });
    expect(early.acknowledge(before)).toBeNull(); // early: it cannot show the plan's state
    const stale = early.requestPresentation();
    const latest = early.requestPresentation();
    expect(early.acknowledge(stale)).toBeNull(); // superseded by a later request
    expect(early.acknowledge(latest + 7)).toBeNull(); // never requested
    expect(early.describe()).toMatchObject({ phase: "awaiting-acknowledgement" });
    expect(early.acknowledge(latest)).toMatchObject({ executionGeneration: 1 }); // the real one: starts 250 ms
    clock.advance(200);
    expect(early.acknowledge(latest)).toBeNull(); // duplicate: does not restart the dwell
    clock.advance(50);
    expect(timeline(session)).toHaveLength(1); // ended at 250 ms, not 450 ms
    session.dispatch({ type: "playback.pause" });
    expect(early.acknowledge(early.requestPresentation())).toBeNull(); // while paused: nothing to start
    clock.advance(10_000);
    expect(timeline(session)).toHaveLength(1);
    session.dispatch({ type: "playback.resume" });
    const g = early.requestPresentation();
    early.stop();
    expect(early.acknowledge(g)).toBeNull(); // after stop
    clock.advance(10_000);
    expect(timeline(session)).toHaveLength(1);
    expect(clock.pending).toBe(0);
  });

  it("M5-10: goto, focus, mode switch, excursion and return, and stop cancel the scheduled advance", () => {
    const fn = base.doc.structure.ids.fn1!;
    const cases: Array<[string, (r: ReturnType<typeof rig>) => void]> = [
      ["nav.goto", (r) => r.session.dispatch({ type: "nav.goto", payload: { start: base.layers.paragraph!.spans[3]!.start } })],
      ["focus.set", (r) => r.session.dispatch({ type: "focus.set", payload: { start: 0, end: 5 } })],
      ["excursion + return", (r) => {
        r.session.dispatch({ type: "nav.excursion", payload: { kind: "footnote", start: fn.start, end: fn.end } });
        r.session.dispatch({ type: "nav.return" });
      }],
      ["stop", (r) => r.scheduler.stop()],
    ];
    for (const [name, act] of cases) {
      const r = rig("paced-phrase");
      r.play();
      r.clock.advance(100); // a unit is scheduled
      act(r);
      const n = timeline(r.session).length;
      r.clock.advance(60_000); // far past the old deadline: nothing may fire, and nothing restarts on its own
      expect([name, timeline(r.session).length]).toEqual([name, n]);
    }
  });

  // R3.2b oracle change (O27 §4): a presentation change while playing keeps playing (was: a mode switch to manual phrase
  // ended progression). The scheduled advance of the old configuration is cancelled (journalled, superseded) and the
  // next advance is planned and timed under the new one, from its own acknowledgement.
  it("M5-10b: a mode switch while playing cancels the old plan and times the new one from its acknowledgement", () => {
    const r = rig("paced-phrase");
    r.play();
    r.clock.advance(100);
    r.session.dispatch({ type: "mode.switch", payload: { configuration: "rsvp-word" } });
    const cancel = r.session.journal.entries.filter((e) => e.kind === "execution" && e.op === "cancel");
    expect(cancel).toMatchObject([{ executionGeneration: 1, reason: "superseded", presentationGeneration: expect.any(Number), startedAt: expect.any(Number) }]);
    r.clock.advance(249);
    expect(timeline(r.session)).toHaveLength(0);
    r.clock.advance(1);
    expect(timeline(r.session).map((e) => [e.t, (e.source as { executionGeneration: number }).executionGeneration])).toEqual([[350, 2]]);
  });

  it("M5-15: each advance records when its unit started and the delay scheduled; a speed change shows in both", () => {
    const r = rig("rsvp-word");
    r.play();
    r.clock.advance(250);
    r.clock.advance(100); // 40 % into the second word
    r.session.replaceContext(withTiming(r.session.ctx, { wpm: 120 }), "speed");
    r.clock.advance(300);
    const [a, b] = timeline(r.session).map((e) => e.source);
    // R3.2b oracle change (06 §5): delayMs/durationMs become the plan's dwellMs; a rate change is a new execution
    // generation scheduled at the change, continuing the old one's elapsed fraction (journalled as continuedFrom).
    expect(a).toMatchObject({ startedAt: 0, dwellMs: 250, scheduledAt: 0, acknowledgedAt: 0, executionGeneration: 1 });
    // 40 % of the new 500 ms already elapsed: started at 350 − 200 = 150, scheduled at 350, fired at 650.
    expect(b).toMatchObject({ startedAt: 150, dwellMs: 500, scheduledAt: 350, executionGeneration: 3, continuedFrom: { executionGeneration: 2, fraction: 0.4 } });
  });

  // R3.2b oracle change (r3-spec 02 §3–§4, r5): a resume while hidden is rejected (the hidden inhibition rejects Play)
  // instead of being applied and answered with a system pause "resume-while-hidden"; intent stays idle either way.
  it("M5-16: nothing advances while hidden in either scheduling mode; a resume while hidden is rejected", () => {
    for (const scheduling of ["presentation", "clock"] as const) {
      const r = rig("rsvp-word", withTiming(base, { wpm: 240, scheduling }));
      r.session.setHidden(true);
      expect(r.play()).toMatchObject({ status: "rejected" });
      r.clock.advance(60_000);
      expect([scheduling, timeline(r.session).length, r.session.state.intent, r.session.playback]).toEqual([scheduling, 0, "idle", "paused"]);
    }
  });

  it("replay ignores a registry extension it does not know (refuses, never guesses)", () => {
    const s = new ReadingSession(base, initialState(base, "phrase"), new ActionRegistry(), { now: () => 0 });
    s.dispatch({ type: "x.lab.unknown" });
    expect(actionEntries(s.journal)[0]!.outcome.status).toBe("rejected");
    expect(replayJournal(s.journal, base).divergences).toEqual([]);
  });
});

describe("fresh-context review of M5.1 (F1, F2, F7)", () => {
  /** Turn the last applied phrase step into a forged "computed" step over `layer` that jumps to `to`. */
  const forge = (layer: string, to: number) => (j: Journal) => {
    const e = [...j.entries].reverse().find((x): x is ActionEntry => x.kind === "action" && x.action.type === "nav.next" && x.outcome.status === "applied")!;
    e.action = { type: "nav.next", payload: { granularity: layer } };
    e.resolution = { layer, origin: "computed", to };
    e.after = { ...e.after, progress: to };
    const i = j.entries.indexOf(e);
    for (const later of j.entries.slice(i + 1)) later.after = { ...later.after, progress: to }; // keep the rest consistent
  };

  it("F1: a forged computed step over a layer the session never had (a made-up one, or pages in a session without pages) is refused", async () => {
    const { page: _page, ...stored } = base.layers;
    const r = rig("phrase", { ...base, layers: stored });
    r.session.dispatch({ type: "nav.next" });
    const x = await exportOf(r.session);
    const end = base.layers.phrase!.spans.at(-1)!.start;
    for (const layer of ["page", "zzz-made-up"]) {
      const forged = await rewrite(x, forge(layer, end));
      const finalDigest = { ...x.manifest.finalDigest, progress: end };
      const c = await check({ ...forged, manifest: { ...forged.manifest, finalDigest } });
      expect([layer, c.problems.join(" ")]).toEqual([layer, expect.stringMatching(/did not have at that point/)]);
      expect(c.divergences.length).toBeGreaterThan(0);
    }
  });

  it("F2: pointing a context change at another stored configuration (another speed) is detected by the timed advances", async () => {
    const r = rig("rsvp-word");
    const slow = await resolveConfiguration({ interfaceProfile: ui, modeId: "rsvp-word", library, device: devices.desktop, preferences: { apiVersion: "reading.local/v0alpha1", kind: "PreferenceLayer", metadata: { id: "slow" }, spec: { timing: { params: { wpm: 120 } } } } as never });
    expect(slow.effectiveHash).not.toBe(configs["rsvp-word"]!.effectiveHash);
    r.session.replaceContext({ ...r.session.ctx }, "layout"); // an honest context change that keeps the speed
    r.play();
    r.clock.advance(250);
    r.clock.advance(250);
    const x = await exportOf(r.session, { history: { "rsvp-slow": slow } });
    expect(await check(x)).toEqual({ problems: [], divergences: [] });
    const swapped = await rewrite(x, (j) => {
      const c = j.entries.find((e) => e.kind === "context")!;
      if (c.kind === "context") c.configurations = { ...c.configurations, "rsvp-word": slow.effectiveHash };
    });
    // R3.2b oracle change (06 §5): v4 replay recomputes each timed advance's plan under the configuration in force and
    // compares it with the recorded one (was: the v3 per-unit duration check, "does not match the configuration in force").
    expect((await check(swapped)).problems.join(" ")).toMatch(/the recorded plan differs from the plan of the replayed state and configuration/);
  });

  it("F2: observations that refer to an unstored configuration or a journal entry that does not exist are refused", async () => {
    const log = new ObservationLog("s1", () => 0, () => null);
    log.record("presented", { focus: { start: 0, end: 5 }, configuration: "phrase", effectiveHash: "deadbeef", playback: "manual", stateSeq: null, causeSeq: null });
    const a = await exportOf(rig("phrase").session, { observations: log.entries });
    expect((await validateExport({ manifest: a.manifest, journalText: a.journalText, observationsText: a.observationsText })).problems.join(" ")).toMatch(/does not store/);
    const log2 = new ObservationLog("s1", () => 0, () => null);
    log2.record("presented", { focus: { start: 0, end: 5 }, configuration: "phrase", effectiveHash: configs.phrase!.effectiveHash, playback: "manual", stateSeq: 99, causeSeq: null }, 99);
    const b = await exportOf(rig("phrase").session, { observations: log2.entries });
    expect((await validateExport({ manifest: b.manifest, journalText: b.journalText, observationsText: b.observationsText })).problems.join(" ")).toMatch(/does not have/);
  });

  it("F7: a session that starts hidden counts nothing until it is shown", () => {
    let t = 0;
    const log = new ObservationLog("s1", () => t, () => null);
    const key = { focus: { start: 0, end: 5 }, configuration: "phrase", effectiveHash: "h", playback: "manual" };
    log.record("session.start", { configuration: "phrase", visible: false });
    log.record("presented", key); // rendered while hidden: not an exposure
    t += 60_000;
    log.record("visibility", { visible: true });
    log.record("presented", key);
    t += 2000;
    log.record("session.end");
    expect(presentationDurations(log.entries).map((d) => [d.ui_presentation_ms, d.closedBy])).toEqual([[2000, "session-end"]]);
  });
});
