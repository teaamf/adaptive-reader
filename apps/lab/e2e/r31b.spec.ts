// R3.1b, F-AUD-1: invisible content is never focusable, and focus never moves the
// drawn page away from the engine's page. The oracles read rendered geometry; they do not trust the engine's
// page number. Browser automation only: no screen reader, no physical keyboard.
import { expect, type Page, test } from "@playwright/test";

test.describe.configure({ timeout: 120_000 });

const WIDTHS = [{ width: 320, height: 568 }, { width: 375, height: 700 }, { width: 768, height: 1024 }, { width: 1280, height: 800 }];
const settle = (page: Page) => page.evaluate(() => window.__lab!.reader.settled());
const progress = (page: Page) => page.evaluate(() => window.__lab!.reader.session.state.progress.start);

async function open(page: Page, size: { width: number; height: number }, doc = "alice") {
  await page.setViewportSize(size);
  await page.goto(`/?clock=fake&doc=${doc}`);
  await page.waitForFunction((d) => window.__lab?.reader.session.ctx.doc.docId === d && Boolean(window.__lab.clock), doc, { timeout: 60_000 });
  await settle(page);
}

/**
 * The geometry oracles of 07 §6 (1, 2, 3 and 5's measurement). Returns a list of violations, empty when all hold.
 * 1. every element of the reader has scrollLeft = scrollTop = 0;
 * 2. a focused element inside the reader lies within the visible clip box: at least one of its fragments inside, and none
 *    straddling the clip edge (R3.1b review M2: a link split across a page boundary keeps its other fragment on the
 *    neighbouring page, wholly outside; requiring every fragment inside would make such a visible link unreachable);
 * 3. the reported page's first and last characters lie inside the clip box, the neighbouring pages' edge characters outside.
 */
const geometry = (page: Page) => page.evaluate(() => {
  const r = window.__lab!.reader;
  const host = document.querySelector("[data-testid=reader]") as HTMLElement;
  const clip = host.querySelector(".rf-paged") as HTMLElement | null;
  const out: string[] = [];
  for (const el of [host, ...host.querySelectorAll("*")]) {
    if (el.scrollLeft !== 0 || el.scrollTop !== 0) out.push(`oracle 1: ${el.className || el.tagName} scrolled to ${el.scrollLeft},${el.scrollTop}`);
  }
  if (!clip) return { violations: out, page: null, pages: 0 };
  const box = clip.getBoundingClientRect();
  const inside = (q: DOMRect) => q.width > 0 && q.left >= box.left - 0.5 && q.right <= box.right + 0.5 && q.top >= box.top - 0.5 && q.bottom <= box.bottom + 0.5;
  const active = document.activeElement;
  if (active && active !== host && host.contains(active)) {
    const rects = [...active.getClientRects()];
    const meets = (q: DOMRect) => q.width > 0 && q.right > box.left + 0.5 && q.left < box.right - 0.5 && q.bottom > box.top + 0.5 && q.top < box.bottom - 0.5;
    if (!rects.some(inside) || rects.some((q) => meets(q) && !inside(q))) out.push(`oracle 2: focused ${active.tagName} "${(active.textContent ?? "").slice(0, 20)}" not inside the visible box`);
  }
  const pages = r.session.ctx.layers.page?.spans ?? [];
  const at = r.session.state.excursions.at(-1)?.at.start ?? r.session.state.progress.start;
  const i = pages.findIndex((p) => p.start <= at && at < p.end);
  const text = [...r.session.ctx.doc.text];
  /** The rect of the first (or last) visible character of a span: whitespace has no useful rect. */
  const edge = (s: { start: number; end: number }, last: boolean) => {
    for (let k = 0; k < s.end - s.start; k++) {
      const c = last ? s.end - 1 - k : s.start + k;
      if (/\s/u.test(text[c] ?? " ")) continue;
      const q = r.projection.rangeFor({ start: c, end: c + 1 })?.getClientRects()[0];
      if (q && q.width > 0) return q;
    }
    return null;
  };
  if (i >= 0) {
    const p = pages[i]!;
    for (const [name, q] of [["first", edge(p, false)], ["last", edge(p, true)]] as const) if (q && !inside(q)) out.push(`oracle 3: page ${i} ${name} character outside the clip box`);
    const before = pages[i - 1];
    const after = pages[i + 1];
    if (before) { const q = edge(before, true); if (q && inside(q)) out.push(`oracle 3: previous page's last character visible`); }
    if (after) { const q = edge(after, false); if (q && inside(q)) out.push(`oracle 3: next page's first character visible`); }
  } else out.push("oracle 3: no page contains the position");
  return { violations: out, page: i, pages: pages.length };
});

