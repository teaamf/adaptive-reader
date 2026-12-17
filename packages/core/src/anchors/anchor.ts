/**
 * ADR-002: anchors are code-point offsets, half-open [start, end), into one
 * canonical revision, and must fall on extended grapheme cluster boundaries.
 */
import { type CanonicalDocument, canonicalToSource, indexOf, type SourcePoint } from "../content/canonicalize.js";

export interface Anchor {
  revisionHash: string;
  start: number;
  /** Absent for a point anchor. */
  end?: number;
  side: "before" | "after";
}

export class AnchorError extends Error {}

const boundaryCache = new WeakMap<CanonicalDocument, Set<number>>();

/**
 * Grapheme boundaries in code points. Used only for *validation*: the
 * boundaries are implementation-dependent (ECMA-402), which is acceptable
 * because anchors are stored, never recomputed from the segmenter.
 */
export function graphemeBoundaries(doc: CanonicalDocument): Set<number> {
  let set = boundaryCache.get(doc);
  if (!set) {
    const idx = indexOf(doc);
    set = new Set<number>([0, idx.cpLength]);
    const seg = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    for (const s of seg.segment(doc.text)) set.add(idx.fromU16(s.index));
    boundaryCache.set(doc, set);
  }
  return set;
}

export function makeAnchor(doc: CanonicalDocument, start: number, end?: number, side: Anchor["side"] = "after"): Anchor {
  const len = indexOf(doc).cpLength;
  if (!Number.isInteger(start) || start < 0 || start > len) throw new AnchorError(`start ${start} outside text`);
  if (end !== undefined && (!Number.isInteger(end) || end < start || end > len)) throw new AnchorError(`end ${end} invalid`);
  const b = graphemeBoundaries(doc);
  if (!b.has(start) || (end !== undefined && !b.has(end))) {
    throw new AnchorError(`anchor [${start}, ${end ?? start}) would split a grapheme cluster`);
  }
  return end === undefined ? { revisionHash: doc.revisionHash, start, side } : { revisionHash: doc.revisionHash, start, end, side };
}

export function anchorText(doc: CanonicalDocument, a: Anchor): string {
  if (a.revisionHash !== doc.revisionHash) throw new AnchorError("anchor belongs to a different revision");
  return indexOf(doc).slice(a.start, a.end ?? a.start);
}

/** Locator: the portable, redundant envelope that is persisted. */
export interface Locator {
  revisionHash: string;
  anchor: Anchor;
  quote: { exact: string; prefix: string; suffix: string };
  sourceHint: { href: string; start: SourcePoint | null; end: SourcePoint | null };
  /** Relative position in [0, 1], used as a proximity hint. */
  progression: number;
}

export const QUOTE_CONTEXT_CP = 32;

export function makeLocator(doc: CanonicalDocument, anchor: Anchor): Locator {
  const idx = indexOf(doc);
  const end = anchor.end ?? anchor.start;
  const startHint = idx.cpLength > 0 ? canonicalToSource(doc, Math.min(anchor.start, idx.cpLength - 1)).point : null;
  const endHint = end > anchor.start ? canonicalToSource(doc, end - 1).point : startHint;
  return {
    revisionHash: doc.revisionHash,
    anchor,
    quote: {
      exact: idx.slice(anchor.start, end),
      prefix: idx.slice(Math.max(0, anchor.start - QUOTE_CONTEXT_CP), anchor.start),
      suffix: idx.slice(end, Math.min(idx.cpLength, end + QUOTE_CONTEXT_CP)),
    },
    sourceHint: { href: doc.href, start: startHint, end: endHint },
    progression: idx.cpLength === 0 ? 0 : anchor.start / idx.cpLength,
  };
}
