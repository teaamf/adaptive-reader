// FROZEN v3 semantics (R3.1a, r3-spec 06 §1A). Byte copy of packages/core/src/timing/clock.ts at f9b988c; only import paths
// outside the closure were adjusted. Do not edit: every file is pinned in FROZEN.sha256 and checked by r31a-frozen-v3.test.ts.
/**
 * Clock sources (ADR-008). Time is monotonic milliseconds: wall-clock time can
 * be adjusted during a session, so it is never used for scheduling or for
 * journal ordering. Only `FakeClock` is used in tests; it fires timers in
 * deadline order, deterministically, when advanced.
 */
export interface Clock {
  readonly kind: "monotonic" | "fake";
  now(): number;
  setTimer(ms: number, fn: () => void): number;
  clearTimer(id: number): void;
}

export const monotonicClock = (): Clock => ({
  kind: "monotonic",
  now: () => performance.now(),
  setTimer: (ms, fn) => setTimeout(fn, ms) as unknown as number,
  clearTimer: (id) => clearTimeout(id),
});

export class FakeClock implements Clock {
  readonly kind = "fake" as const;
  private t = 0;
  private nextId = 1;
  private readonly timers = new Map<number, { at: number; order: number; fn: () => void }>();

  constructor(start = 0) {
    this.t = start;
  }
  now(): number {
    return this.t;
  }
  setTimer(ms: number, fn: () => void): number {
    const id = this.nextId++;
    this.timers.set(id, { at: this.t + Math.max(0, ms), order: id, fn });
    return id;
  }
  clearTimer(id: number): void {
    this.timers.delete(id);
  }
  get pending(): number {
    return this.timers.size;
  }
  /** Advance time, firing every timer that falls due (including ones scheduled by fired timers), in order. */
  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      let next: [number, { at: number; order: number; fn: () => void }] | undefined;
      for (const e of this.timers) if (e[1].at <= end && (!next || e[1].at < next[1].at || (e[1].at === next[1].at && e[1].order < next[1].order))) next = e;
      if (!next) break;
      this.timers.delete(next[0]);
      this.t = next[1].at;
      next[1].fn();
    }
    this.t = end;
  }
}
