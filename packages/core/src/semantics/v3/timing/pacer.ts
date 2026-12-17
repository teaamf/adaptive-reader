// FROZEN v3 semantics (R3.1a, r3-spec 06 §1A). Byte copy of packages/core/src/timing/pacer.ts at f9b988c; only import paths
// outside the closure were adjusted. Do not edit: every file is pinned in FROZEN.sha256 and checked by r31a-frozen-v3.test.ts.
/**
 * The reading timeline (ADR-008). The pacer never changes reading state: it
 * reads a frozen copy, schedules the end of the current unit on a clock, and
 * when the unit ends it *generates* the `clock.unitEnd` trigger, which the
 * active configuration's bindings turn into an action for the reducer.
 *
 * Fixed interruption policy (the ADR-008 voluntary rules):
 *  - any change of the current unit (manual navigation, mode switch) cancels
 *    the pending advancement and starts the new unit's full duration;
 *  - pausing, an excursion, explicit focus or a hidden document stop the
 *    timer; resuming shows the current unit for its full duration again;
 *  - a speed change keeps the current unit and the elapsed fraction of it:
 *    no unit is skipped or shown twice;
 *  - one timer firing advances one unit, however late it fires (throttled
 *    background timers cannot catch up by skipping text);
 *  - while the document is hidden nothing is scheduled, in either pacing mode,
 *    and a resume requested while hidden is answered with a journalled pause
 *    (`resume-while-hidden`), never treated as playing (M5-16).
 *
 * Pacing (`timing.wpm` parameter `pacing`):
 *  - "presentation" (default): a unit's duration starts only when the
 *    renderer reports that it presented that unit (`presented()`). A renderer
 *    that cannot keep up slows reading down; no unit is ever skipped unseen.
 *  - "clock": the duration starts when the unit becomes current. The target
 *    timeline is kept even if the renderer falls behind, so a unit can be
 *    replaced before it was ever presented.
 */
import type { Span } from "../../../segmentation/layers.js";
import { deriveFocus } from "../state/selectors.js";
import type { JournalSource, SessionEvent } from "../state/session.js";
import type { Action, Outcome, ReadingContext, ReadingState } from "../state/types.js";
import { unitIndexAt } from "../state/units.js";
import type { Clock } from "./clock.js";

/** Everything the pacer may do. A `ReadingSession` satisfies it; `pacerPort` narrows one further. */
export interface PacerPort {
  readonly state: Readonly<ReadingState>;
  readonly ctx: ReadingContext;
  input(trigger: string, source: JournalSource): Outcome | null;
  dispatch(action: Action, source: JournalSource): Outcome;
  subscribe(fn: (e: SessionEvent) => void): () => void;
}

