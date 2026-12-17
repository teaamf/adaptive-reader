/**
 * Saved reading positions (R1). A position is saved as a *locator* (quote,
 * context and source hint), never as a bare offset, so it survives a new
 * revision of the document the same way annotations do (ADR-002): restored
 * automatically only when exact or confidently relocated, otherwise offered
 * to the reader as a suggestion. The caller must keep the saved position
 * until the reader has answered (or moved deliberately): replacing it with
 * the unconfirmed start position would lose the reader's place silently.
 */
import { graphemeBoundaries, type Locator, makeLocator } from "../anchors/anchor.js";
import { type Candidate, type Resolution, resolveLocator, restoresAutomatically } from "../anchors/resolve.js";
import { type CanonicalDocument, indexOf } from "../content/canonicalize.js";
import type { ReadingState } from "./types.js";

export interface SavedPosition {
  schema: "saved-position/1";
  docId: string;
  revisionHash: string;
  locator: Locator;
  configuration: string;
  savedAt: string;
}

export function savePosition(doc: CanonicalDocument, state: ReadingState, savedAt: string = new Date().toISOString()): SavedPosition {
  return { schema: "saved-position/1", docId: doc.docId, revisionHash: doc.revisionHash, locator: makeLocator(doc, state.progress), configuration: state.activeConfiguration, savedAt };
}

/**
 * How a suggestion was found, so the interface can word it honestly:
 * "candidate" = the best-scoring match of the saved quote or context;
 * "proportion" = no match at all, so the same relative position in the new text.
 */
export type SuggestionBasis = "candidate" | "proportion";

export type RestoredPosition =
  | { status: "exact" | "relocated"; at: number; resolution: Resolution }
  /** Not restored automatically. The reader starts at 0 and is asked; `suggestion` is where the place probably is. */
  | { status: "needs-confirmation"; at: 0; suggestion: number | null; basis: SuggestionBasis | null; candidates: number; resolution: Resolution }
  /** The saved position belongs to another document: ignore it. */
  | { status: "other-document"; at: 0 }
  /** The stored record does not have the shape of a saved position (corrupt storage, another schema): start at 0 (W1). */
  | { status: "unreadable"; at: 0 };

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const isStr = (x: unknown): x is string => typeof x === "string";
const isNum = (x: unknown): x is number => typeof x === "number";

/**
 * Structural check of a stored record. Values are checked later (`validPosition`, the progression guard);
 * this only makes sure the resolver will not throw on a missing or mistyped field. JSON turns NaN into
 * null, so a null progression is accepted here and handled as "no proportional guess".
 */
export function isSavedPosition(x: unknown): x is SavedPosition {
  if (!isObj(x) || x.schema !== "saved-position/1" || !isStr(x.docId) || !isStr(x.revisionHash) || !isStr(x.configuration)) return false;
  const l = x.locator;
  if (!isObj(l) || !isStr(l.revisionHash) || !(isNum(l.progression) || l.progression === null)) return false;
  const a = l.anchor, q = l.quote, h = l.sourceHint;
  if (!isObj(a) || !isNum(a.start) || !(a.end === undefined || a.end === null || isNum(a.end))) return false;
  if (!isObj(q) || !isStr(q.exact) || !isStr(q.prefix) || !isStr(q.suffix)) return false;
  return isObj(h) && isStr(h.href);
}

const best = (cs: readonly Candidate[]): Candidate | undefined => [...cs].sort((a, b) => b.score - a.score)[0];

export function restorePosition(saved: SavedPosition, doc: CanonicalDocument): RestoredPosition {
  // Stored records come from local storage: a broken structure must not stop the reader opening (W1).
  if (!isSavedPosition(saved)) return { status: "unreadable", at: 0 };
  if (saved.docId !== doc.docId) return { status: "other-document", at: 0 };
  const r = resolveLocator(saved.locator, doc);
  // Stored positions come from local storage and may be corrupt: an "exact" result must still be a valid
  // anchor position in this text (in range, on a grapheme boundary), or opening the reader would fail (V3).
  if (restoresAutomatically(r) && validPosition(doc, r.anchor.start)) return { status: r.status, at: r.anchor.start, resolution: r };
  // Ambiguous lists are not guaranteed to be ordered by score: pick the highest (it includes nearness to the saved progression).
  // Only matches the resolver itself considered plausible become suggestions; an orphaned result's "best" may be
  // below the acceptance thresholds, so it falls back to the proportional guess (V4).
  const c = r.status === "suggested" ? r.candidate : r.status === "ambiguous" ? best(r.candidates) : undefined;
  const candidates = r.status === "ambiguous" ? r.candidates.length : c ? 1 : 0;
  if (c) return { status: "needs-confirmation", at: 0, suggestion: c.anchor.start, basis: "candidate", candidates, resolution: r };
  const total = indexOf(doc).cpLength;
  const progression = saved.locator.progression;
  let approx = total > 0 && Number.isFinite(progression) ? Math.min(total - 1, Math.max(0, Math.round(progression * total))) : null;
  if (approx !== null) {
    const bounds = graphemeBoundaries(doc);
    while (approx > 0 && !bounds.has(approx)) approx--; // a valid anchor position, never inside a grapheme
  }
  return { status: "needs-confirmation", at: 0, suggestion: approx, basis: approx === null ? null : "proportion", candidates: 0, resolution: r };
}

function validPosition(doc: CanonicalDocument, at: number): boolean {
  return Number.isInteger(at) && at >= 0 && at <= indexOf(doc).cpLength && graphemeBoundaries(doc).has(at);
}
