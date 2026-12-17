// M5 in real browser engines: timed modes on the shared engine, driven by a fake clock (?clock=fake).
import { expect, type Page, test } from "@playwright/test";
import type { ActionEntry, Journal, JournalEntry } from "@reader/core";

const settle = (page: Page) => page.evaluate(() => window.__lab!.reader.settled());
const describe = (page: Page) => page.evaluate(() => JSON.parse(JSON.stringify(window.__lab!.reader.describe())));
/**
 * Advance the fake clock while letting the browser render. Pacing is presentation-driven, so a
 * unit's time starts only once a frame has presented it: advance in small steps with frames between.
 */
const tick = async (page: Page, ms: number) => {
  await page.evaluate(async (total) => {
    const lab = window.__lab!;
    const frame = () => new Promise((r) => requestAnimationFrame(() => r(null)));
    let left = total;
    let waits = 0;
    while (left > 0) {
      const d = lab.reader.scheduler.describe();
      if (!d) {
        lab.clock!.advance(left); // nothing scheduled: time can pass in one go
        break;
      }
      if (d.phase === "awaiting-acknowledgement") {
        if (++waits > 20) throw new Error("unit never presented");
        await frame();
        continue;
      }
      waits = 0;
      const step = Math.min(50, left);
      lab.clock!.advance(step);
      left -= step;
      await frame();
    }
  }, ms);
  await settle(page);
};
async function mode(page: Page, id: string) {
  await page.getByTestId("mode").selectOption(id);
  await settle(page);
}
const words = (page: Page) => page.evaluate(() => window.__lab!.reader.session.ctx.layers.word!.spans.map((w) => w.start));
const journalLength = (page: Page) => page.evaluate(() => window.__lab!.reader.session.journal.entries.length);

test.beforeEach(async ({ page }) => {
  await page.goto("/?ui=lab&clock=fake");
  await page.waitForFunction(() => Boolean(window.__lab?.reader && window.__lab.clock));
  await settle(page);
});

test("1. RSVP plays word by word in the pane; Pause and Space keep the exact position", async ({ page }) => {
  await mode(page, "rsvp-word");
  await page.getByTestId("playpause").click();
  await tick(page, 1000); // 4 words at 240 wpm
  const w = await words(page);
  let d = await describe(page);
  expect(d.state.progress.start).toBe(w[4]);
  expect(d.playback).toBe("playing");
  await expect(page.locator(".rf-pane")).toHaveText(d.focusText);
  await page.getByTestId("playpause").click();
  const at = (await describe(page)).state.progress;
  await tick(page, 20_000);
  expect((await describe(page)).state.progress).toEqual(at);
  await page.getByTestId("playpause").click();
  await page.getByTestId("reader").focus();
  await page.keyboard.press("Space"); // bound to playback.pause
  await tick(page, 20_000);
  d = await describe(page);
  expect(d.playback).toBe("paused");
  expect(d.state.progress).toEqual(at);
});

test("2. a speed change from the UI skips and repeats nothing", async ({ page }) => {
  await mode(page, "rsvp-word");
  await page.getByTestId("playpause").click();
  await tick(page, 600);
  await page.getByTestId("wpm").selectOption("600");
  await settle(page);
  await tick(page, 1000);
  await page.getByTestId("wpm").selectOption("120");
  await settle(page);
  await tick(page, 2000);
  const { visited, start } = await page.evaluate(() => {
    const j = window.__lab!.reader.session.journal;
    return { start: j.initialState.progress.start, visited: j.entries.filter((e: JournalEntry): e is ActionEntry => e.kind === "action" && e.action.type === "nav.next" && e.outcome.status === "applied").map((e) => e.after.progress) };
  });
  const w = await words(page);
  const i0 = w.indexOf(start);
  expect(visited.length).toBeGreaterThan(8);
  expect([start, ...visited]).toEqual(w.slice(i0, i0 + visited.length + 1));
  const report = (await describe(page)).report as Array<{ path: string; source: string }>;
  expect(report).toContainEqual(expect.objectContaining({ path: "timing.params.wpm", source: "preference" }));
});

