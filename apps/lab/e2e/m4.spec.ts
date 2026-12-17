// M4 acceptance checklist, in real browser engines (Chromium, Firefox, WebKit).
import { expect, type Page, test } from "@playwright/test";

async function open(page: Page) {
  await page.goto("/?ui=lab");
  await page.waitForFunction(() => Boolean(window.__lab?.reader));
  await settle(page);
}
const settle = (page: Page) => page.evaluate(() => window.__lab!.reader.settled());
const describe = (page: Page) => page.evaluate(() => JSON.parse(JSON.stringify(window.__lab!.reader.describe())));
async function mode(page: Page, id: string) {
  await page.getByTestId("mode").selectOption(id);
  await settle(page);
}
async function act(page: Page, type: string, payload?: Record<string, unknown>) {
  const out = await page.evaluate(([t, p]) => window.__lab!.reader.dispatch(p ? { type: t as string, payload: p as Record<string, unknown> } : { type: t as string }), [type, payload] as const);
  await settle(page);
  return out;
}
/** Word geometry relative to the text root: invariant under page flips and scrolling, sensitive to any reflow. */
const wordGeometry = (page: Page) =>
  page.evaluate(() => {
    const r = window.__lab!.reader;
    const root = r.projection.root.getBoundingClientRect();
    return r.session.ctx.layers.word!.spans.map((w) => {
      const b = r.projection.rangeFor(w)!.getClientRects()[0]!;
      return [Math.round(b.left - root.left), Math.round(b.top - root.top), Math.round(b.width), Math.round(b.height)].join(",");
    });
  });
const cpOf = (page: Page, needle: string) =>
  page.evaluate((n) => Array.from(window.__lab!.reader.session.ctx.doc.text.slice(0, window.__lab!.reader.session.ctx.doc.text.indexOf(n))).length, needle);

test.beforeEach(async ({ page }) => open(page));

test("1. all three modes render from configuration, selecting layouts by policy", async ({ page }) => {
  for (const id of ["conventional", "phrase", "magnified-pane"]) {
    await mode(page, id);
    const d = await describe(page);
    const policy = await page.evaluate(() => window.__lab!.reader.config.effective.spec.presentation.layout.policy);
    expect(d.layout.policy).toBe(policy);
    expect(d.state.activeConfiguration).toBe(id);
  }
  // The fourth mode requests inline magnification, which is reserved (not implemented): it runs, and reports, the pane.
  // R3.1b oracle change (F-AUD-6): the report names the reason "reserved" instead of a missing renderer implementation.
  await mode(page, "magnified-inline");
  const inline = await describe(page);
  expect(inline.layout.policy).toBe("layout.focus-panel");
  expect(inline.report).toContainEqual(expect.objectContaining({ path: "presentation.layout", source: "reserved", status: "reserved" }));
});

test("2. switching modes preserves the exact canonical position", async ({ page }) => {
  await mode(page, "phrase");
  for (let i = 0; i < 5; i++) await act(page, "nav.next");
  const at = (await describe(page)).state.progress;
  for (const id of ["conventional", "magnified-pane", "phrase", "conventional", "magnified-pane", "phrase"]) await mode(page, id);
  expect((await describe(page)).state.progress).toEqual(at);
});

test("3. resizing preserves progress and recalculates pages", async ({ page }) => {
  await act(page, "nav.next");
  const before = await describe(page);
  expect(before.pages).toBeGreaterThan(1);
  await page.setViewportSize({ width: 520, height: 520 });
  await settle(page);
  const after = await describe(page);
  expect(after.state.progress).toEqual(before.state.progress);
  expect(after.pages).toBeGreaterThan(before.pages);
  expect(after.applied.width).toBeLessThan(before.applied.width);
  // The shown page contains the reading position.
  const shown = await page.evaluate(() => {
    const r = window.__lab!.reader;
    const p = r.session.ctx.layers.page!.spans[(r.describe().layout as { page: number }).page]!;
    return p.start <= r.session.state.progress.start && r.session.state.progress.start < p.end;
  });
  expect(shown).toBe(true);
});

