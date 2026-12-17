// D4 structure in real browser engines: every chapter starts on a new page (F-R1-2), at any viewport size,
// and a heading is one unit in sentence modes (F-R1-3). The oracle is the document's own chapter list and the
// rendered geometry of each chapter's first word.
import { expect, type Page, test } from "@playwright/test";

test.describe.configure({ timeout: 120_000 }); // whole books relayout on every size change
const settle = (page: Page) => page.evaluate(() => window.__lab!.reader.settled());
async function open(page: Page, doc: string, mode: string) {
  await page.goto(`/?ui=lab&clock=fake&doc=${doc}`);
  await page.waitForFunction((d) => window.__lab?.reader.session.ctx.doc.docId === d, doc, { timeout: 60_000 });
  await page.getByTestId("mode").selectOption(mode);
  await page.waitForFunction((m) => window.__lab!.reader.session.state.activeConfiguration === m, mode);
  await settle(page);
}
/** For each chapter: is its start a page start, and is its first word at the left edge of its page? */
const chapterPages = (page: Page) => page.evaluate(() => {
  const lab = window.__lab!;
  const pages = lab.reader.session.ctx.layers.page!.spans.map((s) => s.start);
  const words = lab.reader.session.ctx.layers.word!.spans;
  const stride = (lab.reader.describe().layout as { stride: number }).stride;
  return lab.document.chapters.map((c) => {
    const w = words.find((x) => x.start >= c.start)!;
    return { title: c.title, start: c.start, word: w.start, pageStart: pages.includes(w.start), stride };
  });
});

for (const size of [{ width: 375, height: 700 }, { width: 1000, height: 768 }]) {
  for (const doc of ["alice", "sherlock"]) {
    test(`F-R1-2: ${doc} at ${size.width}×${size.height}, every chapter starts on a new page`, async ({ page }) => {
      await page.setViewportSize(size);
      await open(page, doc, "conventional");
      const chapters = await chapterPages(page);
      expect(chapters.length).toBeGreaterThan(10);
      expect(chapters.filter((c) => !c.pageStart).map((c) => c.title)).toEqual([]);
      // Turning to the page before a chapter and then forward shows the chapter heading first.
      const target = chapters[3]!;
      const pages = await page.evaluate(() => window.__lab!.reader.session.ctx.layers.page!.spans.map((s) => s.start));
      const i = pages.indexOf(target.word);
      await page.evaluate((s) => window.__lab!.reader.dispatch({ type: "nav.goto", payload: { start: s } }), pages[i - 1]!);
      await settle(page);
      await page.getByTestId("control-next").click();
      await settle(page);
      expect((await page.evaluate(() => window.__lab!.reader.session.state.progress.start))).toBe(target.word);
      // The heading is the first visible text: its box is at the top-left of the page area.
      const box = await page.evaluate((title) => {
        const el = [...document.querySelectorAll<HTMLElement>(".rf-text [data-block=heading]")].find((h) => h.textContent!.replace(/\s+/g, " ").trim() === title)!;
        const r = el.getBoundingClientRect();
        const v = document.querySelector(".rf-paged")!.getBoundingClientRect();
        return { left: r.left - v.left, top: r.top - v.top, vw: v.width };
      }, target.title);
      expect(box.left).toBeGreaterThanOrEqual(0);
      expect(box.left).toBeLessThan(box.vw / 2);
      expect(box.top).toBeLessThan(120); // the heading's top margin and the page padding only
    });
  }
}

test("F-R1-3: in a sentence mode, a chapter heading is one focus unit", async ({ page }) => {
  await open(page, "alice", "paced-sentence");
  const ch = await page.evaluate(() => window.__lab!.document.chapters.find((c) => /^CHAPTER VII\./.test(c.title))!);
  await page.evaluate((s) => window.__lab!.reader.dispatch({ type: "nav.goto", payload: { start: s } }), ch.start);
  await settle(page);
  const focus = await page.evaluate(() => window.__lab!.reader.describe().focusText as string);
  expect(focus.replace(/\s+/g, " ").trim()).toBe(ch.title);
});

/**
 * Review of D4 (P1, P2): go to every page-map entry and every chapter, and check what the screen shows. The
 * oracle is geometry: the entry's first word (or, on a page without words, its first paragraph) and each chapter
 * heading must lie inside the page area, and the reader must report that entry as its page.
 */
