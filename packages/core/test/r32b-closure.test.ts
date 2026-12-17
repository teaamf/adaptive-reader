// O28 §3–§7: the R3.2b integrity closure. The clock here advances on every reading, as a real monotonic clock may, so a
// contract that needs two readings to be equal cannot pass. Expected values come from the evidence itself, not the engine.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  type CancelEntry, type Clock, FakeClock, initialState, type Journal, type ModeConfig, planAdvance, planKey, type ReadingContext, ReadingSession, replayJournal,
  resolveConfiguration, Scheduler, schedulerPort, type TimelineSource, toModeConfig, validateV4Envelope,
} from "../src/index.js";
import { readingContext } from "./modes.js";

const read = (p: string) => JSON.parse(readFileSync(fileURLToPath(new URL(`../../../configurations/${p}.json`, import.meta.url)), "utf8"));

/** Every reading is later than the one before, by an amount that is not a round number. */
class TickingClock implements Clock {
  readonly kind = "fake" as const;
  readonly fake = new FakeClock();
  private drift = 0;
  now() {
    this.drift += 0.0137;
    return this.fake.now() + this.drift;
  }
  setTimer(ms: number, fn: () => void) { return this.fake.setTimer(ms, fn); }
  clearTimer(id: number) { this.fake.clearTimer(id); }
}

let ctx: ReadingContext;
let effective: Awaited<ReturnType<typeof resolveConfiguration>>["effective"];
beforeAll(async () => {
  const base = await readingContext();
  const library = { "rsvp-word": read("modes/rsvp-word") };
  const r = await resolveConfiguration({ interfaceProfile: read("interfaces/standard"), modeId: "rsvp-word", library, device: read("devices/desktop") });
  effective = r.effective;
  ctx = { ...base, modes: { m: mode("h250", () => {}) } };
});
/** A mode `m` under its own hash; `patch` edits the effective spec before the mode is derived, as a real change would. */
function mode(hash: string, patch: (spec: any) => void): ModeConfig {
  const e = structuredClone(effective);
  patch(e.spec);
  return { ...toModeConfig(e), id: "m", effectiveHash: hash };
}
const wpm = (n: number, scheduling = "presentation") => mode(`h${n}-${scheduling}`, (s) => { s.timing.params = { ...s.timing.params, wpm: n, scheduling }; });

function play(first: ModeConfig, ack = true) {
  const clock = new TickingClock();
  const session = new ReadingSession({ ...ctx, modes: { m: first } }, initialState({ ...ctx, modes: { m: first } }, "m", 0), undefined, { now: () => clock.now() });
  const scheduler = new Scheduler(schedulerPort(session), clock);
  const used: Record<string, ModeConfig> = { [first.effectiveHash!]: first };
  const present = () => scheduler.acknowledge(scheduler.requestPresentation());
  if (ack) session.subscribe((e) => { if (e.kind !== "execution" || e.entry.op === "release") present(); });
  const change = (m: ModeConfig) => {
    used[m.effectiveHash!] = m;
    session.replaceContext({ ...session.ctx, modes: { m } }, "reconfigure");
  };
  const replay = (j: Journal = session.journal) => replayJournal(j, ctx, { configurations: used });
  const tamper = (f: (j: Journal) => void) => {
    const j = structuredClone(session.journal);
    f(j);
    const r = replay(j);
    return [...r.problems, ...r.divergences.map((d) => `divergence ${d.seq}`)].join(" | ");
  };
  return { clock, session, scheduler, present, change, replay, tamper };
}
const advances = (j: Journal) => j.entries.filter((e) => e.kind === "action" && e.source.kind === "timeline").map((e) => (e as { source: TimelineSource }).source);
const cancels = (j: Journal) => j.entries.filter((e): e is CancelEntry => e.kind === "execution" && e.op === "cancel");
const clean = (r: ReturnType<typeof replayJournal>) => expect([r.refused ?? false, r.problems, r.divergences]).toEqual([false, [], []]);

/** One honest journal: a speed change part-way through an acknowledged dwell, then a few advances. */
function rateChange() {
  const p = play(wpm(250));
  p.session.dispatch({ type: "playback.resume" });
  p.clock.fake.advance(100);
  p.change(wpm(500));
  p.clock.fake.advance(1000);
  p.scheduler.stop();
  return p;
}

