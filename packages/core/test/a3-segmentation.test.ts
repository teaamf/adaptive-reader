// A3 (ADR-003): persisted, fingerprinted span layers that reload exactly.
import { describe, expect, it } from "vitest";
import {
  canonicalHash, canonicalJson, LayerError, loadLayer, paragraphLayer, phraseLayer, sentenceLayer,
  serializeLayer, spanText, wordLayer,
} from "../src/index.js";
import { ingestFixture } from "./helpers.js";

async function setup() {
  const doc = await ingestFixture("multilingual/rev1.html");
  const words = await wordLayer(doc);
  const sentences = await sentenceLayer(doc);
  const paragraphs = await paragraphLayer(doc);
  const phrases = await phraseLayer(doc, words, sentences);
  return { doc, words, sentences, paragraphs, phrases };
}

describe("A3 segmentation layers", () => {
  it("produces word, sentence, paragraph and phrase layers with fingerprints", async () => {
    const { words, sentences, paragraphs, phrases } = await setup();
    for (const layer of [words, sentences, paragraphs, phrases]) {
      expect(layer.spans.length).toBeGreaterThan(0);
      expect(layer.id).toMatch(/^[0-9a-f]{64}$/);
      expect(layer.fingerprint.name).toBeTruthy();
      expect(layer.fingerprint.runtime).toBeTruthy();
    }
    expect(words.fingerprint).toMatchObject({ name: "intl-segmenter", granularity: "word", locale: "en" });
    expect(words.fingerprint.runtime).toMatch(/^node-\d+.*icu-.*unicode-/);
    expect(phrases.fingerprint).toMatchObject({ name: "phrase-rule", version: "1", params: { minWords: 3, maxWords: 7 } });
  });

  it("a stored layer reloads exactly and keeps its id", async () => {
    const { doc, words, sentences, phrases, paragraphs } = await setup();
    for (const layer of [words, sentences, phrases, paragraphs]) {
      const json = serializeLayer(layer);
      const loaded = await loadLayer(json, doc);
      expect(loaded).toEqual(layer);
      expect(serializeLayer(loaded)).toBe(json);
    }
  });

  it("refuses to load a layer against the wrong revision or with a forged id", async () => {
    const { words } = await setup();
    const rev2 = await ingestFixture("multilingual/rev2.html");
    await expect(loadLayer(serializeLayer(words), rev2)).rejects.toThrow(LayerError);
    const forged = JSON.parse(serializeLayer(words));
    forged.fingerprint.version = "tampered";
    const doc = await ingestFixture("multilingual/rev1.html");
    await expect(loadLayer(JSON.stringify(forged), doc)).rejects.toThrow(/id does not match/);
  });

  it("detects edited spans even when they stay on grapheme boundaries", async () => {
    const { doc, words } = await setup();
    const edited = JSON.parse(serializeLayer(words));
    edited.spans.splice(3, 1); // drop one word: still valid, but not the stored layer
    await expect(loadLayer(JSON.stringify(edited), doc)).rejects.toThrow(/spansHash/);
  });

  it("never splits grapheme clusters: emoji sequences survive as words or are skipped whole", async () => {
    const { doc, words } = await setup();
    const texts = words.spans.map((s) => spanText(doc, s));
    expect(texts).toContain("tiếng");
    expect(texts).toContain("مرحبا");
    expect(texts).toContain("English");
    expect(texts).toContain("2026");
    for (const t of texts) expect(t).not.toMatch(/^‍|‍$/);
  });

  it("segments sentences and paragraphs as expected on the fixture", async () => {
    const { doc, sentences, paragraphs } = await setup();
    const s = sentences.spans.map((x) => spanText(doc, x));
    expect(s).toContain("She was very curious, and ran after the rabbit.");
    expect(s.filter((x) => x === "The rabbit ran down the hole.")).toHaveLength(3);
    expect(paragraphs.spans.map((x) => spanText(doc, x))[0]).toBe("The Rabbit Hole Fixture");
  });

  it("builds deterministic phrases that stay inside sentences", async () => {
    const { doc, phrases, sentences } = await setup();
    const p = phrases.spans.map((x) => spanText(doc, x));
    expect(p).toContain("She was very curious,");
    for (const ph of phrases.spans) {
      expect(sentences.spans.some((s) => s.start <= ph.start && ph.end <= s.end)).toBe(true);
      const wordsIn = spanText(doc, ph).split(/\s+/).length;
      expect(wordsIn).toBeLessThanOrEqual(9); // maxWords 7 plus punctuation-attached tokens
    }
    const again = await phraseLayer(doc, await wordLayer(doc), await sentenceLayer(doc));
    expect(again).toEqual(phrases);
  });

  it("canonical JSON (RFC 8785) ignores property order", async () => {
    expect(canonicalJson({ b: 1, a: [true, null, "x"] })).toBe('{"a":[true,null,"x"],"b":1}');
    expect(await canonicalHash({ x: 1, y: 2 })).toBe(await canonicalHash({ y: 2, x: 1 }));
    expect(() => canonicalJson({ n: Number.NaN })).toThrow();
  });
});