const sweep = (page: Page, step = 1) => page.evaluate(async (step) => {
  const lab = window.__lab!;
  const r = lab.reader;
  const pages = r.session.ctx.layers.page!.spans;
  const words = r.session.ctx.layers.word!.spans;
  const paras = r.session.ctx.layers.paragraph!.spans;
  const text = Array.from(r.session.ctx.doc.text);
  const proj = (r as unknown as { projection: { root: HTMLElement; rangeFor(s: { start: number; end: number }): Range | null; paragraphElements: HTMLElement[] } }).projection;
  const area = document.querySelector(".rf-paged")!.getBoundingClientRect();
  const inside = (b: DOMRect) => b.width > 0 && b.left >= area.left - 1 && b.right <= area.right + 1;
  const wrong: string[] = [];
  for (let i = 0; i < pages.length; i += i + step < pages.length ? step : Math.max(1, pages.length - 1 - i)) {
    const p = pages[i]!;
    r.dispatch({ type: "nav.goto", payload: { start: p.start } });
    await r.settled();
    const shown = (r.describe().layout as { page: number }).page;
    // The page on screen, from the text's own offset: entries must show pages 0, 1, 2, … with none skipped,
    // so every page the browser laid out (a wordless one too) can be reached by turning pages.
    const { stride } = r.describe().layout as { stride: number };
    const onScreen = Math.round(-new DOMMatrixReadOnly(getComputedStyle(proj.root).transform).m41 / stride);
    if (onScreen !== i) wrong.push(`page ${i}: the screen shows page ${onScreen}`);
    // The entry's first visible character (a word start, a separator, or the middle of a word continued from the
    // page before) must be on screen.
    let c = p.start;
    while (c < p.end && /\s/u.test(text[c]!)) c++;
    const box = proj.rangeFor({ start: c, end: c + 1 })!.getClientRects()[0];
    if (shown !== i || !box || !inside(box)) wrong.push(`page ${i}: shown ${shown}, first character ${JSON.stringify(text[c])} at ${box ? Math.round(box.left - area.left) : "nowhere"} of ${Math.round(area.width)}`);
  }
  for (const c of lab.document.chapters) {
    const w = words.find((x) => x.start >= c.start)!;
    r.dispatch({ type: "nav.goto", payload: { start: w.start } });
    await r.settled();
    const h = proj.paragraphElements[paras.findIndex((x) => x.end > c.start)]!;
    const box = h.getClientRects()[0]!;
    // On screen and at the top of its page: only the page padding and the heading's own top margin above it.
    if (!inside(box) || box.top - area.top > 120) wrong.push(`chapter "${c.title}" not at the top of the screen (${Math.round(box.left - area.left)}, ${Math.round(box.top - area.top)})`);
  }
  return { pages: pages.length, chapters: lab.document.chapters.length, wrong };
}, step);

for (const c of [
  { doc: "alice-txt", size: { width: 1400, height: 500 }, large: false },
  { doc: "alice", size: { width: 375, height: 700 }, large: true },
  { doc: "sherlock", size: { width: 1000, height: 768 }, large: false },
]) {
  test(`P1: ${c.doc} at ${c.size.width}×${c.size.height}${c.large ? ", large text" : ""}, every page and chapter shows its own text`, async ({ page }) => {
    test.setTimeout(300_000);
    await page.setViewportSize(c.size);
    await open(page, c.doc, "conventional");
    if (c.large) {
      await page.getByTestId("large-text").check();
      await page.waitForFunction(() => window.__lab!.reader.config.effective.resolvedFrom.preferences !== null);
      await settle(page);
    }
    const r = await sweep(page);
    expect(r.chapters).toBeGreaterThan(10);
    expect(r.wrong).toEqual([]);
    test.info().annotations.push({ type: "sweep", description: `${r.pages} pages, ${r.chapters} chapters` });
  });
}

