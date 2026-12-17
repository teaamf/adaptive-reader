// A2 (ADR-002): typed locator resolution across revisions; never attach to the wrong passage.
import { describe, expect, it } from "vitest";
import { anchorText, AnchorError, ingestHtml, makeAnchor, makeLocator, resolveLocator, restoresAutomatically, type CanonicalDocument } from "../src/index.js";
import { cpOffsetOf, ingestFixture, parseHtml } from "./helpers.js";

async function docs() {
  return { r1: await ingestFixture("multilingual/rev1.html"), r2: await ingestFixture("multilingual/rev2.html") };
}

function highlight(doc: CanonicalDocument, text: string, occurrence = 0) {
  const start = cpOffsetOf(doc, text, occurrence);
  return makeLocator(doc, makeAnchor(doc, start, start + Array.from(text).length));
}

describe("A2 anchors and locators", () => {
  it("resolves exactly within the same revision", async () => {
    const { r1 } = await docs();
    const loc = highlight(r1, "very curious");
    const res = resolveLocator(loc, r1);
    expect(res.status).toBe("exact");
    if (res.status === "exact") expect(anchorText(r1, res.anchor)).toBe("very curious");
  });

  it("relocates unchanged text whose offset shifted after an insertion", async () => {
    const { r1, r2 } = await docs();
    const loc = highlight(r1, "She was very curious, and ran after the rabbit.");
    const res = resolveLocator(loc, r2);
    expect(res.status).toBe("relocated");
    if (res.status === "relocated") {
      expect(res.evidence).toBe("exact-quote+context");
      expect(res.anchor.start).not.toBe(loc.anchor.start);
      expect(anchorText(r2, res.anchor)).toBe("She was very curious, and ran after the rabbit.");
      expect(res.locator.revisionHash).toBe(r2.revisionHash);
    }
  });

  it("relocates text whose source changed from NFD to NFC", async () => {
    const { r1, r2 } = await docs();
    const res = resolveLocator(highlight(r1, "Ça va très bien"), r2);
    expect(res.status).toBe("relocated");
    if (res.status === "relocated") expect(anchorText(r2, res.anchor)).toBe("Ça va très bien");
  });

  it("suggests (never auto-restores) an edited sentence found by fuzzy match", async () => {
    const { r1, r2 } = await docs();
    const res = resolveLocator(highlight(r1, "The cat sat quietly on the old wooden fence."), r2);
    expect(res.status).toBe("suggested");
    expect(restoresAutomatically(res)).toBe(false);
    if (res.status === "suggested") {
      expect(res.evidence).toBe("fuzzy-quote");
      expect(res.confidence).toBeGreaterThan(0);
      expect(res.confidence).toBeLessThan(1);
      expect(res.candidate.editDistance).toBeGreaterThan(0);
      expect(anchorText(r2, res.candidate.anchor)).toBe("The cat sat quietly on the old painted fence.");
    }
  });

  it("never auto-attaches to a similar but unrelated passage when the original was deleted", async () => {
    const before = await ingestHtml({ docId: "d", href: "d", parse: parseHtml, source:
      "<p>Chapter one begins here.</p><p>The wooden door was closed.</p><p>Much later, in another room entirely:</p><p>The painted door was closed.</p><p>The end.</p>" });
    const after = await ingestHtml({ docId: "d", href: "d", parse: parseHtml, source:
      "<p>Chapter one begins here.</p><p>Much later, in another room entirely:</p><p>The painted door was closed.</p><p>The end.</p>" });
    const res = resolveLocator(highlight(before, "The wooden door was closed."), after);
    expect(restoresAutomatically(res)).toBe(false);
    expect(["suggested", "orphaned"]).toContain(res.status);
  });

  it("suggests rather than restores a short exact quote whose context has gone", async () => {
    const before = await ingestHtml({ docId: "d", href: "d", parse: parseHtml, source: "<p>Alpha beta gamma delta epsilon zeta.</p><p>Later: the key.</p>" });
    const after = await ingestHtml({ docId: "d", href: "d", parse: parseHtml, source: "<p>Completely rewritten opening with the key inside it.</p>" });
    const res = resolveLocator(highlight(before, "the key"), after);
    expect(res.status).toBe("suggested");
    if (res.status === "suggested") expect(res.evidence).toBe("exact-quote-weak-context");
  });

  it("relocates point anchors (reading positions) by their surrounding context", async () => {
    const { r1, r2 } = await docs();
    const p = cpOffsetOf(r1, "curious, and ran");
    const loc = makeLocator(r1, makeAnchor(r1, p));
    expect(loc.quote.exact).toBe("");
    expect(loc.quote.prefix.endsWith("She was very ")).toBe(true);
    const res = resolveLocator(loc, r2);
    expect(res.status).toBe("relocated");
    if (res.status === "relocated") {
      expect(res.evidence).toBe("point-context");
      expect(res.anchor.end).toBeUndefined();
      expect(res.anchor.start).toBe(cpOffsetOf(r2, "curious, and ran"));
    }
  });

  it("reports ambiguity for a point anchor inside a repeated passage", async () => {
    const { r1, r2 } = await docs();
    const p = cpOffsetOf(r1, "down the hole.", 1);
    const res = resolveLocator(makeLocator(r1, makeAnchor(r1, p)), r2);
    expect(["ambiguous", "orphaned"]).toContain(res.status);
    expect(restoresAutomatically(res)).toBe(false);
  });

  it("does not relocate a short fuzzy match that lacks context support", async () => {
    const { r1 } = await docs();
    // Build a locator for text that only exists, with two edits, somewhere unrelated.
    const loc = highlight(r1, "very curious");
    const forged = { ...loc, revisionHash: "0".repeat(64), quote: { exact: "verb curios", prefix: "zzzzzzzz", suffix: "qqqqqqqq" } };
    const res = resolveLocator(forged, r1);
    expect(res.status).toBe("orphaned");
  });

  it("orphans a highlight whose passage was deleted", async () => {
    const { r1, r2 } = await docs();
    const res = resolveLocator(highlight(r1, "This paragraph exists only in the first revision"), r2);
    expect(res.status).toBe("orphaned");
  });

  it("reports ambiguity for repeated passages instead of choosing one", async () => {
    const { r1, r2 } = await docs();
    // Highlight the middle copy (p-repeat-b) in rev 1; rev 2 deleted the first copy.
    const loc = highlight(r1, "The rabbit ran down the hole.", 1);
    const res = resolveLocator(loc, r2);
    expect(res.status).toBe("ambiguous");
    if (res.status === "ambiguous") {
      expect(res.candidates.length).toBeGreaterThanOrEqual(2);
      for (const c of res.candidates) expect(anchorText(r2, c.anchor)).toBe("The rabbit ran down the hole.");
    }
  });

  it("disambiguates a repeated passage when its context is unique", async () => {
    const { r1, r2 } = await docs();
    // The last copy (p-repeat-c) is followed by unique Portuguese text in both revisions.
    const res = resolveLocator(highlight(r1, "The rabbit ran down the hole.", 2), r2);
    expect(res.status).toBe("relocated");
    if (res.status === "relocated") {
      expect(r2.text.slice(0, res.anchor.end).endsWith("The rabbit ran down the hole.")).toBe(true);
      const after = Array.from(r2.text).slice(res.anchor.end, res.anchor.end! + 4).join("");
      expect(after).toBe("\n\nA ");
    }
  });

  it("rejects anchors that would split an emoji or a combining sequence", async () => {
    const { r1 } = await docs();
    const family = cpOffsetOf(r1, "\u{1F468}‍\u{1F469}");
    expect(() => makeAnchor(r1, family + 1, family + 3)).toThrow(AnchorError);
    // Canonical text is NFC: a + U+0300 + U+0323 becomes U+1EA1 (ạ) + U+0300, two code points, one grapheme.
    const stackedNfc = "ạ̀".normalize("NFC");
    expect(Array.from(stackedNfc)).toHaveLength(2);
    const stacked = cpOffsetOf(r1, stackedNfc);
    expect(() => makeAnchor(r1, stacked, stacked + 1)).toThrow(AnchorError);
    expect(() => makeAnchor(r1, stacked, stacked + 2)).not.toThrow();
  });

  it("handles anchors at the very start and end of the text", async () => {
    const { r1, r2 } = await docs();
    const len = Array.from(r1.text).length;
    const first = makeLocator(r1, makeAnchor(r1, 0, 3));
    const last = makeLocator(r1, makeAnchor(r1, len - 7, len));
    expect(resolveLocator(first, r1).status).toBe("exact");
    expect(resolveLocator(last, r1).status).toBe("exact");
    const moved = resolveLocator(last, r2);
    expect(moved.status).toBe("relocated");
  });
});