test("3. paced phrase and sentence modes share the engine; switching keeps progress; excursions pause", async ({ page }) => {
  await mode(page, "paced-phrase");
  await page.getByTestId("playpause").click();
  await tick(page, 3000);
  const at = (await describe(page)).state.progress;
  expect(at.start).toBeGreaterThan(0);
  await mode(page, "paced-sentence");
  let d = await describe(page);
  expect(d.state.progress).toEqual(at);
  expect(d.playback).toBe("playing");
  expect(d.layout.policy).toBe("layout.paginated");
  await page.getByRole("link", { name: "ran" }).click();
  await settle(page);
  d = await describe(page);
  expect(d.playback).toBe("paused");
  const n = await journalLength(page);
  await tick(page, 30_000);
  expect(await journalLength(page)).toBe(n);
});

test("4. a hidden document pauses and cannot accumulate advancement", async ({ page }) => {
  await mode(page, "rsvp-word");
  await page.getByTestId("playpause").click();
  await tick(page, 500);
  const at = (await describe(page)).state.progress.start;
  const setVisibility = (v: "hidden" | "visible") =>
    page.evaluate((state) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
      document.dispatchEvent(new Event("visibilitychange"));
    }, v);
  await setVisibility("hidden");
  await tick(page, 600_000);
  await setVisibility("visible");
  await tick(page, 10_000);
  const d = await describe(page);
  expect(d.state.progress.start).toBe(at);
  expect(d.playback).toBe("paused");
  const obs = await page.evaluate(() => window.__lab!.reader.observations.entries.filter((o) => o.type === "visibility").map((o) => o.payload.visible));
  expect(obs).toEqual([false, true]);
});

test("5. journal replay reproduces the final state; page turns replay at another viewport size", async ({ page }) => {
  await page.setViewportSize({ width: 560, height: 520 }); // small pages: several page turns
  await settle(page);
  for (let i = 0; i < 3; i++) {
    await page.evaluate(() => window.__lab!.reader.dispatch({ type: "nav.next" }));
    await settle(page);
  }
  await mode(page, "rsvp-word");
  await page.getByTestId("playpause").click();
  await tick(page, 1250);
  const exported = await page.evaluate(() => window.__lab!.exports());
  await page.setViewportSize({ width: 1000, height: 700 }); // different page boundaries from now on
  await settle(page);
  const result = await page.evaluate(async (x) => {
    const lab = window.__lab!;
    const manifest = JSON.parse(x.manifest);
    const checked = await lab.core.validateExport({ manifest, journalText: x.journal, observationsText: x.observations });
    const journal = checked.journal! as Journal; // a live export is journal/4
    const ctx = lab.core.replayContext(manifest, lab.reader.session.ctx.doc, lab.reader.session.ctx.layers);
    const r = lab.core.replayJournal(journal, ctx, { configurations: lab.core.manifestModes(manifest), expect: { entries: manifest.files.journal.entries, finalDigest: manifest.finalDigest }, sessionId: manifest.sessionId });
    const actions = journal.entries.filter((e: JournalEntry): e is ActionEntry => e.kind === "action");
    return {
      problems: [...checked.problems, ...r.problems],
      divergences: r.divergences,
      same: JSON.stringify(r.state) === JSON.stringify(lab.reader.session.state),
      pageSteps: actions.filter((e) => e.resolution?.origin === "computed" && typeof e.resolution.to === "number").length,
      pageTurns: actions.filter((e) => e.after.configuration === "conventional" && e.action.type === "nav.next" && e.outcome.status === "applied").length,
    };
  }, exported);
  expect(result.pageTurns).toBeGreaterThanOrEqual(2); // the page count depends on the engine's text metrics
  expect(result.pageSteps).toBe(result.pageTurns); // each page turn carries its resolved canonical destination
  expect(result.problems).toEqual([]);
  expect(result.divergences).toEqual([]);
  expect(result.same).toBe(true);
  // Three separate exports: journal and observations as JSON Lines (header first), manifest as JSON; all name the same session and export.
  const manifest = JSON.parse(exported.manifest);
  expect(exported.journal.trim().split("\n").map((l) => JSON.parse(l))[0]).toMatchObject({ schema: "action-journal/4", sessionId: manifest.sessionId, exportId: manifest.exportId });
  expect(JSON.parse(exported.observations.trim().split("\n")[0]!)).toMatchObject({ schema: "observation-log/4", sessionId: manifest.sessionId, exportId: manifest.exportId });
  expect(manifest.schema).toBe("session-manifest/3");
  expect(exported.names.journal).toContain(manifest.sessionId);
  expect(Object.keys(manifest.activeConfigurations)).toEqual(expect.arrayContaining(["conventional", "rsvp-word"]));
});

