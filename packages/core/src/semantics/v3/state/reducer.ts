// FROZEN v3 semantics (R3.1a, r3-spec 06 §1A). Byte copy of packages/core/src/state/reducer.ts at f9b988c; only import paths
// outside the closure were adjusted. Do not edit: every file is pinned in FROZEN.sha256 and checked by r31a-frozen-v3.test.ts.
/**
 * ADR-005: the state reducer is the single authorised mechanism for changing
 * reading state. Pure: (context, state, action) → { state, outcome }. It never
 * mutates its inputs and never inspects which named mode is active beyond
 * reading that mode's policies.
 */
import { type Anchor, AnchorError, makeAnchor } from "../../../anchors/anchor.js";
import { type ActionRegistry, scopeOf } from "./actions.js";
import type { Action, Excursion, ModeConfig, Outcome, ReadingContext, ReadingState } from "./types.js";
import { unitIndexAt } from "./units.js";

/**
 * Where a step (nav.next / nav.previous) resolved to, over which layer. Recorded in the journal next to the
 * requested action, never inside it (ADR-010 integrity amendment, M5-14): the request keeps the reader's
 * intention (for example `granularity`), the resolution keeps what happened.
 */
export interface StepResolution {
  layer: string;
  /** "computed": layout-dependent (pages), so replay uses the recorded result; "stored": replay re-derives and checks it. */
  origin: "computed" | "stored";
  to?: number;
  edge?: "start" | "end";
}

export interface Step {
  state: ReadingState;
  outcome: Outcome;
  /** Set for steps that resolved (applied or boundary). */
  resolution?: StepResolution;
}

export function initialState(ctx: ReadingContext, configuration: string, at = 0): ReadingState {
  const mode = ctx.modes[configuration];
  if (!mode) throw new Error(`unknown configuration "${configuration}"`);
  return {
    schema: "reading-state/1",
    documentRevision: ctx.doc.revisionHash,
    progress: makeAnchor(ctx.doc, at),
    activeConfiguration: configuration,
    explicitFocus: null,
    selection: null,
    excursions: [],
    playbackStatus: mode.playback === "timed" ? "paused" : "manual",
  };
}

const same = (state: ReadingState, outcome: Outcome): Step => ({ state, outcome });
const reject = (state: ReadingState, reason: string): Step => same(state, { status: "rejected", reason });

/** Pausing is implied whenever the reader takes control (ADR-008 rule 6). */
const paused = (s: ReadingState): ReadingState["playbackStatus"] => (s.playbackStatus === "playing" ? "paused" : s.playbackStatus);

function step(ctx: ReadingContext, mode: ModeConfig, from: number, dir: 1 | -1, granularity?: string): { to: number } | { edge: "start" | "end" } | { error: string } {
  const layerKind = granularity ?? mode.navigation.step;
  const layer = ctx.layers[layerKind];
  if (!layer) return { error: `layer "${layerKind}" is not available` };
  const spans = layer.spans;
  const i = unitIndexAt(spans, from);
  if (i < 0) return { edge: dir > 0 ? "end" : "start" };
  // previous goes to the unit *before* the current one, so that back-then-forward
  // returns to the unit the reader was in, never skipping or repeating one.
  const j = i + dir;
  if (j < 0) return { edge: "start" };
  if (j >= spans.length) return { edge: "end" };
  return { to: spans[j]!.start };
}

function anchorFrom(ctx: ReadingContext, start: number, end?: number): Anchor | string {
  try {
    return makeAnchor(ctx.doc, start, end);
  } catch (e) {
    return e instanceof AnchorError ? e.message : String(e);
  }
}

/**
 * `forced`: replay only. The recorded resolution of a step over a computed layer, used instead of the
 * (absent or different) page map. Never pass it for a live action.
 */
