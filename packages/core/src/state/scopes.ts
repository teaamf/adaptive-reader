/**
 * Content scopes (R3.3; r3-spec 05 §1): derived span sets over canonical text, computed by pure selectors. Regions and
 * emphasis name a scope; no scope has an engine of its own.
 */
import type { Scope } from "../config/regions.js";
import { indexOf } from "../content/canonicalize.js";
import type { Span } from "../segmentation/layers.js";
import { planAdvance } from "../timing/plan.js";
import { deriveContext, deriveFocus } from "./selectors.js";
import type { ReadingContext, ReadingState } from "./types.js";
import { unitIndexAt } from "./units.js";

/**
 * The interval the next automatic advance would traverse, before it is cut to what is visible (the cut depends on what
 * a region shows, and a region may show this scope). Empty when the configuration cannot advance or is at the end.
 */
export function advancementScope(ctx: ReadingContext, state: ReadingState): Span[] {
  const mode = ctx.modes[state.activeConfiguration];
  if (!mode || state.excursions.length) return [];
  const { coverage: _coverage, paginated: _paginated, ...uncut } = mode;
  const r = planAdvance({ ...ctx, modes: { [state.activeConfiguration]: uncut } }, state);
  return "plan" in r && r.plan.interval[1] > r.plan.interval[0] ? [{ start: r.plan.interval[0], end: r.plan.interval[1] }] : [];
}

/** Where the reader is: the innermost excursion's position, else progress. */
export const positionOf = (state: ReadingState): number => state.excursions.at(-1)?.at.start ?? state.progress.start;

/** The parts of `a` inside any of `b`, in order and merged where they touch. Half-open. */
export function intersectSpans(a: ReadonlyArray<readonly [number, number]>, b: ReadonlyArray<readonly [number, number]>): Array<[number, number]> {
  const parts = a.flatMap(([s, e]) => b.map(([x, y]): [number, number] => [Math.max(s, x), Math.min(e, y)])).filter(([s, e]) => e > s).sort((x, y) => x[0] - y[0]);
  const out: Array<[number, number]> = [];
  for (const [s, e] of parts) {
    const last = out.at(-1);
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

/** The spans a scope selects now, in order; empty when it selects nothing (`fixed` without a stored selection). */
export function deriveScope(ctx: ReadingContext, state: ReadingState, scope: Scope): Span[] {
  switch (scope) {
    case "focus": {
      const f = deriveFocus(ctx, state);
      return f ? [f.span] : [];
    }
    case "context": return deriveContext(ctx, state);
    case "advancement": return advancementScope(ctx, state);
    case "page": {
      const pages = ctx.layers.page?.spans;
      return pages?.length ? [pages[unitIndexAt(pages, positionOf(state))]!] : [];
    }
    case "document": return [{ start: 0, end: indexOf(ctx.doc).cpLength }];
    case "fixed": {
      const s = state.selection;
      return s && (s.end ?? s.start) > s.start ? [{ start: s.start, end: s.end! }] : [];
    }
  }
}