const focusObservations = (page: Page) => page.evaluate(() => window.__lab!.reader.observations.entries.filter((o) => o.type === "focus").map((o) => o.payload));
/** Turn pages until a link of the text lies on the visible page; returns its index in the text's links. */
const toPageWithLink = (page: Page) => page.evaluate(async () => {
  const r = window.__lab!.reader;
  const host = document.querySelector("[data-testid=reader]") as HTMLElement;
  for (let n = 0; n < 60; n++) {
    const box = host.querySelector(".rf-paged")!.getBoundingClientRect();
    const links = [...host.querySelectorAll("a.rf-link")];
    const k = links.findIndex((a) => { const q = a.getClientRects()[0]; return q && q.left >= box.left && q.right <= box.right; });
    if (k >= 0) return k;
    r.dispatch({ type: "nav.next" });
    await r.settled();
  }
  return -1;
});

for (const size of WIDTHS) {
  test(`F-AUD-1 at ${size.width}: Tab from the reading area never scrolls the page; the drawn page stays the engine's`, async ({ page, browserName }) => {
    test.skip(browserName === "webkit", "not exercised: WebKit does not move focus to links with Tab by default (05 §4); the programmatic test covers it");
    await open(page, size);
    const at = await progress(page);
    await page.getByTestId("reader").focus();
    for (let n = 0; n < 15; n++) {
      await page.keyboard.press("Tab");
      const g = await geometry(page);
      expect(g.violations, `after Tab ${n + 1}`).toEqual([]);
      expect(await progress(page)).toBe(at); // oracle 5: Tab never moves the position
      if (!(await page.evaluate(() => document.querySelector("[data-testid=reader]")!.contains(document.activeElement)))) break;
    }
    // The fix works by prevention, not by repair: Tab never reached an off-page link (A), and nothing had to be
    // scrolled back (B). A redirect or a removed offset here would mean the geometry held only thanks to C or E.
    const obs = await focusObservations(page);
    expect(obs.filter((o) => o.event === "scroll-offset"), "F-AUD-1 B/E: no residual scroll offset").toEqual([]);
    expect(obs.filter((o) => o.event === "redirected"), "F-AUD-1 A: Tab reached no off-page link").toEqual([]);
  });

  test(`F-AUD-1 at ${size.width}: script focus on an off-page link is redirected to the reading area, recorded, and moves nothing`, async ({ page }) => {
    await open(page, size);
    const at = await progress(page);
    const moved = await page.evaluate(() => {
      const host = document.querySelector("[data-testid=reader]")!;
      const box = host.querySelector(".rf-paged")!.getBoundingClientRect();
      const off = [...host.querySelectorAll("a.rf-link")].find((a) => { const q = a.getClientRects()[0]; return !q || q.left >= box.right; }) as HTMLElement | undefined;
      if (!off) return null;
      off.focus();
      return document.activeElement === off ? "link" : document.activeElement === host ? "host" : (document.activeElement?.tagName ?? null);
    });
    expect(moved).toBe("host");
    await settle(page);
    expect((await geometry(page)).violations).toEqual([]);
    expect(await progress(page)).toBe(at);
    expect(await focusObservations(page)).toContainEqual(expect.objectContaining({ event: "redirected", reason: "off-page" }));
  });

  test(`F-AUD-1 at ${size.width}: a link on the visible page stays reachable (positive control), and focus returns to the reading area when its page turns`, async ({ page, browserName }) => {
    await open(page, size);
    const k = await toPageWithLink(page);
    expect(k, "a page with a visible link").toBeGreaterThanOrEqual(0);
    const at = await progress(page);
    if (browserName === "webkit") {
      // Not by Tab (see above): the link accepts script focus, which is not redirected.
      await page.evaluate((i) => (document.querySelectorAll("[data-testid=reader] a.rf-link")[i] as HTMLElement).focus(), k);
    } else {
      await page.getByTestId("reader").focus();
      await page.keyboard.press("Tab");
    }
    expect(await page.evaluate(() => document.activeElement?.matches("a.rf-link") ?? false), "a visible link takes focus").toBe(true);
    expect((await geometry(page)).violations).toEqual([]);
    expect(await progress(page)).toBe(at);
    for (const [key, name] of [["ArrowRight", "Next"], ["ArrowLeft", "Previous"]] as const) {
      await page.keyboard.press(key);
      await settle(page);
      if (name === "Next") expect(await progress(page), "Next turned the page while the link had focus").toBeGreaterThan(at);
      const g = await geometry(page);
      expect(g.violations, `after ${name}`).toEqual([]);
      // Visible focus restoration: focus is on the reading area or on a link that is visible now.
      expect(await page.evaluate(() => {
        const host = document.querySelector("[data-testid=reader]")!;
        return document.activeElement === host || (document.activeElement?.matches("a.rf-link") ?? false);
      }), `focus after ${name}`).toBe(true);
    }
    expect(await progress(page)).toBe(at); // back on the same page
    // A page turn that is not a key press (the pacer, assistive technology, a script) while the link has focus.
    await page.evaluate((i) => (document.querySelectorAll("[data-testid=reader] a.rf-link")[i] as HTMLElement).focus(), k);
    expect(await page.evaluate(() => document.activeElement?.matches("a.rf-link") ?? false), "the visible link has focus again").toBe(true);
    await page.evaluate(async () => { window.__lab!.reader.dispatch({ type: "nav.next" }); await window.__lab!.reader.settled(); });
    expect(await progress(page), "the dispatched Next turned the page").toBeGreaterThan(at);
    expect((await geometry(page)).violations, "after a dispatched Next").toEqual([]);
    expect(await page.evaluate(() => document.activeElement === document.querySelector("[data-testid=reader]")), "focus restored to the reading area").toBe(true);
    expect((await focusObservations(page)).filter((o) => o.event === "scroll-offset"), "F-AUD-1 B/E: no residual scroll offset").toEqual([]);
  });

  test(`F-AUD-1 at ${size.width}: activating a visible link is an intentional excursion, drawn where the engine says`, async ({ page }) => {
    await open(page, size);
    const k = await toPageWithLink(page);
    expect(k).toBeGreaterThanOrEqual(0);
    await page.evaluate((i) => (document.querySelectorAll("[data-testid=reader] a.rf-link")[i] as HTMLElement).focus(), k);
    await page.keyboard.press("Enter");
    await settle(page);
    const s = await page.evaluate(() => window.__lab!.reader.session.state.excursions.length);
    const decided = await page.evaluate(() => window.__lab!.reader.lastLink?.kind ?? null);
    expect(decided).not.toBeNull();
    if (decided === "excursion") expect(s).toBe(1);
    expect((await geometry(page)).violations).toEqual([]);
  });
}

