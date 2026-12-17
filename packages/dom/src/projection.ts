/**
 * Document projection: canonical text → DOM. One <p> per paragraph span,
 * containing text nodes and <a> elements for internal links. Keeps an index
 * from canonical code points to (text node, UTF-16 offset), so any span can
 * become a DOM Range without restructuring the DOM (ADR-009 paint emphasis).
 *
 * The renderer represents reading state; it never owns it.
 */
import { type BlockKind, type CanonicalDocument, indexOf, overlappingIndices, type Span, type SpanLayer } from "@reader/core";

export interface Run {
  start: number;
  end: number;
  node: Text;
}

/** Locate code point cp among sorted runs: the run containing it, or the next run if cp sits in a gap. */
function locate(doc: CanonicalDocument, runs: readonly Run[], cp: number, preferEnd: boolean): { node: Text; offset: number } | null {
  let lo = 0;
  let hi = runs.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const r = runs[mid]!;
    if (preferEnd ? r.start < cp : r.start <= cp) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  const run = found >= 0 ? runs[found]! : runs[0];
  if (!run) return null;
  if (cp > run.end || (!preferEnd && cp === run.end && found + 1 < runs.length)) {
    const next = runs[found + 1];
    if (next && !preferEnd) return { node: next.node, offset: 0 };
    return { node: run.node, offset: run.node.data.length };
  }
  if (cp < run.start) return { node: run.node, offset: 0 };
  const idx = indexOf(doc);
  return { node: run.node, offset: idx.toU16(cp) - idx.toU16(run.start) };
}

/** The DOM range of a canonical span over sorted runs, or null when there is no text. */
export function rangeOver(doc: CanonicalDocument, runs: readonly Run[], span: Span): Range | null {
  const a = locate(doc, runs, span.start, false);
  const b = locate(doc, runs, span.end, true);
  if (!a || !b) return null;
  const r = a.node.ownerDocument.createRange();
  r.setStart(a.node, a.offset);
  r.setEnd(b.node, b.offset);
  return r;
}

/** Text of [start, end) inside `parent`, with the document's internal links as links; adds its runs to `runs`. */
export function emitText(doc: CanonicalDocument, runs: Run[], parent: HTMLElement, start: number, end: number, firstLink: number): void {
  const idx = indexOf(doc);
  const od = parent.ownerDocument;
  const links = doc.structure.links;
  const text = (a: number, b: number, into: Node) => {
    if (b <= a) return;
    const node = od.createTextNode(idx.slice(a, b));
    into.appendChild(node);
    runs.push({ start: a, end: b, node });
  };
  let cursor = start;
  for (let k = firstLink; k < links.length && links[k]!.start < end; k++) {
    const l = links[k]!;
    const s = Math.max(l.start, start);
    const e = Math.min(l.end, end);
    if (e <= s) continue;
    text(cursor, s, parent);
    const a = od.createElement("a");
    a.href = l.href;
    a.dataset.href = l.href;
    a.dataset.link = String(k); // index into doc.structure.links (carries the note role)
    a.className = "rf-link";
    text(s, e, a);
    parent.appendChild(a);
    cursor = e;
  }
  text(cursor, end, parent);
}

export class Projection {
  readonly root: HTMLElement;
  /** One element per paragraph span, in order. */
  readonly paragraphElements: HTMLElement[] = [];
  /**
   * One container per chapter when the document has more than one chapter, otherwise none. The containers are
   * built once and never moved: only the paginated layout gives them a box (each is its own column flow, so a
   * chapter starts on a new page, F-R1-2); every other layout shows them as `display: contents`. Moving
   * thousands of paragraphs into and out of containers on each layout switch cost WebKit 4-37 s (D4 probe).
   */
  readonly chapterElements: HTMLElement[] = [];
  private readonly runs: Run[] = [];

