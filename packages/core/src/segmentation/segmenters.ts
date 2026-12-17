/**
 * Baseline segmenters for the PoC (ADR-003): paragraphs from block
 * separators, words and sentences from Intl.Segmenter, phrases from a
 * deterministic punctuation / function-word rule over the word layer.
 */
import { type CanonicalDocument, indexOf } from "../content/canonicalize.js";
import { makeLayer, runtimeInfo, type Span, type SpanLayer } from "./layers.js";

const WS = /^\s$/u;

function trimSpan(chars: string[], s: number, e: number): Span | null {
  while (s < e && WS.test(chars[s]!)) s++;
  while (e > s && WS.test(chars[e - 1]!)) e--;
  return s < e ? { start: s, end: e } : null;
}

/** Paragraph spans: text between block separators ("

"), trimmed. */
function paragraphSpans(doc: CanonicalDocument): Span[] {
  const chars = Array.from(doc.text);
  const spans: Span[] = [];
  let start = 0;
  for (let i = 0; i <= chars.length; i++) {
    const isSep = i < chars.length - 1 && chars[i] === "\n" && chars[i + 1] === "\n";
    if (i === chars.length || isSep) {
      const s = trimSpan(chars, start, i);
      if (s) spans.push(s);
      if (isSep) {
        i++;
        start = i + 1;
      }
    }
  }
  return spans;
}

export async function paragraphLayer(doc: CanonicalDocument): Promise<SpanLayer> {
  const spans = paragraphSpans(doc);
  return makeLayer(doc, {
    layerKind: "paragraph",
    origin: "rule",
    partition: false,
    nestedIn: null,
    fingerprint: { name: "block-separator", version: "1", locale: null, granularity: "paragraph", params: { separator: "\\n\\n" }, runtime: "deterministic" },
    spans,
  });
}

function intlSpans(doc: CanonicalDocument, locale: string, granularity: "word" | "sentence"): Span[] {
  const idx = indexOf(doc);
  const chars = Array.from(doc.text);
  const seg = new Intl.Segmenter(locale, { granularity });
  const spans: Span[] = [];
  for (const s of seg.segment(doc.text)) {
    if (granularity === "word" && !s.isWordLike) continue;
    const start = idx.fromU16(s.index);
    const end = idx.fromU16(s.index + s.segment.length);
    const t = granularity === "sentence" ? trimSpan(chars, start, end) : { start, end };
    if (t) spans.push(t);
  }
  return spans;
}

/**
 * Headings as one unit (F-R1-3): every span that lies inside a heading block is merged into one span covering
 * them, so "CHAPTER VII. A Mad Tea-Party" is one sentence (and one phrase), not two. Recorded in the layer
 * fingerprint as `headings: "one-unit"`.
 */
export function headingsAsOneUnit(doc: CanonicalDocument, spans: Span[], parents: Span[]): Span[] {
  const headings = doc.structure.blocks.filter((b) => b.kind === "heading").map((b) => ({ start: b.start, end: b.end })).sort((a, b) => a.start - b.start);
  if (!headings.length) return spans;
  // A merge never crosses a parent unit (paragraph for sentences, sentence for phrases), so the layer still
  // nests in its parent when one heading block covers several paragraphs (review of D4, P3).
  const parentOf = (s: Span): number => {
    let lo = 0;
    let hi = parents.length - 1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (parents[m]!.end <= s.start) lo = m + 1;
      else if (parents[m]!.start > s.start) hi = m - 1;
      else return m;
    }
    return -1;
  };
  const out: Span[] = [];
  let h = 0;
  for (let i = 0; i < spans.length; ) {
    const s = spans[i]!;
    while (h < headings.length && headings[h]!.end <= s.start) h++;
    const hd = headings[h];
    if (hd && s.start >= hd.start && s.end <= hd.end) {
      const parent = parentOf(s);
      let end = s.end;
      let j = i + 1;
      while (j < spans.length && spans[j]!.start >= hd.start && spans[j]!.end <= hd.end && parentOf(spans[j]!) === parent) end = spans[j++]!.end;
      out.push({ start: s.start, end });
      i = j;
    } else {
      out.push(s);
      i++;
    }
  }
  return out;
}

const HEADINGS = { headings: "one-unit" } as const;

function intlFingerprint(locale: string, granularity: string) {
  return {
    name: "intl-segmenter",
    version: "ecma402",
    locale: new Intl.Segmenter(locale).resolvedOptions().locale,
    granularity,
    params: granularity === "sentence" ? { ...HEADINGS } : {},
    runtime: runtimeInfo(),
  };
}

export async function wordLayer(doc: CanonicalDocument, locale = doc.language ?? "en"): Promise<SpanLayer> {
  return makeLayer(doc, {
    layerKind: "word",
    origin: "rule",
    partition: false,
    nestedIn: "sentence",
    fingerprint: intlFingerprint(locale, "word"),
    spans: intlSpans(doc, locale, "word"),
  });
}

export async function sentenceLayer(doc: CanonicalDocument, locale = doc.language ?? "en"): Promise<SpanLayer> {
  return makeLayer(doc, {
    layerKind: "sentence",
    origin: "rule",
    partition: false,
    nestedIn: "paragraph",
    fingerprint: intlFingerprint(locale, "sentence"),
    spans: headingsAsOneUnit(doc, intlSpans(doc, locale, "sentence"), paragraphSpans(doc)),
  });
}

