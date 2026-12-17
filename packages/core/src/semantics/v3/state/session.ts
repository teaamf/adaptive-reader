// FROZEN v3 semantics (R3.1a, r3-spec 06 §1A). Byte copy of packages/core/src/state/session.ts at f9b988c; only import paths
// outside the closure were adjusted. Do not edit: every file is pinned in FROZEN.sha256 and checked by r31a-frozen-v3.test.ts.
/**
 * Interaction layer (ADR-005): Trigger → Binding → Action → reducer.
 * Plus mode validation (A8, A9), the action journal and its replay (ADR-010, A14).
 *
 * Journal v3 (ADR-010 integrity amendment, M5.1): one ordered sequence of action entries and context
 * entries (configuration or page-map changes). An action entry keeps the action exactly as requested and
 * records its step resolution separately. Every entry carries a digest of the whole reading state. Replay
 * checks deterministic reproduction *and* internal consistency (sequence, time order, count, final state,
 * configuration history). It does not establish authenticity: whoever can rewrite a journal and its
 * manifest can recompute both.
 */
import { ActionRegistry } from "./actions.js";
import { reduce, type StepResolution } from "./reducer.js";
import { type Action, appliesIn, type Binding, type ModeConfig, type Outcome, type ReadingContext, type ReadingState, statesOverlap } from "./types.js";
import { deriveFocus } from "./selectors.js";
import { unitDurationMs, type WpmParams } from "../timing/pacer.js";

/** Closed trigger vocabulary. Physical devices map onto these; clocks and audio too. */
export const TRIGGER_PATTERN =
  /^(tap\.(left|right|center)|long_press|double_tap|swipe\.(left|right|up|down)|key\.[A-Za-z0-9]+|switch\.[1-9]|dwell\.complete|clock\.unitEnd|audio\.boundary|control\.(previous|next|playPause|return))$/;

export function validateMode(mode: ModeConfig, ctx: ReadingContext, registry: ActionRegistry): string[] {
  const errors: string[] = [];
  for (const kind of [mode.focus.layer, mode.context.layer, mode.navigation.step]) {
    if (!ctx.layers[kind]) errors.push(`layer "${kind}" required by ${mode.id} is not available`);
  }
  const seen: Binding[] = [];
  for (const [id, b] of Object.entries(mode.bindings)) {
    if (!TRIGGER_PATTERN.test(b.trigger)) errors.push(`binding "${id}": unknown trigger "${b.trigger}"`);
    // One trigger may have several bindings only for disjoint playback states (ADR-012).
    if (seen.some((x) => x.trigger === b.trigger && statesOverlap(x, b))) errors.push(`binding "${id}": trigger "${b.trigger}" is bound twice`);
    seen.push(b);
    const problem = registry.check(b.payload ? { type: b.action, payload: b.payload } : { type: b.action }, ctx);
    if (problem) errors.push(`binding "${id}": ${problem}`);
  }
  const actions = Object.values(mode.bindings).map((b) => b.action);
  // A9: every mode must expose a regression path…
  if (!actions.includes("nav.previous")) errors.push(`${mode.id}: no binding reaches nav.previous (regression path required)`);
  // …and timed modes must be pausable.
  if (mode.playback === "timed" && !actions.includes("playback.pause")) errors.push(`${mode.id}: timed mode has no binding to playback.pause`);
  return errors;
}

/** Where an action came from. Timeline actions carry the schedule that produced them. */
export type JournalSource =
  | { kind: "input"; trigger: string }
  | { kind: "direct" }
  /**
   * `startedAt`: when the unit's display started on the session clock (moved back on a speed change, so the
   * elapsed fraction is kept); `delayMs`: the last scheduled delay. Together with `durationMs` they let the
   * intended end of the unit be derived from the journal (M5-15).
   */
  | { kind: "timeline"; trigger: string; unit: { start: number; end: number }; durationMs: number; scheduledAt: number; startedAt: number; delayMs: number }
  | { kind: "system"; reason: string };

/** The whole reading state, reduced to what replay must reproduce (M5-3: nothing is left out). */
export interface StateDigest {
  progress: number;
  explicitFocus: [number, number] | null;
  selection: [number, number] | null;
  /** Innermost last: kind, target range and the position inside it. */
  excursions: Array<{ kind: string; target: [number, number]; at: number }>;
  playback: ReadingState["playbackStatus"];
  configuration: string;
}

export interface ActionEntry {
  kind: "action";
  seq: number;
  /**
   * Monotonic ms when the action was *dispatched* (the session clock, not the input event's own timestamp).
   * When its result was *presented* is a separate fact, recorded by the renderer in the observation log.
   */
  t: number;
  source: JournalSource;
  /** Exactly as requested (including `granularity`). */
  action: Action;
  /** What a step resolved to, over which layer; absent for other actions and for rejected steps. */
  resolution?: StepResolution;
  outcome: Outcome;
  after: StateDigest;
}

