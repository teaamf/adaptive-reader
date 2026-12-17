/**
 * The region renderer (R3.3; r3-spec 05 §2–§3): draws any effective region map and measures what each region shows. It
 * owns geometry only and never reads or writes reading state: the reader hands it each region's selected spans.
 *
 * Four quantities are kept apart per region (O20 §8): the **selected scope** (given), the **visual treatment** (typography
 * and emphasis rule ids), the **rendered extent** (what the layout drew around the visible part, which emphasis is applied
 * to) and the **visible extent**: the words whose whole line box lies inside the region's box and the reading area,
 * measured from layout. A page is measured in the same way (O29 §4): the page map says which text belongs to it, not
 * that the text is visible. Obstruction by the interface is not part of it: whole-area obstruction is an inhibition (r14).
 *
 * Nothing branches on a mode, a preset or a region id; every decision is a region field.
 */
import { type EffectiveRegion, type Scope, shownRegions, type Span, type SpanLayer, TYPOGRAPHY } from "@reader/core";
import { pagedFlow, type PagedFlow } from "./layouts.js";
import { Fragment, type Projection } from "./projection.js";

export interface RegionView {
  /** Canonical position to keep on screen (progress, excursion position or explicit focus). */
  at: number;
  focus: Span | null;
  /** The selected spans of a scope. */
  scope: (s: Scope) => Span[];
  playing: boolean;
}

export interface RegionReport {
  id: string;
  scope: Scope;
  accessibility: EffectiveRegion["accessibility"];
  /** Quantity 1 (the whole document is given as one span). */
  selected: Array<[number, number]>;
  /** Quantity 3: what is drawn at and around the visible part. */
  rendered: Array<[number, number]>;
  /** Quantity 4, measured. */
  visible: Array<[number, number]>;
}

/** A region as the emphasis engine sees it. */
export interface RegionSurface {
  rendered: Span[];
  emphasis: readonly string[];
  rangeFor(span: Span): Range | null;
}

export interface RegionLayoutDeps {
  host: HTMLElement;
  projection: Projection;
  words: SpanLayer;
  regions: Readonly<Record<string, EffectiveRegion>>;
  params: Record<string, unknown>;
  /** A further full projection, for a second region that shows the document. */
  project: () => Projection;
  report: (payload: Record<string, unknown>) => void;
  /** A region was scrolled, by the reader or by `show`. */
  onScroll: () => void;
}

interface Drawn {
  id: string;
  region: EffectiveRegion;
  box: HTMLElement;
  /** Document flows have a projection, every other scope a fragment. */
  projection: Projection | null;
  fragment: Fragment | null;
  paged: PagedFlow | null;
  selected: Span[];
  /** The page shown by a paged flow. */
  page: Span | null;
  fontPx: number;
  /** The size fit-shrink ended at, when it had to shrink. */
  shrunkTo: number | null;
}

/** Text is never shrunk below the smallest registered body size (a bound of the registry, not a legibility claim). */
const MIN_FONT_PX = (TYPOGRAPHY.fontSizePx as { min: number }).min;
const EPS = 0.5;
/** What can be seen of a region: its box inside the reading area, in screen coordinates. */
interface Clip { left: number; right: number; top: number; bottom: number }
const pair = (s: Span): [number, number] => [s.start, s.end];

const LABELS: Record<Scope, string> = { focus: "Current text", context: "Context", advancement: "Next to advance", page: "Page", document: "Text", fixed: "Selected text" };

export class RegionLayout {
  private readonly wrap: HTMLElement;
  private readonly drawn: Drawn[] = [];
  /** The position last shown: a word it lies inside may be readable from there on only. */
  private at = 0;