test("4. changing typography preserves all anchors", async ({ page }) => {
  await mode(page, "phrase");
  for (let i = 0; i < 4; i++) await act(page, "nav.next");
  await act(page, "selection.set", { start: 10, end: 20 });
  const before = await describe(page);
  await page.getByTestId("large-text").check();
  // Re-resolution is asynchronous: wait for the new configuration before waiting for its layout.
  await page.waitForFunction((h) => window.__lab!.reader.config.effectiveHash !== h, before.effectiveHash);
  await settle(page);
  const after = await describe(page);
  expect(after.state).toEqual(before.state);
  expect(after.effectiveHash).not.toBe(before.effectiveHash);
  expect(after.pages).toBeGreaterThan(before.pages);
});

test("5. paint emphasis causes zero change to text geometry", async ({ page }) => {
  await mode(page, "phrase");
  const before = await wordGeometry(page);
  for (let i = 0; i < 6; i++) await act(page, "nav.next");
  await act(page, "focus.set", { start: 0, end: 3 });
  expect(await wordGeometry(page)).toEqual(before);
  const highlights = await page.evaluate(() => [...CSS.highlights.keys()]);
  expect(highlights).toEqual(expect.arrayContaining(["rf-focus", "rf-rest"]));
  // Focus, context and rest are disjoint: no character is painted twice.
  const overlap = await page.evaluate(() => {
    const all = ["rf-focus", "rf-rest", "rf-context"].flatMap((n) => [...(CSS.highlights.get(n)?.values() ?? [])] as Range[]);
    // END_TO_START: this range's end vs the other's start. Overlap iff each ends after the other starts.
    return all.some((a, i) => all.some((b, j) => i < j && a.compareBoundaryPoints(Range.END_TO_START, b) > 0 && b.compareBoundaryPoints(Range.END_TO_START, a) > 0));
  });
  expect(overlap).toBe(false);
});

test("6. changing focus does not reflow the context in magnified-pane mode", async ({ page }) => {
  await mode(page, "magnified-pane");
  const before = await wordGeometry(page);
  const pane = await page.locator(".rf-pane").boundingBox();
  for (let i = 0; i < 8; i++) await act(page, "nav.next");
  expect(await wordGeometry(page)).toEqual(before);
  expect(await page.locator(".rf-pane").boundingBox()).toEqual(pane); // fixed pane: nothing below it moves
  expect(await page.locator(".rf-pane").textContent()).toBe((await describe(page)).focusText);
});

test("7. page navigation works with dynamically generated page boundaries", async ({ page }) => {
  for (const size of [{ width: 1000, height: 700 }, { width: 600, height: 500 }]) {
    await page.setViewportSize(size);
    await settle(page);
    await act(page, "nav.goto", { start: 0 });
    const d = await describe(page);
    const starts = await page.evaluate(() => window.__lab!.reader.session.ctx.layers.page!.spans.map((s) => s.start));
    const visited = [d.state.progress.start];
    for (;;) {
      const out = await act(page, "nav.next");
      if (out.status !== "applied") break;
      visited.push((await describe(page)).state.progress.start);
    }
    expect(visited).toEqual(starts.map((s, i) => (i === 0 ? 0 : s)));
  }
});

test("8. Arabic, accented characters and complex emoji render without broken graphemes", async ({ page }) => {
  const texts = await page.evaluate(() => {
    const r = window.__lab!.reader;
    const doc = r.session.ctx.doc;
    const family = "\u{1F468}‍\u{1F469}‍\u{1F467}";
    const s = Array.from(doc.text.slice(0, doc.text.indexOf(family))).length;
    const span = { start: s, end: s + Array.from(family).length };
    const ar = [...r.projection.root.querySelectorAll("p")].find((p) => p.textContent!.startsWith("مرحبا"))!;
    return {
      rendered: [...r.projection.root.querySelectorAll("p")].map((p) => p.textContent).join("\n\n"),
      canonical: doc.text,
      emoji: r.projection.rangeFor(span)!.toString(),
      arabicDirection: getComputedStyle(ar).direction,
      french: [...r.projection.root.querySelectorAll("p")].some((p) => p.textContent === "Où est l'élève ? Ça va très bien, merci."),
    };
  });
  expect(texts.rendered).toBe(texts.canonical);
  expect(texts.emoji).toBe("\u{1F468}‍\u{1F469}‍\u{1F467}");
  expect(texts.arabicDirection).toBe("rtl");
  expect(texts.french).toBe(true);
  const emojiStart = await cpOf(page, "\u{1F468}");
  expect((await act(page, "focus.set", { start: emojiStart + 1, end: emojiStart + 2 })).status).toBe("rejected");
});

