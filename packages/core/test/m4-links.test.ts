// M4 review: footnote/back-link semantics come from DPUB-ARIA markup; the structural heuristic is only a fallback.
import { describe, expect, it } from "vitest";
import { classifyLink, hasNoteMarkup, ingestHtml } from "../src/index.js";
import { ingestFixture, parseHtml } from "./helpers.js";

const ingest = (body: string) => ingestHtml({ docId: "t", href: "t.html", source: `<html><body>${body}</body></html>`, parse: parseHtml });
const linkAt = (doc: Awaited<ReturnType<typeof ingest>>, href: string, n = 0) => doc.structure.links.map((l, i) => [l, i] as const).filter(([l]) => l.href === href)[n]![1];

describe("link classification", () => {
  it("uses doc-noteref / doc-backlink from the fixture", async () => {
    const doc = await ingestFixture("multilingual/rev1.html");
    expect(hasNoteMarkup(doc.structure)).toBe(true);
    const ref = classifyLink(doc.structure, linkAt(doc, "#fn1"), null);
    expect(ref).toMatchObject({ kind: "excursion", excursion: "footnote", basis: "markup" });
    const fn = doc.structure.ids.fn1!;
    expect(classifyLink(doc.structure, linkAt(doc, "#ref1"), fn)).toEqual({ kind: "return", basis: "markup" });
  });

  it("does not misread a reciprocal cross-reference as a return when markup exists", async () => {
    // Two sections that link to each other; neither link is a back-link.
    const doc = await ingest(`
      <p id="a">See <a href="#b">section B</a>.</p>
      <p id="b">Compare <a href="#a">section A</a>.</p>
      <p>Note<a href="#n1" role="doc-noteref">1</a></p>
      <aside id="n1" role="doc-footnote"><p>A note.</p></aside>`);
    const b = doc.structure.ids.b!;
    // Inside the excursion to B, following B's link to A is a new excursion, not a return.
    expect(classifyLink(doc.structure, linkAt(doc, "#a"), b)).toMatchObject({ kind: "excursion", excursion: "link", basis: "markup" });
  });

  it("the same document without any note markup falls back to the heuristic, and says so", async () => {
    const doc = await ingest(`
      <p id="a">See <a href="#b">section B</a>.</p>
      <p id="b">Compare <a href="#a">section A</a>.</p>`);
    expect(hasNoteMarkup(doc.structure)).toBe(false);
    // Documented limitation: the reciprocal link is read as a return.
    expect(classifyLink(doc.structure, linkAt(doc, "#a"), doc.structure.ids.b!)).toEqual({ kind: "return", basis: "heuristic" });
  });

  it("recognises epub:type equivalents", async () => {
    const doc = await ingest(`<p>x<a href="#e1" epub:type="noteref">1</a></p><aside id="e1" epub:type="footnote"><p>Note <a href="#z" epub:type="backlink">back</a></p></aside><p id="z">z</p>`);
    expect(doc.structure.links.map((l) => l.role)).toEqual(["noteref", "backlink"]);
    expect(doc.structure.ids.e1!.role).toBe("note");
  });
});
