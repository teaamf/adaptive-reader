/**
 * The advancement scheduler (R3.2b; r3-spec 04 §5–§7, 02 §3–§4, O21 A2). It replaces the v1 pacer's clock binding: it
 * never inputs `clock.unitEnd`, and it never writes reading state. It reads the state, the context and the session's
 * inhibitions, and when a plan's dwell has elapsed it dispatches the plan's own validated transition,
 * `nav.next {plan, execution}`, through the shared dispatcher (the reducer checks the plan again).
 *
 * The five stages of O21 A2 are kept apart:
 *   1. candidate planning: `planAdvance` (pure), from the current state, configuration and page map;
 *   2. presentation request: the renderer asks for a **presentation generation** for every render it requests
 *      (`requestPresentation`), whether or not anything is scheduled, also while execution is inhibited;
 *   3. coverage assessment: in the plan (complete, subdivided at the page end, or unestablished → the
 *      `exposure-unestablished` inhibition, released when the page map arrives);
 *   4. acknowledgement by generation: only the **current** presentation generation, requested after the plan's state
 *      existed, starts a dwell; stale, superseded or revisit reports never do (R3-F4);
 *   5. scheduled execution: one **execution generation** per scheduling of a plan; the timer fires that execution once.
 *
 * Scheduling: `presentation` (default) starts the dwell at the acknowledgement; `clock` (experimental) at scheduling,
 * and a cancelled unacknowledged execution is journalled as such. An acknowledgement means only that a rendering
 * opportunity (requestAnimationFrame, before paint) was reached with that generation: not that pixels reached the
 * display, nor that anything was read.
 */
import type { Span } from "../segmentation/layers.js";
import type { ExecutionEvidence, JournalSource, SessionEvent } from "../state/session.js";
import type { Action, Inhibition, Outcome, ReadingContext, ReadingState } from "../state/types.js";
import type { Clock } from "./clock.js";
import { type AdvancementPlan, completedFraction, continuedStart, planAdvance, rateOnlyChange } from "./plan.js";

/** Everything the scheduler may do. A `ReadingSession` satisfies it; `schedulerPort` narrows one further. */
export interface SchedulerPort {
  readonly state: Readonly<ReadingState>;
  readonly ctx: ReadingContext;
  readonly inhibitions: readonly Inhibition[];
  readonly journal: { readonly entries: readonly { readonly kind: string }[] };
  dispatch(action: Action, source: JournalSource): Outcome;
  inhibit(inhibition: Inhibition, reason: string, sourceIdentity?: Record<string, unknown>): boolean;
  release(inhibition: Inhibition, reason: string, sourceIdentity?: Record<string, unknown>): boolean;
  /** `at`: the transition time the scheduler decided with; the entry carries it, not a second clock reading (O28 §3). */
  recordCancel(evidence: ExecutionEvidence, reason: string, at: number): void;
  subscribe(fn: (e: SessionEvent) => void): () => void;
}

