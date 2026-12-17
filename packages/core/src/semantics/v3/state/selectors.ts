// FROZEN v3 semantics (R3.1a, r3-spec 06 §1A). Byte copy of packages/core/src/state/selectors.ts at f9b988c; only import paths
// outside the closure were adjusted. Do not edit: every file is pinned in FROZEN.sha256 and checked by r31a-frozen-v3.test.ts.
/**
 * Derived views (ADR-004): focus and context are computed from state and the
 * active configuration's policies; they are never stored as truth.
 */
import type { Span } from "../../../segmentation/layers.js";
import type { ReadingContext, ReadingState } from "./types.js";
import { overlappingIndices, unitIndexAt } from "./units.js";

export interface FocusView {
  source: "explicit" | "excursion" | "computed";
  span: Span;
}

export function deriveFocus(ctx: ReadingContext, state: ReadingState): FocusView | null {
  if (state.explicitFocus) {
    const f = state.explicitFocus;
    return { source: "explicit", span: { start: f.start, end: f.end ?? f.start } };
  }
  const mode = ctx.modes[state.activeConfiguration];
  const layer = mode && ctx.layers[mode.focus.layer];
  if (!layer || layer.spans.length === 0) return null;
  const top = state.excursions[state.excursions.length - 1];
  const at = top ? top.at.start : state.progress.start;
  const i = unitIndexAt(layer.spans, at);
  return { source: top ? "excursion" : "computed", span: layer.spans[i]! };
}

/** Context = the context-layer units overlapping the focus, plus `before`/`after` neighbours. */
export function deriveContext(ctx: ReadingContext, state: ReadingState): Span[] {
  const focus = deriveFocus(ctx, state);
  const mode = ctx.modes[state.activeConfiguration];
  const layer = mode && ctx.layers[mode.context.layer];
  if (!focus || !layer) return [];
  const range = overlappingIndices(layer.spans, focus.span.start, focus.span.end);
  if (!range) return [];
  const from = Math.max(0, range[0] - mode.context.before);
  const to = Math.min(layer.spans.length - 1, range[1] + mode.context.after);
  return layer.spans.slice(from, to + 1);
}

/** The three non-overlapping emphasis regions of the presented text V (M4 review). */
export interface EmphasisRegions {
  /** V ∩ F */
  focus: Span[];
  /** (V ∩ C) \ F */
  context: Span[];
  /** V \ (F ∪ C) */
  rest: Span[];
}

/** Sorted, merged union of spans (half-open). */
function union(spans: readonly Span[]): Span[] {
  const s = spans.filter((x) => x.end > x.start).map((x) => ({ start: x.start, end: x.end })).sort((a, b) => a.start - b.start);
  const out: Span[] = [];
  for (const x of s) {
    const last = out.at(-1);
    if (last && x.start <= last.end) last.end = Math.max(last.end, x.end);
    else out.push(x);
  }
  return out;
}

/** a \ b, both as unions. */
function subtract(a: readonly Span[], b: readonly Span[]): Span[] {
  const out: Span[] = [];
  for (const x of union(a)) {
    let cur = x.start;
    for (const y of union(b)) {
      if (y.end <= cur || y.start >= x.end) continue;
      if (y.start > cur) out.push({ start: cur, end: y.start });
      cur = Math.max(cur, y.end);
    }
    if (cur < x.end) out.push({ start: cur, end: x.end });
  }
  return out;
}

/**
 * Splits the presented text into focus, context and rest. Semantic spans may
 * overlap (a context sentence contains the focal phrase); the visual regions
 * never do, so each character receives exactly one emphasis target.
 */
export function emphasisRegions(presented: readonly Span[], focus: Span | null, context: readonly Span[]): EmphasisRegions {
  const V = union(presented);
  const F = focus ? [focus] : [];
  const inV = (x: readonly Span[]) => subtract(V, subtract(V, x)); // V ∩ x
  return {
    focus: inV(F),
    context: subtract(inV(context), F),
    rest: subtract(V, [...F, ...context]),
  };
}
