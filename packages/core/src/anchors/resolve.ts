/**
 * ADR-002 locator resolution (`resolve/3`). Returns a typed status and never
 * attaches data automatically unless the status is `exact` or `relocated`.
 *
 * Similarity is not identity: an edited passage and an unrelated, similar
 * passage look alike to a fuzzy matcher. So:
 *  - exact      same revision, quote matches            → restore automatically
 *  - relocated  exact quote + contextual evidence,
 *               unambiguous                              → restore automatically
 *  - suggested  fuzzy quote, or exact quote with weak
 *               context; carries confidence              → require confirmation
 *  - ambiguous  several comparable candidates            → present candidates
 *  - orphaned   no usable candidate                      → keep, don't attach
 */
import { type CanonicalDocument, indexOf } from "../content/canonicalize.js";
import { type Anchor, graphemeBoundaries, type Locator, makeAnchor, makeLocator } from "./anchor.js";

export interface ResolveParams {
  version: "resolve/3";
  /** Minimum quote similarity (1 − editDistance / quoteLength) for a candidate to be considered. */
  minQuoteSimilarity: number;
  /** Fuzzy candidates also need this much context support (mean prefix/suffix similarity). */
  minFuzzyContext: number;
  /** Exact-quote candidates restore automatically with at least this much context support… */
  minExactContext: number;
  /** …or, regardless of context, if the quote is at least this long and occurs exactly once. */
  minUniqueQuoteCp: number;
  /** If the best two candidates are closer than this, the result is ambiguous. */
  ambiguityMargin: number;
  /** Quotes longer than this are only matched exactly. */
  maxFuzzyQuoteCp: number;
  /** Maximum edit distance as a fraction of quote length. */
  maxErrorRatio: number;
}

export const DEFAULT_RESOLVE_PARAMS: ResolveParams = {
  version: "resolve/3",
  minQuoteSimilarity: 0.75,
  minFuzzyContext: 0.5,
  minExactContext: 0.5,
  minUniqueQuoteCp: 32,
  ambiguityMargin: 0.05,
  maxFuzzyQuoteCp: 256,
  maxErrorRatio: 0.25,
};

export type Evidence = "exact-quote+context" | "exact-quote-unique" | "exact-quote-weak-context" | "fuzzy-quote" | "point-context";

export interface Candidate {
  anchor: Anchor;
  /** Combined ranking score in [0, 1]; ranks candidates and detects ambiguity. Also reported as confidence. */
  score: number;
  quoteSimilarity: number;
  contextSimilarity: number;
  editDistance: number;
}

export type Resolution =
  | { status: "exact"; anchor: Anchor; locator: Locator }
  | { status: "relocated"; anchor: Anchor; locator: Locator; evidence: Evidence; confidence: number; fromRevision: string; params: ResolveParams }
  | { status: "suggested"; candidate: Candidate; locator: Locator; evidence: Evidence; confidence: number; fromRevision: string; params: ResolveParams }
  | { status: "ambiguous"; candidates: Candidate[]; params: ResolveParams }
  | { status: "orphaned"; reason: string; best: Candidate | null; params: ResolveParams };

/** True only for results that may be attached without asking the reader. */
export function restoresAutomatically(r: Resolution): r is Extract<Resolution, { status: "exact" | "relocated" }> {
  return r.status === "exact" || r.status === "relocated";
}

const cpCache = new WeakMap<CanonicalDocument, string[]>();
function cps(doc: CanonicalDocument): string[] {
  let a = cpCache.get(doc);
  if (!a) {
    a = Array.from(doc.text);
    cpCache.set(doc, a);
  }
  return a;
}

function commonSuffix(a: string[], b: string[]): number {
  let n = 0;
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
  return n;
}
function commonPrefix(a: string[], b: string[]): number {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n;
}

function editDistance(a: string[], b: string[]): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1), prev[j]! + 1, cur[j - 1]! + 1);
    prev = cur;
  }
  return prev[b.length]!;
}

/** All exact occurrences of `pattern` (code points) in `text`. */
function exactMatches(text: string[], pattern: string[]): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  if (pattern.length === 0) return out;
  outer: for (let i = 0; i + pattern.length <= text.length; i++) {
    for (let k = 0; k < pattern.length; k++) if (text[i + k] !== pattern[k]) continue outer;
    out.push([i, i + pattern.length]);
  }
  return out;
}