test("6. presentation is observed at the rendering opportunity (before paint, an estimate), separately from dispatch, and named as presentation time", async ({ page }) => {
  await mode(page, "rsvp-word");
  await page.getByTestId("playpause").click();
  for (let i = 0; i < 4; i++) {
    await tick(page, 250);
    // Let the frame paint. A result superseded before painting is never "presented", by design.
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  }
  const r = await page.evaluate(() => {
    const lab = window.__lab!;
    const entries = lab.reader.session.journal.entries;
    const presented = lab.reader.observations.entries.filter((o) => o.type === "presented" && o.seq !== null);
    return {
      linked: presented.every((o) => entries[o.seq!] !== undefined && o.tMono >= entries[o.seq!]!.t),
      estimated: presented.every((o) => o.payload.estimated === true && o.payload.basis === "raf-before-paint"),
      timelineSeqs: entries.filter((e: JournalEntry): e is ActionEntry => e.kind === "action" && e.source.kind === "timeline").map((e) => e.seq),
      causeSeqs: presented.map((o) => o.payload.causeSeq),
      metrics: lab.core.presentationDurations(lab.reader.observations.entries),
    };
  });
  expect(r.timelineSeqs).toHaveLength(4);
  expect(r.linked).toBe(true);
  expect(r.estimated).toBe(true);
  expect(r.causeSeqs).toEqual(expect.arrayContaining(r.timelineSeqs)); // each advance's result was presented, attributed to it
  expect(r.metrics.every((m) => m.metric === "ui_presentation_ms/4" && m.estimated === true)).toBe(true);
});

test("7. presentation-driven pacing: time without rendering advances nothing unseen", async ({ page }) => {
  await mode(page, "rsvp-word");
  await page.getByTestId("playpause").click();
  await tick(page, 250); // the first unit presented and ended
  const before = (await describe(page)).state.progress.start;
  // Ten units' worth of time in one synchronous step, with no frame in between.
  const r = await page.evaluate(() => {
    const lab = window.__lab!;
    lab.clock!.advance(2500);
    return { phase: lab.reader.scheduler.describe()?.phase, progress: lab.reader.session.state.progress.start };
  });
  const w = await words(page);
  expect(r.progress).toBe(w[w.indexOf(before) + 1]); // exactly one more unit, which is now waiting to be presented
  expect(r.phase).toBe("awaiting-acknowledgement");
  await tick(page, 500);
  const seen = await page.evaluate(() => {
    const lab = window.__lab!;
    const presented = new Set(lab.reader.observations.entries.filter((o) => o.type === "presented").map((o) => (o.payload.focus as { start: number } | null)?.start));
    return lab.reader.session.journal.entries.filter((e: JournalEntry): e is ActionEntry => e.kind === "action" && e.source.kind === "timeline").every((e) => presented.has((e.source as { plan: { interval: [number, number] } }).plan.interval[0]));
  });
  expect(seen).toBe(true); // every unit that ended had been presented
});