// O25 §2 (maintenance): native link activation is Enter, not Space. The input adapter leaves both keys to the browser,
// so Space on a focused in-text link activates nothing, moves nothing and starts no playback; Enter activates (above).
test("O25: Space on a focused in-text link does not activate it, move the position or scroll", async ({ page }) => {
  await open(page, WIDTHS[1]!);
  const k = await toPageWithLink(page);
  expect(k).toBeGreaterThanOrEqual(0);
  const at = await progress(page);
  await page.evaluate((i) => (document.querySelectorAll("[data-testid=reader] a.rf-link")[i] as HTMLElement).focus(), k);
  await page.keyboard.press("Space");
  await settle(page);
  expect(await page.evaluate(() => [window.__lab!.reader.lastLink ?? null, window.__lab!.reader.session.state.excursions.length, window.__lab!.reader.playback])).toEqual([null, 0, "paused"]); // R3.2b oracle change (O27 §4): conventional is idle with Play available ("paused", was "manual"); Space did not start it
  expect(await progress(page)).toBe(at);
  expect(await page.evaluate(() => document.activeElement?.classList.contains("rf-link"))).toBe(true);
  expect((await geometry(page)).violations).toEqual([]);
});

// F-AUD-10 (r3-spec 09; 08 R3.1b): after Escape closes a sheet, reading keys work at once, with no click or Tab.
// This establishes the mechanism only; whether it is right for readers is U11, checked with readers in R3.6.
for (const sheet of ["std-settings", "std-contents"]) {
  test(`F-AUD-10: Escape from ${sheet}'s sheet returns focus to the reading area and the next key turns the page`, async ({ page }) => {
    await open(page, WIDTHS[1]!);
    const at = await progress(page);
    await page.getByTestId(sheet).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId(`${sheet}-panel`)).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId(`${sheet}-panel`)).toBeHidden();
    await expect(page.getByTestId("reader")).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await settle(page);
    expect(await progress(page)).toBeGreaterThan(at);
  });
}

