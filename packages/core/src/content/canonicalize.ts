/**
 * ADR-001: derive a versioned canonical text from an HTML source, keeping a
 * source map from every canonical code point back to the source DOM.
 *
 * Canonicalisation (see CANONICALIZATION_VERSION below for what /2 added):
 *  - text of <body> (or the import profile's content root) in document order;
 *    excluded: <script>, <style>, <template>, <noscript>, <head>, interactive
 *    and embedded content (forms, frames, media, SVG, images), <nav>,
 *    [hidden], [aria-hidden="true"] and the profile's excluded selectors;
 *  - block elements are separated by "\n\n"; <br> becomes "\n";
 *  - runs of ASCII whitespace collapse to one space; whitespace at block
 *    edges is dropped; U+00A0 is kept; U+00AD (soft hyphen) is dropped;
 *  - Unicode NFC, applied per normalisation chunk (a starter plus following
 *    combining marks), so composition never crosses a chunk;
 *  - <pre> whitespace preservation is NOT implemented in v1 (known gap).
 */
import { CodePointIndex, u16Length } from "../text/codepoints.js";
import { sha256Hex } from "../hash.js";

/**
 * canon-html/2 (R1): adds interactive and embedded content and <nav> to the
 * excluded elements, excludes `aria-hidden="true"`, and accepts an import
 * profile (content root, excluded selectors, declared block kinds). The text
 * of a canon-html/1 document is unchanged unless it contains such elements.
 *
 * `revisionHash` covers the canonical *text* only (ADR-001). Two imports with
 * the same text but different profiles share a revision hash; they differ in
 * `doc.import`, and layers derived from structure (chapters) record the
 * profile and canonicalisation version in their fingerprint.
 */
export const CANONICALIZATION_VERSION = "canon-html/2";

export interface SourcePoint {
  /** e.g. /html[1]/body[1]/p[3]/em[1]/text()[1] */
  path: string;
  /** UTF-16 offset within that text node (DOM convention). */
  u16: number;
}

export type SegmentKind = "text" | "normalized" | "whitespace" | "synthetic";

export interface SourceSegment {
  cpStart: number;
  cpEnd: number;
  /**
   * text:       canonical slice is identical to the source slice (linear mapping)
   * normalized: NFC changed the code points; maps only as a whole
   * whitespace: a collapsed whitespace run in the source
   * synthetic:  block or line separator with no source characters (start = end)
   */
  kind: SegmentKind;
  start: SourcePoint;
  end: SourcePoint;
}

export interface CanonicalDocument {
  docId: string;
  href: string;
  revisionHash: string;
  sourcePackageHash: string;
  /** "bytes": hash of the original file bytes (ADR-001). "utf8-string": caller supplied decoded text only. */
  sourceHashBasis: "bytes" | "utf8-string";
  canonicalizationVersion: string;
  language: string | null;
  text: string;
  sourceMap: SourceSegment[];
  /** Authored structure needed for navigation: element ids and internal links, in canonical code points. */
  structure: DocumentStructure;
  /** How the source became this text: format, and the import profile that selected its content. */
  import: ImportProfileRecord;
}

export interface ImportProfileRecord {
  format: "text/html" | "text/plain";
  /** CSS selector of the element whose content was read; null = <body>. */
  contentRoot: string | null;
  /** CSS selectors whose elements were left out (e.g. a publisher's download links). */
  exclude: string[];
  /** CSS selector to block kind, for sources that mark semantics with classes (e.g. `div.figcaption`). */
  blocks: Record<string, BlockKind>;
  /** For text/plain: how it was turned into HTML before canonicalisation. */
  derivation: string | null;
}

/**
 * Semantic block kinds kept from the markup (R1). Renderers may display some
 * identically; the engine still knows which is which.
 */
export type BlockKind = "heading" | "paragraph" | "quote" | "note" | "caption" | "list-item" | "preformatted" | "table";

export interface Block {
  start: number;
  end: number;
  kind: BlockKind;
  /** Heading level 1-6; null for other kinds. */
  level: number | null;
}

