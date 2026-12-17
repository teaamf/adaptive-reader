/**
 * Input adapter: browser events → the closed trigger vocabulary (ADR-005).
 * It knows nothing about actions; the active configuration's bindings do.
 * Internal links are the one exception: activating one is reported as a link,
 * which the reader turns into an excursion or a return.
 */
import { keyTrigger, type KeyPlace } from "./keys.js";

/** Pointer triggers this adapter produces: exact names, for honest producer information (R3.4, O29 §9). */
export const POINTER_TRIGGERS = ["tap.left", "tap.center", "tap.right", "swipe.left", "swipe.right"] as const;

export interface InputHandlers {
  /** True if a binding handled it. `repeat`: a key held down (its bound action says whether that repeats, O30 §3). */
  trigger(name: string, repeat?: boolean): boolean;
  /** `index` is the link's position in `doc.structure.links`. */
  link(index: number): void;
}

const SWIPE_PX = 50;
/** Movement beyond this is a drag, not a tap (CSS px). */
const TAP_SLOP_PX = 10;

/** True when the reader has selected text inside the host: a click that ends a selection is not a tap. */
function selectionInside(host: HTMLElement): boolean {
  const sel = host.ownerDocument.defaultView?.getSelection?.();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return false;
  const node = sel.getRangeAt(0).commonAncestorContainer;
  return host.contains(node);
}

/**
 * True when (x, y) lies on a character of text inside the host. A mouse click there is a selection gesture on
 * desktop (click, double-click, triple-click), never a page turn (F-R26-5). Glyph boxes are measured, so the
 * whitespace beside or between lines does not count as text.
 */
function onText(host: HTMLElement, x: number, y: number): boolean {
  const doc = host.ownerDocument as Document & { caretPositionFromPoint?(x: number, y: number): { offsetNode: Node; offset: number } | null };
  let node: Node | null = null;
  let offset = 0;
  if (doc.caretPositionFromPoint) {
    const p = doc.caretPositionFromPoint(x, y);
    if (p) ({ offsetNode: node, offset } = p);
  } else if (doc.caretRangeFromPoint) {
    const r = doc.caretRangeFromPoint(x, y);
    if (r) ({ startContainer: node, startOffset: offset } = r);
  }
  if (!node || node.nodeType !== Node.TEXT_NODE || !host.contains(node)) return false;
  const len = (node as Text).length;
  const range = doc.createRange();
  for (const i of [offset - 1, offset]) {
    if (i < 0 || i >= len) continue;
    range.setStart(node, i);
    range.setEnd(node, i + 1);
    for (const b of range.getClientRects()) if (x >= b.left - 1 && x <= b.right + 1 && y >= b.top - 1 && y <= b.bottom + 1 && b.width > 0) return true;
  }
  return false;
}

export function attachInput(host: HTMLElement, handlers: InputHandlers): () => void {
  /** The kind of pointer that pressed last (mouse, touch, pen), so a click can be read by its input (F-R26-5). */
  let lastType: string | null = null;
  let down: { x: number; y: number; id: number; type: string } | null = null;
  /** The last pointer sequence was a swipe or a drag, so the click that follows it is not a tap. */
  let consumed = false;

  const onDown = (e: PointerEvent) => {
    if (!e.isPrimary) return;
    down = { x: e.clientX, y: e.clientY, id: e.pointerId, type: e.pointerType };
    lastType = e.pointerType;
    consumed = false;
  };
  // A cancelled pointer (the browser took it over, for example to scroll or select) never completes later (AC-8c).
  const onCancel = (e: PointerEvent) => {
    if (down && e.pointerId === down.id) {
      down = null;
      consumed = true;
    }
  };
  const onUp = (e: PointerEvent) => {
    if (!down || e.pointerId !== down.id) return;
    const dx = e.clientX - down.x;
    const dy = e.clientY - down.y;
    const type = down.type;
    down = null;
    if (Math.hypot(dx, dy) > TAP_SLOP_PX) consumed = true; // a drag: never also a tap
    // Only touch and pen swipe; a mouse drag selects text and never turns a page (AC-8a).
    if (type !== "mouse" && Math.abs(dx) > SWIPE_PX && Math.abs(dx) > 1.5 * Math.abs(dy)) {
      handlers.trigger(dx > 0 ? "swipe.right" : "swipe.left");
    }
  };
  const onClick = (e: MouseEvent) => {
    // A click with no pointer press of its own (assistive technology, element.click()) is a tap: `lastType`
    // belongs to one click only (O17 P3-10).
    const mouse = lastType === "mouse";
    lastType = null;
    const link = (e.target as Element | null)?.closest?.("a.rf-link") as HTMLAnchorElement | null;
    if (link) {
      e.preventDefault();
      handlers.link(Number(link.dataset.link));
      return;
    }
    if (consumed) {
      consumed = false;
      return;
    }
    if (selectionInside(host)) return; // a click that ends with selected text is not a tap (AC-8b)
    // Input-specific default (F-R26-5): with a mouse, a click on text selects; only the margins and gaps turn
    // pages. Touch and pen taps keep their zones everywhere. No click is delayed.
    // The centre zone is not navigation (it pauses and resumes automatic progression), so it keeps its tap: in
    // one-word reading the word sits in the centre, and a click on it must still pause (O17 P2-2).
    const box = host.getBoundingClientRect();
    const third = (e.clientX - box.left) / box.width;
    const zone = third < 1 / 3 ? "tap.left" : third > 2 / 3 ? "tap.right" : "tap.center";
    if (mouse && zone !== "tap.center" && onText(host, e.clientX, e.clientY)) return;
    handlers.trigger(zone);
  };
  /**
   * Where focus is, for the key rules (keys.ts). A link in the text belongs to the reading area (R3.1b); every other link,
   * control, field and editable element keeps its own keys. Reading keys act only from the reading area or the page
   * itself, never from a focused panel or sheet over it (R2.6 P1-1), nor while the reading area is inert under a
   * modal sheet, even when focus has fallen to the page body (O17 P1-1).
   */
  const placeOf = (t: Element | null): KeyPlace => {
    const doc = host.ownerDocument;
    if (host.closest("[inert]")) return "elsewhere";
    if (t?.closest("a.rf-link") && host.contains(t)) return "text-link";
    if (t && (t.closest("input, select, textarea, button, a") || (t as HTMLElement).isContentEditable)) return "elsewhere";
    if (t && t !== doc.body && t !== doc.documentElement && !host.contains(t)) return "elsewhere";
    return "reading";
  };
  const onKey = (e: KeyboardEvent) => {
    const trigger = keyTrigger(e, placeOf(e.target as Element | null));
    if (trigger && handlers.trigger(trigger, e.repeat)) e.preventDefault();
  };

  host.addEventListener("pointerdown", onDown);
  host.addEventListener("pointerup", onUp);
  host.addEventListener("pointercancel", onCancel);
  host.addEventListener("click", onClick);
  window.addEventListener("keydown", onKey);
  return () => {
    host.removeEventListener("pointerdown", onDown);
    host.removeEventListener("pointerup", onUp);
    host.removeEventListener("pointercancel", onCancel);
    host.removeEventListener("click", onClick);
    window.removeEventListener("keydown", onKey);
  };
}
