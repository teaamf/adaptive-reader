/**
 * The paged flow: how a region shows the whole document as pages. It owns geometry only: it measures the computed page
 * layer and shows the page holding a position. It never reads or writes reading state.
 */
import { indexOf, type Span, type SpanLayer, unitIndexAt } from "@reader/core";
import type { Projection } from "./projection.js";

export interface PagedFlow {
  /** Measure the page layer for the current geometry. */
  measure(): Span[];
  /** Show the page holding the position; returns that page's span, or null before the first measurement. */
  show(at: number): Span | null;
  destroy(): void;
  describe(): { pages: number; page: number; stride: number; containers: number };
}

export interface PagedDeps {
  /** The reading area: where focus goes when its element is not on the visible page. */
  host: HTMLElement;
  /** The region the pages fill. */
  box: HTMLElement;
  projection: Projection;
  words: SpanLayer;
  params: Record<string, unknown>;
  /** Whether links of this region may be in the Tab order (the region is exposed and owns the keyboard or its links). */
  focusable: boolean;
  /** Records what the flow did about focus (an observation of type "focus"); never changes reading state. */
  report: (payload: Record<string, unknown>) => void;
}

const px = (el: Element, prop: string) => parseFloat(getComputedStyle(el).getPropertyValue(prop)) || 0;

/**
 * layout.paginated@1: CSS multi-column pages, translated horizontally; page map measured from word geometry.
 * Each chapter is its own multi-column container, widened to a whole number of pages, so every chapter starts
 * on a new page (F-R1-2). This does not rely on `break-before: column`, which Firefox ignores (bug 1840944).
 */