/**
 * Note semantics from explicit markup: DPUB-ARIA roles (`doc-noteref`,
 * `doc-backlink`, `doc-footnote`, `doc-endnote`) or their EPUB `epub:type`
 * equivalents. `null` when the source does not say.
 */
export type NoteRole = "noteref" | "backlink" | "note";

export interface DocumentStructure {
  ids: Record<string, { start: number; end: number; role: NoteRole | null }>;
  links: Array<{ start: number; end: number; href: string; role: NoteRole | null }>;
  /** Semantic blocks in document order (outer before inner when they start together); blocks may nest. */
  blocks: Block[];
}

function blockKind(el: Element, name: string): { kind: BlockKind; level: number | null } | null {
  const h = /^h([1-6])$/.exec(name);
  if (h) return { kind: "heading", level: Number(h[1]) };
  if (el.getAttribute("role") === "heading") return { kind: "heading", level: Number(el.getAttribute("aria-level")) || 2 };
  if (noteRole(el) === "note") return { kind: "note", level: null };
  switch (name) {
    case "p": return { kind: "paragraph", level: null };
    case "blockquote": return { kind: "quote", level: null };
    case "figcaption": case "caption": return { kind: "caption", level: null };
    case "li": return { kind: "list-item", level: null };
    case "pre": return { kind: "preformatted", level: null };
    case "table": return { kind: "table", level: null };
    default: return null;
  }
}

const ROLE_TOKENS: Record<string, NoteRole> = {
  "doc-noteref": "noteref", noteref: "noteref",
  "doc-backlink": "backlink", backlink: "backlink",
  "doc-footnote": "note", "doc-endnote": "note", footnote: "note", endnote: "note", rearnote: "note",
};

/** Explicit role first, then `epub:type`; the first recognised token wins. */
function noteRole(el: Element): NoteRole | null {
  for (const attr of ["role", "epub:type"]) {
    for (const t of (el.getAttribute(attr) ?? "").split(/\s+/)) {
      const r = ROLE_TOKENS[t];
      if (r) return r;
    }
  }
  return null;
}

export type HtmlParser = (html: string) => Document;

/**
 * Never read. Imported documents are untrusted: besides scripts and styles,
 * interactive and embedded content (forms, frames, media, SVG) is excluded.
 * The renderer never inserts source markup either: it builds its own DOM from
 * canonical text, so nothing here could execute or load in any case.
 */
const EXCLUDED = new Set([
  "script", "style", "template", "noscript", "head",
  "iframe", "frame", "frameset", "object", "embed", "applet", "canvas", "svg", "video", "audio", "picture", "img",
  "form", "button", "input", "select", "textarea", "dialog", "nav",
]);
const BLOCK = new Set([
  "address", "article", "aside", "blockquote", "body", "dd", "div", "dl", "dt",
  "figcaption", "figure", "footer", "h1", "h2", "h3", "h4", "h5", "h6", "header",
  "hr", "li", "main", "nav", "ol", "p", "pre", "section", "table", "tbody", "td",
  "tfoot", "th", "thead", "tr", "ul",
]);
const ASCII_WS = /[\t\n\f\r ]/;
const SOFT_HYPHEN = "­";

interface PreChar {
  ch: string;
  kind: SegmentKind;
  start: SourcePoint;
  end: SourcePoint;
}

function domPath(node: Node): string {
  const parts: string[] = [];
  let n: Node | null = node;
  while (n && n.parentNode) {
    const parent: Node = n.parentNode;
    let index = 0;
    let name: string;
    if (n.nodeType === 3) {
      name = "text()";
      for (const sib of Array.from(parent.childNodes)) {
        if (sib.nodeType === 3) index++;
        if (sib === n) break;
      }
    } else {
      name = (n as Element).localName;
      for (const sib of Array.from(parent.childNodes)) {
        if (sib.nodeType === 1 && (sib as Element).localName === name) index++;
        if (sib === n) break;
      }
    }
    parts.unshift(`${name}[${index}]`);
    n = parent;
    if (n.nodeType === 9) break; // Document
  }
  return "/" + parts.join("/");
}

