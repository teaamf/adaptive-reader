/**
 * ADR-005: the state reducer is the single authorised mechanism for changing
 * reading state. Pure: (context, state, action[, environment]) → { state, outcome }. It never
 * mutates its inputs and never inspects which named mode is active beyond
 * reading that mode's policies.
 *
 * `reading-reducer/2` (R3.2b, r3-spec 02 §4): playback **intent** replaces the stored playback status. The session's
 * inhibitions are passed in as the environment, so the transition rules r1–r6 stay pure and replayable. A timeline
 * advance is `nav.next {plan}`: the reducer recomputes the advancement plan and applies it only if it is this state's
 * plan (04 §7); it never consults a clock binding.
 */
import { type Anchor, AnchorError, makeAnchor } from "../anchors/anchor.js";
import { planAdvance, type PlanFacts } from "../timing/plan.js";
import { type ActionRegistry, scopeOf } from "./actions.js";
import { availability, REJECTS_PLAY } from "./playback.js";
import type { Action, Excursion, Inhibition, ModeConfig, Outcome, ReadingContext, ReadingState } from "./types.js";
import { unitIndexAt } from "./units.js";

export const REDUCER_VERSION = "reading-reducer/2";

/** What the reducer may read besides context and state (all optional; none of it is reading state). */
export interface ReduceOptions {
  /** Replay only: the recorded resolution of a manual step over a computed layer (see `forced` below). */
  forced?: StepResolution;
  /** The session's active inhibitions (02 §3). */
  inhibitions?: readonly Inhibition[];
  /** Replay only: the computed facts recorded with a timeline advance's plan (the live page map is absent). */
  facts?: PlanFacts;
  /** Replay only: the planner of the plan version the journal was written with (default: the current one). */
  plan?: typeof planAdvance;
}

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

/** Every session starts idle: opening, restoring or recovering never plays (r3-spec 02 §4, no unintended autoplay). */
export function initialState(ctx: ReadingContext, configuration: string, at = 0): ReadingState {
  const mode = ctx.modes[configuration];
  if (!mode) throw new Error(`unknown configuration "${configuration}"`);
  return {
    schema: "reading-state/2",
    documentRevision: ctx.doc.revisionHash,
    progress: makeAnchor(ctx.doc, at),
    activeConfiguration: configuration,
    explicitFocus: null,
    selection: null,
    excursions: [],
    intent: "idle",
  };
}

const same = (state: ReadingState, outcome: Outcome): Step => ({ state, outcome });
const reject = (state: ReadingState, reason: string): Step => same(state, { status: "rejected", reason });