export function pagedFlow({ host, box, projection, words, params, focusable, report }: PagedDeps): PagedFlow {
  const viewport = host.ownerDocument.createElement("div");
  viewport.className = "rf-paged";
  const content = projection.root;
  // One column container per chapter (built by the projection, never moved); a document without chapters is
  // one container, the text root itself.
  const groups: HTMLElement[] = projection.chapterElements.length > 0 ? [...projection.chapterElements] : [content];
  content.classList.add(groups[0] !== content ? "rf-chaptered" : "rf-columns");
  content.style.setProperty("--rf-max-line", `${String(params.maxLineLengthCh)}ch`);
  viewport.style.setProperty("--rf-margin", `${String(params.marginsEm)}em`);
  viewport.appendChild(content);
  box.appendChild(viewport);
  let pages: Span[] = [];
  /** On-screen page of each page-map entry (a page without words still exists on screen: review of D4, P1). */
  let screen: number[] = [];
  let stride = 1;
  let page = 0;

  // F-AUD-1 (r3-spec 05 §4): invisible content is never focusable, and focus never scrolls the page strip.
  // (B) the containers are `overflow: clip` (styles.ts), so they cannot be scrolled; (A) links off the visible page
  // leave the Tab order on every show; (C) focus that still lands off the page (script, assistive technology) goes
  // to the reading area, recorded; (D) a page turn that hides the focused link moves focus to the reading area;
  // (E) any residual scroll offset is recorded and removed, never hidden. Focus never moves the reading position.
  const links = (): HTMLElement[] => [...content.querySelectorAll<HTMLElement>("a.rf-link")];
  // A link is on the visible page when any of its fragments is: a link split across a page boundary stays reachable
  // on both pages (O23 §3A forbids making visible links unreachable). Clipping, not scrolling, hides the other part.
  const visible = (el: Element) => {
    const box = viewport.getBoundingClientRect();
    return [...el.getClientRects()].some((q) => q.width > 0 && q.left >= box.left - 0.5 && q.right <= box.right + 0.5 && q.top >= box.top - 0.5 && q.bottom <= box.bottom + 0.5);
  };
  const toHost = (event: string, reason: string, el: HTMLElement | null) => {
    host.focus({ preventScroll: true });
    report({ event, reason, link: el?.dataset.link !== undefined ? Number(el.dataset.link) : null });
  };
  const guard = (when: string) => {
    for (const el of [host, box, viewport, content]) {
      if (el.scrollLeft !== 0 || el.scrollTop !== 0) {
        report({ event: "scroll-offset", when, element: el === host ? "host" : el === box ? "region" : el === viewport ? "page" : "content", left: el.scrollLeft, top: el.scrollTop });
        el.scrollLeft = 0;
        el.scrollTop = 0;
      }
    }
  };
  const onFocusIn = (e: FocusEvent) => {
    const el = e.target as HTMLElement;
    if (el === host || !content.contains(el) || visible(el)) return;
    toHost("redirected", "off-page", el);
    guard("focus");
  };
  viewport.addEventListener("focusin", onFocusIn);
  // Links in reading order with their text positions. Only a link whose text overlaps the page can be on it, so a page
  // turn asks for the geometry of those alone and touches only what changes (O25: it was every link of the document).
  const all = links().map((el) => ({ el, ...projection.doc.structure.links[Number(el.dataset.link)]! }));
  for (const { el } of all) el.tabIndex = -1;
  let reachable: HTMLElement[] = [];
  const updateFocusable = () => {
    const p = pages[page];
    const now = !focusable || !p ? [] : all.filter((l) => l.start < p.end && l.end > p.start).map((l) => l.el).filter(visible); // all reads first
    for (const el of reachable) if (!now.includes(el)) el.tabIndex = -1;
    for (const el of now) if (!reachable.includes(el)) el.removeAttribute("tabindex");
    reachable = now;
  };

  return {
    measure() {
      content.style.transform = "translateX(0)";
      // Margins are set in em, so very large text in a small region can leave no room for a line: browsers then stop
      // making columns and the text runs off below the page (WebKit, O29 closure). The margins give way until two lines
      // fit. A reversible convention (ADR-014), not a claim about reading.
      viewport.style.removeProperty("padding");
      const line = parseFloat(getComputedStyle(content).lineHeight) || 1.5 * parseFloat(getComputedStyle(content).fontSize);
      if (viewport.clientHeight - px(viewport, "padding-top") - px(viewport, "padding-bottom") < 2 * line) {
        const pad = Math.max(0, Math.floor((viewport.clientHeight - 2 * line) / 2));
        viewport.style.padding = `${Math.min(pad, px(viewport, "padding-top"))}px`;
      }
      const width = viewport.clientWidth - px(viewport, "padding-left") - px(viewport, "padding-right");
      const height = viewport.clientHeight - px(viewport, "padding-top") - px(viewport, "padding-bottom");
      const gap = Math.max(16, px(viewport, "padding-left") * 2);
      stride = width + gap;
      content.style.height = `${height}px`;
      for (const g of groups) {
        g.style.columnWidth = `${width}px`;
        g.style.columnGap = `${gap}px`;
        g.style.height = `${height}px`;
        if (g !== content) {
          g.style.width = `${width}px`; // one column; its further columns overflow to the right
          g.style.marginRight = "0px";
        }
      }
      if (groups[0] !== content) {
        // Read every chapter's extent (one layout), then widen each to whole pages (one more layout).
        const extents = groups.map((g) => {
          const left = g.getBoundingClientRect().left;
          const last = g.lastElementChild?.getClientRects();
          const right = last && last.length ? last[last.length - 1]!.right : left + width;
          return Math.max(1, Math.floor((right - left - 1) / stride) + 1);
        });
        groups.forEach((g, i) => {
          g.style.width = `${extents[i]! * stride - gap}px`;
          g.style.marginRight = `${gap}px`;
        });
      }
      const origin = content.getBoundingClientRect().left;
      const pageOfRect = (r: DOMRect) => Math.max(0, Math.floor((r.left - origin + 1) / stride));
      const pageOfWord = (i: number) => {
        const r = projection.rangeFor(words.spans[i]!)?.getClientRects()[0];
        return r ? pageOfRect(r) : -1;
      };
      /** The page of the last box with ink of a span; -1 when it has none. */
      const pageOfEnd = (s: Span) => {
        const rs = [...(projection.rangeFor(s)?.getClientRects() ?? [])].filter((r) => r.width > 0);
        return rs.length ? pageOfRect(rs[rs.length - 1]!) : -1;
      };
      /**
       * A word broken over a column end (overflow-wrap) is drawn on two pages. The later page starts where its part of the
       * word does, at the first code point drawn there, so each page holds what it shows (O29 §4 review): a word that
       * belonged wholly to the first page could never be wholly visible on it, and playing would stop there for good.
       */
      const startOn = (a: number, p: number) => {
        const w = a > 0 ? ws[a - 1]! : null;
        if (!w || pageOfEnd(w) < p) return ws[a]!.start;
        let x = w.start + 1;
        let y = w.end - 1;
        while (x < y) {
          const m = (x + y) >> 1;
          if (pageOfEnd({ start: w.start, end: m + 1 }) >= p) y = m;
          else x = m + 1;
        }
        return x;
      };
      // Page starts = the first word on each page. Measured per paragraph (one call per column
      // fragment), with a binary search over words only inside paragraphs that cross a page
      // boundary: O(paragraphs + boundaries × log words) instead of one measurement per word.
      const starts: number[] = [];
      const onScreen: number[] = [];
      /** For each on-screen page, the first paragraph with text on it (by index). */
      const paraOnPage = new Map<number, number>();
      let last = -1;
      const ws = words.spans;
      projection.paragraphElements.forEach((el, pi) => {
        const rects = el.getClientRects();
        if (!rects.length) return;
        const para = projection.paragraphs.spans[pi]!;
        for (const r of rects) {
          const q = pageOfRect(r);
          if (!paraOnPage.has(q)) paraOnPage.set(q, pi);
        }
        let lo = Math.max(0, unitIndexAt(ws, para.start));
        if (ws[lo] && ws[lo]!.end <= para.start) lo++;
        let hi = lo;
        while (hi < ws.length && ws[hi]!.start < para.end) hi++;
        if (lo >= hi) return;
        const lastPage = Math.max(pageOfRect(rects[0]!), pageOfRect(rects[rects.length - 1]!), pageOfWord(hi - 1));
        while (lastPage > last) {
          // First word in [lo, hi) on a page after `last` (pages are monotonic in reading order).
          let a = lo;
          let b = hi - 1;
          while (a < b) {
            const m = (a + b) >> 1;
            if (pageOfWord(m) > last) b = m;
            else a = m + 1;
          }
          const p = pageOfWord(a);
          if (p <= last) break;
          starts.push(startOn(a, p));
          onScreen.push(p);
          last = p;
          lo = a;
        }
      });
      // Every on-screen page gets an entry. A page on which no word starts holds a wordless paragraph (a "* * *"
      // separator) or the continuation of a word or paragraph begun on an earlier page (a long unbreakable string
      // split at a column end). Its entry starts at the first character on that page: the smallest code point c in
      // its first paragraph whose text up to c ends on that page or later (O15: every laid-out page reachable).
      const pageOfPrefix = (para: Span, c: number) => {
        const rs = projection.rangeFor({ start: para.start, end: c + 1 })?.getClientRects();
        return rs && rs.length ? pageOfRect(rs[rs.length - 1]!) : -1;
      };
      const entries = starts.map((s, i) => ({ start: s, page: onScreen[i]! }));
      for (const [q, pi] of paraOnPage) {
        if (onScreen.includes(q)) continue;
        const para = projection.paragraphs.spans[pi]!;
        let a = para.start;
        let b = para.end - 1;
        while (a < b) {
          const m = (a + b) >> 1;
          if (pageOfPrefix(para, m) >= q) b = m;
          else a = m + 1;
        }
        entries.push({ start: a, page: q });
      }
      entries.sort((a, b) => a.page - b.page);
      if (entries.length) entries[0]!.start = 0; // the first page starts the document
      const end = indexOf(projection.doc).cpLength;
      const kept = entries.filter((e, i) => i === 0 || e.start > entries[i - 1]!.start);
      pages = kept.map((e, i) => ({ start: e.start, end: kept[i + 1]?.start ?? end })).filter((s) => s.end > s.start);
      screen = kept.map((e) => e.page);
      page = 0;
      return pages;
    },
    show(at) {
      if (!pages.length) return null;
      page = unitIndexAt(pages, at);
      content.style.transform = `translateX(${-(screen[page] ?? page) * stride}px)`;
      updateFocusable();
      const active = host.ownerDocument.activeElement as HTMLElement | null;
      if (active && active !== host && content.contains(active) && !visible(active)) toHost("restored", "page-turn", active);
      guard("show");
      return pages[page] ?? null;
    },
    destroy() {
      viewport.removeEventListener("focusin", onFocusIn);
      for (const a of links()) a.removeAttribute("tabindex");
      content.classList.remove("rf-columns", "rf-chaptered");
      for (const el of new Set([content, ...groups])) {
        for (const prop of ["transform", "column-width", "column-gap", "height", "width", "margin-right"]) el.style.removeProperty(prop);
      }
      viewport.style.removeProperty("padding");
      viewport.remove();
    },
    describe: () => ({ pages: pages.length, page, stride, containers: groups.length }),
  };
}

/**
 * Layout policies this renderer executes, with the version of the code that does. Every policy is drawn by the region
 * renderer (regions.ts, R3.3) from the effective region map; `layout.paginated@1` uses the paged flow above inside its
 * region, and `layout.focus-panel@1` is the map {pane: focus, text: document} (r3-spec 05 §2).
 */
export const LAYOUTS: Record<string, { implementation: string }> = {
  "layout.paginated@1": { implementation: "dom-0.3.0" },
  "layout.focus-panel@1": { implementation: "dom-0.2.0" },
};