/** Words that may open a new phrase (English). Other languages split on punctuation only. */
const PHRASE_OPENERS_EN = new Set([
  "and", "but", "or", "nor", "so", "yet", "that", "which", "who", "whom", "whose", "when", "where",
  "while", "because", "although", "though", "if", "unless", "until", "after", "before", "since",
  "of", "in", "on", "at", "to", "with", "for", "from", "by", "into", "through", "among", "under", "about",
]);
const PHRASE_PUNCT = /[,;:—–()]/u;

export interface PhraseRuleParams {
  minWords: number;
  maxWords: number;
}

/**
 * Deterministic phrase rule "phrase-rule/1": break after phrase punctuation;
 * break before an opener word once the current phrase has ≥ minWords words;
 * force a break at maxWords. Phrases never cross sentence boundaries.
 */
export async function phraseLayer(
  doc: CanonicalDocument,
  words: SpanLayer,
  sentences: SpanLayer,
  params: PhraseRuleParams = { minWords: 3, maxWords: 7 },
): Promise<SpanLayer> {
  const chars = Array.from(doc.text);
  const isEnglish = (doc.language ?? "en").toLowerCase().startsWith("en");
  const spans: Span[] = [];
  let w = 0;
  for (const sent of sentences.spans) {
    while (w < words.spans.length && words.spans[w]!.start < sent.start) w++;
    let phraseStart = sent.start;
    let count = 0;
    while (w < words.spans.length && words.spans[w]!.end <= sent.end) {
      const word = words.spans[w]!;
      const token = chars.slice(word.start, word.end).join("").toLowerCase();
      if (count >= params.minWords && isEnglish && PHRASE_OPENERS_EN.has(token)) {
        const s = trimSpan(chars, phraseStart, word.start);
        if (s) spans.push(s);
        phraseStart = word.start;
        count = 0;
      }
      count++;
      const nextStart = w + 1 < words.spans.length ? Math.min(words.spans[w + 1]!.start, sent.end) : sent.end;
      const gap = chars.slice(word.end, nextStart).join("");
      if (PHRASE_PUNCT.test(gap) || count >= params.maxWords) {
        const cut = PHRASE_PUNCT.test(gap) ? word.end + gap.search(PHRASE_PUNCT) + 1 : word.end;
        const s = trimSpan(chars, phraseStart, Math.min(cut, sent.end));
        if (s) spans.push(s);
        phraseStart = Math.min(cut, sent.end);
        count = 0;
      }
      w++;
    }
    const tail = trimSpan(chars, phraseStart, sent.end);
    if (tail) spans.push(tail);
  }
  return makeLayer(doc, {
    layerKind: "phrase",
    origin: "rule",
    partition: false,
    nestedIn: "sentence",
    fingerprint: { name: "phrase-rule", version: "1", locale: isEnglish ? "en" : doc.language, granularity: "phrase", params: { ...params, ...HEADINGS }, runtime: "deterministic" },
    spans: headingsAsOneUnit(doc, spans, sentences.spans),
  });
}

/** A chapter: a span from one heading of the chapter level to the next. `heading` is null for front matter. */
export interface Chapter {
  start: number;
  end: number;
  title: string;
  heading: { start: number; end: number; level: number } | null;
}

/** At least this many headings at one level make it the chapter level. */
const MIN_CHAPTER_HEADINGS = 3;

/**
 * Chapters from authored headings (chapter-heading/1): the chapter level is
 * the highest heading level (h1 before h2 …) with at least three headings, so
 * a single title heading does not count. Each chapter runs from its heading
 * to the next one at that level; text before the first is front matter. No
 * qualifying level: the whole document is one chapter.
 */
export function chapters(doc: CanonicalDocument): Chapter[] {
  const idx = indexOf(doc);
  const total = idx.cpLength;
  const headings = doc.structure.blocks.filter((b) => b.kind === "heading" && b.level !== null);
  const counts = new Map<number, number>();
  for (const h of headings) counts.set(h.level!, (counts.get(h.level!) ?? 0) + 1);
  const level = [...counts.entries()].filter(([, n]) => n >= MIN_CHAPTER_HEADINGS).map(([l]) => l).sort((a, b) => a - b)[0];
  const titleOf = (s: number, e: number) => idx.slice(s, e).replace(/\s+/g, " ").trim();
  if (level === undefined) return [{ start: 0, end: total, title: "Whole document", heading: null }];
  const hs = headings.filter((h) => h.level === level);
  const out: Chapter[] = [];
  if (hs[0]!.start > 0 && titleOf(0, hs[0]!.start)) out.push({ start: 0, end: hs[0]!.start, title: "Front matter", heading: null });
  hs.forEach((h, i) => out.push({ start: h.start, end: hs[i + 1]?.start ?? total, title: titleOf(h.start, h.end), heading: { start: h.start, end: h.end, level } }));
  return out;
}

export async function chapterLayer(doc: CanonicalDocument): Promise<SpanLayer> {
  return makeLayer(doc, {
    layerKind: "chapter",
    origin: "authored",
    partition: true,
    nestedIn: null,
    // Chapters come from structure, which depends on the import profile, not only on the text: record both (F4).
    fingerprint: { name: "chapter-heading", version: "1", locale: null, granularity: "chapter", params: { minHeadings: MIN_CHAPTER_HEADINGS, canonicalization: doc.canonicalizationVersion, importProfile: doc.import }, runtime: "deterministic" },
    spans: chapters(doc).map((c) => ({ start: c.start, end: c.end })),
  });
}
