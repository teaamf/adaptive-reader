// O28 §5–§6 in real browser engines: the interval between a layout being requested and being applied, and leaving and
// returning to the page. Layout completion is delayed through `document.fonts.ready`, which the reader really awaits.
// The pagehide/pageshow events are synthetic (the automated engines do not keep pages in the back/forward cache).
import type { ActionEntry, JournalEntry } from "@reader/core";
import { expect, type Page, test } from "@playwright/test";

test.describe.configure({ timeout: 120_000 });

const settle = (page: Page) => page.evaluate(() => window.__lab!.reader.settled());
const run = (page: Page, ms: number, step = 250) => page.evaluate(async ([total, s]) => {
  for (let t = 0; t < total!; t += s!) {
    window.__lab!.clock!.advance(s!);
    await new Promise((r) => requestAnimationFrame(() => r(null)));
  }
}, [ms, step]);
const look = (page: Page) => page.evaluate(() => {
  const r = window.__lab!.reader;
  const tl = r.session.journal.entries.filter((e: JournalEntry): e is ActionEntry => e.kind === "action" && e.source.kind === "timeline");
  const d = r.scheduler.describe();
  return {
    n: tl.length, intent: r.session.state.intent, inhibitions: r.session.inhibitions.map((i) => `${i.kind}:${i.source}`), pending: r.pending,
    phase: d?.phase ?? null, remaining: d?.remainingMs ?? null, dwell: d?.dwellMs ?? null, requested: r.scheduler.currentPresentationGeneration,
    pages: r.session.ctx.layers.page?.spansHash ?? null,
  };
});
/** The lab's reader playing in a paginated presentation, part-way through an acknowledged dwell. */
async function dwelling(page: Page) {
  await page.setViewportSize({ width: 700, height: 700 });
  await page.goto("/?clock=fake&doc=alice");
  await page.waitForFunction(() => window.__lab?.reader.session.ctx.doc.docId === "alice" && Boolean(window.__lab.clock), undefined, { timeout: 60_000 });
  await settle(page);
  expect(await page.evaluate(() => Boolean(window.__lab!.reader.session.ctx.layers.page))).toBe(true);
  await page.getByTestId("std-playpause").click();
  await run(page, 100, 50);
  const s = await look(page);
  expect([s.phase, s.intent, s.inhibitions, s.pending]).toEqual(["dwelling", "playing", [], false]);
  return s;
}
const hold = (page: Page) => page.evaluate(() => {
  const w = window as unknown as { __open?: () => void };
  const gate = new Promise<FontFaceSet>((r) => { w.__open = () => r(document.fonts); });
  Object.defineProperty(document.fonts, "ready", { configurable: true, get: () => gate });
});
const open = (page: Page) => page.evaluate(() => {
  delete (document.fonts as unknown as { ready?: unknown }).ready;
  (window as unknown as { __open: () => void }).__open();
});

test("O28 §6: while a new layout is being measured, nothing advances on the old page map; it continues when the layout is applied", async ({ page }) => {
  const before = await dwelling(page);
  await hold(page);
  await page.setViewportSize({ width: 375, height: 620 });
  await page.waitForFunction(() => window.__lab!.reader.pending);
  await run(page, 120_000, 2000); // far beyond the pending dwell
  const during = await look(page);
  expect(during.pending).toBe(true);
  expect(during.pages).toBe(before.pages); // the old map is still in the context: exactly what must not be relied on
  expect([during.n, during.intent, during.inhibitions, during.phase]).toEqual([before.n, "playing", ["exposure-unestablished:layout"], null]);
  await open(page);
  await settle(page);
  await run(page, 100, 50);
  const after = await look(page);
  expect(after.pages).not.toBe(before.pages);
  expect(after.requested).toBeGreaterThan(during.requested); // the presentation that resolves the inhibition was requested
  expect([after.n, after.intent, after.inhibitions, after.phase]).toEqual([before.n, "playing", [], "dwelling"]);
  expect(after.remaining! / after.dwell!).toBeGreaterThan(0.5); // a fresh dwell, not the two minutes that passed
  await run(page, 120_000, 1000);
  expect((await look(page)).n).toBeGreaterThan(before.n);
  // The whole journal, with the inhibition and the cancelled execution, replays.
  const r = await page.evaluate(async () => {
    const lab = window.__lab!;
    const x = await lab.exports();
    const manifest = JSON.parse(x.manifest);
    const v = await lab.core.validateExport({ manifest, journalText: x.journal, observationsText: x.observations });
    const ctx = lab.core.replayContext(manifest, lab.reader.session.ctx.doc, lab.reader.session.ctx.layers);
    const rep = lab.core.replayJournal(v.journal!, ctx, { configurations: lab.core.manifestModes(manifest), expect: { entries: manifest.files.journal.entries, finalDigest: manifest.finalDigest }, sessionId: manifest.sessionId });
    return { problems: [...v.problems, ...rep.problems], divergences: rep.divergences, entries: v.journal!.entries.length };
  });
  expect([r.problems, r.divergences]).toEqual([[], []]);
  expect(r.entries).toBeGreaterThan(5);
});

test("O28 §6: Play pressed while a layout is pending waits for it", async ({ page }) => {
  await dwelling(page);
  await page.getByTestId("std-playpause").click();
  const n = (await look(page)).n;
  await hold(page);
  await page.setViewportSize({ width: 375, height: 620 });
  await page.waitForFunction(() => window.__lab!.reader.pending);
  await page.getByTestId("std-playpause").click();
  await run(page, 60_000, 2000);
  const during = await look(page);
  expect([during.n, during.intent, during.inhibitions]).toEqual([n, "playing", ["exposure-unestablished:layout"]]);
  await open(page);
  await settle(page);
  await run(page, 60_000, 1000);
  expect((await look(page)).n).toBeGreaterThan(n);
});

