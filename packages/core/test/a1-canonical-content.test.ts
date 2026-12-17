// A1 (ADR-001): stable revision hashes and a source map that round-trips.
import { describe, expect, it } from "vitest";
import { canonicalToSource, CodePointIndex, indexOf, ingestHtml, resolveDomPath } from "../src/index.js";
import { fixture, ingestFixture, parseHtml } from "./helpers.js";

const normalizedCounts: Record<string, number> = {};

describe("A1 canonical content and revisions", () => {
  it("importing the same file twice yields the same revision hash", async () => {
    const a = await ingestFixture("multilingual/rev1.html");
    const b = await ingestFixture("multilingual/rev1.html");
    expect(a.revisionHash).toBe(b.revisionHash);
    expect(a.sourcePackageHash).toBe(b.sourcePackageHash);
    expect(a.revisionHash).toMatch(/^[0-9a-f]{64}$/);
    expect(a.sourceHashBasis).toBe("bytes");
  });

  it("hashes the original bytes: a BOM changes the package hash but not the canonical text", async () => {
    const plain = new TextEncoder().encode("<p>Same text.</p>");
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...plain]);
    const a = await ingestHtml({ docId: "x", href: "x", parse: parseHtml, source: plain });
    const b = await ingestHtml({ docId: "x", href: "x", parse: parseHtml, source: withBom });
    expect(a.revisionHash).toBe(b.revisionHash);
    expect(a.sourcePackageHash).not.toBe(b.sourcePackageHash);
    await expect(ingestHtml({ docId: "x", href: "x", parse: parseHtml, source: new Uint8Array([0x3c, 0x70, 0x3e, 0xff]) })).rejects.toThrow();
  });

  it("maps a normalisation sequence split across two text nodes (base in one element, mark in the next)", async () => {
    const source = "<p>Caf<b>e</b><i>́</i> noir</p>";
    const doc = await ingestHtml({ docId: "x", href: "x", parse: parseHtml, source });
    expect(doc.text).toBe("Café noir");
    const dom = parseHtml(source);
    const seg = doc.sourceMap.find((s) => s.kind === "normalized")!;
    expect(seg).toBeDefined();
    expect(Array.from(doc.text).slice(seg.cpStart, seg.cpEnd).join("")).toBe("é");
    // The segment starts in <b>'s text node and ends in <i>'s: a valid two-node DOM range for M4.
    expect(seg.start.path).toMatch(/b\[1\]\/text\(\)\[1\]$/);
    expect(seg.end.path).toMatch(/i\[1\]\/text\(\)\[1\]$/);
    expect(resolveDomPath(dom, seg.start.path)!.nodeValue!.slice(seg.start.u16)).toBe("e");
    expect(resolveDomPath(dom, seg.end.path)!.nodeValue!.slice(0, seg.end.u16)).toBe("́");
    // Code points either side still map exactly.
    expect(canonicalToSource(doc, 2).point).toMatchObject({ u16: 2 });
    expect(canonicalToSource(doc, 3).point).toBeNull();
  });

  it("keeps a grapheme cluster split across elements as one grapheme (ZWJ emoji across <span>s)", async () => {
    const doc = await ingestHtml({ docId: "x", href: "x", parse: parseHtml, source: "<p>A <span>\u{1F468}‍</span><span>\u{1F469}</span> B</p>" });
    expect(doc.text).toBe("A \u{1F468}‍\u{1F469} B");
    const { makeAnchor, AnchorError } = await import("../src/index.js");
    expect(() => makeAnchor(doc, 2, 4)).toThrow(AnchorError); // would split the ZWJ sequence
    expect(() => makeAnchor(doc, 2, 5)).not.toThrow();
  });

  it("a different revision yields a different hash", async () => {
    const a = await ingestFixture("multilingual/rev1.html");
    const b = await ingestFixture("multilingual/rev2.html");
    expect(a.revisionHash).not.toBe(b.revisionHash);
  });

  it("canonical text is NFC; NFD and NFC sources give identical canonical text", async () => {
    const doc = await ingestFixture("multilingual/rev1.html");
    expect(doc.text).toBe(doc.text.normalize("NFC"));
    const nfd = await ingestHtml({ docId: "x", href: "x", parse: parseHtml, source: "<p>élève Ça</p>" });
    const nfc = await ingestHtml({ docId: "x", href: "x", parse: parseHtml, source: "<p>élève Ça</p>" });
    expect(nfd.text).toBe("élève Ça");
    expect(nfd.revisionHash).toBe(nfc.revisionHash);
    expect(nfd.sourcePackageHash).not.toBe(nfc.sourcePackageHash);
  });

  it("applies the whitespace, exclusion and block rules of canon-html/1", async () => {
    const doc = await ingestFixture("multilingual/rev1.html");
    expect(doc.text).not.toContain("this script text");
    expect(doc.text).not.toContain("Hidden text");
    expect(doc.text).not.toContain("p { margin");
    expect(doc.text).toContain("Softhyphen and non breaking spaces, plus tabs and line breaks,\nand an explicit break.");
    expect(doc.text).toContain("She was very curious, and ran after the rabbit.");
    expect(doc.text).toContain("The deeply nested inline elements should read as one sentence.");
    expect(doc.text.startsWith("The Rabbit Hole Fixture\n\nAlice")).toBe(true);
    expect(doc.text).not.toMatch(/\n{3,}| {2,}/);
  });

  it("keeps emoji sequences, combining marks and RTL text intact", async () => {
    const doc = await ingestFixture("multilingual/rev1.html");
    expect(doc.text).toContain("\u{1F468}‍\u{1F469}‍\u{1F467}");
    expect(doc.text).toContain("\u{1F44B}\u{1F3FD}");
    expect(doc.text).toContain("\u{1F1F5}\u{1F1F9}");
    expect(doc.text).toContain("مرحبا بالعالم. هذا نص عربي مع كلمة English ورقم 2026 في الوسط.");
    expect(doc.text).toContain("tiếng Việt");
  });

  it("the source map covers every code point contiguously", async () => {
    const doc = await ingestFixture("multilingual/rev1.html");
    const len = indexOf(doc).cpLength;
    let expected = 0;
    for (const seg of doc.sourceMap) {
      expect(seg.cpStart).toBe(expected);
      expect(seg.cpEnd).toBeGreaterThan(seg.cpStart);
      expected = seg.cpEnd;
    }
    expect(expected).toBe(len);
  });

  it.each(["multilingual/rev1.html", "multilingual/rev2.html"])("round-trips canonical → source → canonical (%s)", async (name) => {
    const doc = await ingestFixture(name);
    const dom = parseHtml(fixture(name));
    const idx = indexOf(doc);
    let normalizedSegments = 0;
    for (const seg of doc.sourceMap) {
      const canon = idx.slice(seg.cpStart, seg.cpEnd);
      if (seg.kind === "synthetic") {
        expect(canon).toMatch(/^\n+$/);
        continue;
      }
      expect(seg.start.path).toBe(seg.end.path); // v1 never maps one segment across nodes in this corpus
      const node = resolveDomPath(dom, seg.start.path);
      expect(node?.nodeType, seg.start.path).toBe(3);
      const source = (node!.nodeValue ?? "").slice(seg.start.u16, seg.end.u16);
      if (seg.kind === "text") expect(source).toBe(canon);
      if (seg.kind === "whitespace") expect(source).toMatch(/^[\t\n\f\r ]+$/);
      if (seg.kind === "normalized") {
        normalizedSegments++;
        expect(source.normalize("NFC")).toBe(canon);
        expect(source).not.toBe(canon);
      }
    }
    // Both revisions contain decomposed stacked marks and Vietnamese (#p-combining);
    // rev1 additionally has NFD French (#p-fr), which rev2 writes precomposed.
    normalizedCounts[name] = normalizedSegments;
    expect(normalizedSegments).toBeGreaterThan(0);
  });

  it("rev1 has more normalised segments than rev2 (the NFD French paragraph)", () => {
    expect(normalizedCounts["multilingual/rev1.html"]).toBe(normalizedCounts["multilingual/rev2.html"]! + 4); // é, è (élève), Ç (Ça), è (très)
  });

  it("maps individual code points back to exact source offsets, including after astral characters", async () => {
    const name = "multilingual/rev1.html";
    const doc = await ingestFixture(name);
    const dom = parseHtml(fixture(name));
    const idx = indexOf(doc);
    const target = Array.from(doc.text.slice(0, doc.text.indexOf("today."))).length;
    const { point } = canonicalToSource(doc, target);
    expect(point).not.toBeNull();
    const node = resolveDomPath(dom, point!.path)!;
    expect((node.nodeValue ?? "").slice(point!.u16, point!.u16 + 6)).toBe("today.");
    expect(idx.slice(target, target + 6)).toBe("today.");
  });

  it("records element ids and internal links in canonical coordinates", async () => {
    const doc = await ingestFixture("multilingual/rev1.html");
    const idx = indexOf(doc);
    const link = doc.structure.links.find((l) => l.href === "#fn1")!;
    expect(idx.slice(link.start, link.end)).toBe("ran");
    const fn = doc.structure.ids.fn1!;
    expect(idx.slice(fn.start, fn.end)).toBe("Footnote one: the rabbit was late. Return");
    const back = doc.structure.links.find((l) => l.href === "#ref1")!;
    expect(idx.slice(back.start, back.end)).toBe("Return");
    expect(doc.structure.ids.ref1).toEqual({ start: link.start, end: link.end, role: "noteref" });
    // DPUB-ARIA note semantics are carried from markup.
    expect([link.role, back.role, fn.role]).toEqual(["noteref", "backlink", "note"]);
    // Normalisation-shifted coordinates stay exact: the NFD French paragraph.
    expect(idx.slice(doc.structure.ids["p-fr"]!.start, doc.structure.ids["p-fr"]!.end)).toBe("Où est l'élève ? Ça va très bien, merci.");
    expect(doc.structure.ids["p-hidden"]).toBeUndefined();
  });

  it("CodePointIndex converts between code points and UTF-16 and rejects surrogate interiors", () => {
    const idx = new CodePointIndex("a\u{1F600}b");
    expect(idx.cpLength).toBe(3);
    expect(idx.toU16(2)).toBe(3);
    expect(idx.fromU16(3)).toBe(2);
    expect(() => idx.fromU16(2)).toThrow(RangeError);
  });
});
