// Points in the reading area for pointer tests. Since F-R26-5 a mouse click on text selects and never turns a
// page, so a test that means "a tap" with a mouse must click where there is no text, and a test about clicks on
// text must click on a character. Both are found from the rendered glyph boxes.
import type { Page } from "@playwright/test";

type Zone = "left" | "center" | "right";
const ZONES: Record<Zone, [number, number]> = { left: [0, 1 / 3], center: [1 / 3, 2 / 3], right: [2 / 3, 1] };

/** A point in the zone with no character under it (a margin, a gap between lines or after a line). */
export const blankPoint = (page: Page, zone: Zone) => page.evaluate(([lo, hi]) => {
  const host = document.querySelector("[data-testid=reader]")!;
  const b = host.getBoundingClientRect();
  const glyphAt = (x: number, y: number) => {
    const r = document.caretRangeFromPoint?.(x, y);
    if (!r || r.startContainer.nodeType !== Node.TEXT_NODE) return false;
    const t = r.startContainer as Text;
    const range = document.createRange();
    for (const i of [r.startOffset - 1, r.startOffset]) {
      if (i < 0 || i >= t.length) continue;
      range.setStart(t, i);
      range.setEnd(t, i + 1);
      for (const q of range.getClientRects()) if (x >= q.left - 2 && x <= q.right + 2 && y >= q.top - 2 && y <= q.bottom + 2) return true;
    }
    return false;
  };
  for (const fx of [0.5, 0.25, 0.75, 0.1, 0.9]) {
    const x = b.left + b.width * (lo! + (hi! - lo!) * fx);
    for (let i = 0; i < 120; i++) {
      const y = b.top + b.height * (0.95 - i * 0.0075);
      if (!glyphAt(x, y)) return { x, y };
    }
  }
  return null;
}, ZONES[zone]);

/** The centre of a visible character of a word in the zone (letters only, so a double-click selects a word). */
export const textPoint = (page: Page, zone: Zone) => page.evaluate(([lo, hi]) => {
  const host = document.querySelector("[data-testid=reader]")!;
  const b = host.getBoundingClientRect();
  const walk = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let n = walk.nextNode() as Text | null; n; n = walk.nextNode() as Text | null) {
    for (let i = 0; i < n.length; i++) {
      if (!/\p{L}/u.test(n.data[i]!) || n.parentElement?.closest("a")) continue;
      range.setStart(n, i);
      range.setEnd(n, i + 1);
      const q = range.getClientRects()[0];
      if (!q || q.width === 0) continue;
      const x = q.left + q.width / 2;
      const y = q.top + q.height / 2;
      if (y < b.top + 4 || y > b.bottom - 4 || x < b.left + b.width * lo! || x > b.left + b.width * hi!) continue;
      if (document.elementFromPoint(x, y)?.closest("[data-testid=reader]") !== host) continue;
      return { x, y };
    }
  }
  return null;
}, ZONES[zone]);