function deepFreeze<T>(o: T): T {
  if (o && typeof o === "object" && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

/** A port whose `state` is a frozen copy: the pacer can read reading state but has no way to write it. */
export function pacerPort(session: PacerPort): PacerPort {
  return {
    get state() {
      return deepFreeze(structuredClone(session.state));
    },
    get ctx() {
      return session.ctx;
    },
    input: (t, s) => session.input(t, s),
    dispatch: (a, s) => session.dispatch(a, s),
    subscribe: (fn) => session.subscribe(fn),
  };
}

export interface WpmParams {
  wpm: number;
  sentencePauseMs: number;
  pacing?: "presentation" | "clock";
}

/**
 * `timing.wpm@1` duration policy: t = 60 000 × words / wpm, plus an optional
 * calibratable pause when the unit ends a sentence. At 240 wpm: 1 word 250 ms,
 * 4 words 1 s, 12 words 3 s. Units without words count as one word.
 */
export function unitDurationMs(ctx: ReadingContext, unit: Span, params: WpmParams): number {
  const words = ctx.layers.word?.spans ?? [];
  const inUnit: number[] = [];
  for (let i = Math.max(0, unitIndexAt(words, unit.start)); i < words.length && words[i]!.start < unit.end; i++) {
    if (words[i]!.end > unit.start) inUnit.push(i);
  }
  let ms = (60_000 * Math.max(1, inUnit.length)) / params.wpm;
  const sentences = ctx.layers.sentence?.spans;
  const last = inUnit.at(-1);
  if (params.sentencePauseMs > 0 && sentences && last !== undefined) {
    const next = words[last + 1];
    if (!next || unitIndexAt(sentences, next.start) !== unitIndexAt(sentences, words[last]!.start)) ms += params.sentencePauseMs;
  }
  return ms;
}

interface Scheduled {
  key: string;
  unit: Span;
  durationMs: number;
  /** When the unit's display started (adjusted on speed changes so the elapsed fraction is kept). */
  startedAt: number;
  scheduledAt: number;
  delayMs: number;
  timer: number;
}

export class Pacer {
  private scheduled: Scheduled | null = null;
  /** Presentation-driven pacing: the current unit, waiting for the renderer to present it. */
  private awaiting: { key: string; configuration: string; unit: Span; durationMs: number } | null = null;
  private readonly unsubscribe: () => void;
  private stopped = false;
  private hidden = false;
  private obstructed = false;
  /**
   * True while playback is *held*: paused by an obstruction, not by the reader. The reader's automatic
   * progression is untouched; when the obstruction ends, a held playback resumes. Any reading action by anyone
   * else in the meantime (a pause, a step, a jump) ends the hold, so a deliberate choice is never overridden.
   * Configuration changes (a new speed, another automatic preset) do not end it.
   */
  private held = false;

  constructor(private readonly port: PacerPort, private readonly clock: Clock) {
    this.unsubscribe = port.subscribe((e) => {
      if (this.held && e.kind === "action" && e.entry.action.type !== "mode.switch" && !(e.entry.source.kind === "system" && e.entry.source.reason === "obstructed")) this.held = false;
      this.sync();
    });
    this.sync();
  }

  /**
   * Something in the interface covers the text (a sheet or panel): a temporary inhibition, not a change of
   * progression (O17). Playing pauses with the journalled reason `obstructed`; when the obstruction ends, a
   * still-held playback resumes with the reason `obstruction-ended`. Both are ordinary journalled actions, so
   * replay needs nothing new. A resume the reader asks for while obstructed is honoured: the obstruction is
   * recorded in the observations, which censor that presentation.
   */
  setObstructed(obstructed: boolean): void {
    if (obstructed === this.obstructed || this.stopped) return;
    this.obstructed = obstructed;
    if (obstructed) {
      if (this.port.state.playbackStatus === "playing") {
        this.port.dispatch({ type: "playback.pause" }, { kind: "system", reason: "obstructed" });
        this.held = true;
      }
      return;
    }
    const resume = this.held && this.port.state.playbackStatus === "paused";
    this.held = false;
    if (resume) this.port.dispatch({ type: "playback.resume" }, { kind: "system", reason: "obstruction-ended" });
  }

  /** Whether playback is currently held by an obstruction (for interfaces and tests). */
  get holding(): boolean {
    return this.held;
  }

  /** The document became hidden or visible. Hiding pauses; showing does not resume on its own. */
  setVisible(visible: boolean): void {
    this.hidden = !visible;
    if (!visible && this.port.state.playbackStatus === "playing") this.port.dispatch({ type: "playback.pause" }, { kind: "system", reason: "document-hidden" });
    else this.sync();
  }

  /**
   * The renderer presented `unit` under `configuration`. Under presentation-driven
   * pacing this starts the unit's duration; reports for any other unit are stale and ignored.
   */
  presented(p: { configuration: string; unit: Span | null }): void {
    const a = this.awaiting;
    if (!a || !p.unit || p.configuration !== a.configuration || p.unit.start !== a.unit.start || p.unit.end !== a.unit.end) return;
    this.awaiting = null;
    this.start(a.key, a.unit, a.durationMs, this.clock.now(), a.durationMs);
  }

  describe(): { phase: "awaiting-presentation" | "scheduled"; unit: Span; durationMs: number; remainingMs: number } | null {
    const a = this.awaiting;
    if (a) return { phase: "awaiting-presentation", unit: { ...a.unit }, durationMs: a.durationMs, remainingMs: a.durationMs };
    const s = this.scheduled;
    return s ? { phase: "scheduled", unit: { ...s.unit }, durationMs: s.durationMs, remainingMs: Math.max(0, s.startedAt + s.durationMs - this.clock.now()) } : null;
  }

  stop(): void {
    this.stopped = true;
    this.held = false;
    this.cancel();
    this.unsubscribe();
  }

  private cancel(): void {
    if (this.scheduled) this.clock.clearTimer(this.scheduled.timer);
    this.scheduled = null;
    this.awaiting = null;
  }

  private sync(): void {
    if (this.stopped) return;
    const { state, ctx } = this.port;
    if (this.hidden) {
      this.cancel();
      // Resumed while hidden (only possible programmatically): refuse to play unseen, and say so in the journal.
      if (state.playbackStatus === "playing") this.port.dispatch({ type: "playback.pause" }, { kind: "system", reason: "resume-while-hidden" });
      return;
    }
    const mode = ctx.modes[state.activeConfiguration];
    const timing = mode?.timing;
    const active = mode?.playback === "timed" && state.playbackStatus === "playing" && state.excursions.length === 0 && timing?.policy === "timing.wpm";
    const unit = active ? deriveFocus(ctx, state) : null;
    if (!active || !unit || unit.source !== "computed") {
      this.cancel();
      return;
    }
    const params = timing.params as unknown as WpmParams;
    const key = `${state.activeConfiguration}|${unit.span.start}:${unit.span.end}`;
    const durationMs = unitDurationMs(ctx, unit.span, params);
    const now = this.clock.now();
    if (this.awaiting?.key === key) {
      this.awaiting.durationMs = durationMs; // speed change before presentation: nothing elapsed yet
      return;
    }
    const cur = this.scheduled;
    if (cur && cur.key === key) {
      if (cur.durationMs === durationMs) return; // unrelated change (selection, page map, …)
      // Speed change at the current unit: keep the elapsed fraction, reschedule the remainder.
      const fraction = Math.min(1, (now - cur.startedAt) / cur.durationMs);
      this.clock.clearTimer(cur.timer);
      this.start(key, unit.span, durationMs, now - fraction * durationMs, (1 - fraction) * durationMs);
      return;
    }
    this.cancel();
    if ((params.pacing ?? "presentation") === "presentation") this.awaiting = { key, configuration: state.activeConfiguration, unit: { ...unit.span }, durationMs };
    else this.start(key, unit.span, durationMs, now, durationMs);
  }

  private start(key: string, unit: Span, durationMs: number, startedAt: number, delay: number): void {
    const scheduledAt = this.clock.now();
    const timer = this.clock.setTimer(delay, () => this.fire());
    this.scheduled = { key, unit: { ...unit }, durationMs, startedAt, scheduledAt, delayMs: delay, timer };
  }

  private fire(): void {
    const s = this.scheduled;
    if (!s || this.stopped) return;
    this.scheduled = null;
    const out = this.port.input("clock.unitEnd", { kind: "timeline", trigger: "clock.unitEnd", unit: s.unit, durationMs: s.durationMs, scheduledAt: s.scheduledAt, startedAt: s.startedAt, delayMs: s.delayMs });
    if (out?.status === "boundary" && out.edge === "end") this.port.dispatch({ type: "playback.pause" }, { kind: "system", reason: "end-of-document" });
  }
}