/** Sellers approximate substring matching: candidate [start, end) with edit distance ≤ k. */
function fuzzyMatches(text: string[], pattern: string[], k: number): Array<[number, number]> {
  const m = pattern.length;
  const n = text.length;
  let prev = new Int32Array(m + 1);
  let cur = new Int32Array(m + 1);
  for (let i = 0; i <= m; i++) prev[i] = i;
  const endDist = new Int32Array(n + 1).fill(m);
  for (let j = 1; j <= n; j++) {
    cur[0] = 0;
    const tj = text[j - 1];
    for (let i = 1; i <= m; i++) cur[i] = Math.min(prev[i - 1]! + (pattern[i - 1] === tj ? 0 : 1), prev[i]! + 1, cur[i - 1]! + 1);
    endDist[j] = cur[m]!;
    [prev, cur] = [cur, prev];
  }
  const out: Array<[number, number]> = [];
  const seen = new Set<string>();
  for (let e = 1; e <= n; e++) {
    const d = endDist[e]!;
    if (!(d <= k && d <= (endDist[e - 1] ?? m) && d <= (endDist[e + 1] ?? m))) continue;
    // Reverse DP from e to recover the best start.
    const lo = Math.max(0, e - m - k);
    let best = { start: e, dist: m };
    let row = new Int32Array(m + 1);
    let next = new Int32Array(m + 1);
    for (let i = 0; i <= m; i++) row[i] = i;
    for (let s = e - 1; s >= lo; s--) {
      next[0] = e - s;
      const ts = text[s];
      for (let i = 1; i <= m; i++) next[i] = Math.min(row[i - 1]! + (pattern[m - i] === ts ? 0 : 1), row[i]! + 1, next[i - 1]! + 1);
      if (next[m]! < best.dist || (next[m]! === best.dist && s < best.start)) best = { start: s, dist: next[m]! };
      [row, next] = [next, row];
    }
    const key = `${best.start}:${e}`;
    if (best.dist <= k && !seen.has(key)) {
      seen.add(key);
      out.push([best.start, e]);
    }
  }
  return out;
}

function snapToGraphemes(doc: CanonicalDocument, start: number, end: number): [number, number] {
  const b = graphemeBoundaries(doc);
  let s = start;
  let e = end;
  while (s > 0 && !b.has(s)) s--;
  while (e < indexOf(doc).cpLength && !b.has(e)) e++;
  return [s, e];
}

function score(q: number, p: number, s: number, prox: number): number {
  // Hypothesis-derived weights (quote 50, prefix 20, suffix 20, position 2), normalised.
  return (50 * q + 20 * p + 20 * s + 2 * prox) / 92;
}

function pickAmongDistinct(candidates: Candidate[], params: ResolveParams): { kind: "none" } | { kind: "ambiguous"; list: Candidate[] } | { kind: "one"; c: Candidate } {
  const sorted = [...candidates].sort((x, y) => y.score - x.score || x.editDistance - y.editDistance);
  const distinct: Candidate[] = [];
  for (const c of sorted) {
    const cEnd = c.anchor.end ?? c.anchor.start;
    const overlaps = distinct.some((d) => {
      const dEnd = d.anchor.end ?? d.anchor.start;
      return c.anchor.start === d.anchor.start || (c.anchor.start < dEnd && d.anchor.start < cEnd);
    });
    if (!overlaps) distinct.push(c);
  }
  if (distinct.length === 0) return { kind: "none" };
  if (distinct.length > 1 && distinct[0]!.score - distinct[1]!.score < params.ambiguityMargin) return { kind: "ambiguous", list: distinct };
  return { kind: "one", c: distinct[0]! };
}

function resolvePoint(loc: Locator, doc: CanonicalDocument, params: ResolveParams): Resolution {
  const text = cps(doc);
  const prefix = Array.from(loc.quote.prefix);
  const suffix = Array.from(loc.quote.suffix);
  const joined = [...prefix, ...suffix];
  const total = text.length;
  const hits = exactMatches(text, joined).map(([s]) => s + prefix.length).filter((p) => graphemeBoundaries(doc).has(p));
  const candidates = hits.map<Candidate>((p) => ({
    anchor: makeAnchor(doc, p, undefined, loc.anchor.side),
    score: score(1, 1, 1, total ? 1 - Math.abs(p / total - loc.progression) : 1),
    quoteSimilarity: 1,
    contextSimilarity: 1,
    editDistance: 0,
  }));
  if (joined.length === 0 || candidates.length === 0) {
    return { status: "orphaned", reason: "point context not found (point anchors are matched on exact prefix+suffix only)", best: null, params };
  }
  if (candidates.length > 1) return { status: "ambiguous", candidates, params };
  const c = candidates[0]!;
  return { status: "relocated", anchor: c.anchor, locator: makeLocator(doc, c.anchor), evidence: "point-context", confidence: c.score, fromRevision: loc.revisionHash, params };
}

