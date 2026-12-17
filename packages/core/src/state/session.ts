/**
 * Interaction layer (ADR-005): Trigger → Binding → Action → reducer.
 * Plus mode validation (A8, A9), the action journal and its replay (ADR-010, A14).
 *
 * Journal v4 (R3.2b; r3-spec 06 §3, O21 A3): a semantics header, then one ordered sequence of action, context and
 * `execution` entries. Action entries keep the action exactly as requested and record its step resolution separately.
 * Timeline actions are `nav.next {plan, execution}` and carry the whole advancement plan, its execution generation and
 * the acknowledgement that started its dwell. `execution` entries are written by the session, never by the reducer:
 * inhibition transitions (with their source) and cancelled executions. Every entry carries a digest of the reading state.
 *
 * Replay is dispatched by schema: `action-journal/3` goes to the frozen v3 closure; `action-journal/4` is replayed here
 * with the current semantics. Replay checks deterministic reproduction and internal consistency (sequence, time order,
 * counts, final state, configuration history, plans, generations, dwell and inhibition transitions). It does not
 * establish authenticity, and it claims nothing about a scheduler phase the journal does not record.
 */
import { indexOf } from "../content/canonicalize.js";
import { canonicalJson } from "../hash.js";
import { type AdvancementPlan, completedFraction, continuedStart, planAdvance, type PlanFacts, planKey, PLAN_SCHEMA, rateOnlyChange, TIMING_POLICY } from "../timing/plan.js";
import { PLAN_SCHEMA_V2, planAdvanceV2 } from "../semantics/plan2.js";
import { replayJournalV3 } from "../semantics/v3/index.js";
import { ActionRegistry } from "./actions.js";
import { validateV3Envelope } from "./envelope-v3.js";
import { availability, bindingApplies, lostReason, playbackWhen } from "./playback.js";
import { reduce, REDUCER_VERSION, type StepResolution } from "./reducer.js";
import { type Action, type Binding, type Inhibition, inhibitionKey, type MeasuredExtents, type ModeConfig, type Outcome, type PlaybackStatus, type ReadingContext, type ReadingState, statesOverlap } from "./types.js";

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
  // …and a mode whose automatic progression is enabled must be pausable.
  if (mode.progression?.automatic === "enabled" && !actions.includes("playback.pause")) errors.push(`${mode.id}: automatic progression has no binding to playback.pause`);
  return errors;
}

/**
 * What the journal records about each execution. /2 (O28 §3–§5): a cancellation carries the same evidence as an advance
 * (plan, scheduling, acknowledgement, start, dwell) and the transition time the scheduler decided with. Journals without
 * this header field were written by the pre-checkpoint R3.2b engine (implicitly /1) and are refused, not reinterpreted.
 */
export const EXECUTION_EVIDENCE = "execution-evidence/2";

/** The semantics a v4 journal is written under (06 §3). */
export const JOURNAL_SEMANTICS = { reducer: REDUCER_VERSION, timing: [TIMING_POLICY], plan: PLAN_SCHEMA, composition: "v0alpha2", execution: EXECUTION_EVIDENCE } as const;

/**
 * The v4 semantics that can be replayed, by plan version (O29 §2, ADR-010): this engine's, and R3.2b's through a small
 * adapter. Any other header is refused, not reinterpreted: such a journal needs the checkpoint that wrote it.
 */
const V4_PLANS: Readonly<Record<string, typeof planAdvance>> = { [PLAN_SCHEMA]: planAdvance, [PLAN_SCHEMA_V2]: planAdvanceV2 };
const v4Plan = (semantics: unknown): string | null =>
  Object.keys(V4_PLANS).find((plan) => canonicalJson(semantics ?? null) === canonicalJson({ ...JOURNAL_SEMANTICS, plan })) ?? null;
export type JournalSemantics = { reducer: string; timing: string[]; plan: string; composition: string; execution: string };

/** Where an action came from. Timeline actions carry the plan and the execution that produced them. */
export type JournalSource =
  | { kind: "input"; trigger: string }
  | { kind: "direct" }
  | TimelineSource
  | { kind: "system"; reason: string };

/**
 * Evidence of one scheduled execution, recorded whether it fired or was cancelled (O21 A3, O28 §4). `startedAt` is when
 * the dwell started: the acknowledgement time under presentation scheduling, the scheduling time under clock scheduling,
 * moved back on a rate change that kept the elapsed fraction (`continuedFrom`); null when it never started.
 */
export interface ExecutionEvidence {
  plan: AdvancementPlan;
  planKey: string;
  executionGeneration: number;
  /** The acknowledged presentation generation, or null (clock scheduling without an acknowledgement). */
  presentationGeneration: number | null;
  acknowledgedAt: number | null;
  scheduledAt: number;
  startedAt: number | null;
  dwellMs: number;
  /**
   * A rate change replaced an earlier execution of the same presentation and interval and kept its completed fraction.
   * The fraction is a claim: replay recomputes it from the earlier execution's own start, dwell and cancellation time.
   */
  continuedFrom?: { executionGeneration: number; fraction: number };
}