/** Resolve a path produced by domPath (used by tests and the renderer). */
export function resolveDomPath(doc: Document, path: string): Node | null {
  let cur: Node = doc;
  for (const part of path.split("/").filter(Boolean)) {
    const m = /^(.+)\[(\d+)\]$/.exec(part);
    if (!m) return null;
    const [, name, idxStr] = m;
    let count = 0;
    let found: Node | null = null;
    for (const child of Array.from(cur.childNodes)) {
      const matches = name === "text()" ? child.nodeType === 3 : child.nodeType === 1 && (child as Element).localName === name;
      if (matches && ++count === Number(idxStr)) {
        found = child;
        break;
      }
    }
    if (!found) return null;
    cur = found;
  }
  return cur;
}

interface PreStructure {
  ids: Array<{ id: string; from: number; to: number; role: NoteRole | null }>;
  links: Array<{ href: string; from: number; to: number; role: NoteRole | null }>;
  blocks: Array<{ from: number; to: number; kind: BlockKind; level: number | null; order: number }>;
}

function collectPreChars(body: Element, structure: PreStructure, skip: ReadonlySet<Element> = new Set(), declared: ReadonlyMap<Element, BlockKind> = new Map()): PreChar[] {
  let order = 0;
  const out: PreChar[] = [];
  let pendingBreak: "none" | "line" | "block" = "none";
  let pendingSpace: { start: SourcePoint; end: SourcePoint } | null = null;
  let lastEnd: SourcePoint = { path: domPath(body), u16: 0 };

  const flushBefore = () => {
    if (out.length > 0) {
      if (pendingBreak === "block") {
        for (const ch of "\n\n") out.push({ ch, kind: "synthetic", start: lastEnd, end: lastEnd });
      } else if (pendingBreak === "line") {
        out.push({ ch: "\n", kind: "synthetic", start: lastEnd, end: lastEnd });
      } else if (pendingSpace) {
        out.push({ ch: " ", kind: "whitespace", start: pendingSpace.start, end: pendingSpace.end });
      }
    }
    pendingBreak = "none";
    pendingSpace = null;
  };
  const raiseBreak = (b: "line" | "block") => {
    if (b === "block" || pendingBreak === "none") pendingBreak = b;
    pendingSpace = null;
  };

  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      const path = domPath(node);
      const data = node.nodeValue ?? "";
      let u = 0;
      for (const ch of data) {
        const start = { path, u16: u };
        u += ch.length;
        const end = { path, u16: u };
        if (ch === SOFT_HYPHEN) continue;
        if (ASCII_WS.test(ch)) {
          if (pendingBreak === "none" && out.length > 0) {
            if (pendingSpace) pendingSpace.end = end;
            else pendingSpace = { start, end };
          }
          continue;
        }
        flushBefore();
        out.push({ ch, kind: "text", start, end });
        lastEnd = end;
      }
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as Element;
    const name = el.localName;
    if (EXCLUDED.has(name) || el.hasAttribute("hidden") || el.getAttribute("aria-hidden") === "true" || skip.has(el)) return;
    if (name === "br") {
      raiseBreak("line");
      return;
    }
    const isBlock = BLOCK.has(name);
    if (isBlock) raiseBreak("block");
    const before = out.length;
    const myOrder = order++;
    for (const child of Array.from(el.childNodes)) walk(child);
    if (isBlock) raiseBreak("block");
    // Element extent = its first to last *text* character (separators emitted lazily are not part of it).
    let from = before;
    while (from < out.length && out[from]!.kind !== "text") from++;
    if (from < out.length) {
      const id = el.getAttribute("id");
      const role = noteRole(el);
      if (id) structure.ids.push({ id, from, to: out.length, role });
      const href = name === "a" ? el.getAttribute("href") : null;
      if (href && href.startsWith("#")) structure.links.push({ href, from, to: out.length, role });
      const d = declared.get(el);
      const b = d ? { kind: d, level: d === "heading" ? 2 : null } : blockKind(el, name);
      if (b) structure.blocks.push({ from, to: out.length, ...b, order: myOrder });
    }
  };

  walk(body);
  return out;
}

/** A "starter" begins a normalisation chunk: not a combining mark, not a Hangul medial/final jamo. */
function isStarter(ch: string): boolean {
  if (/\p{M}/u.test(ch)) return false;
  const c = ch.codePointAt(0)!;
  return !(c >= 0x1160 && c <= 0x11ff);
}