  constructor(readonly doc: CanonicalDocument, readonly paragraphs: SpanLayer, ownerDocument: Document = document, chapters?: SpanLayer) {
    const blocks = doc.structure.blocks;
    let bi = 0;
    /** Innermost semantic block containing the span (blocks are sorted outer-first by start). */
    const blockOf = (s: Span): { kind: BlockKind; level: number | null } | null => {
      while (bi < blocks.length && blocks[bi]!.end <= s.start) bi++;
      let found: { kind: BlockKind; level: number | null } | null = null;
      for (let k = bi; k < blocks.length && blocks[k]!.start <= s.start; k++) {
        const b = blocks[k]!;
        if (b.end >= s.end) found = b;
      }
      return found;
    };
    this.root = ownerDocument.createElement("div");
    this.root.className = "rf-text";
    this.root.setAttribute("lang", doc.language ?? "und");
    const links = doc.structure.links;
    let li = 0;
    const parts = chapters && chapters.spans.length > 1 ? chapters.spans : [];
    let ci = -2;
    let parent: HTMLElement = this.root;
    paragraphs.spans.forEach((para, pi) => {
      if (parts.length) {
        // The last chapter starting at or before the paragraph; text before the first chapter (-1) is its own container.
        let k = Math.max(-1, ci);
        while (k + 1 < parts.length && parts[k + 1]!.start <= para.start) k++;
        if (k !== ci) {
          parent = ownerDocument.createElement("div");
          parent.className = "rf-chapter";
          parent.dataset.chapter = String(k);
          this.chapterElements.push(parent);
          this.root.appendChild(parent);
          ci = k;
        }
      }
      const p = ownerDocument.createElement("p");
      p.dataset.para = String(pi);
      p.dir = "auto"; // RTL paragraphs (Arabic) get their own base direction
      // Semantics survive into the presentation: kind for styling, heading role for assistive technology.
      const block = blockOf(para);
      if (block) {
        p.dataset.block = block.kind;
        if (block.kind === "heading") {
          p.setAttribute("role", "heading");
          p.setAttribute("aria-level", String(block.level ?? 2));
        }
      }
      this.paragraphElements.push(p);
      while (li < links.length && links[li]!.end <= para.start) li++;
      emitText(doc, this.runs, p, para.start, para.end, li);
      parent.appendChild(p);
    });
  }

  rangeFor(span: Span): Range | null {
    return rangeOver(this.doc, this.runs, span);
  }

  textOf(span: Span): string {
    return indexOf(this.doc).slice(span.start, span.end);
  }
}

/**
 * Part of the document in one region: the selected spans, rebuilt from canonical text whenever they change. Paragraph
 * semantics (kind, heading role and level, direction) are those of the projection. Never source markup.
 */
export class Fragment {
  readonly root: HTMLElement;
  private runs: Run[] = [];
  private shown = "";

  constructor(private readonly projection: Projection) {
    const full = projection.root;
    this.root = full.ownerDocument.createElement("div");
    this.root.className = "rf-text rf-fragment";
    this.root.setAttribute("lang", full.getAttribute("lang") ?? "und");
  }

  /** Returns whether the content changed. */
  render(spans: readonly Span[]): boolean {
    const key = JSON.stringify(spans.map((s) => [s.start, s.end]));
    if (key === this.shown) return false;
    this.shown = key;
    this.runs = [];
    const { doc, paragraphs, paragraphElements } = this.projection;
    const links = doc.structure.links;
    const out: HTMLElement[] = [];
    let last = null as { index: number; el: HTMLElement; end: number } | null;
    for (const s of spans) {
      const range = overlappingIndices(paragraphs.spans, s.start, s.end);
      if (!range) continue;
      for (let i = range[0]; i <= range[1]; i++) {
        const para = paragraphs.spans[i]!;
        const start = Math.max(s.start, para.start);
        const end = Math.min(s.end, para.end);
        if (end <= start) continue;
        let el: HTMLElement;
        if (last?.index === i) {
          el = last.el;
          // Text between two selected parts is left out: show that it is (a drawn mark, not part of the text).
          if (start > last.end && /\S/u.test(indexOf(doc).slice(last.end, start))) {
            const gap = el.ownerDocument.createElement("span");
            gap.className = "rf-gap";
            gap.setAttribute("aria-hidden", "true");
            el.appendChild(gap);
          } else if (start > last.end) emitText(doc, this.runs, el, last.end, start, links.length);
        } else {
          el = paragraphElements[i]!.cloneNode(false) as HTMLElement;
          delete el.dataset.para;
          out.push(el);
        }
        let k = 0;
        for (let hi = links.length; k < hi; ) {
          const m = (k + hi) >> 1;
          if (links[m]!.end > start) hi = m;
          else k = m + 1;
        }
        emitText(doc, this.runs, el, start, end, k);
        last = { index: i, el, end };
      }
    }
    this.root.replaceChildren(...out);
    return true;
  }

  rangeFor(span: Span): Range | null {
    const first = this.runs[0];
    const last = this.runs.at(-1);
    if (!first || !last || span.end <= first.start || span.start >= last.end) return null;
    return rangeOver(this.projection.doc, this.runs, span);
  }
}