export function resolveLocator(loc: Locator, doc: CanonicalDocument, params: ResolveParams = DEFAULT_RESOLVE_PARAMS): Resolution {
  const text = cps(doc);

  if (loc.revisionHash === doc.revisionHash) {
    const a = loc.anchor;
    const here = text.slice(a.start, a.end ?? a.start).join("");
    if (here === loc.quote.exact) return { status: "exact", anchor: a, locator: loc };
    return { status: "orphaned", reason: "same revision but quote does not match (corrupt locator)", best: null, params };
  }

  const exact = Array.from(loc.quote.exact);
  if (exact.length === 0) return resolvePoint(loc, doc, params);

  const prefix = Array.from(loc.quote.prefix);
  const suffix = Array.from(loc.quote.suffix);
  const total = text.length;

  const exactHits = exactMatches(text, exact);
  const raw = exactHits.length > 0 || exact.length > params.maxFuzzyQuoteCp
    ? exactHits
    : fuzzyMatches(text, exact, Math.floor(exact.length * params.maxErrorRatio));
  if (raw.length === 0) return { status: "orphaned", reason: "quote not found", best: null, params };

  const candidates: Candidate[] = raw.map(([s, e]) => {
    const [ss, ee] = snapToGraphemes(doc, s, e);
    // Similarity is computed on the snapped range, so widening a match never counts as exact.
    const found = text.slice(ss, ee);
    const dist = editDistance(exact, found);
    const before = text.slice(Math.max(0, ss - prefix.length), ss);
    const after = text.slice(ee, ee + suffix.length);
    const q = Math.max(0, 1 - dist / exact.length);
    const p = prefix.length ? commonSuffix(prefix, before) / prefix.length : 1;
    const sx = suffix.length ? commonPrefix(suffix, after) / suffix.length : 1;
    const prox = total ? 1 - Math.abs(ss / total - loc.progression) : 1;
    return { anchor: makeAnchor(doc, ss, ee, loc.anchor.side), score: score(q, p, sx, prox), quoteSimilarity: q, contextSimilarity: (p + sx) / 2, editDistance: dist };
  });

  const considered = candidates.filter((c) => c.quoteSimilarity >= params.minQuoteSimilarity);
  const pick = pickAmongDistinct(considered, params);
  if (pick.kind === "none") {
    const best = [...candidates].sort((x, y) => y.score - x.score)[0] ?? null;
    return { status: "orphaned", reason: `no candidate reaches quote similarity ${params.minQuoteSimilarity}`, best, params };
  }
  if (pick.kind === "ambiguous") return { status: "ambiguous", candidates: pick.list, params };

  const c = pick.c;
  const base = { fromRevision: loc.revisionHash, params, confidence: c.score };
  if (c.editDistance === 0) {
    const unique = exactHits.length === 1;
    if (c.contextSimilarity >= params.minExactContext) {
      return { status: "relocated", anchor: c.anchor, locator: makeLocator(doc, c.anchor), evidence: "exact-quote+context", ...base };
    }
    if (unique && exact.length >= params.minUniqueQuoteCp) {
      return { status: "relocated", anchor: c.anchor, locator: makeLocator(doc, c.anchor), evidence: "exact-quote-unique", ...base };
    }
    return { status: "suggested", candidate: c, locator: makeLocator(doc, c.anchor), evidence: "exact-quote-weak-context", ...base };
  }
  if (c.contextSimilarity < params.minFuzzyContext) {
    return { status: "orphaned", reason: `fuzzy candidate lacks context support (${c.contextSimilarity.toFixed(3)})`, best: c, params };
  }
  return { status: "suggested", candidate: c, locator: makeLocator(doc, c.anchor), evidence: "fuzzy-quote", ...base };
}