function normalizeAndMap(pre: PreChar[]): { text: string; map: SourceSegment[]; preToCp: Int32Array } {
  const outChars: string[] = [];
  const raw: SourceSegment[] = [];
  /** preToCp[i] = canonical code point where pre-char i's normalisation chunk starts; [pre.length] = text end. */
  const preToCp = new Int32Array(pre.length + 1);
  let i = 0;
  while (i < pre.length) {
    let j = i + 1;
    while (j < pre.length && !isStarter(pre[j]!.ch)) j++;
    const chunk = pre.slice(i, j);
    for (let k = i; k < j; k++) preToCp[k] = outChars.length;
    const src = chunk.map((p) => p.ch).join("");
    const nfc = src.normalize("NFC");
    if (nfc === src) {
      for (const p of chunk) {
        const cp = outChars.length;
        outChars.push(p.ch);
        raw.push({ cpStart: cp, cpEnd: cp + 1, kind: p.kind, start: p.start, end: p.end });
      }
    } else {
      const cpStart = outChars.length;
      for (const ch of nfc) outChars.push(ch);
      raw.push({ cpStart, cpEnd: outChars.length, kind: "normalized", start: chunk[0]!.start, end: chunk[chunk.length - 1]!.end });
    }
    i = j;
  }
  preToCp[pre.length] = outChars.length;

  // Merge adjacent linear text segments in the same node.
  const map: SourceSegment[] = [];
  for (const seg of raw) {
    const prev = map[map.length - 1];
    if (
      prev && prev.kind === "text" && seg.kind === "text" &&
      prev.end.path === seg.start.path && prev.end.u16 === seg.start.u16 && prev.cpEnd === seg.cpStart
    ) {
      prev.cpEnd = seg.cpEnd;
      prev.end = seg.end;
    } else {
      map.push({ ...seg });
    }
  }
  return { text: outChars.join(""), map, preToCp };
}

export interface IngestOptions {
  docId: string;
  href: string;
  /**
   * Preferably the original file bytes (decoded here as UTF-8, BOM stripped,
   * invalid bytes rejected). A string is accepted for convenience, but then
   * sourcePackageHash covers its UTF-8 encoding, not the file.
   */
  source: Uint8Array | string;
  parse: HtmlParser;
  /** CSS selector of the element to read instead of <body> (e.g. "#artText"). Must match. */
  contentRoot?: string;
  /** CSS selectors of elements to leave out. */
  exclude?: string[];
  /** CSS selector to block kind, where the source marks semantics with classes rather than elements. */
  blocks?: Record<string, BlockKind>;
}

export async function ingestHtml(opts: IngestOptions): Promise<CanonicalDocument> {
  const isBytes = typeof opts.source !== "string";
  const html = isBytes ? new TextDecoder("utf-8", { fatal: true }).decode(opts.source as Uint8Array) : (opts.source as string);
  const dom = opts.parse(html);
  const body = opts.contentRoot ? dom.querySelector(opts.contentRoot) : dom.body;
  if (!body) throw new Error(opts.contentRoot ? `ingestHtml: content root "${opts.contentRoot}" not found` : "ingestHtml: document has no <body>");
  const skip = new Set<Element>();
  for (const sel of opts.exclude ?? []) for (const el of Array.from(dom.querySelectorAll(sel))) skip.add(el);
  const declared = new Map<Element, BlockKind>();
  for (const [sel, kind] of Object.entries(opts.blocks ?? {})) for (const el of Array.from(dom.querySelectorAll(sel))) declared.set(el, kind);
  const pre: PreStructure = { ids: [], links: [], blocks: [] };
  const { text, map, preToCp } = normalizeAndMap(collectPreChars(body, pre, skip, declared));
  const at = (i: number) => preToCp[i]!;
  const structure: DocumentStructure = {
    ids: Object.fromEntries(pre.ids.map((x) => [x.id, { start: at(x.from), end: at(x.to), role: x.role }])),
    links: pre.links.map((x) => ({ start: at(x.from), end: at(x.to), href: x.href, role: x.role })).sort((a, b) => a.start - b.start),
    blocks: pre.blocks.sort((a, b) => a.from - b.from || a.order - b.order).map((x) => ({ start: at(x.from), end: at(x.to), kind: x.kind, level: x.level })),
  };
  return {
    docId: opts.docId,
    href: opts.href,
    revisionHash: await sha256Hex(text),
    sourcePackageHash: await sha256Hex(opts.source),
    sourceHashBasis: isBytes ? "bytes" : "utf8-string",
    canonicalizationVersion: CANONICALIZATION_VERSION,
    language: dom.documentElement.getAttribute("lang") ?? body.closest("[lang]")?.getAttribute("lang") ?? null,
    text,
    sourceMap: map,
    structure,
    import: { format: "text/html", contentRoot: opts.contentRoot ?? null, exclude: [...(opts.exclude ?? [])], blocks: { ...(opts.blocks ?? {}) }, derivation: null },
  };
}

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** A short paragraph whose first line names a chapter, book, part, prologue or epilogue (English or Portuguese). */
const TEXT_HEADING = /^(chapter|book|part|prologue|epilogue|cap[ií]tulo|livro|parte|pr[oó]logo|ep[ií]logo)\b|^[IVXLC]+\.?$/i;