  constructor(private readonly deps: RegionLayoutDeps) {
    const { host, projection, regions, params } = deps;
    const od = host.ownerDocument;
    const div = (cls: string) => {
      const el = od.createElement("div");
      el.className = cls;
      return el;
    };
    this.wrap = div("rf-regions");
    const column = div("rf-column");
    const shown = shownRegions(regions);
    // The reader's own projection goes to the region that needs it most: paginated, then the main one.
    const documents = shown.filter(([, r]) => r.scope === "document");
    const own = (documents.find(([, r]) => r.flow === "paginated") ?? documents.find(([, r]) => r.placement === "main") ?? documents[0])?.[0];
    for (const [id, region] of shown) {
      const box = div("rf-region");
      box.dataset.region = id;
      box.dataset.scope = region.scope;
      box.dataset.placement = region.placement;
      const isDocument = region.scope === "document";
      const p = isDocument ? (id === own ? projection : deps.project()) : null;
      const d: Drawn = { id, region, box, projection: p, fragment: p ? null : new Fragment(projection), paged: null, selected: [], page: null, fontPx: 0, shrunkTo: null };
      const root = p?.root ?? d.fragment!.root;
      root.style.setProperty("--rf-max-line", `${String(params.maxLineLengthCh)}ch`);
      if (region.accessibility === "duplicate-hidden") {
        box.setAttribute("aria-hidden", "true");
        box.tabIndex = -1; // some engines make a scrolling box a Tab stop of its own
        // That also lets a click focus it, and focus must not rest in text hidden from assistive technology.
        box.addEventListener("focus", () => host.focus({ preventScroll: true }));
      }
      if (region.accessibility === "accessible" || region.accessibility === "announced") {
        box.setAttribute("role", "region");
        box.setAttribute("aria-label", LABELS[region.scope]);
      }
      if (region.flow === "paginated") d.paged = pagedFlow({ host, box, projection: p!, words: deps.words, params, focusable: this.focusable(d, shown), report: deps.report });
      else {
        box.classList.add(isDocument ? "rf-context" : "rf-unit");
        if (region.scope === "focus") box.classList.add("rf-pane");
        if (!isDocument && region.overflow !== "clip") box.classList.add("rf-scrolls");
        box.appendChild(root);
        if (isDocument) this.setFocusable(root, this.focusable(d, shown));
        box.addEventListener("scroll", deps.onScroll, { passive: true });
      }
      this.drawn.push(d);
    }
    const at = (p: EffectiveRegion["placement"]) => this.drawn.filter((d) => d.region.placement === p).map((d) => d.box);
    column.append(...at("before"), ...at("main"), ...at("after"));
    this.wrap.append(...at("start"), column, ...at("end"));
    host.appendChild(this.wrap);
  }

  /**
   * Whether the region's links are Tab stops. Never in a region hidden from assistive technology; always in the keyboard
   * owner; elsewhere only when the owner does not show the same text, so a link that exists nowhere else stays reachable.
   */
  private focusable(d: Drawn, shown: ReadonlyArray<[string, EffectiveRegion]>): boolean {
    if (d.region.accessibility === "duplicate-hidden") return false;
    if (d.region.keyboard === "owner") return true;
    return !shown.some(([id, r]) => id !== d.id && r.keyboard === "owner" && (r.scope === "document" || r.scope === d.region.scope));
  }
  private setFocusable(root: HTMLElement, on: boolean): void {
    for (const a of root.querySelectorAll<HTMLElement>("a.rf-link")) {
      if (on) a.removeAttribute("tabindex");
      else a.tabIndex = -1;
    }
  }

  /** Size and style every region for the current geometry, then measure the page layer; null without a paginated region. */
  measure(typography: Readonly<Record<string, string | number>>): Span[] | null {
    const { host } = this.deps;
    let pages: Span[] | null = null;
    for (const d of this.drawn) {
      const t = { ...typography, ...d.region.typography };
      const font = Number(t.fontSizePx) * Number(d.region.typography.scale ?? 1);
      d.fontPx = font;
      const st = d.box.style;
      st.fontFamily = String(t.fontFamily);
      st.fontSize = `${font}px`;
      st.lineHeight = String(t.lineHeight);
      // Restated per region: an inherited em length is the parent's computed px, not the region's own em.
      st.letterSpacing = `${String(t.letterSpacingEm)}em`;
      st.wordSpacing = `${String(t.wordSpacingEm)}em`;
      const { size, sizeValue, placement } = d.region;
      const beside = placement === "start" || placement === "end";
      st.height = "";
      st.width = "";
      if (placement !== "main") {
        const room = beside ? host.clientWidth : host.clientHeight;
        const px = size === "lines" ? Math.ceil(font * Number(t.lineHeight) * sizeValue) : size === "px" ? sizeValue : size === "proportion" ? room * sizeValue : null;
        // Lines are text lines: padding comes on top, so the content box holds them whole.
        st.boxSizing = size === "lines" ? "content-box" : "border-box";
        if (px !== null) st[beside ? "width" : "height"] = `${Math.min(px, room)}px`;
      }
    }
    for (const d of this.drawn) if (d.paged) pages = d.paged.measure();
    return pages;
  }

