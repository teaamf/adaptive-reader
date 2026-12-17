// D4 structure: headings are one segmentation unit (F-R1-3). The oracle is the corpus itself: each heading
// block's own text, and Intl.Segmenter run directly in the test (not through the code under test).
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { type CanonicalDocument, chapterLayer, headingsAsOneUnit, replayContext, type SessionManifest, indexOf, ingestHtml, ingestText, paragraphLayer, phraseLayer, sentenceLayer, type SpanLayer, wordLayer } from "../src/index.js";
import { parseHtml } from "./helpers.js";

const root = fileURLToPath(new URL("../../../corpus/", import.meta.url));
interface Entry { id: string; file: string; format: string; language: string; import: { contentRoot?: string; exclude?: string[] } }
const manifest = JSON.parse(readFileSync(root + "manifest.json", "utf8")) as { documents: Entry[] };
manifest.documents = manifest.documents.filter((e) => existsSync(root + e.file)); // a distribution may leave files out
const docs: Record<string, { doc: CanonicalDocument; sentences: SpanLayer; phrases: SpanLayer }> = {};

beforeAll(async () => {
  for (const e of manifest.documents) {
    const source = new Uint8Array(readFileSync(root + e.file));
    const doc = e.format === "text/plain"
      ? await ingestText({ docId: e.id, href: e.file, source, parse: parseHtml, language: e.language })
      : await ingestHtml({ docId: e.id, href: e.file, source, parse: parseHtml, ...e.import });
    const sentences = await sentenceLayer(doc);
    docs[e.id] = { doc, sentences, phrases: await phraseLayer(doc, await wordLayer(doc), sentences) };
  }
}, 120_000);

/** The heading's text without surrounding white space, as code-point offsets. */
const trimmed = (doc: CanonicalDocument, start: number, end: number) => {
  const t = Array.from(indexOf(doc).slice(start, end));
  let s = 0;
  let e = t.length;
  while (s < e && /\s/u.test(t[s]!)) s++;
  while (e > s && /\s/u.test(t[e - 1]!)) e--;
  return { start: start + s, end: start + e };
};

