// R1.1: real documents. Provenance is verified, import is safe, structure and chapters are kept.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  type CanonicalDocument, chapterLayer, chapters, indexOf, ingestHtml, ingestText, paragraphLayer, phraseLayer, sentenceLayer, wordLayer,
} from "../src/index.js";
import { parseHtml } from "./helpers.js";

const root = fileURLToPath(new URL("../../../corpus/", import.meta.url));
interface Entry { id: string; file: string; format: string; sha256: string; language: string; import: { contentRoot?: string; exclude?: string[]; blocks?: Record<string, never> } }
const manifest = JSON.parse(readFileSync(root + "manifest.json", "utf8")) as { documents: Entry[] };
// A distribution may leave corpus files out (the public one has no PLOS publisher page); test what is present.
manifest.documents = manifest.documents.filter((e) => existsSync(root + e.file));
const hasPlos = manifest.documents.some((e) => e.id === "plos-rsvp");
const bytes = (e: Entry) => new Uint8Array(readFileSync(root + e.file));

async function load(e: Entry): Promise<CanonicalDocument> {
  const source = bytes(e);
  return e.format === "text/plain"
    ? ingestText({ docId: e.id, href: e.file, source, parse: parseHtml, language: e.language })
    : ingestHtml({ docId: e.id, href: e.file, source, parse: parseHtml, ...e.import });
}

const docs: Record<string, CanonicalDocument> = {};
beforeAll(async () => {
  for (const e of manifest.documents) docs[e.id] = await load(e);
}, 60_000);

describe("provenance", () => {
  it.each(manifest.documents.map((e) => [e.id, e] as const))("%s matches its recorded SHA-256", (_, e) => {
    expect(createHash("sha256").update(bytes(e)).digest("hex")).toBe(e.sha256);
    expect(docs[e.id]!.sourcePackageHash).toBe(e.sha256); // the canonical document points at the exact file
  });
});

describe("chapters", () => {
  const titles = (id: string) => chapters(docs[id]!).map((c) => c.title);

  it("Alice: twelve chapters between the Gutenberg front and back matter", () => {
    const t = titles("alice");
    expect(t.filter((x) => /^CHAPTER [IVX]+\./.test(x))).toHaveLength(12);
    expect(t.find((x) => x.startsWith("CHAPTER I.")) ).toMatch(/Rabbit-Hole/);
    expect(t.at(-1)).toMatch(/PROJECT GUTENBERG/); // the licence is its own, clearly named chapter
  });

  it("Alice as plain text: the same twelve chapters, detected without markup", () => {
    expect(titles("alice-txt").filter((x) => /^CHAPTER [IVX]+\./.test(x))).toHaveLength(12);
    expect(docs["alice-txt"]!.import).toMatchObject({ format: "text/plain", derivation: "text-to-html/1" });
  });

  it("Sherlock Holmes: twelve stories at h2; their numbered parts (h3) stay inside", () => {
    const t = titles("sherlock");
    expect(t.filter((x) => /^[IVX]+\. /.test(x))).toHaveLength(12);
    expect(t).toContain("I. A SCANDAL IN BOHEMIA");
    expect(docs.sherlock!.structure.blocks.some((b) => b.kind === "heading" && b.level === 3)).toBe(true);
  });

  it("O Mandarim: prologue and numbered chapters; Portuguese text intact", () => {
    const t = titles("mandarim");
    expect(t.some((x) => /PROLOGO/i.test(x))).toBe(true);
    expect(t.filter((x) => /^[IVX]+$/.test(x)).length).toBeGreaterThanOrEqual(7);
    expect(docs.mandarim!.language).toBe("pt");
    expect(docs.mandarim!.text).toContain("Theodoro"); // historical spelling, as published
    expect(docs.mandarim!.text).toBe(docs.mandarim!.text.normalize("NFC"));
  });

  it.skipIf(!hasPlos)("PLOS article: its sections are the chapters", () => {
    const t = titles("plos-rsvp");
    expect(t).toEqual(expect.arrayContaining(["Abstract", "Introduction", "General method", "General Discussion", "References"]));
    expect(t.filter((x) => x.startsWith("Experiment"))).toHaveLength(6);
  });

  it("the chapter layer partitions the text and is stored like any authored layer", async () => {
    for (const d of Object.values(docs)) {
      const l = await chapterLayer(d);
      expect(l.origin).toBe("authored");
      expect(l.spans[0]!.start).toBe(0);
      expect(l.spans.at(-1)!.end).toBe(indexOf(d).cpLength);
      for (let i = 1; i < l.spans.length; i++) expect(l.spans[i]!.start).toBe(l.spans[i - 1]!.end);
    }
  });
});