/** Taking control clears intent (ADR-008 rule 6; r2). */
const idle = "idle" as const;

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
export function reduce(ctx: ReadingContext, registry: ActionRegistry, state: ReadingState, action: Action, opts: ReduceOptions = {}): Step {
  const forced = opts.forced;
  const inhibitions = opts.inhibitions ?? [];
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
      if (p.plan !== undefined || p.execution !== undefined) return timelineAdvance(ctx, state, action, inhibitions, opts.facts, opts.plan);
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
      // r2 (02 §4): a manual step while an inhibition holds playback clears intent; while running it keeps playing.
      // A layout or page map still being established is not a hold the reader can see, so a step then keeps playing too
      // (O28 review 4): otherwise Next within a few frames of a resize would silently stop the reading.
      const held = inhibitions.some((i) => i.kind !== "exposure-unestablished");
      const intent = state.intent === "playing" && held ? idle : state.intent;
      if (top) {
        const excursions = [...state.excursions.slice(0, -1), { ...top, at }];
        return { ...same({ ...state, excursions, intent }, { status: "applied" }), resolution };
      }
      return { ...same({ ...state, progress: at, intent }, { status: "applied" }), resolution };
    }

    case "nav.goto": {
      const a = anchorFrom(ctx, p.start as number);
      if (typeof a === "string") return reject(state, a);
      return same({ ...state, progress: a, excursions: [], intent: idle }, { status: "applied" });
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
      return same({ ...state, excursions: [...state.excursions, ex], explicitFocus: null, selection: null, intent: idle }, { status: "applied" });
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
      if (action.type === "focus.set") return same({ ...state, explicitFocus: a, intent: idle }, { status: "applied" });
      return same({ ...state, selection: a }, { status: "applied" });
    }

    case "focus.clear":
      return state.explicitFocus ? same({ ...state, explicitFocus: null }, { status: "applied" }) : same(state, { status: "noop", reason: "no explicit focus" });

    case "selection.clear":
      return state.selection ? same({ ...state, selection: null }, { status: "applied" }) : same(state, { status: "noop", reason: "no selection" });

    case "mode.switch": {
      const target = ctx.modes[p.configuration as string]!;
      // Progress is never rewritten by a mode change (ADR-004). Intent is kept (r3): if the new configuration makes
      // automatic progression unavailable, the session journals a separate system pause with its reason (02 §4).
      return same({ ...state, activeConfiguration: target.id }, { status: "applied" });
    }

    case "playback.pause":
      return state.intent === "playing" ? same({ ...state, intent: idle }, { status: "applied" }) : same(state, { status: "noop", reason: "not playing" });

    case "playback.resume": {
      // r5, r6: never playing unseen. r1: an obstruction or unestablished exposure records intent and waits.
      const blocking = inhibitions.filter((i) => REJECTS_PLAY.has(i.kind));
      if (blocking.length) return reject(state, blocking.some((i) => i.kind === "hidden") ? "the document is hidden" : "the page is suspended");
      if (state.excursions.length > 0) return reject(state, "cannot resume during an excursion");
      if (state.explicitFocus) return reject(state, "cannot resume while focus is held explicitly");
      if (state.intent === "playing") return same(state, { status: "noop", reason: "already playing" });
      const av = availability(ctx, state);
      if (!av.available) return reject(state, av.reason!);
      return same({ ...state, intent: "playing" }, { status: "applied" });
    }

    default:
      // Registered (e.g. an extension) but no core reducer case: refuse rather than guess.
      return reject(state, `no reducer for action "${action.type}"`);
  }
}

/**
 * `nav.next {plan, execution}` from the scheduler (04 §7): applied only while running (intent playing, nothing inhibits)
 * and only if `plan` is the key of the plan this state yields. The plan's destination is the resolution; at the end of
 * the document the outcome is a boundary. Nothing else may be combined with it.
 */
function timelineAdvance(ctx: ReadingContext, state: ReadingState, action: Action, inhibitions: readonly Inhibition[], facts?: PlanFacts, planner: typeof planAdvance = planAdvance): Step {
  const p = (action.payload ?? {}) as Record<string, unknown>;
  if (action.type !== "nav.next") return reject(state, "only nav.next carries an advancement plan");
  if (typeof p.plan !== "string" || !Number.isInteger(p.execution) || p.granularity !== undefined) return reject(state, "a timeline advance needs exactly a plan key and an execution generation");
  if (state.intent !== "playing") return reject(state, "a timeline advance needs playing intent");
  if (inhibitions.length) return reject(state, `a timeline advance cannot happen while inhibited (${inhibitions.map((i) => `${i.kind}:${i.source}`).join(", ")})`);
  if (state.excursions.length || state.explicitFocus) return reject(state, "a timeline advance cannot happen during an excursion or held focus");
  const r = planner(ctx, state, facts);
  if ("unavailable" in r) return reject(state, r.unavailable);
  if (r.key !== p.plan) return reject(state, `plan ${String(p.plan)} is not this state's advancement plan (${r.key})`);
  const plan = r.plan;
  if (plan.coverage.status === "unestablished") return reject(state, "the plan's exposure is not established");
  const layer = ctx.layers[plan.policy.unit as keyof typeof ctx.layers];
  const origin: StepResolution["origin"] = plan.facts.pages || layer?.origin === "computed" ? "computed" : "stored";
  if (plan.edge === "end") return { ...same(state, { status: "boundary", edge: "end" }), resolution: { layer: plan.policy.unit, origin, edge: "end" } };
  const at = anchorFrom(ctx, plan.to!);
  if (typeof at === "string") return reject(state, at);
  return { ...same({ ...state, progress: at }, { status: "applied" }), resolution: { layer: plan.policy.unit, origin, to: plan.to! } };
}