/** The source of a timeline advance: its execution fired, so its dwell started and elapsed (`t − startedAt ≥ dwellMs`). */
export interface TimelineSource extends ExecutionEvidence {
  kind: "timeline";
  startedAt: number;
}

/** The whole reading state, reduced to what replay must reproduce (M5-3: nothing is left out). */
export interface StateDigest {
  progress: number;
  explicitFocus: [number, number] | null;
  selection: [number, number] | null;
  /** Innermost last: kind, target range and the position inside it. */
  excursions: Array<{ kind: string; target: [number, number]; at: number }>;
  intent: ReadingState["intent"];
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

/** Written by the session, never by the reducer: never changes reading state (06 §3, r4). */
export type ExecutionEntry =
  | {
    kind: "execution"; seq: number; t: number; op: "inhibit" | "release"; inhibition: Inhibition; reason: string;
    /** The sheet or element (with the surface identity when known), "document" or "lifecycle" (r22). */
    sourceIdentity: Record<string, unknown>;
    after: StateDigest;
  }
  | CancelEntry;

/** A scheduled execution ended without firing. `t` is the scheduler's transition time, shared with any replacement's `scheduledAt`. */
export interface CancelEntry extends ExecutionEvidence {
  kind: "execution"; seq: number; t: number; op: "cancel"; reason: string;
  after: StateDigest;
}

export type JournalEntry = ActionEntry | ContextEntry | ExecutionEntry;

export interface Journal {
  schema: "action-journal/4";
  semantics: JournalSemantics;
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
  intent: s.intent,
  configuration: s.activeConfiguration,
});

/** The action entries of a journal, in order (context and execution entries left out). */
export const actionEntries = (j: Journal): ActionEntry[] => j.entries.filter((e): e is ActionEntry => e.kind === "action");

export const configurationHashes = (modes: Record<string, ModeConfig>): Record<string, string | null> =>
  Object.fromEntries(Object.entries(modes).map(([id, m]) => [id, m.effectiveHash ?? null]));