function deepFreeze<T>(o: T): T {
  if (o && typeof o === "object" && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

/** A port whose `state` is a frozen copy: the scheduler can read reading state but has no way to write it. */
export function schedulerPort(session: SchedulerPort): SchedulerPort {
  return {
    get state() {
      return deepFreeze(structuredClone(session.state));
    },
    get ctx() {
      return session.ctx;
    },
    get inhibitions() {
      return session.inhibitions;
    },
    get journal() {
      return { entries: session.journal.entries };
    },
    dispatch: (a, s) => session.dispatch(a, s),
    inhibit: (i, r, id) => session.inhibit(i, r, id),
    release: (i, r, id) => session.release(i, r, id),
    recordCancel: (e, r, at) => session.recordCancel(e, r, at),
    subscribe: (fn) => session.subscribe(fn),
  };
}

/** The inhibition the scheduler raises while a plan's exposure cannot be established (02 §3, 04 §4). */
export const PAGE_MAP_UNESTABLISHED: Inhibition = { kind: "exposure-unestablished", source: "page-map" };

/** The same, while the visible extents for the current position have not been measured (R3.3). */
export const EXTENTS_UNESTABLISHED: Inhibition = { kind: "exposure-unestablished", source: "visible-extents" };
const OWN = [PAGE_MAP_UNESTABLISHED, EXTENTS_UNESTABLISHED];
const isOwn = (i: Inhibition) => OWN.some((o) => o.kind === i.kind && o.source === i.source);

interface Execution {
  generation: number;
  key: string;
  plan: AdvancementPlan;
  scheduledAt: number;
  /** Journal length when the plan was scheduled: a presentation requested before it cannot show this plan's state. */
  fromSeq: number;
  ack: { generation: number; at: number } | null;
  startedAt: number | null;
  timer: number | null;
  continuedFrom?: { executionGeneration: number; fraction: number };
}

/** Actual playback (02 §2): derived from intent, availability, inhibitions and the scheduler phase. */
export type Actual =
  | { state: "idle" }
  | { state: "inhibited"; inhibitions: Inhibition[] }
  | { state: "awaiting"; executionGeneration: number }
  | { state: "running"; executionGeneration: number };

export interface SchedulerView {
  phase: "awaiting-acknowledgement" | "dwelling";
  executionGeneration: number;
  planKey: string;
  interval: [number, number];
  /** The plan's interval as a span (what the advancement subject covers). */
  unit: Span;
  dwellMs: number;
  remainingMs: number;
  scheduling: AdvancementPlan["scheduling"];
}

export class Scheduler {
  private exec: Execution | null = null;
  private executionGeneration = 0;
  private presentationGeneration = 0;
  private latestRequest: { generation: number; seq: number } | null = null;
  private readonly unsubscribe: () => void;
  private stopped = false;
  private syncing = false;
  private again = false;

  /**
   * `beforeFire` lets the renderer check, just before a plan fires, that what it assessed is still what is shown. It may
   * raise an inhibition, which cancels the execution; the scheduler then does not fire (O28 §6).
   */
  constructor(private readonly port: SchedulerPort, private readonly clock: Clock, private readonly beforeFire: () => void = () => {}) {
    this.unsubscribe = port.subscribe(() => this.sync());
    this.sync();
  }

  /**
   * The renderer is about to render the current state: allocate its presentation generation (stage 2). Always
   * possible, also while execution is inhibited, so the presentation that would resolve an inhibition can happen.
   */
  requestPresentation(): number {
    const generation = ++this.presentationGeneration;
    this.latestRequest = { generation, seq: this.port.journal.entries.length };
    return generation;
  }

  /**
   * The renderer reached a rendering opportunity with `generation` (stage 4). Starts the dwell of the current execution
   * only if `generation` is the latest requested one and was requested after the plan's state existed, and nothing
   * inhibits. Returns the execution it started, or null (stale, superseded, revisit, inhibited, nothing awaiting).
   */
  acknowledge(generation: number): { executionGeneration: number; planKey: string } | null {
    const e = this.exec;
    if (this.stopped || !e || e.ack) return null;
    const req = this.latestRequest;
    if (!req || generation !== req.generation || req.seq < e.fromSeq) return null;
    if (this.port.inhibitions.length) return null;
    const now = this.clock.now();
    e.ack = { generation, at: now };
    if (e.startedAt === null) {
      e.startedAt = now;
      this.arm(e, e.plan.dwellMs);
    }
    return { executionGeneration: e.generation, planKey: e.key };
  }

  /** The latest presentation generation requested (0 before any). */
  get currentPresentationGeneration(): number {
    return this.presentationGeneration;
  }

  describe(): SchedulerView | null {
    const e = this.exec;
    if (!e) return null;
    const remaining = e.startedAt === null ? e.plan.dwellMs : Math.max(0, e.startedAt + e.plan.dwellMs - this.clock.now());
    return {
      phase: e.startedAt === null ? "awaiting-acknowledgement" : "dwelling", executionGeneration: e.generation, planKey: e.key,
      interval: [...e.plan.interval] as [number, number], unit: { start: e.plan.interval[0], end: e.plan.interval[1] }, dwellMs: e.plan.dwellMs, remainingMs: remaining, scheduling: e.plan.scheduling,
    };
  }

  /** 02 §2 actual state (availability is the session's to report). */
  actual(): Actual {
    if (this.port.state.intent !== "playing") return { state: "idle" };
    const inh = this.port.inhibitions;
    if (inh.length) return { state: "inhibited", inhibitions: [...inh] };
    const e = this.exec;
    if (!e) return { state: "idle" };
    return e.startedAt === null ? { state: "awaiting", executionGeneration: e.generation } : { state: "running", executionGeneration: e.generation };
  }

  /** Destroy: the pending execution is cancelled (journalled) and nothing is dispatched again. */
  stop(): void {
    if (this.stopped) return;
    this.cancel("stopped");
    this.stopped = true;
    this.unsubscribe();
  }

  private sync(): void {
    if (this.stopped) return;
    if (this.syncing) {
      this.again = true;
      return;
    }
    this.syncing = true;
    try {
      do {
        this.again = false;
        this.step();
      } while (this.again && !this.stopped);
    } finally {
      this.syncing = false;
    }
  }

  private step(): void {
    const { state, ctx } = this.port;
    const raised = this.port.inhibitions.filter(isOwn);
    if (state.intent !== "playing") {
      this.cancel("intent-idle");
      for (const i of raised) this.port.release(i, "no plan is pending");
      return;
    }
    // 04 §4 order: while obstructed, hidden or frozen, no plan is constructed or fired and coverage is not assessed.
    // An exposure inhibition from another source (the renderer's `layout`) also stops execution; only that source ends it.
    const blocking = this.port.inhibitions.filter((i) => !isOwn(i));
    if (blocking.length) {
      this.cancel(blocking.every((i) => i.kind === "exposure-unestablished") ? "exposure-unestablished" : "inhibited");
      return;
    }
    const r = planAdvance(ctx, state);
    if ("unavailable" in r) {
      this.cancel("unavailable"); // the session journals the system pause (02 §4)
      return;
    }
    if (r.plan.coverage.status === "unestablished") {
      this.cancel("exposure-unestablished");
      const pages = r.plan.coverage.assessedBy === "page-map";
      const own = pages ? PAGE_MAP_UNESTABLISHED : EXTENTS_UNESTABLISHED;
      const other = raised.find((i) => i.source !== own.source);
      if (other) this.port.release(other, "another measurement is needed now", { source: other.source });
      if (!raised.some((i) => i.source === own.source)) this.port.inhibit(own, pages ? "the page map needed to assess the plan's coverage is not available" : "the visible extents needed to assess the plan's coverage are not measured", { source: own.source });
      return;
    }
    if (raised.length) {
      const i = raised[0]!;
      this.port.release(i, i.source === "page-map" ? "the page map is available" : "the visible extents are measured", { source: i.source });
      return; // the release re-enters sync
    }
    if (r.plan.coverage.status === "uncovered") {
      // 04 §4 `refuse` at runtime: no shown region holds the text at the position, so advancing would skip it unseen.
      this.cancel("uncovered");
      this.port.dispatch({ type: "playback.pause" }, { kind: "system", reason: "incomplete-exposure" });
      return;
    }
    const cur = this.exec;
    if (cur && cur.key === r.key) return; // nothing that matters to the plan changed
    const now = this.clock.now();
    if (cur && cur.startedAt !== null && rateOnlyChange(cur.plan, r.plan)) {
      // A rate change during the dwell of the same interval: the elapsed fraction is kept, nothing is skipped or shown
      // twice (ADR-008 rule kept). The presentation is unchanged, so no new acknowledgement is needed.
      // `now` is the one transition time: the cancellation, the new scheduling time and the fraction all use it.
      const fraction = completedFraction(cur.startedAt, cur.plan.dwellMs, now);
      this.cancel("superseded-rate-change", now);
      const e = this.schedule(r.key, r.plan, now);
      e.ack = cur.ack;
      e.startedAt = continuedStart(now, fraction, r.plan.dwellMs);
      e.continuedFrom = { executionGeneration: cur.generation, fraction };
      this.arm(e, (1 - fraction) * r.plan.dwellMs);
      return;
    }
    this.cancel("superseded", now);
    const e = this.schedule(r.key, r.plan, now);
    if (r.plan.scheduling === "clock") {
      e.startedAt = now;
      this.arm(e, r.plan.dwellMs);
    }
  }

  private schedule(key: string, plan: AdvancementPlan, now: number): Execution {
    // The plan belongs to the state after the last state-changing entry; execution entries (cancel, inhibit, release)
    // never change state, so a presentation requested after that entry, before or after them, shows this plan's state.
    // (P1-1: the boundary must not depend on whether the renderer or the scheduler hears the change first.)
    const entries = this.port.journal.entries;
    let fromSeq = entries.length;
    while (fromSeq > 0 && entries[fromSeq - 1]!.kind === "execution") fromSeq--;
    const e: Execution = { generation: ++this.executionGeneration, key, plan, scheduledAt: now, fromSeq, ack: null, startedAt: null, timer: null };
    this.exec = e;
    return e;
  }

  private arm(e: Execution, delay: number): void {
    if (e.timer !== null) this.clock.clearTimer(e.timer);
    e.timer = this.clock.setTimer(Math.max(0, delay), () => this.fire(e));
  }

  private cancel(reason: string, at: number = this.clock.now()): void {
    const e = this.exec;
    if (!e) return;
    this.exec = null;
    if (e.timer !== null) this.clock.clearTimer(e.timer);
    this.port.recordCancel(this.evidence(e), reason, at);
  }

  private evidence(e: Execution): ExecutionEvidence {
    return {
      plan: e.plan, planKey: e.key, executionGeneration: e.generation, presentationGeneration: e.ack?.generation ?? null, acknowledgedAt: e.ack?.at ?? null,
      scheduledAt: e.scheduledAt, startedAt: e.startedAt, dwellMs: e.plan.dwellMs, ...(e.continuedFrom ? { continuedFrom: e.continuedFrom } : {}),
    };
  }

  private fire(e: Execution): void {
    if (this.stopped || this.exec !== e || e.startedAt === null) return;
    // A host timer may run slightly before its deadline on the monotonic clock: wait out the rest, never fire early.
    const left = e.startedAt + e.plan.dwellMs - this.clock.now();
    if (left > 1e-6) return this.arm(e, left);
    this.beforeFire();
    if (this.exec !== e) return; // the check invalidated what the plan relied on
    this.exec = null; // fired, not cancelled
    const source: JournalSource = { kind: "timeline", ...this.evidence(e), startedAt: e.startedAt };
    const out = this.port.dispatch({ type: "nav.next", payload: { plan: e.key, execution: e.generation } }, source);
    if (out.status === "boundary" && out.edge === "end") this.port.dispatch({ type: "playback.pause" }, { kind: "system", reason: "end-of-document" });
    else if (out.status === "applied" && e.plan.policy.stopAt === "chapter" && e.plan.to !== null && (this.port.ctx.layers.chapter?.spans ?? []).some((c) => c.start === e.plan.to)) {
      this.port.dispatch({ type: "playback.pause" }, { kind: "system", reason: "chapter-boundary" });
    }
  }
}