  /** Show the view: fill the fragments and, unless `follow` is false, bring the position on screen. */
  show(view: RegionView, follow = true): void {
    const shown = this.drawn.map((x) => [x.id, x.region] as [string, EffectiveRegion]);
    this.at = view.at;
    for (const d of this.drawn) {
      d.selected = view.scope(d.region.scope);
      // A live region that changed at every automatic step would never stop talking: polite, and off while playing.
      if (d.region.accessibility === "announced") d.box.setAttribute("aria-live", view.playing ? "off" : "polite");
      if (d.paged) {
        d.page = d.paged.show(view.at);
        continue;
      }
      if (d.fragment) {
        if (d.fragment.render(d.selected)) {
          this.setFocusable(d.fragment.root, this.focusable(d, shown));
          d.box.scrollTop = 0;
        }
        if (d.region.overflow === "fit-shrink") this.fit(d);
      }
      if (follow) this.keepInView(d, view);
      if (d.fragment && d.region.overflow === "clip") this.focusVisibleLinks(d, this.focusable(d, shown));
    }
  }

  /** A clipped region cannot be scrolled to a link past its edge, so only its visible links are Tab stops (05 §4). */
  private focusVisibleLinks(d: Drawn, on: boolean): void {
    const b = d.box.getBoundingClientRect();
    for (const a of d.fragment!.root.querySelectorAll<HTMLElement>("a.rf-link")) {
      const seen = on && [...a.getClientRects()].some((r) => r.width > 0 && r.top >= b.top - EPS && r.bottom <= b.bottom + EPS && r.left >= b.left - EPS && r.right <= b.right + EPS);
      if (seen) a.removeAttribute("tabindex");
      else a.tabIndex = -1;
    }
  }

  private fits(box: HTMLElement): boolean {
    return box.scrollHeight <= box.clientHeight + 1 && box.scrollWidth <= box.clientWidth + 1;
  }

  private fit(d: Drawn): void {
    const st = d.fragment!.root.style;
    st.fontSize = "";
    d.shrunkTo = null;
    if (this.fits(d.box) || d.fontPx <= MIN_FONT_PX) return;
    let lo = MIN_FONT_PX;
    let hi = d.fontPx;
    for (let i = 0; i < 7; i++) {
      const m = (lo + hi) / 2;
      st.fontSize = `${m}px`;
      if (this.fits(d.box)) lo = m;
      else hi = m;
    }
    st.fontSize = `${lo}px`; // still too long at the smallest size: the region scrolls (nothing is cut)
    d.shrunkTo = lo;
  }

  /**
   * Scroll only, never reflow. The focus is brought in when it fits; otherwise the word at the position is, near the top,
   * so that as much as possible of what follows it is visible.
   */
  private keepInView(d: Drawn, { at, focus }: RegionView): void {
    if (d.fragment && d.region.overflow === "clip") return;
    const within = (p: number) => d.selected.some((s) => p >= s.start && p < s.end);
    const span = d.projection ? focus : focus && within(focus.start) ? focus : null;
    const rect = span ? this.rangeFor(d, span)?.getBoundingClientRect() : undefined;
    const b = d.box.getBoundingClientRect();
    const h = this.deps.host.getBoundingClientRect();
    const box = { top: Math.max(b.top, h.top), bottom: Math.min(b.bottom, h.bottom), height: Math.min(b.bottom, h.bottom) - Math.max(b.top, h.top) };
    if (box.height <= 0) return;
    // Some engines keep only whole pixels of a scroll position, so text placed flush with the bottom edge would end up
    // to a pixel below it and count as cut. One pixel is kept free; text without that much room is followed by its words.
    const room = box.height - 1;
    // A third from the top, or higher when the text would otherwise not fit below that.
    const to = (r: DOMRect, top: number) => {
      d.box.scrollTop += r.top - top - Math.max(0, Math.min(box.height / 3, room - r.height));
    };
    if (span && rect && rect.height <= room) {
      if (rect.top < box.top || rect.bottom > box.bottom) to(rect, box.top);
      if (at >= span.start && at < span.end) return;
    }
    const word = this.wordAt(at);
    if (!word || (!d.projection && !within(word.start))) return;
    const r = this.rangeFor(d, word)?.getClientRects()[0];
    if (!r) return;
    const low = rect && rect.height > room && r.top > box.top + box.height / 2;
    if (r.top < box.top || r.bottom > box.bottom || low) to(r, box.top);
  }