describe("chapter layer identity", () => {
  it("records the import profile: same text, different profile → different chapter layer id (V8)", async () => {
    const body = `<body><h2>One</h2><p class="x">A.</p><h2>Two</h2><p>B.</p><h2>Three</h2><p>C.</p></body>`;
    const plain = await ingestHtml({ docId: "t", href: "t.html", source: body, parse: parseHtml });
    const declared = await ingestHtml({ docId: "t", href: "t.html", source: body, parse: parseHtml, blocks: { ".x": "quote" } });
    expect(declared.text).toBe(plain.text);
    expect(declared.revisionHash).toBe(plain.revisionHash); // the revision covers the text only (ADR-001)
    expect((await chapterLayer(declared)).id).not.toBe((await chapterLayer(plain)).id);
  });
});

describe("semantic structure", () => {
  it("keeps headings, paragraphs, quotations, captions, list items and tables", () => {
    const kinds = (id: string) => new Set(docs[id]!.structure.blocks.map((b) => b.kind));
    for (const k of ["heading", "paragraph"]) expect(kinds("alice").has(k as never)).toBe(true);
    if (!hasPlos) return;
    for (const k of ["heading", "paragraph", "caption", "list-item"]) expect(kinds("plos-rsvp").has(k as never), k).toBe(true);
    const plos = docs["plos-rsvp"]!;
    const idx = indexOf(plos);
    const caption = plos.structure.blocks.find((b) => b.kind === "caption")!;
    expect(idx.slice(caption.start, caption.end).length).toBeGreaterThan(10);
  });

  it("a fixture blockquote, footnote and caption are typed", async () => {
    const d = await ingestHtml({
      docId: "t", href: "t.html", parse: parseHtml,
      source: `<body><h1>T</h1><p>a</p><blockquote><p>q</p></blockquote><figure><figcaption>Fig. 1</figcaption></figure><aside role="doc-footnote"><p>n</p></aside><ul><li>i</li></ul><pre>c</pre></body>`,
    });
    expect(d.structure.blocks.map((b) => [b.kind, b.level])).toEqual([
      ["heading", 1], ["paragraph", null], ["quote", null], ["paragraph", null], ["caption", null], ["note", null], ["paragraph", null], ["list-item", null], ["preformatted", null],
    ]);
  });
});

describe("untrusted content", () => {
  it("reads no script, style, form, frame, media or hidden content, and records the profile", async () => {
    const d = await ingestHtml({
      docId: "evil", href: "evil.html", parse: parseHtml,
      source: `<body><p>Visible text.</p><script>window.pwned = 1</script><style>p{}</style>
        <img src="https://example.invalid/track.png" onerror="window.pwned = 2" alt="tracking pixel">
        <iframe src="https://example.invalid/"></iframe><form><input value="x"><button>Send</button></form>
        <svg><text>vector</text></svg><nav>Menu</nav><p aria-hidden="true">decorative</p><p hidden>secret</p>
        <p class="ad">Advert</p><a href="javascript:alert(1)">click</a></body>`,
      exclude: [".ad"],
    });
    expect(d.text).toBe("Visible text.\n\nclick");
    expect(d.structure.links).toEqual([]); // only internal (#) links are kept, never javascript: or external
    expect((globalThis as { pwned?: number }).pwned).toBeUndefined();
    expect(d.import).toEqual({ format: "text/html", contentRoot: null, exclude: [".ad"], blocks: {}, derivation: null });
  });

  it.skipIf(!hasPlos)("the PLOS page's scripts and site chrome stay out of the text", () => {
    const t = docs["plos-rsvp"]!.text;
    expect(t).not.toMatch(/function\s*\(|jQuery|\$\(document\)/);
    expect(t).toContain("Adults read at high speed");
    expect(t).not.toContain("Download:");
  });

  it("plain text is escaped, never interpreted as markup", async () => {
    const d = await ingestText({ docId: "t", href: "t.txt", parse: parseHtml, source: new TextEncoder().encode("CHAPTER I.\nThe <b>Start</b>\n\nA <script>x()</script> & b,\nwrapped line.\n") });
    expect(d.text).toBe("CHAPTER I.\nThe <b>Start</b>\n\nA <script>x()</script> & b, wrapped line.");
    expect(d.structure.blocks.map((b) => b.kind)).toEqual(["heading", "paragraph"]);
  });
});

describe("segmentation on real books", () => {
  it("Sherlock Holmes segments in reasonable time", async () => {
    const t0 = performance.now();
    const d = docs.sherlock!;
    const word = await wordLayer(d);
    const sentence = await sentenceLayer(d);
    await paragraphLayer(d);
    await phraseLayer(d, word, sentence);
    expect(word.spans.length).toBeGreaterThan(100_000);
    expect(performance.now() - t0).toBeLessThan(20_000);
  }, 60_000);
});
