// R1-4: saved reading positions. A saved place is restored automatically only when exact or confidently
// relocated (ADR-002); otherwise the reader is asked, and the suggestion is the best available, never just
// the first occurrence. Expected values come from the fixture text (string search), not from the resolver.
import { describe, expect, it } from "vitest";
import {
  type CanonicalDocument, graphemeBoundaries, indexOf, ingestHtml, makeAnchor, isSavedPosition, type ReadingState, restorePosition, type SavedPosition, savePosition,
} from "../src/index.js";
import { cpOffsetOf, ingestFixture, parseHtml } from "./helpers.js";

const stateAt = (doc: CanonicalDocument, at: number) => ({ progress: makeAnchor(doc, at), activeConfiguration: "phrase" }) as unknown as ReadingState;
const textAt = (doc: CanonicalDocument, at: number, n: number) => indexOf(doc).slice(at, at + n);

describe("savePosition", () => {
  it("records document, revision, configuration and a point locator", async () => {
    const doc = await ingestFixture("multilingual/rev1.html");
    const at = cpOffsetOf(doc, "Où est");
    const saved = savePosition(doc, stateAt(doc, at), "2026-11-18T00:00:00.000Z");
    expect(saved).toMatchObject({ schema: "saved-position/1", docId: doc.docId, revisionHash: doc.revisionHash, configuration: "phrase", savedAt: "2026-11-18T00:00:00.000Z" });
    expect(saved.locator.anchor.start).toBe(at);
  });
});