// U3 (r3-spec matrix): `overflow: clip` must be supported by the engine in use, or the page strip is scrollable again.
test("U3: the reading area and its page container compute overflow: clip in this engine", async ({ page }) => {
  await open(page, WIDTHS[1]!);
  const o = await page.evaluate(() => [".rf-host", ".rf-paged"].map((s) => { const c = getComputedStyle(document.querySelector(s)!); return [c.overflowX, c.overflowY]; }));
  expect(o).toEqual([["clip", "clip"], ["clip", "clip"]]);
});

// U2 (open question, not decided): an off-page link cannot be reached by Tab or pointer, but a script or
// assistive technology can still activate it. Today that is an explicit excursion, drawn where the engine says.
test("U2 (recorded): activating an off-page link by script opens its excursion, with no silent shift", async ({ page }) => {
  await open(page, WIDTHS[1]!);
  const k = await page.evaluate(() => {
    const host = document.querySelector("[data-testid=reader]")!;
    const box = host.querySelector(".rf-paged")!.getBoundingClientRect();
    return [...host.querySelectorAll("a.rf-link")].findIndex((a) => { const q = a.getClientRects()[0]; return !q || q.left >= box.right; });
  });
  expect(k).toBeGreaterThanOrEqual(0);
  await page.evaluate((i) => (document.querySelectorAll("[data-testid=reader] a.rf-link")[i] as HTMLElement).click(), k);
  await settle(page);
  const kind = await page.evaluate(() => window.__lab!.reader.lastLink?.kind ?? null);
  expect(kind).not.toBeNull();
  expect((await geometry(page)).violations).toEqual([]);
});

// Retaken screenshots (r3-spec 05 §4, 07 §6), each paired with geometry oracles 1–3. Written only with R31B_SCREENS=1.
test("screenshots after Tab and a page turn, with their oracles", async ({ page, browserName }) => {
  test.skip(process.env.R31B_SCREENS !== "1", "capture only: set R31B_SCREENS=1");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const dir = new URL("../../../evidence/r31b/screens/", import.meta.url);
  mkdirSync(dir, { recursive: true });
  for (const size of WIDTHS) {
    await open(page, size);
    await page.getByTestId("reader").focus();
    for (let n = 0; n < 6; n++) await page.keyboard.press("Tab");
    const afterTab = await geometry(page);
    await page.screenshot({ path: new URL(`${browserName}-${size.width}-after-tab.png`, dir).pathname.replace(/^\/([A-Za-z]:)/, "$1") });
    await page.evaluate(async () => { window.__lab!.reader.dispatch({ type: "nav.next" }); await window.__lab!.reader.settled(); });
    const afterNext = await geometry(page);
    await page.screenshot({ path: new URL(`${browserName}-${size.width}-after-next.png`, dir).pathname.replace(/^\/([A-Za-z]:)/, "$1") });
    writeFileSync(new URL(`${browserName}-${size.width}.json`, dir), JSON.stringify({ browser: browserName, size, tabPresses: 6, afterTab, afterNext }, null, 1) + "\n");
    expect(afterTab.violations).toEqual([]);
    expect(afterNext.violations).toEqual([]);
  }
});

