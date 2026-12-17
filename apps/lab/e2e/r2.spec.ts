// R2.1–R2.3 in real browser engines, through the lab's composition panel (ADR-011). Driven by a fake
// clock (?clock=fake) so automatic progression is deterministic.
import { expect, type Page, test } from "@playwright/test";

const settle = (page: Page) => page.evaluate(() => window.__lab!.reader.settled());
const describe = (page: Page) => page.evaluate(() => JSON.parse(JSON.stringify(window.__lab!.reader.describe())));
/** Advance the fake clock with frames between steps (presentation-driven pacing; see m5.spec.ts). */
const tick = async (page: Page, ms: number) => {
  await page.evaluate(async (total) => {
    const lab = window.__lab!;
    const frame = () => new Promise((r) => requestAnimationFrame(() => r(null)));
    let left = total;
    let waits = 0;
    while (left > 0) {
      const d = lab.reader.scheduler.describe();
      if (!d) {
        lab.clock!.advance(left);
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
/** Choose a value in one of the composition panel's selects and wait until the reader runs it. */
async function compose(page: Page, dimension: string, value: string) {
  const before = (await describe(page)).effectiveHash;
  await page.getByTestId(`compose-${dimension}`).selectOption(value);
  await page.waitForFunction((h) => window.__lab!.reader.describe().effectiveHash !== h, before);
  await settle(page);
}

test.beforeEach(async ({ page }) => {
  await page.goto("/?ui=lab&clock=fake");
  await page.waitForFunction(() => Boolean(window.__lab?.reader && window.__lab.clock));
  await settle(page);
  await page.getByTestId("mode").selectOption("rsvp-word");
  await page.getByTestId("wpm").selectOption("120");
  await page.waitForFunction(() => window.__lab!.reader.describe().timing.params.wpm === 120);
  await settle(page);
  await page.getByTestId("compose").click();
});

test("1. changing presentation keeps progression, speed and position, and does not start playback", async ({ page }) => {
  // R3.2b oracle change (r3-spec 02 r1, O27 §4): the open Compose panel is an obstruction (O17), so Play records intent
  // and waits; nothing advances under the panel. The panel is closed while reading, then opened again to compose.
  await page.getByTestId("playpause").click();
  await tick(page, 2000);
  expect([(await describe(page)).playback, (await describe(page)).state.progress.start]).toEqual(["playing", 0]);
  await page.getByTestId("compose").click(); // close
  await tick(page, 2000); // 120 wpm: four words
  await page.getByTestId("playpause").click(); // pause
  await page.getByTestId("compose").click(); // open again
  const before = await describe(page);
  expect(before.state.progress.start).toBeGreaterThan(0);
  await compose(page, "presentation", "phrase");
  const after = await describe(page);
  expect(after.layoutPolicy).toBe("layout.paginated"); // phrase's presentation
  expect(after.timing).toEqual(before.timing); // automatic, 120 wpm
  expect(after.state.progress).toEqual(before.state.progress);
  expect(after.playback).toBe("paused");
  await tick(page, 5000);
  expect((await describe(page)).state.progress).toEqual(before.state.progress); // nothing advanced unasked
  // Playing again continues word by word in the new presentation (with the panel closed).
  await page.getByTestId("playpause").click();
  await page.getByTestId("compose").click();
  await tick(page, 500);
  expect((await describe(page)).state.progress.start).toBeGreaterThan(before.state.progress.start);
});

test("2. changing progression keeps presentation; 3. focus does not change the step; 4. reset keeps the rest", async ({ page }) => {
  await page.evaluate(() => window.__lab!.reader.dispatch({ type: "nav.goto", payload: { start: window.__lab!.reader.session.ctx.layers.word!.spans[12]!.start } }));
  await settle(page);
  const at = (await describe(page)).state.progress;
  await compose(page, "progression", "phrase"); // manual
  let d = await describe(page);
  expect(d.state.progress).toEqual(at);
  expect(d.layoutPolicy).toBe("layout.focus-panel"); // still RSVP's pane
  // R3.2b oracle change (O21 A1, O27 §4; finding F-R32B-1): a manual preset's progression is idle intent with Play
  // still available on the control, not disabled progression. The presentation and position are kept as before.
  expect(d.playback).toBe("paused");
  await expect(page.getByTestId("playpause")).toHaveCount(1);
  await compose(page, "focus", "phrase");
  d = await describe(page);
  const mode = await page.evaluate(() => {
    const s = window.__lab!.reader.session;
    return s.ctx.modes[s.state.activeConfiguration]!;
  });
  expect([mode.focus.layer, mode.navigation.step]).toEqual(["phrase", "word"]); // RSVP's word steps kept
  expect(d.state.progress).toEqual(at);
  const composed = (await describe(page)).effectiveHash;
  await page.getByTestId("reset-progression").click();
  // R3.2b: timing.automatic no longer exists (availability is derived, r3-spec 02 §2); wait for the reset to run instead.
  await page.waitForFunction((h) => window.__lab!.reader.describe().effectiveHash !== h, composed);
  await settle(page);
  const reset = await page.evaluate(() => {
    const s = window.__lab!.reader.session;
    return s.ctx.modes[s.state.activeConfiguration]!;
  });
  expect(reset.focus.layer).toBe("phrase"); // the focus override survived the reset of progression
  expect((await describe(page)).playback).toBe("paused"); // automatic again, not started
});

test("5. a saved preset reopens with the same effective configuration and does not start playing", async ({ page }) => {
  await compose(page, "presentation", "magnified-pane");
  await page.getByTestId("playpause").click();
  await tick(page, 1000);
  const saved = await describe(page);
  await page.getByTestId("preset-name").fill("pane at my speed");
  await page.getByTestId("preset-save").click();
  await expect(page.getByTestId("compose-note")).toContainText("Saved");
  // Another preset, then a reload: the custom preset is offered and reproduces the configuration.
  await page.getByTestId("mode").selectOption("conventional");
  await settle(page);
  await page.reload();
  await page.waitForFunction(() => Boolean(window.__lab?.reader && window.__lab.clock));
  await settle(page);
  const option = page.getByTestId("mode").locator("option", { hasText: "pane at my speed" });
  await page.getByTestId("mode").selectOption(await option.getAttribute("value"));
  await page.waitForFunction((h) => window.__lab!.reader.describe().effectiveHash === h, saved.effectiveHash);
  await settle(page);
  const reopened = await describe(page);
  expect(reopened.configurationName).toBe(saved.configurationName);
  expect(reopened.playback).toBe("paused");
});

test("6. a device fallback never overwrites the request: back on a capable device the requested layout returns", async ({ page }) => {
  await compose(page, "presentation", "magnified-inline");
  const desktop = await describe(page);
  await page.getByTestId("device").selectOption("eink-touch");
  await page.waitForFunction((h) => window.__lab!.reader.describe().effectiveHash !== h, desktop.effectiveHash);
  await settle(page);
  const eink = await describe(page);
  // The DOM renderer has no inline magnification, so both devices fall back to the pane (a renderer fallback);
  // E Ink also loses what it cannot do (animation). Only the effective configuration and its report change.
  type Entry = { path: string; source: string };
  const adjusted = (d: { report: Entry[] }) => d.report.filter((e) => e.source.startsWith("capability")).map((e) => e.path).sort();
  expect(eink.effectiveHash).not.toBe(desktop.effectiveHash);
  expect(adjusted(eink).length).toBeGreaterThan(adjusted(desktop).length);
  await expect(page.getByTestId("compose-presentation")).toHaveValue("magnified-inline"); // the request as made
  await page.getByTestId("device").selectOption("desktop");
  await page.waitForFunction((h) => window.__lab!.reader.describe().effectiveHash === h, desktop.effectiveHash);
  expect((await describe(page)).layoutPolicy).toBe(desktop.layoutPolicy);
});

test("the journal records each composition, and the session replays under the configuration in force", async ({ page }) => {
  await page.getByTestId("playpause").click();
  await tick(page, 1000);
  await compose(page, "presentation", "phrase");
  await tick(page, 1000);
  await compose(page, "progression", "phrase");
  await page.evaluate(() => window.__lab!.reader.dispatch({ type: "nav.next" }));
  const r = await page.evaluate(async () => {
    const lab = window.__lab!;
    const x = await lab.exports();
    const manifest = JSON.parse(x.manifest);
    const v = await lab.core.validateExport({ manifest, journalText: x.journal, observationsText: x.observations });
    const ctx = lab.core.replayContext(manifest, lab.reader.session.ctx.doc, lab.reader.session.ctx.layers);
    const rep = lab.core.replayJournal(v.journal!, ctx, { configurations: lab.core.manifestModes(manifest), expect: { entries: manifest.files.journal.entries, finalDigest: manifest.finalDigest }, sessionId: manifest.sessionId });
    const names = Object.values(manifest.configurations as Record<string, { effective: { metadata: { name: string } } }>).map((c) => c.effective.metadata.name);
    return { problems: [...v.problems, ...rep.problems], divergences: rep.divergences.length, names };
  });
  expect(r).toMatchObject({ problems: [], divergences: 0 });
  expect(r.names).toEqual(expect.arrayContaining([expect.stringContaining("modified (presentation: phrase)"), expect.stringContaining("progression: phrase")]));
});

test("the session composition survives a reload, paused, at the same place", async ({ page }) => {
  await compose(page, "presentation", "phrase");
  await page.getByTestId("playpause").click();
  await tick(page, 1500);
  const before = await describe(page);
  await page.evaluate(() => window.__lab!.checkpoint()); // (the place is saved on hide; make sure it is stored)
  await page.reload();
  await page.waitForFunction(() => Boolean(window.__lab?.reader && window.__lab.clock));
  await settle(page);
  const after = await describe(page);
  expect(after.configurationName).toBe(before.configurationName);
  expect(after.effectiveHash).toBe(before.effectiveHash);
  expect(after.state.progress.start).toBe(before.state.progress.start);
  expect(after.playback).toBe("paused");
});

test("device and text-size changes never start or stop playback, and keep the composition", async ({ page }) => {
  await compose(page, "presentation", "phrase");
  const name = (await describe(page)).configurationName;
  // Paused: stays paused.
  await page.getByTestId("font-size").selectOption("20");
  await page.waitForFunction(() => window.__lab!.reader.describe().report.some((e: { path: string }) => e.path.includes("fontSizePx")));
  await settle(page);
  expect((await describe(page))).toMatchObject({ configurationName: name, playback: "paused" });
  // Playing: keeps playing (the reader's choice), under the same composition on the new device.
  await page.getByTestId("playpause").click();
  await tick(page, 500);
  const h = (await describe(page)).effectiveHash;
  await page.getByTestId("device").selectOption("eink-touch");
  await page.waitForFunction((x) => window.__lab!.reader.describe().effectiveHash !== x, h);
  await settle(page);
  expect((await describe(page))).toMatchObject({ configurationName: name, playback: "playing" });
});

test("applying a preset asks before replacing unsaved changes; declining keeps them", async ({ page }) => {
  await compose(page, "focus", "phrase");
  const name = (await describe(page)).configurationName;
  await expect(page.getByTestId("mode").locator("option:checked")).toHaveText(name); // "rsvp-word · modified (focus: phrase)"
  page.once("dialog", (d) => void d.dismiss());
  await page.getByTestId("mode").selectOption("conventional");
  await settle(page);
  expect((await describe(page)).configurationName).toBe(name);
  page.once("dialog", (d) => void d.accept());
  await page.getByTestId("mode").selectOption("conventional");
  await page.waitForFunction(() => window.__lab!.reader.describe().configurationName === "conventional" || window.__lab!.reader.session.state.activeConfiguration === "conventional");
  await settle(page);
  expect(await page.evaluate(() => window.__lab!.reader.session.state.activeConfiguration)).toBe("conventional");
});