describe("restorePosition", () => {
  it("same revision: exact, at the saved offset", async () => {
    const doc = await ingestFixture("multilingual/rev1.html");
    const at = cpOffsetOf(doc, "Stacked marks");
    expect(restorePosition(savePosition(doc, stateAt(doc, at)), doc)).toMatchObject({ status: "exact", at });
  });

  it("new revision, unchanged passage moved by an insertion: relocated to the same text", async () => {
    const r1 = await ingestFixture("multilingual/rev1.html");
    const r2 = await ingestFixture("multilingual/rev2.html");
    const res = restorePosition(savePosition(r1, stateAt(r1, cpOffsetOf(r1, "Où est"))), r2);
    expect(res).toMatchObject({ status: "relocated", at: cpOffsetOf(r2, "Où est") });
  });

  it("new revision, the place's sentence was edited: never restored automatically; the reader is asked", async () => {
    const r1 = await ingestFixture("multilingual/rev1.html");
    const r2 = await ingestFixture("multilingual/rev2.html");
    const saved = savePosition(r1, stateAt(r1, cpOffsetOf(r1, "wooden")));
    const res = restorePosition(saved, r2);
    expect(res.status).toBe("needs-confirmation");
    expect(res.at).toBe(0); // the reader starts at the beginning until they choose
    if (res.status !== "needs-confirmation") return;
    // No match for the place's context: the suggestion is the same proportion of the new text, on a valid boundary.
    expect(res.basis).toBe("proportion");
    const total = indexOf(r2).cpLength;
    const target = Math.round(saved.locator.progression * total);
    expect(res.suggestion).not.toBeNull();
    expect(graphemeBoundaries(r2).has(res.suggestion!)).toBe(true);
    expect(target - res.suggestion!).toBeGreaterThanOrEqual(0);
    expect(target - res.suggestion!).toBeLessThan(8); // snapped back at most one grapheme cluster
  });

  it("ambiguous context: suggests the best-scoring match (nearest to where the reader was), not the first occurrence", async () => {
    const block = "The same long refrain repeats here, word for word, so that local context cannot tell the copies apart.";
    const html = (intro: string) => `<body><p>${intro}</p><p>${block}</p><p>Interlude text between the copies.</p><p>${block}</p><p>Closing words.</p></body>`;
    const a = await ingestHtml({ docId: "song", href: "a.html", source: html("First version of the opening."), parse: parseHtml });
    const b = await ingestHtml({ docId: "song", href: "b.html", source: html("A rewritten and somewhat longer opening for the second version."), parse: parseHtml });
    const offset = 40; // inside the block, far from its edges, so prefix and suffix lie within the repeated text
    const savedAt = cpOffsetOf(a, block, 1) + offset; // the reader was in the SECOND copy
    const res = restorePosition(savePosition(a, stateAt(a, savedAt)), b);
    expect(res.status).toBe("needs-confirmation");
    if (res.status !== "needs-confirmation") return;
    expect(res.basis).toBe("candidate");
    expect(res.candidates).toBe(2);
    expect(res.suggestion).toBe(cpOffsetOf(b, block, 1) + offset); // the second copy in the new revision
    expect(res.suggestion).not.toBe(cpOffsetOf(b, block, 0) + offset);
  });

  it("ambiguous context with three copies: the reader in the middle copy gets the middle one (not first, not last)", async () => {
    const block = "A refrain that repeats exactly, word for word, three times in this little document, end of refrain.";
    const html = (intro: string) => `<body><p>${intro}</p><p>${block}</p><p>One.</p><p>${block}</p><p>Two.</p><p>${block}</p><p>End.</p></body>`;
    const a = await ingestHtml({ docId: "three", href: "a.html", source: html("Opening."), parse: parseHtml });
    const b = await ingestHtml({ docId: "three", href: "b.html", source: html("A different, longer opening line."), parse: parseHtml });
    const offset = 40;
    const res = restorePosition(savePosition(a, stateAt(a, cpOffsetOf(a, block, 1) + offset)), b);
    expect(res).toMatchObject({ status: "needs-confirmation", basis: "candidate", candidates: 3, suggestion: cpOffsetOf(b, block, 1) + offset });
  });

  it("a corrupt stored position (out of range, inside a grapheme, non-finite progression) is never trusted", async () => {
    const doc = await ingestFixture("multilingual/rev1.html");
    const good = savePosition(doc, stateAt(doc, cpOffsetOf(doc, "Stacked marks")));
    const total = indexOf(doc).cpLength;
    const outOfRange = { ...good, locator: { ...good.locator, anchor: { ...good.locator.anchor, start: total + 50 } } };
    expect(restorePosition(outOfRange, doc).status).toBe("needs-confirmation");
    const family = cpOffsetOf(doc, "\u{1F468}");
    const inside = { ...good, locator: { ...good.locator, anchor: { ...good.locator.anchor, start: family + 1 }, quote: { ...good.locator.quote, exact: "" } } };
    expect(graphemeBoundaries(doc).has(family + 1)).toBe(false);
    expect(restorePosition(inside, doc).status).toBe("needs-confirmation");
    const nan = { ...outOfRange, locator: { ...outOfRange.locator, progression: Number.NaN } };
    const res = restorePosition(nan, doc);
    expect(res).toMatchObject({ status: "needs-confirmation", suggestion: null, basis: null });
  });

  it("a stored record with a broken structure is unreadable, never a crash (W1)", async () => {
    const doc = await ingestFixture("multilingual/rev1.html");
    const good = savePosition(doc, stateAt(doc, cpOffsetOf(doc, "Stacked marks")));
    expect(isSavedPosition(JSON.parse(JSON.stringify(good)))).toBe(true);
    const l = good.locator;
    const broken: unknown[] = [
      null, "text", [good], { ...good, schema: "saved-position/2" }, { ...good, locator: null },
      { ...good, locator: { ...l, quote: undefined } }, { ...good, locator: { ...l, anchor: null } },
      { ...good, locator: { ...l, quote: { ...l.quote, exact: 7 } } }, { ...good, locator: { ...l, sourceHint: undefined } },
      { ...good, locator: { ...l, anchor: { ...l.anchor, start: "12" } } }, { ...good, docId: undefined },
    ];
    for (const x of broken) {
      expect(isSavedPosition(x)).toBe(false);
      expect(restorePosition(x as SavedPosition, doc)).toEqual({ status: "unreadable", at: 0 });
    }
    // JSON stores NaN as null: that record is still readable, with no proportional guess (V3).
    const nulled = JSON.parse(JSON.stringify({ ...good, revisionHash: "older", locator: { ...l, revisionHash: "older", quote: { exact: "", prefix: "no such text anywhere at all here", suffix: "nor here either, not at all, no" }, progression: Number.NaN } }));
    expect(isSavedPosition(nulled)).toBe(true);
    expect(restorePosition(nulled, doc)).toMatchObject({ status: "needs-confirmation", suggestion: null });
  });

  it("a deleted identical copy relocates only to identical text", async () => {
    const r1 = await ingestFixture("multilingual/rev1.html");
    const r2 = await ingestFixture("multilingual/rev2.html");
    const at = cpOffsetOf(r1, "The rabbit ran down the hole.", 0); // p-repeat-a, deleted in rev2
    const res = restorePosition(savePosition(r1, stateAt(r1, at)), r2);
    if (res.status === "exact" || res.status === "relocated") {
      expect(textAt(r2, res.at, 29)).toBe(textAt(r1, at, 29));
    } else {
      expect(res.status).toBe("needs-confirmation");
    }
  });

  it("a position saved for another document is ignored", async () => {
    const r1 = await ingestFixture("multilingual/rev1.html");
    const other = await ingestHtml({ docId: "other", href: "o.html", source: "<body><p>Other.</p></body>", parse: parseHtml });
    expect(restorePosition(savePosition(r1, stateAt(r1, 10)), other)).toEqual({ status: "other-document", at: 0 });
  });
});