// R3.1b review M2: a link split across a page boundary is visible on both pages and must stay reachable on both,
// with oracle 2 holding (its visible fragment inside, its other fragment wholly on the neighbouring page). The corpus
// has no link long enough to wrap, so the test imports a small document of long links through the lab's import (an
// imported file, like any reader's; nothing is added to the corpus or fixtures).
test("M2: a link split across a page boundary stays focusable on its pages, and focus moves nothing", async ({ page }) => {
  await page.setViewportSize(WIDTHS[1]!);
  await page.goto("/?ui=lab&clock=fake");
  await page.waitForFunction(() => Boolean(window.__lab?.reader));
  await settle(page);
  const phrase = "a long linked phrase that wraps over several lines of the page so that some page boundary falls inside it";
  const body = Array.from({ length: 40 }, (_, n) => `<p>Paragraph ${n + 1} opens with plain words, then <a href="#t${n}">${phrase} (${n + 1})</a> and closes.</p>`).join("")
    + Array.from({ length: 40 }, (_, n) => `<p id="t${n}">Target ${n + 1}.</p>`).join(""); // the importer keeps only in-document links
  const html = `<!doctype html><html lang="en"><head><title>Split links</title></head><body><h1>Split links</h1>${body}</body></html>`;
  await page.getByTestId("import").setInputFiles({ name: "split-links.html", mimeType: "text/html", buffer: Buffer.from(html) });
  await page.waitForFunction(() => window.__lab?.document.entry.origin === "local", undefined, { timeout: 15_000 });
  await settle(page);
  const k = await page.evaluate(async () => {
    const r = window.__lab!.reader;
    const host = document.querySelector("[data-testid=reader]") as HTMLElement;
    for (let n = 0; n < 200; n++) {
      const box = host.querySelector(".rf-paged")!.getBoundingClientRect();
      const links = [...host.querySelectorAll<HTMLElement>("a.rf-link")];
      const i = links.findIndex((a) => {
        const qs = [...a.getClientRects()].filter((q) => q.width > 0);
        const inside = (q: DOMRect) => q.left >= box.left - 0.5 && q.right <= box.right + 0.5;
        return qs.some(inside) && qs.some((q) => !inside(q));
      });
      if (i >= 0) return i;
      const before = r.session.state.progress.start;
      r.dispatch({ type: "nav.next" });
      await r.settled();
      if (r.session.state.progress.start === before) break;
    }
    return -1;
  });
  expect(k, "the imported document has a link split across a page boundary").toBeGreaterThanOrEqual(0);
  const at = await progress(page);
  expect(await page.evaluate((i) => document.querySelectorAll<HTMLElement>("[data-testid=reader] a.rf-link")[i]!.tabIndex, k), "the split link is in the Tab order").toBe(0);
  await page.evaluate((i) => document.querySelectorAll<HTMLElement>("[data-testid=reader] a.rf-link")[i]!.focus(), k);
  expect(await page.evaluate(() => document.activeElement?.classList.contains("rf-link")), "the split link keeps focus").toBe(true);
  expect((await geometry(page)).violations).toEqual([]);
  expect(await progress(page)).toBe(at);
  expect((await focusObservations(page)).filter((o) => o.event === "redirected")).toEqual([]);
});

// R3.1b review M1: a reader who saved the reserved inline magnifier sees it named as what is running, not "Classic pages".
test("M1: a saved style that is no longer offered is shown as such in the style select", async ({ page }) => {
  await page.addInitScript(() => { if (!sessionStorage.getItem("m1")) { sessionStorage.setItem("m1", "1"); localStorage.setItem("rf.prefs", JSON.stringify({ composition: { base: "magnified-inline" } })); } });
  await open(page, WIDTHS[2]!);
  await page.getByTestId("std-settings").click();
  const sel = page.getByTestId("std-style");
  await expect(sel).toHaveValue("magnified-inline");
  const label = await sel.evaluate((s: HTMLSelectElement) => s.selectedOptions[0]?.textContent ?? "");
  expect(label).toContain("(no longer offered)");
  expect(await sel.evaluate((s: HTMLSelectElement) => s.selectedOptions[0]?.disabled)).toBe(true);
});