/**
 * Plain text to HTML (text-to-html/1): blank lines separate paragraphs; the
 * hard-wrapped lines of a paragraph are joined with spaces; a paragraph of at
 * most three short lines whose first line looks like a chapter heading becomes
 * an <h2>. Then canonicalised as HTML. The source hash covers the original
 * text bytes; the source map refers to the derived HTML.
 */
export async function ingestText(opts: { docId: string; href: string; source: Uint8Array; parse: HtmlParser; language?: string }): Promise<CanonicalDocument> {
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(opts.source).replace(/\r\n?/g, "\n");
  const paragraphs = raw.split(/\n[ \t]*\n+/).map((p) => p.split("\n").map((l) => l.trim()).filter(Boolean)).filter((p) => p.length);
  const html = paragraphs.map((lines) => {
    const heading = lines.length <= 3 && lines.every((l) => l.length <= 80) && TEXT_HEADING.test(lines[0]!);
    return heading ? `<h2>${lines.map(escapeHtml).join("<br>")}</h2>` : `<p>${lines.map(escapeHtml).join(" ")}</p>`;
  }).join("\n");
  const lang = opts.language ? ` lang="${escapeHtml(opts.language)}"` : "";
  const doc = await ingestHtml({ docId: opts.docId, href: opts.href, source: `<!doctype html><html${lang}><body>\n${html}\n</body></html>`, parse: opts.parse });
  return {
    ...doc,
    sourcePackageHash: await sha256Hex(opts.source),
    sourceHashBasis: "bytes",
    import: { format: "text/plain", contentRoot: null, exclude: [], blocks: {}, derivation: "text-to-html/1" },
  };
}

const indexCache = new WeakMap<CanonicalDocument, CodePointIndex>();
export function indexOf(doc: CanonicalDocument): CodePointIndex {
  let idx = indexCache.get(doc);
  if (!idx) {
    idx = new CodePointIndex(doc.text);
    indexCache.set(doc, idx);
  }
  return idx;
}

export interface SourceLookup {
  segment: SourceSegment;
  /** Exact source point for `text` segments; null where only the whole segment maps. */
  point: SourcePoint | null;
}

/** Canonical code point → source location (ADR-001 source map). */
export function canonicalToSource(doc: CanonicalDocument, cp: number): SourceLookup {
  const map = doc.sourceMap;
  let lo = 0;
  let hi = map.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const seg = map[mid]!;
    if (cp < seg.cpStart) hi = mid - 1;
    else if (cp >= seg.cpEnd) lo = mid + 1;
    else {
      if (seg.kind !== "text") return { segment: seg, point: null };
      const cps = Array.from(indexOf(doc).slice(seg.cpStart, cp));
      return { segment: seg, point: { path: seg.start.path, u16: seg.start.u16 + u16Length(cps) } };
    }
  }
  throw new RangeError(`code point ${cp} is not covered by the source map`);
}