/** A change to what the reducer reads: re-resolved configurations or a new page map. Never changes reading state. */
export interface ContextEntry {
  kind: "context";
  seq: number;
  t: number;
  reason: string;
  /** Layer kind → spansHash (null when removed), for layers that changed. */
  layers: Record<string, string | null>;
  /** Configuration id → effective hash after the change (null when the hash is unknown). */
  configurations: Record<string, string | null>;
  after: StateDigest;
}

export type JournalEntry = ActionEntry | ContextEntry;

export interface Journal {
  schema: "action-journal/3";
  sessionId: string;
  initialState: ReadingState;
  /** Configuration id → effective hash at the start of the session. */
  initialConfigurations: Record<string, string | null>;
  /** Layer kind → spansHash of every layer available at the start; context entries record later changes. */
  initialLayers: Record<string, string | null>;
  entries: JournalEntry[];
}

const clone = <T>(v: T): T => structuredClone(v);
const range = (a: { start: number; end?: number } | null): [number, number] | null => (a ? [a.start, a.end ?? a.start] : null);

export const digest = (s: ReadingState): StateDigest => ({
  progress: s.progress.start,
  explicitFocus: range(s.explicitFocus),
  selection: range(s.selection),
  excursions: s.excursions.map((e) => ({ kind: e.kind, target: range(e.target)!, at: e.at.start })),
  playback: s.playbackStatus,
  configuration: s.activeConfiguration,
});

/** The action entries of a journal, in order (context entries left out). */
export const actionEntries = (j: Journal): ActionEntry[] => j.entries.filter((e): e is ActionEntry => e.kind === "action");

export const configurationHashes = (modes: Record<string, ModeConfig>): Record<string, string | null> =>
  Object.fromEntries(Object.entries(modes).map(([id, m]) => [id, m.effectiveHash ?? null]));

export type SessionEvent = { kind: "action"; entry: ActionEntry } | { kind: "context"; change: ContextEntry };

export interface SessionOptions {
  sessionId?: string;
  /** Monotonic time source for journal timestamps (never the wall clock). */
  now?: () => number;
}

export class ReadingSession {
  private current: ReadingState;
  private context: ReadingContext;
  readonly journal: Journal;
  private readonly listeners = new Set<(e: SessionEvent) => void>();
  private readonly now: () => number;

  constructor(ctx: ReadingContext, initial: ReadingState, readonly registry: ActionRegistry = new ActionRegistry(), opts: SessionOptions = {}) {
    this.context = ctx;
    this.current = initial;
    this.now = opts.now ?? (() => (typeof performance !== "undefined" ? performance.now() : 0));
    this.journal = { schema: "action-journal/3", sessionId: opts.sessionId ?? "session", initialState: clone(initial), initialConfigurations: configurationHashes(ctx.modes), initialLayers: layerHashes(ctx), entries: [] };
  }

  get ctx(): ReadingContext {
    return this.context;
  }

  get state(): ReadingState {
    return this.current;
  }

  /** The context entries, in order (configuration history and page-map changes). */
  get contextChanges(): ContextEntry[] {
    return this.journal.entries.filter((e): e is ContextEntry => e.kind === "context");
  }

