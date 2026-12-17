// R3.2b acceptance in real browser engines (O27 §4, §5; r3-spec 02, 04 §6): Play from each compatible shipped
// presentation on the standard reader, in place, without Customise; the hold under a sheet; presentation generations.
// Browser automation with a fake clock only: no physical display, device or reader.
import type { ActionEntry, JournalEntry } from "@reader/core";
import { expect, type Page, test } from "@playwright/test";

test.describe.configure({ timeout: 120_000 });

const settle = (page: Page) => page.evaluate(() => window.__lab!.reader.settled());
async function open(page: Page, ui = "") {
  await page.setViewportSize({ width: 375, height: 700 });
  await page.goto(`/?${ui ? `ui=${ui}&` : ""}clock=fake&doc=alice`);
  await page.waitForFunction(() => window.__lab?.reader.session.ctx.doc.docId === "alice" && Boolean(window.__lab.clock), undefined, { timeout: 60_000 });
  await settle(page);
}
async function style(page: Page, id: string) {
  await page.getByTestId("std-settings").click();
  await page.getByTestId("std-style").selectOption(id);
  await page.waitForFunction((m) => window.__lab!.reader.session.state.activeConfiguration === m, id);
  await settle(page);
  await page.keyboard.press("Escape");
  await settle(page);
}
/** Fake time in steps, a frame after each, so the reader can acknowledge each presentation. */
const run = (page: Page, ms: number, step = 250) => page.evaluate(async ([total, s]) => {
  for (let t = 0; t < total!; t += s!) {
    window.__lab!.clock!.advance(s!);
    await new Promise((r) => requestAnimationFrame(() => r(null)));
  }
}, [ms, step]);
const snap = (page: Page) => page.evaluate(() => {
  const r = window.__lab!.reader;
  const d = r.describe();
  return { playback: d.playback, configuration: r.session.state.activeConfiguration, layout: d.layoutPolicy, effectiveHash: d.effectiveHash, progress: r.session.state.progress.start };
});
const timeline = (page: Page) => page.evaluate(() => window.__lab!.reader.session.journal.entries.filter((e: JournalEntry): e is ActionEntry => e.kind === "action" && e.source.kind === "timeline").length);

// magnified-inline is not offered on the standard reader (catalogue), so it is chosen in the laboratory.
for (const id of ["conventional", "phrase", "magnified-pane", "magnified-inline"]) {
  const lab = id === "magnified-inline";
  test(`O27 §4: Play from ${id} on the ${lab ? "laboratory" : "standard"} reader keeps its presentation and advances`, async ({ page }) => {
    await open(page, lab ? "lab" : "");
    if (lab) {
      await page.getByTestId("mode").selectOption(id);
      await page.waitForFunction((m) => window.__lab!.reader.session.state.activeConfiguration === m, id);
      await settle(page);
    } else if (id !== "conventional") await style(page, id);
    const play = page.getByTestId(lab ? "playpause" : "std-playpause");
    const before = await snap(page);
    expect(before.playback).toBe("paused"); // idle, Play available; never started by opening or by choosing a style
    await run(page, 3000);
    expect(await timeline(page)).toBe(0);
    await expect(play).toHaveText(/Play/);
    await play.click();
    await expect(play).toHaveText(/Pause/);
    await run(page, 60_000, 500);
    const after = await snap(page);
    // Same configuration, layout and effective configuration: Play did not replace the presentation.
    expect([after.configuration, after.layout, after.effectiveHash, after.playback]).toEqual([before.configuration, before.layout, before.effectiveHash, "playing"]);
    expect(after.progress).toBeGreaterThan(before.progress);
    expect(await timeline(page)).toBeGreaterThan(0);
    // Nothing was customised: the journal has no composition context and no mode switch after Play.
    const switched = await page.evaluate(() => window.__lab!.reader.session.journal.entries.some((e) => e.kind === "action" && e.action.type === "mode.switch" && e.source.kind !== "direct"));
    expect(switched).toBe(false);
  });
}

test("02 §4 (P1-1): Next and Previous while playing keep playing, and the timeline continues from the new place", async ({ page }) => {
  await open(page);
  await style(page, "rsvp-word");
  await page.getByTestId("std-playpause").click();
  await run(page, 2000, 100);
  for (const b of ["std-next", "std-previous", "std-next"]) {
    await page.getByTestId(b).click();
    await settle(page);
  }
  const after = await snap(page);
  const n = await timeline(page);
  await run(page, 2000, 100);
  expect((await snap(page)).playback).toBe("playing");
  expect(await timeline(page)).toBeGreaterThan(n + 3); // 250 wpm: about eight words in two seconds
  expect((await snap(page)).progress).toBeGreaterThan(after.progress);
  expect(await page.evaluate(() => window.__lab!.reader.scheduler.describe()?.phase)).toBe("dwelling");
});

test("F-AUD-11 (lab bar): under a sheet, playback is held, not paused: intent stays, nothing advances, closing continues", async ({ page }) => {
  await open(page);
  await style(page, "phrase");
  await page.getByTestId("std-playpause").click();
  await run(page, 2000);
  await page.getByTestId("std-contents").click();
  await page.waitForFunction(() => window.__lab!.reader.session.inhibitions.length > 0); // applied in an effect after the click
  const held = await snap(page);
  expect(held.playback).toBe("playing");
  expect(await page.evaluate(() => window.__lab!.reader.session.inhibitions.map((i) => `${i.kind}:${i.source}`))).toEqual(["obstructed:sheet:contents"]);
  await run(page, 10_000, 500);
  expect((await snap(page)).progress).toBe(held.progress);
  await page.keyboard.press("Escape");
  await settle(page);
  await expect(page.getByTestId("std-playpause")).toHaveText(/Pause/);
  await run(page, 10_000, 500);
  expect((await snap(page)).progress).toBeGreaterThan(held.progress);
});

test("r3-spec 04 §6: every timed advance started at the acknowledgement of a presentation generation the reader recorded", async ({ page }) => {
  await open(page);
  await style(page, "rsvp-word");
  await page.getByTestId("std-playpause").click();
  await run(page, 5000, 100);
  const r = await page.evaluate(() => {
    const lab = window.__lab!;
    const presented = lab.reader.observations.entries.filter((o) => o.type === "presented");
    const gens = presented.map((o) => o.payload.presentationGeneration as number);
    const acked = new Set(presented.filter((o) => o.payload.executionGeneration != null).map((o) => `${o.payload.presentationGeneration}/${o.payload.executionGeneration}`));
    const tl = lab.reader.session.journal.entries.filter((e: JournalEntry): e is ActionEntry => e.kind === "action" && e.source.kind === "timeline");
    const src = tl.map((e) => e.source as unknown as { presentationGeneration: number; executionGeneration: number; acknowledgedAt: number; startedAt: number; plan: { scheduling: string } });
    return {
      increasing: gens.every((g, i) => i === 0 || g > gens[i - 1]!),
      n: src.length,
      allAcked: src.every((s) => s.plan.scheduling === "presentation" && acked.has(`${s.presentationGeneration}/${s.executionGeneration}`) && s.startedAt === s.acknowledgedAt),
      uniqueExec: new Set(src.map((s) => s.executionGeneration)).size === src.length,
    };
  });
  expect(r).toEqual({ increasing: true, n: expect.any(Number), allAcked: true, uniqueExec: true });
  expect(r.n).toBeGreaterThan(5);
});