export function reduce(ctx: ReadingContext, registry: ActionRegistry, state: ReadingState, action: Action, forced?: StepResolution): Step {
  // In replay a computed layer (pages) may be absent; the step's recorded resolution names it, and the
  // session checked that it is the requested, layout-dependent layer before passing it here.
  const base = scopeOf(ctx);
  const invalid = registry.check(action, forced ? { ...base, hasLayer: (k) => base.hasLayer(k) || k === forced.layer } : base);
  if (invalid) return reject(state, invalid);
  if (state.documentRevision !== ctx.doc.revisionHash) return reject(state, "state belongs to a different document revision");
  const mode = ctx.modes[state.activeConfiguration];
  if (!mode) return reject(state, `active configuration "${state.activeConfiguration}" is unknown`);
  const p = (action.payload ?? {}) as Record<string, unknown>;
  const top = state.excursions[state.excursions.length - 1];

  switch (action.type) {
    case "nav.next":
    case "nav.previous": {
      const dir = action.type === "nav.next" ? 1 : -1;
      const from = top ? top.at.start : state.progress.start;
      const layerKind = (p.granularity as string | undefined) ?? mode.navigation.step;
      const r = forced
        ? forced.edge ? { edge: forced.edge } : typeof forced.to === "number" ? { to: forced.to } : { error: "recorded resolution has neither destination nor edge" }
        : step(ctx, mode, from, dir, p.granularity as string | undefined);
      if ("error" in r) return reject(state, r.error);
      const resolution: StepResolution = forced
        ? structuredClone(forced)
        : { layer: layerKind, origin: ctx.layers[layerKind]?.origin === "computed" ? "computed" : "stored", ...("edge" in r ? { edge: r.edge } : { to: r.to }) };
      if ("edge" in r) return { ...same(state, { status: "boundary", edge: r.edge }), resolution };
      if (forced && (dir > 0 ? r.to <= from : r.to >= from)) return reject(state, `recorded destination ${r.to} does not lie ${dir > 0 ? "after" : "before"} ${from}`);
      const at = anchorFrom(ctx, r.to);
      if (typeof at === "string") return reject(state, at);
      if (top) {
        const excursions = [...state.excursions.slice(0, -1), { ...top, at }];
        return { ...same({ ...state, excursions }, { status: "applied" }), resolution };
      }
      return { ...same({ ...state, progress: at }, { status: "applied" }), resolution };
    }

    case "nav.goto": {
      const a = anchorFrom(ctx, p.start as number);
      if (typeof a === "string") return reject(state, a);
      return same({ ...state, progress: a, excursions: [], playbackStatus: paused(state) }, { status: "applied" });
    }

    case "nav.excursion": {
      const target = anchorFrom(ctx, p.start as number, p.end as number);
      if (typeof target === "string") return reject(state, target);
      const ex: Excursion = {
        kind: p.kind as Excursion["kind"],
        target,
        at: makeAnchor(ctx.doc, target.start),
        returnFocus: state.explicitFocus,
        returnSelection: state.selection,
      };
      return same({ ...state, excursions: [...state.excursions, ex], explicitFocus: null, selection: null, playbackStatus: paused(state) }, { status: "applied" });
    }

    case "nav.return": {
      if (!top) return same(state, { status: "noop", reason: "no excursion to return from" });
      return same(
        { ...state, excursions: state.excursions.slice(0, -1), explicitFocus: top.returnFocus, selection: top.returnSelection },
        { status: "applied" },
      );
    }

    case "nav.adopt": {
      if (!top) return same(state, { status: "noop", reason: "no excursion to adopt" });
      return same({ ...state, progress: top.at, excursions: [], explicitFocus: null }, { status: "applied" });
    }

    case "focus.set":
    case "selection.set": {
      const a = anchorFrom(ctx, p.start as number, p.end as number);
      if (typeof a === "string") return reject(state, a);
      if (action.type === "focus.set") return same({ ...state, explicitFocus: a, playbackStatus: paused(state) }, { status: "applied" });
      return same({ ...state, selection: a }, { status: "applied" });
    }

    case "focus.clear":
      return state.explicitFocus ? same({ ...state, explicitFocus: null }, { status: "applied" }) : same(state, { status: "noop", reason: "no explicit focus" });

    case "selection.clear":
      return state.selection ? same({ ...state, selection: null }, { status: "applied" }) : same(state, { status: "noop", reason: "no selection" });

    case "mode.switch": {
      const target = ctx.modes[p.configuration as string]!;
      // Progress is never rewritten by a mode change (ADR-004).
      const playbackStatus = target.playback === "manual" ? "manual" : state.playbackStatus === "playing" ? "playing" : "paused";
      return same({ ...state, activeConfiguration: target.id, playbackStatus }, { status: "applied" });
    }

    case "playback.pause":
      return state.playbackStatus === "playing" ? same({ ...state, playbackStatus: "paused" }, { status: "applied" }) : same(state, { status: "noop", reason: "not playing" });

    case "playback.resume": {
      if (mode.playback === "manual") return reject(state, "the active configuration has manual progression");
      if (state.excursions.length > 0) return reject(state, "cannot resume during an excursion");
      if (state.explicitFocus) return reject(state, "cannot resume while focus is held explicitly");
      return state.playbackStatus === "paused" ? same({ ...state, playbackStatus: "playing" }, { status: "applied" }) : same(state, { status: "noop", reason: "already playing" });
    }

    default:
      // Registered (e.g. an extension) but no core reducer case: refuse rather than guess.
      return reject(state, `no reducer for action "${action.type}"`);
  }
}
