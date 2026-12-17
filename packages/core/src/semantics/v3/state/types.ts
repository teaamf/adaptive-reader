// FROZEN v3 semantics (R3.1a, r3-spec 06 §1A). Byte copy of packages/core/src/state/types.ts at f9b988c; only import paths
// outside the closure were adjusted. Do not edit: every file is pinned in FROZEN.sha256 and checked by r31a-frozen-v3.test.ts.
/**
 * ADR-004 reading state. Persistent, serialisable, and changed only by the
 * state reducer (ADR-005). Viewport and derived focus/context are NOT here:
 * they are computed by selectors or observed from the renderer.
 */
import type { Anchor } from "../../../anchors/anchor.js";
import type { CanonicalDocument } from "../../../content/canonicalize.js";
import type { LayerKind, SpanLayer } from "../../../segmentation/layers.js";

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

export type PlaybackStatus = "manual" | "playing" | "paused";

export interface ReadingState {
  schema: "reading-state/1";
  documentRevision: string;
  /** The one primary progression position (a point anchor). */
  progress: Anchor;
  activeConfiguration: string;
  explicitFocus: Anchor | null;
  selection: Anchor | null;
  /** Stack: the last element is the innermost excursion. */
  excursions: Excursion[];
  playbackStatus: PlaybackStatus;
}

/**
 * M2 stand-in for a reading configuration (the full schema, resolution and
 * hashing arrive in M3). Only what the state engine needs.
 */
export interface ModeConfig {
  id: string;
  focus: { layer: LayerKind };
  context: { layer: LayerKind; before: number; after: number };
  navigation: { step: LayerKind };
  playback: "manual" | "timed";
  bindings: Record<string, Binding>;
  /** Timing policy and parameters, read by the pacer (M5); the reducer never reads them. */
  timing?: { policy: string; params: Record<string, unknown> };
  /** Hash of the effective configuration this mode was derived from, when known (journal configuration history, M5.1). */
  effectiveHash?: string;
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