export type SessionEvent = { kind: "action"; entry: ActionEntry } | { kind: "context"; change: ContextEntry } | { kind: "execution"; entry: ExecutionEntry };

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
  /** Active inhibitions, keyed by kind and source (02 §3). The session's environment, not reading state. */
  private readonly active = new Map<string, Inhibition>();
  private queue: SessionEvent[] = [];
  private emitting = false;

  constructor(ctx: ReadingContext, initial: ReadingState, readonly registry: ActionRegistry = new ActionRegistry(), opts: SessionOptions = {}) {
    if (initial.schema !== "reading-state/2") throw new Error(`ReadingSession: unsupported state schema "${String((initial as { schema?: unknown }).schema)}"`);
    this.context = ctx;
    // No unintended autoplay (02 §4): a session never starts playing, whatever state it is given.
    this.current = initial.intent === "idle" ? initial : { ...initial, intent: "idle" };
    this.now = opts.now ?? (() => (typeof performance !== "undefined" ? performance.now() : 0));
    this.journal = {
      schema: "action-journal/4", semantics: clone(JOURNAL_SEMANTICS) as unknown as JournalSemantics, sessionId: opts.sessionId ?? "session",
      initialState: clone(this.current), initialConfigurations: configurationHashes(ctx.modes), initialLayers: layerHashes(ctx), entries: [],
    };
  }

  get ctx(): ReadingContext {
    return this.context;
  }

  get state(): ReadingState {
    return this.current;
  }

  /** The active inhibitions, in the order they began. */
  get inhibitions(): Inhibition[] {
    return [...this.active.values()].map((i) => ({ ...i }));
  }

  /** The derived interaction state (02 §6) that binding `when` predicates use. */
  get playback(): PlaybackStatus {
    return playbackWhen(this.context, this.current);
  }

  /** The context entries, in order (configuration history and page-map changes). */
  get contextChanges(): ContextEntry[] {
    return this.journal.entries.filter((e): e is ContextEntry => e.kind === "context");
  }

  /**
   * Observe actions, context changes and execution entries. Returns an unsubscribe function. A listener that changes the
   * session while an event is being delivered should make one change, not a pair that cancels out (pause then resume,
   * inhibit then release): the scheduler would then see nothing to supersede, and replay refuses the journal.
   */
  subscribe(fn: (e: SessionEvent) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  /** Events are delivered in journal order, even when a listener causes a new entry while one is being delivered. */
  private emit(e: SessionEvent): void {
    this.queue.push(e);
    if (this.emitting) return;
    this.emitting = true;
    try {
      while (this.queue.length) {
        const next = this.queue.shift()!;
        for (const l of [...this.listeners]) l(next);
      }
    } finally {
      this.emitting = false;
    }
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
    this.enforceAvailability();
  }

  /**
   * The renderer measured what its regions show at the current position (R3.3). Not journalled by itself: a plan records
   * the covered run it relied on, and replay recomputes the plan from that record. Announces nothing, so it must be set
   * before the scheduler hears of the change that moved the text.
   */
  setExtents(extents: MeasuredExtents | null): void {
    const { extents: _old, ...rest } = this.context;
    this.context = extents ? { ...rest, extents } : rest;
  }

  dispatch(action: Action, source: JournalSource = { kind: "direct" }): Outcome {
    const before = this.current;
    const { state, outcome, resolution } = reduce(this.ctx, this.registry, before, action, { inhibitions: [...this.active.values()] });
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
    this.enforceAvailability();
    return outcome;
  }

  /**
   * Map a trigger through the active configuration's bindings that apply in the current derived state (ADR-012,
   * r3-spec 02 §6). Unbound triggers do nothing.
   */
  /** The binding this trigger performs now (active configuration, playback state), if any. */
  binding(trigger: string): Binding | null {
    const mode = this.ctx.modes[this.current.activeConfiguration];
    const status = this.playback;
    return (mode && Object.values(mode.bindings).find((b) => b.trigger === trigger && bindingApplies(b, status))) ?? null;
  }

  input(trigger: string, source?: JournalSource): Outcome | null {
    const binding = this.binding(trigger);
    if (!binding) return null;
    return this.dispatch(binding.payload ? { type: binding.action, payload: binding.payload } : { type: binding.action }, source ?? { kind: "input", trigger });
  }

  /**
   * A condition began (02 §3): journalled as an `execution` entry with its source. Intent is never changed here; where
   * 02 §4 also clears intent (hidden, freeze) the caller dispatches that separate system pause. A repeated report of an
   * active inhibition changes nothing. Returns whether a transition was recorded.
   */
  inhibit(inhibition: Inhibition, reason: string, sourceIdentity: Record<string, unknown> = {}): boolean {
    const key = inhibitionKey(inhibition);
    if (this.active.has(key)) return false;
    this.active.set(key, { kind: inhibition.kind, source: inhibition.source });
    this.execution({ op: "inhibit", inhibition: { kind: inhibition.kind, source: inhibition.source }, reason, sourceIdentity: clone(sourceIdentity) });
    return true;
  }

  /** The condition with this kind *and* source ended. Releasing one never releases another (O20 §5). */
  release(inhibition: Inhibition, reason: string, sourceIdentity: Record<string, unknown> = {}): boolean {
    const key = inhibitionKey(inhibition);
    if (!this.active.has(key)) return false;
    this.active.delete(key);
    this.execution({ op: "release", inhibition: { kind: inhibition.kind, source: inhibition.source }, reason, sourceIdentity: clone(sourceIdentity) });
    return true;
  }

  /**
   * The document became hidden or visible (02 §4, r5). Hiding while playing journals a system pause (`document-hidden`)
   * beside the `hidden` inhibition; becoming visible releases the inhibition only, and never resumes.
   */
  setHidden(hidden: boolean): void {
    const i: Inhibition = { kind: "hidden", source: "document" };
    if (hidden) {
      if (this.current.intent === "playing") this.dispatch({ type: "playback.pause" }, { kind: "system", reason: "document-hidden" });
      this.inhibit(i, "document hidden", { source: "document" });
    } else this.release(i, "document visible", { source: "document" });
  }

  /** Freeze or pagehide, and resume (02 §4, r6): like hiding, with the reason `suspended` and the `frozen` inhibition. */
  setFrozen(frozen: boolean, source: "lifecycle" | "pagehide" = "lifecycle"): void {
    const i: Inhibition = { kind: "frozen", source };
    if (frozen) {
      if (this.current.intent === "playing") this.dispatch({ type: "playback.pause" }, { kind: "system", reason: "suspended" });
      this.inhibit(i, "page suspended", { source });
    } else this.release(i, "page resumed", { source });
  }

  /**
   * Something covers the reading area (`source`: the sheet or element id), or stops covering it (02 §3, r1, r4). Intent
   * is untouched: Play under it records intent and waits; closing the sheet releases only its own inhibition.
   */
  setObstructed(source: string, obstructed: boolean, sourceIdentity: Record<string, unknown> = {}): void {
    const i: Inhibition = { kind: "obstructed", source };
    if (obstructed) this.inhibit(i, "covered by the interface", { element: source, ...sourceIdentity });
    else this.release(i, "no longer covered", { element: source, ...sourceIdentity });
  }

  /**
   * Journal that a scheduled execution ended without firing (A3: cancellation and supersession evidence). `at` is the
   * scheduler's transition time: a second reading of a real clock here would differ from the one it decided with (O28 §3).
   */
  recordCancel(evidence: ExecutionEvidence, reason: string, at: number): void {
    this.execution({ t: at, op: "cancel", reason, ...clone(evidence) });
  }

  private execution(e: Record<string, unknown>): void {
    const entry = { kind: "execution", seq: this.journal.entries.length, t: this.now(), ...e, after: digest(this.current) } as ExecutionEntry;
    this.journal.entries.push(entry);
    this.emit({ kind: "execution", entry });
  }

  /**
   * General rule (02 §4): whenever automatic progression is no longer available while intent is playing, a system pause
   * with the reason is journalled. Restoring availability later never resumes.
   */
  private enforceAvailability(): void {
    if (this.current.intent !== "playing") return;
    const av = availability(this.context, this.current);
    if (!av.available) this.dispatch({ type: "playback.pause" }, { kind: "system", reason: lostReason(av.code) });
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
  /** The replayed state; for a refused journal (`refused`), its initial state when usable, else null. */
  state: ReadingState | null;
  /** True when the journal was not replayed at all (unknown or missing schema, malformed journal). */
  refused?: boolean;
  /** Entries whose replayed outcome, resulting state or step resolution differ from the journal. */
  divergences: Divergence[];
  /**
   * Internal-consistency problems that are not about one entry's outcome: sequence, time order, count,
   * final state, configuration history, plans, generations, dwell, inhibitions. Empty together with `divergences`
   * means a consistent, faithful replay.
   */
  problems: string[];
  /** Which semantics replayed it. */
  semantics?: "v3" | "v4";
  /** For v4: the plan version the journal was written with, and its plans were recomputed in. */
  plan?: string;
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
  /** What the manifest recorded: the number of entries and the final state (v3 or v4 digest shape). */
  expect?: { entries: number; finalDigest: unknown };
  /** The session the journal must belong to. */
  sessionId?: string;
}

const layerHashes = (ctx: ReadingContext): Record<string, string | null> =>
  Object.fromEntries(Object.entries(ctx.layers).map(([k, l]) => [k, l?.spansHash ?? null]));

/**
 * Replay dispatched by journal schema (r3-spec 06 §1A/§3). `action-journal/3` is replayed by the frozen v3 semantics
 * closure, after its envelope is validated (O27 §6); `action-journal/4` by the current semantics. A journal whose
 * schema is missing or unknown, or whose v4 semantics header names other versions, is refused, not reinterpreted.
 */
export function replayJournal(journal: unknown, ctx: ReadingContext, opts: ReplayOptions = {}): ReplayResult {
  // Anything handed in from an import is untrusted: a refusal must not depend on the rest of the journal being well formed.
  const schema: unknown = journal !== null && typeof journal === "object" ? (journal as { schema?: unknown }).schema : undefined;
  if (schema === "action-journal/3") {
    // O27 §6: a recognised but malformed envelope is refused before it reaches the frozen closure (shape only; the
    // interpretation of a well-formed v3 journal is unchanged).
    const malformed = validateV3Envelope(journal);
    if (malformed.length) return refuse(journal, `malformed action-journal/3 envelope: ${malformed.slice(0, 5).join("; ")}${malformed.length > 5 ? `; and ${malformed.length - 5} more` : ""}`);
    // v3 history is interpreted with the frozen v3 action registry, never a live one (`opts.registry` is not forwarded).
    const { registry: _live, ...v3opts } = opts;
    return { ...(replayJournalV3(journal as never, ctx as never, v3opts as never) as unknown as ReplayResult), semantics: "v3" };
  }
  if (schema === "action-journal/4") {
    const malformed = validateV4Envelope(journal);
    if (malformed.length) return refuse(journal, `malformed action-journal/4 envelope: ${malformed.slice(0, 5).join("; ")}${malformed.length > 5 ? `; and ${malformed.length - 5} more` : ""}`);
    try {
      return { ...replayV4(journal as Journal, ctx, opts), semantics: "v4", plan: (journal as Journal).semantics.plan };
    } catch (err) {
      // Backstop (P2-4): imported content is untrusted, so a shape the envelope check did not anticipate is refused,
      // never thrown. The envelope check stays the primary guard; reaching this is itself reported.
      return refuse(journal, `action-journal/4 could not be replayed (${err instanceof Error ? err.message.slice(0, 160) : "error"}): refused`);
    }
  }
  return refuse(journal, `unsupported journal schema "${describeSchema(schema)}": refused, no semantics version is known for it`);
}

/**
 * The result for a journal that is not replayed (R3.1b, O23 §3C): never an exception, whatever the journal holds.
 * `state` is a copy of the journal's initial state when it has a usable one, else null; nothing was replayed.
 */
function refuse(journal: unknown, problem: string): ReplayResult {
  let state: ReadingState | null = null;
  try {
    const initial = journal !== null && typeof journal === "object" ? (journal as { initialState?: unknown }).initialState : undefined;
    if (initial !== null && typeof initial === "object") state = clone(initial) as ReadingState;
  } catch {
    state = null; // not cloneable (a function, a getter that throws): reported as having no usable initial state
  }
  return { state, refused: true, divergences: [], problems: [problem, ...(state ? [] : ["the journal has no usable initial state"])] };
}

function describeSchema(schema: unknown): string {
  try {
    return typeof schema === "string" ? schema.slice(0, 80) : String(schema);
  } catch {
    return typeof schema;
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

const isGeneration = (v: unknown): v is number => isNum(v) && Number.isInteger(v) && v >= 1;

/** Shape problems of one execution's evidence. Every field is required: an omitted one is never read as "none" (O28 §5). */
function evidenceProblems(x: Record<string, unknown>, w: string, fired: boolean, plan: string | null): string[] {
  const out: string[] = [];
  if (typeof x.planKey !== "string") out.push(`${w}.planKey: not a string`);
  if (!isGeneration(x.executionGeneration)) out.push(`${w}.executionGeneration: not a positive integer`);
  if (x.presentationGeneration !== null && !isGeneration(x.presentationGeneration)) out.push(`${w}.presentationGeneration: not a positive integer or null`);
  if (x.acknowledgedAt !== null && !isNum(x.acknowledgedAt)) out.push(`${w}.acknowledgedAt: not a number or null`);
  for (const k of ["scheduledAt", "dwellMs"] as const) if (!isNum(x[k])) out.push(`${w}.${k}: not a number`);
  if (!isNum(x.startedAt) && (fired || x.startedAt !== null)) out.push(`${w}.startedAt: not a number${fired ? "" : " or null"}`);
  const cf = x.continuedFrom;
  if (cf !== undefined && !(isObj(cf) && isGeneration(cf.executionGeneration) && isNum(cf.fraction))) out.push(`${w}.continuedFrom: not an execution and fraction`);
  if (!isObj(x.plan)) return [...out, `${w}.plan: not a plan`];
  const { facts, interval, scheduling } = x.plan;
  if (!isObj(facts)) out.push(`${w}.plan.facts: not an object`);
  else if (facts.pages !== null && !(Array.isArray(facts.pages) && facts.pages.every((p) => Array.isArray(p) && p.length === 2 && isNum(p[0]) && isNum(p[1])))) out.push(`${w}.plan.facts.pages: not a list of numeric pairs or null`);
  if (isObj(facts) && plan === PLAN_SCHEMA_V2) {
    for (const k of ["pageLayer", "visible"]) if (k in facts) out.push(`${w}.plan.facts.${k}: ${PLAN_SCHEMA_V2} has no such fact`);
  } else if (isObj(facts)) {
    if (facts.pageLayer !== null && typeof facts.pageLayer !== "string") out.push(`${w}.plan.facts.pageLayer: not a layer identity or null`);
    if (facts.visible !== null && !(Array.isArray(facts.visible) && facts.visible.length === 2 && facts.visible.every(isNum))) out.push(`${w}.plan.facts.visible: not a numeric pair or null`);
  }
  if (!Array.isArray(interval) || interval.length !== 2 || !interval.every(isNum)) out.push(`${w}.plan.interval: not a numeric pair`);
  if (scheduling !== "presentation" && scheduling !== "clock") out.push(`${w}.plan.scheduling: not a scheduling policy`);
  return out;
}

/** Shape problems of a v4 journal (never throws). Semantics other than this engine's are refused, not reinterpreted. */
export function validateV4Envelope(journal: unknown): string[] {
  const out: string[] = [];
  try {
    if (!isObj(journal)) return ["journal is not an object"];
    const plan = v4Plan(journal.semantics);
    if (!plan) out.push(`semantics ${canonicalJson(journal.semantics ?? null).slice(0, 160)} are not ${canonicalJson(JOURNAL_SEMANTICS)} (or the same with ${PLAN_SCHEMA_V2}): no other v4 semantics are known`);
    if (typeof journal.sessionId !== "string") out.push("sessionId: not a string");
    const s = journal.initialState;
    if (!isObj(s) || s.schema !== "reading-state/2" || !isObj(s.progress) || !isNum((s.progress as { start?: unknown }).start) || (s.intent !== "idle" && s.intent !== "playing") || typeof s.activeConfiguration !== "string" || !Array.isArray(s.excursions) || !s.excursions.every(isObj)) out.push("initialState: not a reading-state/2");
    else if (s.intent !== "idle") out.push("initialState: a session never starts playing");
    for (const k of ["initialConfigurations", "initialLayers"] as const) if (!isObj(journal[k])) out.push(`${k}: not an object`);
    if (!Array.isArray(journal.entries)) return [...out, "entries: not a list"];
    journal.entries.forEach((e, i) => {
      const w = `entries[${i}]`;
      if (!isObj(e)) return void out.push(`${w}: not an object`);
      if (!isNum(e.seq) || !isNum(e.t)) out.push(`${w}: seq and t must be numbers`);
      if (!isObj(e.after) || !isNum(e.after.progress)) out.push(`${w}.after: not a state digest`);
      if (e.kind === "action") {
        if (!isObj(e.action) || typeof e.action.type !== "string") out.push(`${w}.action: not an action`);
        else if (e.action.payload !== undefined && !isObj(e.action.payload)) out.push(`${w}.action.payload: not an object`);
        if (!isObj(e.outcome) || typeof e.outcome.status !== "string") out.push(`${w}.outcome: not an outcome`);
        const src = e.source;
        if (!isObj(src) || typeof src.kind !== "string") out.push(`${w}.source: not a source`);
        else if (src.kind === "timeline") out.push(...evidenceProblems(src, `${w}.source`, true, plan));
        else if (src.kind === "input" && typeof src.trigger !== "string") out.push(`${w}.source.trigger: not a string`);
        if (e.resolution !== undefined && e.resolution !== null && !isObj(e.resolution)) out.push(`${w}.resolution: not an object`);
      } else if (e.kind === "context") {
        if (!isObj(e.layers) || !isObj(e.configurations)) out.push(`${w}: context entry without layers and configurations`);
      } else if (e.kind === "execution") {
        if (e.op === "inhibit" || e.op === "release") {
          if (!isObj(e.inhibition) || typeof e.inhibition.kind !== "string" || typeof e.inhibition.source !== "string") out.push(`${w}.inhibition: not an inhibition`);
        } else if (e.op === "cancel") {
          if (typeof e.reason !== "string") out.push(`${w}.reason: not a string`);
          out.push(...evidenceProblems(e, w, false, plan));
        } else out.push(`${w}.op: unknown execution operation`);
      } else out.push(`${w}.kind: unknown entry kind`);
    });
  } catch {
    out.push("journal could not be inspected (an accessor threw)");
  }
  return out;
}

const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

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

/** v4 replay (06 §3, O21 A3). Steps over stored layers are re-derived; plans are recomputed from the recorded facts. */
function replayV4(journal: Journal, ctx: ReadingContext, opts: ReplayOptions): ReplayResult {
  const registry = opts.registry ?? new ActionRegistry();
  const planner = V4_PLANS[journal.semantics.plan]!; // the envelope check admits no other
  const problems: string[] = [];
  const divergences: Divergence[] = [];
  if (opts.sessionId !== undefined && journal.sessionId !== opts.sessionId) problems.push(`journal belongs to session "${journal.sessionId}", expected "${opts.sessionId}"`);
  let context = ctx;
  if (opts.configurations) context = { ...ctx, modes: modesFor(journal.initialConfigurations ?? {}, opts.configurations, "initial", problems) };
  let state = clone(journal.initialState);
  let lastT = -Infinity;
  const inForce: Record<string, string | null> = { ...(journal.initialLayers ?? {}) };
  const active = new Map<string, Inhibition>();
  const generations = new Set<number>();
  let lastGeneration = 0;
  let lastPresentation = 0; // one acknowledgement starts one execution, except where a rate change carries it over
  /** The entry before which no pending plan can have been scheduled: the last change of place, intent, configuration or inhibitions. */
  let planSince = -Infinity;
  let lastEnd = -Infinity; // executions never overlap
  let previous: CancelEntry | null = null; // the last ended execution, when it was cancelled: only it can be continued
  /**
   * Contexts in force since reading state last changed, each with when its configuration of the active mode took effect:
   * a plan was made under one of them, and cannot have been scheduled before it (O28 review 1).
   */
  let contexts: Array<{ context: ReadingContext; hash: string | null; since: number }> = [];
  const enterContext = (configurations: Record<string, string | null>, t: number) => {
    const hash = configurations[state.activeConfiguration] ?? null;
    const last = contexts.at(-1);
    contexts.push({ context, hash, since: last && last.hash === hash ? last.since : t });
  };
  let inForceConfigurations = journal.initialConfigurations ?? {};
  enterContext(inForceConfigurations, -Infinity);

  /** What is checked of every execution, fired or cancelled, from its own evidence and the one before it (O28 §3–§5). */
  const checkExecution = (x: ExecutionEvidence, end: number, i: number) => {
    const bad = (m: string) => problems.push(`entry ${i}: ${m}`);
    const g = x.executionGeneration;
    if (generations.has(g)) bad(`execution generation ${g} used twice`);
    else if (g <= lastGeneration) bad(`execution generation ${g} is not after ${lastGeneration}`);
    generations.add(g);
    lastGeneration = Math.max(lastGeneration, g);
    if (planKey(x.plan) !== x.planKey) bad("the recorded plan does not have the recorded key");
    if (x.dwellMs !== x.plan.dwellMs) bad(`dwell ${x.dwellMs} ms is not the plan's ${String(x.plan.dwellMs)} ms`);

    const { scheduledAt, acknowledgedAt: ackAt, presentationGeneration: pg, startedAt } = x;
    if ((ackAt === null) !== (pg === null)) bad("an acknowledgement needs both its presentation generation and its time");
    if (scheduledAt > end) bad("scheduled after it ended");
    if (scheduledAt < lastEnd) bad("scheduled before the previous execution ended");
    if (ackAt !== null && ackAt > end) bad("acknowledged after it ended");
    if (startedAt !== null && startedAt > end) bad("its dwell started after it ended");
    const byPresentation = x.plan.scheduling === "presentation";
    if (byPresentation && startedAt !== null && ackAt === null) bad("presentation-driven advance without an acknowledgement");

    const cf = x.continuedFrom;
    let carried = false;
    if (cf) {
      // A continuation is a claim about the execution before it, checked against that execution's own evidence.
      const p = previous;
      if (!p || p.executionGeneration !== cf.executionGeneration || p.reason !== "superseded-rate-change" || p.startedAt === null) bad(`continues execution ${cf.executionGeneration}, which was not a started execution just cancelled for a rate change`);
      else {
        if (p.t !== scheduledAt) bad("the continued execution was not superseded at this one's scheduling time");
        if (!rateOnlyChange(p.plan, x.plan)) bad("the continued execution differs in more than its rate");
        const fraction = completedFraction(p.startedAt, p.dwellMs, p.t);
        if (cf.fraction !== fraction) bad(`claims a completed fraction of ${cf.fraction}, but the continued execution had completed ${fraction}`);
        carried = p.acknowledgedAt !== null;
        if (carried && (pg !== p.presentationGeneration || ackAt !== p.acknowledgedAt)) bad("the carried acknowledgement is not the continued execution's");
      }
      if (startedAt !== continuedStart(scheduledAt, cf.fraction, x.dwellMs)) bad("the continued dwell's start does not follow from its recorded fraction");
    } else if (startedAt !== null) {
      if (byPresentation ? startedAt !== ackAt : startedAt !== scheduledAt) bad(byPresentation ? "the dwell did not start at the acknowledgement" : "the clock-driven dwell did not start at its scheduling");
    } else if (!byPresentation) bad("a clock-driven execution always starts at its scheduling");
    else if (ackAt !== null) bad("acknowledged, but its dwell never started");
    if (!carried && ackAt !== null && ackAt < scheduledAt) bad("acknowledged before it was scheduled");
    if (pg !== null) {
      if (carried ? pg < lastPresentation : pg <= lastPresentation) bad(`presentation generation ${pg} is not after ${lastPresentation} (an acknowledgement started two executions)`);
      lastPresentation = Math.max(lastPresentation, pg);
    }
    lastEnd = Math.max(lastEnd, end);
  };
  journal.entries.forEach((e, i) => {
    if (e.seq !== i) problems.push(`entry ${i}: seq ${e.seq} out of order (entries missing, duplicated or reordered)`);
    if (!(typeof e.t === "number" && e.t >= lastT)) problems.push(`entry ${i}: time ${e.t} goes backwards (previous ${lastT})`);
    lastT = typeof e.t === "number" ? Math.max(lastT, e.t) : lastT;
    if (e.kind === "context") {
      Object.assign(inForce, e.layers ?? {});
      if (opts.configurations) context = { ...context, modes: modesFor(e.configurations, opts.configurations, `entry ${i}`, problems) };
      inForceConfigurations = e.configurations;
      enterContext(inForceConfigurations, e.t);
      if (!context.modes[state.activeConfiguration]) problems.push(`entry ${i}: active configuration "${state.activeConfiguration}" missing after the context change`);
      const got = digest(state);
      if (!same(got, e.after)) divergences.push({ seq: e.seq, reason: "state", expected: e.after, got, expectedStatus: "context", gotStatus: "context" });
      return;
    }
    if (e.kind === "execution") {
      if (e.op === "cancel") {
        checkExecution(e, e.t, i);
        if (e.reason === "superseded-rate-change") {
          // Only a configuration change can be rate-only, so the old plan is the plan of the state still in force, under a
          // configuration in force since that state. Other cancellations follow state or page changes not replayed here.
          if (e.scheduledAt < planSince) problems.push(`entry ${i}: the superseded plan was scheduled before the state it was made for`);
          const made = contexts.filter((c) => {
            const r = planner(c.context, state, e.plan.facts);
            return "plan" in r && same(r.plan, e.plan);
          });
          if (made.length && !made.some((c) => e.scheduledAt >= c.since)) problems.push(`entry ${i}: the superseded plan was scheduled before its configuration was in force`);
          if (opts.configurations && !made.length) problems.push(`entry ${i}: the superseded plan is not the plan of the replayed state under a configuration then in force`);
        }
        previous = e;
      } else {
        const key = inhibitionKey(e.inhibition);
        if (e.op === "inhibit") {
          if (active.has(key)) problems.push(`entry ${i}: inhibition ${key} begins while already active`);
          active.set(key, { ...e.inhibition });
        } else if (!active.has(key)) problems.push(`entry ${i}: inhibition ${key} released, but it is not active (only its own source may release it)`);
        else active.delete(key);
        planSince = e.t;
      }
      // Intent, and every other part of reading state, never changes through an execution entry (06 §3).
      const got = digest(state);
      if (!same(got, e.after)) divergences.push({ seq: e.seq, reason: "state", expected: e.after, got, expectedStatus: "execution", gotStatus: "execution" });
      return;
    }
    if (e.kind !== "action") {
      problems.push(`entry ${i}: unknown entry kind "${String((e as { kind?: unknown }).kind)}"`);
      return;
    }
    const src = e.source;
    let facts: PlanFacts | undefined;
    const isPlanStep = e.action.payload?.plan !== undefined || e.action.payload?.execution !== undefined;
    if (isPlanStep && src?.kind !== "timeline") problems.push(`entry ${i}: a plan advance whose source is not the timeline`);
    if (src?.kind === "timeline") {
      checkExecution(src, e.t, i);
      previous = null;
      if (e.action.type !== "nav.next" || e.action.payload?.plan !== src.planKey || e.action.payload?.execution !== src.executionGeneration) problems.push(`entry ${i}: the timeline action does not name its plan and execution`);
      if (src.scheduledAt < planSince) problems.push(`entry ${i}: the plan was scheduled before the state it was made for`);
      if (src.scheduledAt < contexts.at(-1)!.since) problems.push(`entry ${i}: the plan was scheduled before its configuration was in force`);
      facts = src.plan.facts;
      if (facts.pages && !inForce.page) problems.push(`entry ${i}: the plan relies on a page map the session did not have at that point`);
      else if (facts.pages && facts.pageLayer !== undefined && facts.pageLayer !== inForce.page) problems.push(`entry ${i}: the plan relies on page layer ${String(facts.pageLayer).slice(0, 12)}, but ${String(inForce.page).slice(0, 12)} was in force`);
      const origin = state.progress.start;
      const page0 = facts.pages?.[0];
      if (page0 && !(page0[0] <= origin && origin < page0[1])) problems.push(`entry ${i}: the recorded pages do not hold the position ${origin}`);
      if (facts.visible && !(facts.visible[0] === origin && facts.visible[1] >= origin && facts.visible[1] <= indexOf(context.doc).cpLength)) problems.push(`entry ${i}: the recorded visible text does not start at the position ${origin} or leaves the document`);
      const pageLayer = context.layers.page;
      if (facts.pages && pageLayer && pageLayer.spansHash === facts.pageLayer) {
        // The layer itself is at hand: the recorded window must be a run of its pages, not merely name it.
        const first = pageLayer.spans.findIndex((s) => s.start === facts!.pages![0]?.[0]);
        if (facts.pages.length && (first < 0 || !facts.pages.every(([a, b], k) => pageLayer.spans[first + k]?.start === a && pageLayer.spans[first + k]?.end === b))) problems.push(`entry ${i}: the recorded pages are not pages of the layer they name`);
      }
      const r = planner(context, state, facts);
      if ("unavailable" in r) problems.push(`entry ${i}: no plan is constructible here (${r.unavailable})`);
      else if (!same(r.plan, src.plan)) problems.push(`entry ${i}: the recorded plan differs from the plan of the replayed state and configuration`);
      if (e.t - src.startedAt < src.dwellMs - 1e-6) problems.push(`entry ${i}: fired after ${e.t - src.startedAt} ms, before its dwell of ${src.dwellMs} ms elapsed`);
    }
    let forced = !isPlanStep && e.resolution?.origin === "computed" ? e.resolution : undefined;
    if (forced) {
      // A recorded destination is trusted only for the layer the request actually stepped over, and only if
      // that layer is layout-dependent: labelling a stored-layer step "computed" must not smuggle a jump in.
      const requested = (e.action.payload?.granularity as string | undefined) ?? context.modes[state.activeConfiguration]?.navigation.step;
      const known = context.layers[forced.layer as keyof typeof context.layers];
      if (forced.layer !== requested || (known && known.origin !== "computed")) {
        problems.push(`entry ${i}: recorded resolution over "${forced.layer}" is not a computed-layer step of this request`);
        forced = undefined;
      } else if (!inForce[forced.layer]) {
        problems.push(`entry ${i}: recorded resolution over "${forced.layer}", a layer the session did not have at that point`);
        forced = undefined;
      }
    }
    // An input must have meant this action: the trigger is bound to it in the configuration and derived state then in force.
    if (src?.kind === "input") {
      const status = playbackWhen(context, state);
      const b = Object.values(context.modes[state.activeConfiguration]?.bindings ?? {}).find((x) => x.trigger === src.trigger && bindingApplies(x, status));
      if (!b || b.action !== e.action.type || !same(b.payload ?? null, e.action.payload ?? null)) {
        problems.push(`entry ${i}: input "${src.trigger}" is not bound to ${e.action.type} in configuration "${state.activeConfiguration}" while ${status}`);
      }
    }
    const r = reduce(context, registry, state, e.action, { ...(forced ? { forced } : {}), ...(facts ? { facts } : {}), plan: planner, inhibitions: [...active.values()] });
    if (r.state.progress.start !== state.progress.start || r.state.intent !== state.intent || r.state.activeConfiguration !== state.activeConfiguration) {
      planSince = e.t;
      contexts = contexts.slice(-1);
    }
    const switched = r.state.activeConfiguration !== state.activeConfiguration;
    state = r.state;
    if (switched) {
      contexts = [];
      enterContext(inForceConfigurations, e.t);
    }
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