  /** Index of the first word starting at or after p. */
  private firstWordFrom(p: number): number {
    const ws = this.deps.words.spans;
    let lo = 0;
    let hi = ws.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (ws[m]!.start >= p) hi = m;
      else lo = m + 1;
    }
    return lo;
  }
  private wordAt(p: number): Span | null {
    const ws = this.deps.words.spans;
    const i = this.firstWordFrom(p);
    return (i > 0 && ws[i - 1]!.end > p ? ws[i - 1] : ws[i]) ?? null;
  }

  private rangeFor(d: Drawn, span: Span): Range | null {
    return (d.projection ?? d.fragment!).rangeFor(span);
  }

  /** The part of `span` drawn wholly between `top` and `bottom`, by whole words; null when no word is. */
  private between(d: Drawn, span: Span, top: number, bottom: number): Span | null {
    const ws = this.deps.words.spans;
    const from = this.firstWordFrom(span.start);
    const to = this.firstWordFrom(span.end); // exclusive
    const rects = (i: number) => this.rangeFor(d, ws[i]!)?.getClientRects();
    // Words follow each other down the region, so both ends are found by bisection.
    let lo = from;
    let hi = to;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      const r = rects(m);
      if (r?.length && r[0]!.top >= top - EPS) hi = m;
      else lo = m + 1;
    }
    const first = lo;
    hi = to;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      const r = rects(m);
      if (r?.length && r[r.length - 1]!.bottom <= bottom + EPS) lo = m + 1;
      else hi = m;
    }
    // Text in which no word starts (punctuation, a line of asterisks) is measured by its own boxes; white space has none.
    const inside = (a: number, b: number) => a < b && [...(this.rangeFor(d, { start: a, end: b })?.getClientRects() ?? [])].every((r) => !r.width || (r.top >= top - EPS && r.bottom <= bottom + EPS));
    if (from === to) return inside(span.start, span.end) && this.rangeFor(d, span)?.getClientRects().length ? span : null;
    if (lo <= first) return null;
    const before = first === from ? span.start : ws[first - 1]!.end;
    const after = lo === to ? span.end : ws[lo]!.start;
    const last = Math.min(span.end, ws[lo - 1]!.end); // a word the region's text ends in is there only up to that end
    return { start: inside(before, ws[first]!.start) ? before : ws[first]!.start, end: inside(last, after) ? after : last };
  }

  /** What each region shows, measured now. */
  reports(): RegionReport[] {
    return this.drawn.map((d) => ({
      id: d.id, scope: d.region.scope, accessibility: d.region.accessibility, selected: d.selected.map(pair),
      rendered: this.rendered(d).map(pair), visible: this.visible(d).map(pair),
    }));
  }

  private visible(d: Drawn): Span[] {
    const b = d.box.getBoundingClientRect();
    const h = this.deps.host.getBoundingClientRect();
    const clip: Clip = { left: Math.max(b.left, h.left), right: Math.min(b.right, h.right), top: Math.max(b.top, h.top), bottom: Math.min(b.bottom, h.bottom) };
    if (clip.bottom - clip.top <= 1 || clip.right - clip.left <= 1) return [];
    let spans: Span[];
    if (d.paged) {
      // Usually all of the page's lines are inside, which one question to the layout answers; otherwise word by word.
      spans = !d.page ? [] : this.whole(d, d.page, clip) ? [d.page] : this.wholeWords(d, d.page, clip);
    } else {
      spans = d.selected.map((s) => this.between(d, s, clip.top, clip.bottom)).filter((s): s is Span => s !== null);
      const cut = d.box.scrollWidth > d.box.clientWidth + 1 || b.left < h.left - EPS || b.right > h.right + EPS;
      if (cut) spans = spans.flatMap((s) => this.wholeWords(d, s, clip));
    }
    const rest = this.restOfWord(d, spans, clip);
    return rest ? [rest, ...spans] : spans;
  }

  /** Whether `span` has boxes, and all of them lie inside `clip`. */
  private whole(d: Drawn, span: Span, clip: Clip): boolean {
    const rects = [...(this.rangeFor(d, span)?.getClientRects() ?? [])].filter((r) => r.width > 0);
    return rects.length > 0 && rects.every((r) => r.left >= clip.left - EPS && r.right <= clip.right + EPS && r.top >= clip.top - EPS && r.bottom <= clip.bottom + EPS);
  }

  /**
   * The position can lie inside a word whose beginning is out of view (a word longer than a line or a page): the rest of
   * it is readable text of its own when all of it is shown (O29 §3).
   */
  private restOfWord(d: Drawn, seen: readonly Span[], clip: Clip): Span | null {
    const w = this.wordAt(this.at);
    if (!w || w.start >= this.at || seen.some((s) => s.start <= this.at && s.end > this.at)) return null;
    if (!(d.page ? [d.page] : d.selected).some((s) => s.start <= this.at && s.end >= w.end)) return null;
    const rest = { start: this.at, end: w.end };
    return this.whole(d, rest, clip) ? rest : null;
  }

  /** The parts of `span` whose words lie wholly inside `clip` (a word `span` cuts counts as far as `span` goes). */
  private wholeWords(d: Drawn, span: Span, clip: Clip): Span[] {
    const ws = this.deps.words.spans;
    const out: Span[] = [];
    let open: Span | null = null;
    let i = this.firstWordFrom(span.start);
    if (i > 0 && ws[i - 1]!.end > span.start) i--; // `span` begins inside a word
    for (; i < ws.length && ws[i]!.start < span.end; i++) {
      const part = { start: Math.max(span.start, ws[i]!.start), end: Math.min(span.end, ws[i]!.end) };
      if (!this.whole(d, part, clip)) open = null;
      else if (open) open.end = part.end;
      else out.push((open = part));
    }
    return out;
  }

  private rendered(d: Drawn): Span[] {
    if (d.paged) return d.page ? [d.page] : d.selected; // not measured yet: the document is what there is
    if (d.fragment) return d.selected;
    // A scrolled document: the visible part and one region height around it, so that scrolling does not uncover text
    // without its emphasis before the next frame.
    const b = d.box.getBoundingClientRect();
    const els = d.projection!.paragraphElements;
    const find = (pred: (r: DOMRect) => boolean) => {
      let lo = 0;
      let hi = els.length;
      while (lo < hi) {
        const m = (lo + hi) >> 1;
        if (pred(els[m]!.getBoundingClientRect())) hi = m;
        else lo = m + 1;
      }
      return lo;
    };
    const first = find((r) => r.bottom >= b.top - b.height);
    const last = find((r) => r.top > b.bottom + b.height) - 1;
    const paras = d.projection!.paragraphs.spans;
    return last >= first && paras[first] ? [{ start: paras[first]!.start, end: paras[last]!.end }] : [];
  }

  surfaces(): RegionSurface[] {
    return this.drawn.map((d) => ({ rendered: this.rendered(d), emphasis: d.region.emphasis, rangeFor: (s) => this.rangeFor(d, s) }));
  }

  describe() {
    const paged = this.drawn.find((d) => d.paged)?.paged?.describe() ?? null;
    return {
      ...(paged ?? {}),
      boxes: this.drawn.map((d) => {
        const b = d.box.getBoundingClientRect();
        return { id: d.id, scope: d.region.scope, placement: d.region.placement, width: b.width, height: b.height, fontPx: d.fontPx, shrunkTo: d.shrunkTo };
      }),
    };
  }

  destroy(): void {
    for (const d of this.drawn) {
      d.paged?.destroy();
      d.box.removeEventListener("scroll", this.deps.onScroll);
      if (d.projection) {
        this.setFocusable(d.projection.root, true);
        d.projection.root.style.removeProperty("--rf-max-line");
      }
    }
    this.wrap.remove();
  }
}