test("O28 §6: a size change no observer has reported yet still stops the plan that is about to fire", async ({ page }) => {
  const before = await dwelling(page);
  // One task: the width changes and the dwell elapses before the ResizeObserver can run.
  const during = await page.evaluate(() => {
    const r = window.__lab!.reader;
    const count = () => r.session.journal.entries.filter((e: JournalEntry) => e.kind === "action" && e.source.kind === "timeline").length;
    const host = document.querySelector<HTMLElement>(".rf-host")!;
    host.style.maxWidth = "300px"; // a flex item: `width` alone would not change it
    window.__lab!.clock!.advance(600_000);
    return { width: host.clientWidth, observed: r.applied!.width, n: count(), inhibitions: r.session.inhibitions.map((i) => `${i.kind}:${i.source}`) };
  });
  expect(during).toEqual({ width: 300, observed: 700, n: before.n, inhibitions: ["exposure-unestablished:layout"] });
  await settle(page);
  await run(page, 120_000, 1000);
  const after = await look(page);
  expect(after.inhibitions).toEqual([]);
  expect(after.n).toBeGreaterThan(before.n);
});

test("O28 §6: a speed-only change keeps the elapsed dwell and the layout; a font-size change over the same text does not", async ({ page }) => {
  await dwelling(page);
  const reconfigure = (kind: "speed" | "font") => page.evaluate((k) => {
    const r = window.__lab!.reader;
    const id = r.session.state.activeConfiguration;
    const c = structuredClone(r.config);
    const spec = c.effective.spec as unknown as { timing: { params: { wpm: number } }; presentation: { typography: { fontSizePx: number } } };
    if (k === "speed") spec.timing.params.wpm *= 2;
    else spec.presentation.typography.fontSizePx += 1;
    c.effectiveHash = `test-${k}`;
    const generation = r.applied!.generation;
    r.reconfigure({ [id]: c });
    const d = r.scheduler.describe();
    return { pending: r.pending, same: r.applied!.generation === generation, phase: d?.phase ?? null, left: d ? d.remainingMs / d.dwellMs : null, inhibited: r.session.inhibitions.length };
  }, kind);
  const left = await page.evaluate(() => { const d = window.__lab!.reader.scheduler.describe()!; return d.remainingMs / d.dwellMs; });
  const speed = await reconfigure("speed");
  expect([speed.pending, speed.same, speed.phase, speed.inhibited]).toEqual([false, true, "dwelling", 0]);
  expect(speed.left!).toBeCloseTo(left, 6);
  expect(speed.left!).toBeLessThan(1);
  const font = await reconfigure("font");
  expect([font.pending, font.phase, font.inhibited]).toEqual([true, null, 1]);
  await settle(page);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(null)))));
  const d = await look(page);
  expect([d.phase, d.inhibitions, d.remaining]).toEqual(["dwelling", [], d.dwell]); // from the start
});

test("O28 §5: leaving the page suspends and returning from the back/forward cache never resumes", async ({ page }) => {
  const before = await dwelling(page);
  const fire = (type: string) => page.evaluate((t) => { window.dispatchEvent(new PageTransitionEvent(t, { persisted: true })); }, type);
  await fire("pagehide");
  const away = await look(page);
  expect([away.intent, away.inhibitions, away.phase]).toEqual(["idle", ["frozen:pagehide"], null]);
  await run(page, 60_000, 2000);
  await fire("pageshow");
  await run(page, 60_000, 2000);
  const back = await look(page);
  expect([back.n, back.intent, back.inhibitions]).toEqual([before.n, "idle", []]);
  await expect(page.getByTestId("std-playpause")).toHaveText(/Play/);
  await page.getByTestId("std-playpause").click();
  await run(page, 60_000, 1000);
  expect((await look(page)).n).toBeGreaterThan(before.n);
});

test("O28 §6 (review 3): a layout that cannot be measured pauses with its reason instead of waiting forever", async ({ page }) => {
  const before = await dwelling(page);
  await page.evaluate(() => {
    const layout = (window.__lab!.reader as unknown as { layout: { measure: () => unknown } }).layout;
    const real = layout.measure.bind(layout);
    layout.measure = () => { layout.measure = real; throw new Error("no measurement"); };
  });
  await page.setViewportSize({ width: 375, height: 620 });
  await page.waitForFunction(() => window.__lab!.reader.session.state.intent === "idle");
  const failed = await look(page);
  expect([failed.n, failed.inhibitions]).toEqual([before.n, ["exposure-unestablished:layout"]]);
  const said = await page.evaluate(() => {
    const r = window.__lab!.reader;
    return {
      reasons: r.session.journal.entries.flatMap((e: JournalEntry) => (e.kind === "action" && e.source.kind === "system" ? [e.source.reason] : [])),
      observed: r.observations.entries.filter((o) => (o.type as string) === "layout-failed").map((o) => o.payload.message),
    };
  });
  expect(said).toEqual({ reasons: ["layout-failed"], observed: ["no measurement"] });
  await page.setViewportSize({ width: 380, height: 620 }); // the next layout succeeds: Play works again, and is not automatic
  await page.waitForFunction(() => window.__lab!.reader.session.inhibitions.length === 0);
  await run(page, 10_000, 500);
  expect([(await look(page)).n, (await look(page)).intent]).toEqual([before.n, "idle"]);
  await page.getByTestId("std-playpause").click();
  await run(page, 60_000, 1000);
  expect((await look(page)).n).toBeGreaterThan(before.n);
});