describe("F-R1-3: headings are one unit", () => {
  it("the corpus has headings that a sentence segmenter alone would split (the defect is real)", () => {
    const { doc } = docs.alice!;
    const idx = indexOf(doc);
    const split = doc.structure.blocks.filter((b) => b.kind === "heading").filter((b) => [...new Intl.Segmenter("en", { granularity: "sentence" }).segment(idx.slice(b.start, b.end).trim())].length > 1);
    expect(split.length).toBeGreaterThanOrEqual(12); // "CHAPTER I. Down the Rabbit-Hole" and the other eleven
  });

  it.each(manifest.documents.map((e) => e.id))("%s: every heading is exactly one sentence and one phrase", (id) => {
    const { doc, sentences, phrases } = docs[id]!;
    const headings = doc.structure.blocks.filter((b) => b.kind === "heading");
    for (const b of headings) {
      const want = trimmed(doc, b.start, b.end);
      if (want.start >= want.end) continue;
      for (const [name, layer] of [["sentence", sentences], ["phrase", phrases]] as const) {
        const inside = layer.spans.filter((s) => s.end > b.start && s.start < b.end);
        expect([id, name, indexOf(doc).slice(want.start, want.end), inside]).toEqual([id, name, indexOf(doc).slice(want.start, want.end), [want]]);
      }
    }
  });

  it.each(manifest.documents.map((e) => e.id))("%s: text outside headings is segmented as without the rule (sentences and phrases)", async (id) => {
    const { doc, sentences, phrases } = docs[id]!;
    const headings = doc.structure.blocks.filter((b) => b.kind === "heading");
    const outside = (s: { start: number; end: number }) => !headings.some((b) => s.start < b.end && s.end > b.start);
    // The same document with its headings marked as ordinary paragraphs: the rule has nothing to merge.
    const plain = { ...doc, structure: { ...doc.structure, blocks: doc.structure.blocks.map((b) => (b.kind === "heading" ? { ...b, kind: "paragraph" as const } : b)) } } as CanonicalDocument;
    const plainSentences = await sentenceLayer(plain);
    const plainPhrases = await phraseLayer(plain, await wordLayer(plain), plainSentences);
    expect(sentences.spans.filter(outside)).toEqual(plainSentences.spans.filter(outside));
    expect(phrases.spans.filter(outside)).toEqual(plainPhrases.spans.filter(outside));
  });

  it.each(manifest.documents.map((e) => e.id))("%s: merged layers still nest (sentence in paragraph, phrase in sentence)", async (id) => {
    const { doc, sentences, phrases } = docs[id]!;
    const paragraphs = await paragraphLayer(doc);
    const within = (child: SpanLayer, parent: SpanLayer) => child.spans.filter((c) => !parent.spans.some((p) => p.start <= c.start && c.end <= p.end));
    expect(within(sentences, paragraphs)).toEqual([]);
    expect(within(phrases, sentences)).toEqual([]);
  });

  it.each(manifest.documents.map((e) => e.id))("%s: every chapter starts at a paragraph start (the projection's containers rely on it)", async (id) => {
    const { doc } = docs[id]!;
    const starts = new Set((await paragraphLayer(doc)).spans.map((p) => p.start));
    const layer = await chapterLayer(doc);
    // The first chapter may begin at 0 before any paragraph's trimmed start; every other starts a paragraph.
    expect(layer.spans.slice(1).filter((c) => !starts.has(c.start))).toEqual([]);
  });

  it("P3: a heading block covering two paragraphs gives one unit per paragraph, never one across them", () => {
    // "CHAPTER I.", a blank line, then "Down the Rabbit-Hole. Again.": one heading block over two paragraphs.
    const doc = { structure: { blocks: [{ kind: "heading", level: 2, start: 0, end: 40 }] } } as unknown as CanonicalDocument;
    const paragraphs = [{ start: 0, end: 10 }, { start: 12, end: 40 }];
    const sentences = [{ start: 0, end: 4 }, { start: 5, end: 10 }, { start: 12, end: 32 }, { start: 33, end: 40 }];
    expect(headingsAsOneUnit(doc, sentences, paragraphs)).toEqual([{ start: 0, end: 10 }, { start: 12, end: 40 }]);
    // Phrases merge only within their sentence, even when the heading holds two sentences in one paragraph.
    const phrases = [{ start: 0, end: 4 }, { start: 5, end: 10 }, { start: 12, end: 20 }, { start: 21, end: 32 }, { start: 33, end: 40 }];
    const oneParagraphSentences = [{ start: 0, end: 10 }, { start: 12, end: 32 }, { start: 33, end: 40 }];
    expect(headingsAsOneUnit(doc, phrases, oneParagraphSentences)).toEqual([{ start: 0, end: 10 }, { start: 12, end: 32 }, { start: 33, end: 40 }]);
    // Spans outside any heading are kept as they are.
    expect(headingsAsOneUnit(doc, [{ start: 41, end: 45 }, { start: 46, end: 50 }], [{ start: 41, end: 50 }])).toEqual([{ start: 41, end: 45 }, { start: 46, end: 50 }]);
  });

  it("alice: sentences outside headings equal Intl.Segmenter run directly", () => {
    const { doc, sentences } = docs.alice!;
    const idx = indexOf(doc);
    const headings = doc.structure.blocks.filter((b) => b.kind === "heading");
    const outside = (s: { start: number; end: number }) => !headings.some((b) => s.start < b.end && s.end > b.start);
    // Intl directly, trimmed like the layer, outside headings only.
    const chars = Array.from(doc.text);
    const raw: Array<{ start: number; end: number }> = [];
    for (const seg of new Intl.Segmenter("en", { granularity: "sentence" }).segment(doc.text)) {
      let s = idx.fromU16(seg.index);
      let e = idx.fromU16(seg.index + seg.segment.length);
      while (s < e && /\s/u.test(chars[s]!)) s++;
      while (e > s && /\s/u.test(chars[e - 1]!)) e--;
      if (s < e) raw.push({ start: s, end: e });
    }
    expect(sentences.spans.filter(outside)).toEqual(raw.filter(outside));
  });

  it("a session recorded with the older sentence units is refused on replay, not replayed against the new units", async () => {
    const { doc, sentences } = docs.alice!;
    // Engine 0.4.x units: the same document segmented without the heading rule.
    const plain = { ...doc, structure: { ...doc.structure, blocks: doc.structure.blocks.map((b) => (b.kind === "heading" ? { ...b, kind: "paragraph" as const } : b)) } } as CanonicalDocument;
    const older = await sentenceLayer(plain);
    expect(older.spansHash).not.toBe(sentences.spansHash);
    // A v3 manifest: since O22 an import refuses a manifest whose schema it does not know, so the synthetic one states it.
    const manifest = (spansHash: string) => ({
      schema: "session-manifest/2",
      document: { revisionHash: doc.revisionHash },
      layers: [{ kind: "sentence", id: "s", origin: "rule", spansHash, segmenter: { name: "intl-segmenter", version: "ecma402" } }],
      activeConfigurations: {}, configurations: {},
    }) as unknown as SessionManifest;
    expect(() => replayContext(manifest(older.spansHash), doc, { sentence: sentences })).toThrow(/layer "sentence" missing or differs/);
    expect(() => replayContext(manifest(sentences.spansHash), doc, { sentence: sentences })).not.toThrow(); // control
  });

  it("the layers record the rule in their fingerprints", () => {
    const { sentences, phrases } = docs.alice!;
    expect(sentences.fingerprint.params).toMatchObject({ headings: "one-unit" });
    expect(phrases.fingerprint.params).toMatchObject({ headings: "one-unit" });
  });
});
