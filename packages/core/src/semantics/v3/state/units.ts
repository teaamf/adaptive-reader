// FROZEN v3 semantics (R3.1a, r3-spec 06 §1A). Byte copy of packages/core/src/state/units.ts at f9b988c; only import paths
// outside the closure were adjusted. Do not edit: every file is pinned in FROZEN.sha256 and checked by r31a-frozen-v3.test.ts.
/** Unit lookup over a sorted, non-overlapping span layer. */
import type { Span } from "../../../segmentation/layers.js";

/** Index of the last span with start ≤ p, or -1. */
function lastStartingAtOrBefore(spans: readonly Span[], p: number): number {
  let lo = 0;
  let hi = spans.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid]!.start <= p) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

/**
 * The unit "at" point p: the span containing p; if p is in a gap, the next
 * span; if p is past the last span, the last span. -1 only for an empty layer.
 */
export function unitIndexAt(spans: readonly Span[], p: number): number {
  if (spans.length === 0) return -1;
  const i = lastStartingAtOrBefore(spans, p);
  if (i >= 0 && p < spans[i]!.end) return i;
  return Math.min(i + 1, spans.length - 1);
}

/** Spans of `layer` overlapping [start, end) (a point overlaps the span containing it). */
export function overlappingIndices(spans: readonly Span[], start: number, end: number): [number, number] | null {
  if (spans.length === 0) return null;
  const e = Math.max(end, start + 1);
  let first = unitIndexAt(spans, start);
  if (spans[first]!.end <= start && first + 1 < spans.length) first++;
  let last = first;
  while (last + 1 < spans.length && spans[last + 1]!.start < e) last++;
  return [first, last];
}