describe("one transition time (O28 §3)", () => {
  it("with a clock that advances between readings, the cancellation and its replacement share the transition time, and the journal replays", () => {
    const p = rateChange();
    const [c] = cancels(p.session.journal);
    const [a] = advances(p.session.journal);
    expect(c!.reason).toBe("superseded-rate-change");
    expect(a!.continuedFrom!.executionGeneration).toBe(c!.executionGeneration);
    expect(a!.scheduledAt).toBe(c!.t);
    clean(p.replay());
  });

  it("several changes in one dwell chain, each checked against the one before it", () => {
    const p = play(wpm(100));
    p.session.dispatch({ type: "playback.resume" });
    for (const n of [150, 300, 120]) {
      p.clock.fake.advance(60);
      p.change(wpm(n));
    }
    p.clock.fake.advance(2000);
    p.scheduler.stop();
    expect(cancels(p.session.journal).filter((c) => c.reason === "superseded-rate-change")).toHaveLength(3);
    clean(p.replay());
  });

  it("a host timer that fires before its deadline does not shorten the dwell", () => {
    const p = play(wpm(250));
    const set = p.clock.setTimer.bind(p.clock);
    let early = true;
    p.clock.setTimer = (ms, fn) => {
      const d = early ? ms - 5 : ms;
      early = false;
      return set(d, fn);
    };
    p.session.dispatch({ type: "playback.resume" });
    p.clock.fake.advance(237);
    expect(advances(p.session.journal)).toEqual([]);
    p.clock.fake.advance(10);
    expect(advances(p.session.journal)).toHaveLength(1);
    clean(p.replay());
  });
});