test("9. footnote excursions and return work through the interface", async ({ page }) => {
  await mode(page, "phrase");
  await act(page, "nav.next");
  const before = await describe(page);
  await page.getByRole("link", { name: "ran" }).click();
  await settle(page);
  const inside = await describe(page);
  expect(inside.state.excursions).toHaveLength(1);
  expect(inside.state.progress).toEqual(before.state.progress);
  expect(inside.focusText).toContain("Footnote one");
  expect(await page.evaluate(() => window.__lab!.reader.lastLink)).toMatchObject({ kind: "excursion", excursion: "footnote", basis: "markup" });
  await page.getByTestId("return").click();
  await settle(page);
  expect((await describe(page)).state).toEqual(before.state);
  // The footnote's own back-link also returns.
  await page.getByRole("link", { name: "ran" }).click();
  await settle(page);
  await page.getByRole("link", { name: "Return" }).click();
  await settle(page);
  expect((await describe(page)).state.excursions).toHaveLength(0);
  expect(await page.evaluate(() => window.__lab!.reader.lastLink)).toEqual({ kind: "return", basis: "markup" }); // doc-backlink
  // Keyboard: Escape is bound to nav.return in the configuration.
  await page.getByRole("link", { name: "ran" }).click();
  await settle(page);
  await page.getByTestId("reader").focus();
  await page.keyboard.press("Escape");
  await settle(page);
  expect((await describe(page)).state.excursions).toHaveLength(0);
});

test("10. the interface remains usable at narrow mobile widths", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await settle(page);
  for (const id of ["conventional", "phrase", "magnified-pane"]) {
    await mode(page, id);
    const m = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      readerHeight: document.querySelector("[data-testid=reader]")!.getBoundingClientRect().height,
    }));
    expect(m.overflow).toBeLessThanOrEqual(0);
    expect(m.readerHeight).toBeGreaterThan(300);
    await expect(page.getByTestId("mode")).toBeVisible();
    await expect(page.getByRole("button", { name: "Next" })).toBeVisible();
  }
  await mode(page, "phrase");
  await page.getByRole("button", { name: "Next" }).click();
  await settle(page);
  expect((await describe(page)).state.progress.start).toBeGreaterThan(0);
});

test("11. magnified text does not duplicate the reading order for assistive technology", async ({ page }) => {
  await mode(page, "magnified-pane");
  for (let i = 0; i < 3; i++) await act(page, "nav.next");
  const focus = (await describe(page)).focusText as string;
  await expect(page.locator(".rf-pane")).toHaveAttribute("aria-hidden", "true");
  await expect(page.locator(".rf-pane")).toHaveText(focus);
  const snapshot = await page.getByTestId("reader").ariaSnapshot();
  const inTree = snapshot.split(focus).length - 1;
  const inDoc = (await page.evaluate(() => window.__lab!.reader.session.ctx.doc.text)).split(focus).length - 1;
  expect(inTree).toBe(inDoc); // the pane adds no extra copy
});

test("12. rapid resizing and mode switching cannot apply stale layout results", async ({ page }) => {
  const modes = ["conventional", "magnified-pane", "phrase"];
  for (let i = 0; i < 12; i++) {
    await page.setViewportSize(i % 2 ? { width: 640, height: 600 } : { width: 980, height: 680 });
    await page.evaluate((m) => window.__lab!.reader.switchMode(m), modes[i % 3]!); // not awaited: layouts overlap
  }
  await settle(page);
  const d = await describe(page);
  const live = await page.evaluate(() => {
    const host = document.querySelector("[data-testid=reader]") as HTMLElement;
    const page = window.__lab!.reader.session.ctx.layers.page;
    return { width: host.clientWidth, height: host.clientHeight, pageParams: page?.fingerprint.params ?? null };
  });
  expect(d.applied.generation).toBe(d.generation);
  expect(d.applied.width).toBe(live.width);
  expect(d.applied.height).toBe(live.height);
  expect(d.applied.effectiveHash).toBe(d.effectiveHash);
  expect(d.state.activeConfiguration).toBe(modes[11 % 3]);
  if (live.pageParams) expect(live.pageParams).toMatchObject({ width: live.width, effectiveHash: d.effectiveHash });
});
