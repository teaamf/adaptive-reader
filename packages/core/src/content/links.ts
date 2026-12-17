/**
 * What activating an internal link means for reading state.
 *
 * Explicit note semantics (DPUB-ARIA `doc-noteref` / `doc-backlink` /
 * `doc-footnote`, or the EPUB `epub:type` equivalents) decide first. Only a
 * document that carries *no* note markup at all falls back to the structural
 * heuristic, and every decision says which basis it used, so a misclassified
 * reciprocal reference can be traced.
 */
import type { DocumentStructure } from "./canonicalize.js";

export type LinkDecision =
  | { kind: "return"; basis: "markup" | "heuristic" }
  | { kind: "excursion"; excursion: "footnote" | "link"; start: number; end: number; basis: "markup" | "heuristic" }
  | { kind: "none"; reason: string };

const idOf = (href: string) => href.replace(/^#/, "");

export function hasNoteMarkup(s: DocumentStructure): boolean {
  return s.links.some((l) => l.role !== null) || Object.values(s.ids).some((i) => i.role !== null);
}

/**
 * @param linkIndex index into `structure.links` of the activated link
 * @param open      span of the excursion currently open (its target), if any
 */
export function classifyLink(s: DocumentStructure, linkIndex: number, open: { start: number; end?: number } | null): LinkDecision {
  const link = s.links[linkIndex];
  if (!link) return { kind: "none", reason: `no link #${linkIndex}` };
  const target = s.ids[idOf(link.href)];
  if (!target) return { kind: "none", reason: `unknown target ${link.href}` };

  if (hasNoteMarkup(s)) {
    if (link.role === "backlink") return open ? { kind: "return", basis: "markup" } : { kind: "excursion", excursion: "link", start: target.start, end: target.end, basis: "markup" };
    const note = link.role === "noteref" || target.role === "note";
    return { kind: "excursion", excursion: note ? "footnote" : "link", start: target.start, end: target.end, basis: "markup" };
  }

  // Fallback heuristic (no note markup anywhere): a link whose target contains a link back to the
  // open excursion is a back-link. This can misread unrelated reciprocal references.
  if (open) {
    const back = s.links.some((l) => {
      const dest = s.ids[idOf(l.href)];
      return target.start <= l.start && l.end <= target.end && dest?.start === open.start && dest.end === (open.end ?? open.start);
    });
    if (back) return { kind: "return", basis: "heuristic" };
  }
  return { kind: "excursion", excursion: /^#?fn/.test(link.href) ? "footnote" : "link", start: target.start, end: target.end, basis: "heuristic" };
}