describe("continuation evidence (O28 §4)", () => {
  it("the cancelled execution records what its completed fraction follows from", () => {
    const j = rateChange().session.journal;
    const c = cancels(j)[0]!;
    const a = advances(j)[0]!;
    expect(c).toMatchObject({ dwellMs: 240, presentationGeneration: expect.any(Number), acknowledgedAt: c.startedAt });
    const fraction = (c.t - c.startedAt!) / c.dwellMs;
    expect(a.continuedFrom!.fraction).toBe(fraction);
    expect(a.startedAt).toBeCloseTo(c.t - fraction * 120, 9);
    expect([a.presentationGeneration, a.acknowledgedAt]).toEqual([c.presentationGeneration, c.acknowledgedAt]);
  });

  it("a claimed fraction and replacement start changed together are refused", () => {
    const p = rateChange();
    const forged = p.tamper((j) => {
      const s = advances(j)[0]!;
      s.continuedFrom!.fraction = 0.9;
      s.startedAt = s.scheduledAt - 0.9 * s.dwellMs; // consistent with the claim
    });
    expect(forged).toMatch(/claims a completed fraction of 0\.9, but the continued execution had completed 0\.4/);
    expect(forged).not.toMatch(/does not follow from its recorded fraction/); // the old check alone would accept it
  });

  it("the earlier execution's own evidence, its acknowledgement and its plan are checked too", () => {
    const p = rateChange();
    const onCancel = (f: (c: CancelEntry) => void) => p.tamper((j) => f(cancels(j)[0]!));
    expect(onCancel((c) => { c.startedAt = c.startedAt! - 50; })).toMatch(/did not start at the acknowledgement/);
    expect(onCancel((c) => { c.dwellMs = 130; })).toMatch(/is not the plan's 240 ms/);
    expect(onCancel((c) => { c.plan.dwellMs = c.dwellMs = 130; c.planKey = planKey(c.plan); })).toMatch(/superseded plan is not the plan of the replayed state/);
    expect(onCancel((c) => { c.acknowledgedAt = c.startedAt = c.scheduledAt - 1; })).toMatch(/acknowledged before it was scheduled/);
    expect(p.tamper((j) => { advances(j)[0]!.presentationGeneration = 2; advances(j)[0]!.acknowledgedAt = advances(j)[0]!.scheduledAt; })).toMatch(/carried acknowledgement is not the continued execution's/);
    // Internal consistency is not authenticity: nothing here proves who wrote the journal or that its clock was honest.
  });

  it("journals without this evidence version (the pre-checkpoint v4 exports) are refused, not reinterpreted", () => {
    const p = rateChange();
    const old = { ...p.session.journal, semantics: { reducer: "reading-reducer/2", timing: ["timing.wpm@2"], plan: "advancement-plan/1", composition: "v0alpha2" } };
    const r = replayJournal(old, ctx);
    expect(r.refused).toBe(true);
    expect(r.problems.join(" ")).toMatch(/semantics .*advancement-plan\/1.* are not/);
  });
});

describe("forgeries found or asked for by the focused review", () => {
  const renumber = (j: Journal) => j.entries.forEach((e, i) => { e.seq = i; });

  it("a plan cannot be dated back to before its configuration was in force, with the cancellation removed", () => {
    const p = rateChange();
    expect(p.tamper((j) => {
      const c = cancels(j)[0]!;
      const s = advances(j)[0]!;
      delete s.continuedFrom;
      s.scheduledAt = c.scheduledAt;
      s.startedAt = s.acknowledgedAt = c.startedAt!;
      j.entries.splice(j.entries.indexOf(c), 1);
      renumber(j);
    })).toMatch(/the plan was scheduled before its configuration was in force/);
  });

  it("nor can a superseded plan, to inflate the fraction it completed", () => {
    const p = play(wpm(100));
    p.session.dispatch({ type: "playback.resume" });
    p.clock.fake.advance(300);
    p.change(wpm(1000));
    p.change(wpm(250));
    p.clock.fake.advance(1000);
    p.scheduler.stop();
    clean(p.replay());
    expect(p.tamper((j) => {
      const [first, second] = cancels(j);
      const s = advances(j)[0]!;
      delete second!.continuedFrom;
      second!.scheduledAt = first!.scheduledAt;
      second!.startedAt = second!.acknowledgedAt = first!.startedAt;
      s.continuedFrom!.fraction = 1;
      s.startedAt = s.scheduledAt - s.dwellMs;
      j.entries.splice(j.entries.indexOf(first!), 1);
      renumber(j);
    })).toMatch(/the superseded plan was scheduled before its configuration was in force/);
  });

  it("each link of a continuation is checked: its time, its reason, its presentation and its acknowledgement", () => {
    const p = rateChange();
    expect(p.tamper((j) => { const s = advances(j)[0]!; s.scheduledAt += 1; s.startedAt = s.scheduledAt - s.continuedFrom!.fraction * s.dwellMs; })).toMatch(/not superseded at this one's scheduling time/);
    expect(p.tamper((j) => { cancels(j)[0]!.reason = "superseded"; })).toMatch(/not a started execution just cancelled for a rate change/);
    expect(p.tamper((j) => { const c = cancels(j)[0]!; c.plan.presentation = "presentation:other"; c.planKey = planKey(c.plan); })).toMatch(/differs in more than its rate/);
    expect(p.tamper((j) => { const [, a, b] = advances(j); b!.presentationGeneration = a!.presentationGeneration; })).toMatch(/an acknowledgement started two executions/);
  });

  it("a plan cannot be scheduled before the change of place or the released hold it follows", () => {
    const p = play(wpm(250));
    p.session.dispatch({ type: "playback.resume" });
    p.clock.fake.advance(100);
    p.session.setObstructed("sheet:x", true);
    p.clock.fake.advance(500);
    p.session.setObstructed("sheet:x", false);
    p.clock.fake.advance(300);
    p.scheduler.stop();
    clean(p.replay());
    expect(p.tamper((j) => { const s = advances(j)[0]!; s.scheduledAt = s.startedAt = s.acknowledgedAt = cancels(j)[0]!.t + 10; })).toMatch(/the plan was scheduled before the state it was made for/);
  });

  it("nor can a superseded plan be scheduled before the released hold it follows", () => {
    const p = play(wpm(250));
    p.session.dispatch({ type: "playback.resume" });
    p.clock.fake.advance(100);
    p.session.setObstructed("sheet:x", true);
    p.clock.fake.advance(500);
    p.session.setObstructed("sheet:x", false);
    p.clock.fake.advance(50);
    p.change(wpm(500));
    p.clock.fake.advance(1000);
    p.scheduler.stop();
    clean(p.replay());
    expect(p.tamper((j) => {
      const c = cancels(j).find((x) => x.reason === "superseded-rate-change")!;
      c.scheduledAt = c.startedAt = c.acknowledgedAt = cancels(j)[0]!.t + 10;
    })).toMatch(/the superseded plan was scheduled before the state it was made for/);
  });

  it("when the check just before firing invalidates the plan, nothing is dispatched, not even a rejected advance", () => {
    const clock = new TickingClock();
    const session = new ReadingSession(ctx, initialState(ctx, "m", 0), undefined, { now: () => clock.now() });
    const layout = { kind: "exposure-unestablished", source: "layout" } as const;
    const scheduler = new Scheduler(schedulerPort(session), clock, () => { session.inhibit(layout, "the size changed"); });
    session.dispatch({ type: "playback.resume" });
    scheduler.acknowledge(scheduler.requestPresentation());
    clock.fake.advance(5000);
    expect(advances(session.journal)).toEqual([]);
    expect(cancels(session.journal)).toMatchObject([{ reason: "exposure-unestablished" }]);
  });

  it("a no-op between configuration changes leaves the honest journal replayable", () => {
    const p = play(wpm(250));
    p.session.dispatch({ type: "playback.resume" });
    p.clock.fake.advance(50);
    p.change(wpm(400));
    p.session.dispatch({ type: "playback.resume" }); // already playing
    p.clock.fake.advance(30);
    p.change(wpm(250));
    p.clock.fake.advance(1000);
    p.scheduler.stop();
    clean(p.replay());
  });

  it("Next while only the layout is pending keeps playing; under a sheet it still clears intent (02 r2)", () => {
    const p = play(wpm(250));
    p.session.dispatch({ type: "playback.resume" });
    p.session.inhibit({ kind: "exposure-unestablished", source: "layout" }, "a new layout is being measured");
    p.clock.fake.advance(5000);
    expect(advances(p.session.journal)).toEqual([]);
    p.session.dispatch({ type: "nav.next" });
    expect(p.session.state.intent).toBe("playing");
    p.session.release({ kind: "exposure-unestablished", source: "layout" }, "the new layout is measured");
    p.clock.fake.advance(300);
    expect(advances(p.session.journal)).toHaveLength(1);
    p.session.setObstructed("sheet:x", true);
    p.session.dispatch({ type: "nav.next" });
    expect(p.session.state.intent).toBe("idle");
    p.scheduler.stop();
    clean(p.replay());
  });
});

describe("replay gaps (O28 §5)", () => {
  it("an omitted acknowledgement field is refused, not read as absent or as present", () => {
    const p = rateChange();
    for (const k of ["presentationGeneration", "acknowledgedAt"] as const) {
      const j = structuredClone(p.session.journal) as any;
      const at = j.entries.findIndex((e: any) => e.source?.kind === "timeline" && !e.source.continuedFrom);
      delete j.entries[at].source[k];
      expect(validateV4Envelope(j), k).toEqual([expect.stringContaining(`entries[${at}].source.${k}`)]);
      expect(p.replay(j).refused).toBe(true);
      j.entries[at].source[k] = null; // explicitly none: well-formed, and inconsistent
      expect(p.replay(j).problems.join(" ")).toMatch(/needs both its presentation generation and its time/);
    }
  });

  it("generations are positive integers", () => {
    const p = rateChange();
    for (const bad of [0, -1, 1.5, Number.NaN, "1"]) {
      for (const k of ["presentationGeneration", "executionGeneration"] as const) {
        const j = structuredClone(p.session.journal) as any;
        advances(j)[1]![k] = bad as number;
        expect(validateV4Envelope(j).join(" "), `${k} ${String(bad)}`).toMatch(new RegExp(`${k}: not a positive integer`));
      }
    }
  });

  it("times are ordered: scheduled after the previous execution, acknowledged after scheduling, ended after both", () => {
    const p = rateChange();
    const second = (f: (s: TimelineSource) => void) => p.tamper((j) => f(advances(j)[1]!));
    expect(second((s) => { s.scheduledAt = 0; })).toMatch(/scheduled before the previous execution ended/);
    expect(second((s) => { s.acknowledgedAt = s.startedAt = s.scheduledAt - 1; })).toMatch(/acknowledged before it was scheduled/);
    expect(second((s) => { s.acknowledgedAt = s.startedAt = 1e6; })).toMatch(/acknowledged after it ended/);
    expect(second((s) => { s.scheduledAt = 1e6; })).toMatch(/scheduled after it ended/);
  });

  it("a clock-driven rate change before any acknowledgement replays; a presentation-driven one starts afresh", () => {
    const clocked = play(wpm(250, "clock"), false);
    clocked.session.dispatch({ type: "playback.resume" });
    clocked.clock.fake.advance(100);
    clocked.change(wpm(500, "clock"));
    clocked.clock.fake.advance(1000);
    clocked.scheduler.stop();
    const a = advances(clocked.session.journal)[0]!;
    expect([a.presentationGeneration, a.acknowledgedAt, a.continuedFrom?.executionGeneration]).toEqual([null, null, 1]);
    clean(clocked.replay());

    const late = play(wpm(250, "clock"), false); // acknowledged only after the change
    late.session.dispatch({ type: "playback.resume" });
    late.clock.fake.advance(100);
    late.change(wpm(500, "clock"));
    late.present();
    late.clock.fake.advance(1000);
    late.scheduler.stop();
    expect(advances(late.session.journal)[0]!.presentationGeneration).toBe(1);
    clean(late.replay());

    const waiting = play(wpm(250), false);
    waiting.session.dispatch({ type: "playback.resume" });
    waiting.clock.fake.advance(100);
    waiting.change(wpm(500));
    expect(cancels(waiting.session.journal)).toMatchObject([{ reason: "superseded", startedAt: null, acknowledgedAt: null }]);
    waiting.present();
    waiting.clock.fake.advance(1000);
    waiting.scheduler.stop();
    expect(advances(waiting.session.journal)[0]!.continuedFrom).toBeUndefined();
    clean(waiting.replay());
  });

  it("two suspensions are separate: ending one keeps the other, and neither resumes playing", () => {
    const p = play(wpm(250));
    p.session.dispatch({ type: "playback.resume" });
    p.session.setFrozen(true, "pagehide");
    p.session.setFrozen(true);
    p.session.setFrozen(false);
    expect([p.session.state.intent, p.session.inhibitions]).toEqual(["idle", [{ kind: "frozen", source: "pagehide" }]]);
    p.session.setFrozen(false, "pagehide");
    p.clock.fake.advance(5000);
    expect([p.session.state.intent, p.session.inhibitions, advances(p.session.journal)]).toEqual(["idle", [], []]);
    clean(p.replay());
  });
});

describe("what counts as a rate-only change (O28 §6) and coverage claims (§7)", () => {
  it("a change of typography or emphasis over the same interval supersedes the dwell; speed, pauses and navigation keep the presentation", () => {
    const key = (patch: (s: any) => void) => mode("x", patch).presentationKey;
    const same = key(() => {});
    expect(key((s) => { s.timing.params.wpm = 999; })).toBe(same);
    expect(key((s) => { s.navigation.step = "sentence"; })).toBe(same);
    expect(key((s) => { s.presentation.typography.fontSizePx += 1; })).not.toBe(same);

    const p = play(wpm(250), false);
    p.session.dispatch({ type: "playback.resume" });
    p.present();
    p.clock.fake.advance(100);
    const before = p.scheduler.describe()!;
    p.change(mode("bigger", (s) => { s.presentation.typography.fontSizePx += 4; }));
    const after = p.scheduler.describe()!;
    expect(after.interval).toEqual(before.interval);
    expect([after.phase, after.remainingMs]).toEqual(["awaiting-acknowledgement", after.dwellMs]);
    p.clock.fake.advance(5000);
    expect(advances(p.session.journal)).toEqual([]);
    p.present();
    p.clock.fake.advance(250);
    expect(advances(p.session.journal)).toHaveLength(1);
    clean(p.replay());
  });

  it("an unknown presentation proves nothing, so it never keeps elapsed dwell", () => {
    const anonymous = (n: number) => { const { presentationKey: _k, ...m } = wpm(n); return m; };
    const p = play(anonymous(250), false);
    p.session.dispatch({ type: "playback.resume" });
    p.present();
    p.clock.fake.advance(100);
    p.change(anonymous(500));
    expect(p.scheduler.describe()!.phase).toBe("awaiting-acknowledgement");
  });

  it("without a measured extent, coverage is unassessed; nothing is reported as complete", () => {
    const c = { ...ctx, modes: { m: wpm(250) } };
    const r = planAdvance(c, { ...initialState(c, "m", 0), intent: "playing" });
    expect("plan" in r && r.plan.coverage).toEqual({ status: "unassessed", assessedBy: null });
  });
});