test("P2: after a resize, a text-size change and a layout switch and back, chapters still start pages", async ({ page }) => {
  test.setTimeout(300_000);
  await page.setViewportSize({ width: 1000, height: 768 });
  await open(page, "alice", "conventional");
  const containers = await page.evaluate(() => document.querySelectorAll(".rf-chapter").length);
  expect(containers).toBeGreaterThan(10);
  // After each change: the page map (chapters start pages) and what the screen shows (every 5th page, every chapter).
  const check = async (what: string) => {
    const bad = (await chapterPages(page)).filter((c) => !c.pageStart).map((c) => c.title);
    expect([what, bad]).toEqual([what, []]);
    expect([what, (await sweep(page, 5)).wrong]).toEqual([what, []]);
  };
  const before = await page.evaluate(() => window.__lab!.reader.applied!.width);
  await page.setViewportSize({ width: 640, height: 900 });
  await page.waitForFunction((w) => window.__lab!.reader.applied?.width !== w, before, { timeout: 60_000 });
  await settle(page);
  await check("resized");
  await page.getByTestId("font-size").selectOption("28");
  await page.waitForFunction(() => window.__lab!.reader.config.effective.spec.presentation.typography.fontSizePx === 28);
  await settle(page);
  await check("28 px");
  await page.getByTestId("mode").selectOption("magnified-pane");
  await page.waitForFunction(() => window.__lab!.reader.session.state.activeConfiguration === "magnified-pane");
  await settle(page);
  // Outside the paginated layout the containers are kept but have no box and no leftover sizes.
  const leftovers = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>(".rf-chapter")].filter((el) => el.getAttribute("style") || getComputedStyle(el).display !== "contents").length);
  expect(leftovers).toBe(0);
  await page.getByTestId("mode").selectOption("conventional");
  await page.waitForFunction(() => window.__lab!.reader.session.state.activeConfiguration === "conventional");
  await settle(page);
  await check("back to paginated");
  expect(await page.evaluate(() => document.querySelectorAll(".rf-chapter").length)).toBe(containers);
});

test.describe("P2: fractional device pixels", () => {
  test.use({ deviceScaleFactor: 1.25, viewport: { width: 1001, height: 701 } });
  test("alice at 1001×701 and scale 1.25: every page and chapter shows its own text", async ({ page }) => {
    test.setTimeout(300_000);
    await open(page, "alice", "conventional");
    const r = await sweep(page);
    expect(r.chapters).toBeGreaterThan(10);
    expect(r.wrong).toEqual([]);
  });
});

test("O15: a page that holds only the continuation of a word begun on an earlier page is reachable", async ({ page }) => {
  test.setTimeout(300_000);
  await page.setViewportSize({ width: 375, height: 700 });
  await page.goto("/?ui=lab&clock=fake");
  await page.waitForFunction(() => Boolean(window.__lab?.reader));
  // A plain-text book whose second chapter holds a string with no break opportunity, long enough to fill
  // several pages on its own (overflow-wrap breaks it at column ends).
  const long = "x".repeat(6000);
  const txt = [
    "A Test Book", "", "CHAPTER I.", "Before", "", "Some ordinary words come first.", "",
    "CHAPTER II.", "The Long Word", "", `It begins ${long} and ends here.`, "",
    "CHAPTER III.", "After", "", "More ordinary words at the end.", "",
  ].join("\n");
  await page.getByTestId("import").setInputFiles({ name: "long-word.txt", mimeType: "text/plain", buffer: Buffer.from(txt) });
  await page.waitForFunction(() => window.__lab?.document.entry.origin === "local", undefined, { timeout: 15_000 });
  await page.getByTestId("mode").selectOption("conventional");
  await page.waitForFunction(() => window.__lab!.reader.session.state.activeConfiguration === "conventional");
  await settle(page);
  // The fixture must really contain the case: some page starts strictly inside the long word.
  const inside = await page.evaluate(() => {
    const r = window.__lab!.reader;
    const w = r.session.ctx.layers.word!.spans.reduce((a, b) => (b.end - b.start > a.end - a.start ? b : a));
    return r.session.ctx.layers.page!.spans.filter((p) => p.start > w.start && p.start < w.end).length;
  });
  expect(inside).toBeGreaterThan(0);
  const r = await sweep(page);
  expect(r.wrong).toEqual([]);
  test.info().annotations.push({ type: "fixture", description: `${r.pages} pages, ${inside} start inside the long word` });
});