  /** Observe actions and context changes (the pacer and the renderer subscribe). Returns an unsubscribe function. */
  subscribe(fn: (e: SessionEvent) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private emit(e: SessionEvent): void {
    for (const l of [...this.listeners]) l(e);
  }

  /**
   * Swap the reducer's context: same document revision, and the active
   * configuration must still exist. Reading state is untouched, so a new page
   * map or re-resolved configuration can never move the reader. The change is
   * journalled in sequence with the actions, so replay applies it at the same point.
   */
  replaceContext(next: ReadingContext, reason: string): void {
    if (next.doc.revisionHash !== this.context.doc.revisionHash) throw new Error("replaceContext: different document revision");
    if (!next.modes[this.current.activeConfiguration]) throw new Error(`replaceContext: active configuration "${this.current.activeConfiguration}" missing`);
    const layers: Record<string, string | null> = {};
    for (const k of new Set([...Object.keys(this.context.layers), ...Object.keys(next.layers)])) {
      const a = this.context.layers[k]?.spansHash ?? null;
      const b = next.layers[k]?.spansHash ?? null;
      if (a !== b) layers[k] = b;
    }
    this.context = next;
    const change: ContextEntry = { kind: "context", seq: this.journal.entries.length, t: this.now(), reason, layers, configurations: configurationHashes(next.modes), after: digest(this.current) };
    this.journal.entries.push(change);
    this.emit({ kind: "context", change });
  }

  dispatch(action: Action, source: JournalSource = { kind: "direct" }): Outcome {
    const before = this.current;
    const { state, outcome, resolution } = reduce(this.ctx, this.registry, before, action);
    this.current = state;
    const entry: ActionEntry = {
      kind: "action",
      seq: this.journal.entries.length,
      t: this.now(),
      source: clone(source),
      action: clone(action),
      ...(resolution ? { resolution: clone(resolution) } : {}),
      outcome,
      after: digest(state),
    };
    this.journal.entries.push(entry);
    this.emit({ kind: "action", entry });
    return outcome;
  }

  /**
   * Map a trigger through the active configuration's bindings that apply in the current playback state
   * (ADR-012). Unbound triggers do nothing.
   */
  input(trigger: string, source?: JournalSource): Outcome | null {
    const mode = this.ctx.modes[this.current.activeConfiguration];
    const status = this.current.playbackStatus;
    const binding = mode && Object.values(mode.bindings).find((b) => b.trigger === trigger && appliesIn(b, status));
    if (!binding) return null;
    return this.dispatch(binding.payload ? { type: binding.action, payload: binding.payload } : { type: binding.action }, source ?? { kind: "input", trigger });
  }
}

export interface Divergence {
  seq: number;
  /** "state": a different outcome or resulting state; "resolution": a stored-layer step re-derived differently. */
  reason: "state" | "resolution";
  expected: StateDigest;
  got: StateDigest;
  expectedStatus: string;
  gotStatus: string;
}

export interface ReplayResult {
  state: ReadingState;
  /** Entries whose replayed outcome, resulting state or step resolution differ from the journal. */
  divergences: Divergence[];
  /**
   * Internal-consistency problems that are not about one entry's outcome: sequence, time order, count,
   * final state, configuration history. Empty together with `divergences` means a consistent, faithful replay.
   */
  problems: string[];
}

export interface ReplayOptions {
  registry?: ActionRegistry;
  /**
   * Effective hash → mode configuration, from the manifest (every configuration used). When given, replay
   * starts from the journal's initial configurations and applies each context entry's configurations, so
   * every step is replayed under the configuration in force at the time (M5-5). A hash that is missing
   * is a problem. When omitted, the given context's modes are used throughout and history is not checked.
   */
  configurations?: Record<string, ModeConfig>;
  /** What the manifest recorded: the number of entries and the final state. */
  expect?: { entries: number; finalDigest: StateDigest };
  /** The session the journal must belong to. */
  sessionId?: string;
}

const layerHashes = (ctx: ReadingContext): Record<string, string | null> =>
  Object.fromEntries(Object.entries(ctx.layers).map(([k, l]) => [k, l?.spansHash ?? null]));

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function modesFor(hashes: Record<string, string | null>, byHash: Record<string, ModeConfig>, where: string, problems: string[]): Record<string, ModeConfig> {
  const out: Record<string, ModeConfig> = {};
  for (const [id, h] of Object.entries(hashes)) {
    const m = h ? byHash[h] : undefined;
    if (!m) {
      problems.push(`${where}: configuration "${id}" (${h ?? "no hash"}) is not among the recorded configurations`);
      continue;
    }
    out[id] = { ...m, id };
  }
  return out;
}

/**
 * Deterministic replay (A14) with internal-consistency checks. The context needs the document revision,
 * the stored (non-computed) layers and the configurations from the session manifest. Steps over a computed
 * layer (pages) use their recorded resolution, so the page map is not needed; steps over stored layers are
 * re-derived and their resolution compared with the record (M5-2).
 */
export function replayJournal(journal: Journal, ctx: ReadingContext, opts: ReplayOptions = {}): ReplayResult {
  const registry = opts.registry ?? new ActionRegistry();
  const problems: string[] = [];
  const divergences: Divergence[] = [];
  if (journal.schema !== "action-journal/3") problems.push(`unsupported journal schema "${String(journal.schema)}"`);
  if (opts.sessionId !== undefined && journal.sessionId !== opts.sessionId) problems.push(`journal belongs to session "${journal.sessionId}", expected "${opts.sessionId}"`);
  let context = ctx;
  if (opts.configurations) context = { ...ctx, modes: modesFor(journal.initialConfigurations ?? {}, opts.configurations, "initial", problems) };
  let state = clone(journal.initialState);
  let lastT = -Infinity;
  // The layers the live session had, entry by entry: a recorded computed-layer step is trusted only over a
  // layer that was really in force then (review F1).
  if (!journal.initialLayers) problems.push("journal has no layer history (initialLayers)");
  const inForce: Record<string, string | null> = { ...(journal.initialLayers ?? {}) };
  journal.entries.forEach((e, i) => {
    if (e.seq !== i) problems.push(`entry ${i}: seq ${e.seq} out of order (entries missing, duplicated or reordered)`);
    if (!(typeof e.t === "number" && e.t >= lastT)) problems.push(`entry ${i}: time ${e.t} goes backwards (previous ${lastT})`);
    lastT = typeof e.t === "number" ? Math.max(lastT, e.t) : lastT;
    if (e.kind === "context") {
      Object.assign(inForce, e.layers ?? {});
      if (opts.configurations) context = { ...context, modes: modesFor(e.configurations, opts.configurations, `entry ${i}`, problems) };
      if (!context.modes[state.activeConfiguration]) problems.push(`entry ${i}: active configuration "${state.activeConfiguration}" missing after the context change`);
      const got = digest(state);
      if (!same(got, e.after)) divergences.push({ seq: e.seq, reason: "state", expected: e.after, got, expectedStatus: "context", gotStatus: "context" });
      return;
    }
    if (e.kind !== "action") {
      problems.push(`entry ${i}: unknown entry kind "${String((e as { kind?: unknown }).kind)}"`);
      return;
    }
    let forced = e.resolution?.origin === "computed" ? e.resolution : undefined;
    if (forced) {
      // A recorded destination is trusted only for the layer the request actually stepped over, and only if
      // that layer is layout-dependent: labelling a stored-layer step "computed" must not smuggle a jump in.
      const requested = (e.action.payload?.granularity as string | undefined) ?? context.modes[state.activeConfiguration]?.navigation.step;
      const known = context.layers[forced.layer];
      if (forced.layer !== requested || (known && known.origin !== "computed")) {
        problems.push(`entry ${i}: recorded resolution over "${forced.layer}" is not a computed-layer step of this request`);
        forced = undefined;
      } else if (!inForce[forced.layer]) {
        problems.push(`entry ${i}: recorded resolution over "${forced.layer}", a layer the session did not have at that point`);
        forced = undefined;
      }
    }
    // A timed advance must end the unit that was in focus, with the duration the configuration then in force
    // gives it: the recorded speed condition cannot be changed without the journal disagreeing (review F2).
    if (e.source?.kind === "timeline") {
      const src = e.source;
      const timing = context.modes[state.activeConfiguration]?.timing;
      const focus = deriveFocus(context, state)?.span ?? null;
      if (!focus || focus.start !== src.unit.start || focus.end !== src.unit.end) problems.push(`entry ${i}: timed advance of a unit that was not in focus`);
      if (timing?.policy !== "timing.wpm") problems.push(`entry ${i}: timed advance under a configuration without a timing policy`);
      else {
        const expected = unitDurationMs(context, src.unit, timing.params as unknown as WpmParams);
        if (Math.abs(expected - src.durationMs) > 1e-6) problems.push(`entry ${i}: unit duration ${src.durationMs} ms does not match the configuration in force (${expected} ms)`);
      }
    }
    // An input must have meant this action: the trigger is bound to it in the configuration and playback state
    // then in force (ADR-012: under "when", one trigger sends different actions in different states).
    if (e.source?.kind === "input") {
      const trigger = e.source.trigger;
      const b = Object.values(context.modes[state.activeConfiguration]?.bindings ?? {}).find((x) => x.trigger === trigger && appliesIn(x, state.playbackStatus));
      if (!b || b.action !== e.action.type || !same(b.payload ?? null, e.action.payload ?? null)) {
        problems.push(`entry ${i}: input "${trigger}" is not bound to ${e.action.type} in configuration "${state.activeConfiguration}" while ${state.playbackStatus}`);
      }
    }
    const r = reduce(context, registry, state, e.action, forced);
    state = r.state;
    const got = digest(state);
    if (r.outcome.status !== e.outcome.status || !same(got, e.after)) {
      divergences.push({ seq: e.seq, reason: "state", expected: e.after, got, expectedStatus: e.outcome.status, gotStatus: r.outcome.status });
    } else if (!forced && !same(r.resolution ?? null, e.resolution ?? null)) {
      divergences.push({ seq: e.seq, reason: "resolution", expected: e.after, got, expectedStatus: e.outcome.status, gotStatus: r.outcome.status });
    }
  });
  if (opts.expect) {
    if (journal.entries.length !== opts.expect.entries) problems.push(`journal has ${journal.entries.length} entries, the manifest recorded ${opts.expect.entries} (truncated or extended)`);
    if (!same(digest(state), opts.expect.finalDigest)) problems.push("the replayed final state differs from the final state the manifest recorded");
  }
  return { state, divergences, problems };
}
