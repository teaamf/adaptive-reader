/**
 * ADR-004 reading state. Persistent, serialisable, and changed only by the
 * state reducer (ADR-005). Viewport and derived focus/context are NOT here:
 * they are computed by selectors or observed from the renderer.
 */
import type { Anchor } from "../anchors/anchor.js";
import type { CanonicalDocument } from "../content/canonicalize.js";
import type { LayerKind, SpanLayer } from "../segmentation/layers.js";

export type ExcursionKind = "footnote" | "reference" | "link" | "search";

export interface Excursion {
  kind: ExcursionKind;
  /** What was opened (e.g. the footnote's range). */
  target: Anchor;
  /** Where the reader currently is inside the excursion (a point). */
  at: Anchor;
  /** Restored by nav.return. */
  returnFocus: Anchor | null;
  returnSelection: Anchor | null;
}

/**
 * The interaction-facing playback state (r3-spec 02 §6), **derived**, never stored: `manual` ≡ automatic progression
 * unavailable or disabled; `paused` ≡ available with intent idle; `playing` ≡ intent playing (inhibited or not). Binding
 * `when` predicates are evaluated against it.
 */
export type PlaybackStatus = "manual" | "playing" | "paused";

/** Playback intent (r3-spec 02 §2), stored in reading state: only a reader's Play moves it to `playing`. */
export type Intent = "idle" | "playing";

/** Inhibition kinds (r3-spec 02 §3). Inhibitions overlap as a set keyed by kind and source. */
export type InhibitionKind = "obstructed" | "hidden" | "frozen" | "exposure-unestablished";
export interface Inhibition {
  kind: InhibitionKind;
  /** obstructed: the sheet or element id; hidden: "document"; frozen: "lifecycle"; exposure-unestablished: the region. */
  source: string;
}
export const inhibitionKey = (i: Inhibition): string => `${i.kind}:${i.source}`;

export interface ReadingState {
  schema: "reading-state/2";
  documentRevision: string;
  /** The one primary progression position (a point anchor). */
  progress: Anchor;
  activeConfiguration: string;
  explicitFocus: Anchor | null;
  selection: Anchor | null;
  /** Stack: the last element is the innermost excursion. */
  excursions: Excursion[];
  /** r3-spec 02 §1: stored intent. Inhibitions are the session's environment, not reading state. */
  intent: Intent;
}

/**
 * M2 stand-in for a reading configuration (the full schema, resolution and
 * hashing arrive in M3). Only what the state engine needs.
 */
export type ContextDirection = "around" | "previous" | "upcoming";
export const CONTEXT_DIRECTIONS: readonly ContextDirection[] = ["around", "previous", "upcoming"];

export interface ModeConfig {
  id: string;
  /** `count` consecutive units from the one at the position (r13); 1 when absent. */
  focus: { layer: LayerKind; count?: number };
  /**
   * The context scope (r3-spec 05 §1). It is not "the focus and its surroundings" by definition: `direction` keeps only
   * the text before or after the focus, and `includeFocus: false` leaves the focus out. Absent: around, focus included.
   */
  context: { layer: LayerKind; before: number; after: number; includeFocus?: boolean; direction?: ContextDirection };
  navigation: { step: LayerKind };
  bindings: Record<string, Binding>;
  /** Duration policy and parameters (`timing.wpm@2`), read by the advancement planner. */
  timing?: { policy: string; version?: string; params: Record<string, unknown> };
  /**
   * The automatic-progression mechanism and advancement policy (r3-spec 02 §2, 04 §2). Absent when the configuration has
   * no automatic-progression capability; `automatic: "disabled"` is an explicit choice, not manual reading.
   */
  progression?: { automatic: "enabled" | "disabled"; advance: { unit: LayerKind; count: number; stopAt: "none" | "chapter" } };
  /**
   * How required exposure is assessed (r3-spec 04 §4): "pages" against the computed page map, "extents" against the visible
   * extents the region renderer measured (R3.3). Absent: not assessed.
   */
  coverage?: "pages" | "extents";
  /** A shown region is paginated (with coverage "extents"): plans also record the page facts they were made with. */
  paginated?: true;
  /** Hash of the effective configuration this mode was derived from, when known (journal configuration history, M5.1). */
  effectiveHash?: string;
  /**
   * Content key of what this configuration presents: the effective spec without timing, progression, navigation and input
   * (O28 §6). Equal keys mean a configuration change left the presentation itself unchanged. Absent when unknown.
   */
  presentationKey?: string;
}

export interface Binding {
  trigger: string;
  action: string;
  payload?: Record<string, unknown>;
  /** Playback states in which the binding applies (ADR-012); every state when absent. */
  when?: PlaybackStatus[];
}

/**
 * The on-screen controls a front end draws (ADR-012), each with the actions it may send. A closed set: a
 * control the front end cannot draw would satisfy the visible-control rule without being visible.
 */
export const CONTROL_ACTIONS: Readonly<Record<string, readonly string[]>> = {
  previous: ["nav.previous"],
  next: ["nav.next"],
  playPause: ["playback.pause", "playback.resume"],
  return: ["nav.return"],
};

export const PLAYBACK_STATES: readonly PlaybackStatus[] = ["manual", "playing", "paused"];

/** True when the binding applies in this playback state (ADR-012). */
export const appliesIn = (b: { when?: readonly PlaybackStatus[] }, status: PlaybackStatus): boolean => !b.when || b.when.includes(status);

/** True when two bindings could both apply in some playback state. */
export const statesOverlap = (a: { when?: readonly PlaybackStatus[] }, b: { when?: readonly PlaybackStatus[] }): boolean =>
  PLAYBACK_STATES.some((s) => appliesIn(a, s) && appliesIn(b, s));

/** Everything the reducer may read besides the state. Immutable during a session. */
export interface ReadingContext {
  doc: CanonicalDocument;
  layers: Partial<Record<LayerKind, SpanLayer>>;
  modes: Record<string, ModeConfig>;
  /** What the renderer measured as visible for the current position (R3.3). A plan records the part it relied on. */
  extents?: MeasuredExtents;
}

/** Measured visible extents (r3-spec 05 §3, quantity 4): valid only for the presentation and position they name. */
export interface MeasuredExtents {
  presentation: string | null;
  /** The reading position the regions showed. */
  origin: number;
  /** The union over the shown regions of the text inside each region's box, code points. */
  visible: Array<[number, number]>;
}

export interface Action {
  type: string;
  payload?: Record<string, unknown>;
}

export type Outcome =
  | { status: "applied" }
  | { status: "boundary"; edge: "start" | "end" }
  | { status: "noop"; reason: string }
  | { status: "rejected"; reason: string };
