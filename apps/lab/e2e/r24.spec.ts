// R2.4 interface profiles (ADR-012) in real browser engines: the same inputs in every mode (F-R1-7), on-screen
// controls as journalled inputs, and a reading area that controls never resize (F-R1-5). Fake clock.
import { expect, type Page, test } from "@playwright/test";
import { blankPoint } from "./points";

const settle = (page: Page) => page.evaluate(() => window.__lab!.reader.settled());
const describe = (page: Page) => page.evaluate(() => JSON.parse(JSON.stringify(window.__lab!.reader.describe())));
async function mode(page: Page, id: string) {
  await page.getByTestId("mode").selectOption(id);
  await page.waitForFunction((m) => window.__lab!.reader.session.state.activeConfiguration === m, id);
  await settle(page);
}
/**
 * A tap in the left, centre or right third of the reading area (the input adapter's zones). With a mouse, a
 * tap is a click where there is no text: since F-R26-5 a mouse click on text selects instead.
 */
async function tap(page: Page, zone: "left" | "center" | "right") {
  const p = (await blankPoint(page, zone))!;
  await page.mouse.click(p.x, p.y);
  await settle(page);
}
/** The reading area's size and the page count: what a control must never change. */
const area = (page: Page) => page.evaluate(() => {
  const r = document.querySelector("[data-testid=reader]")!.getBoundingClientRect();
  return { width: r.width, height: r.height, pages: window.__lab!.reader.describe().pages, ratio: Math.round((r.width * r.height) / (innerWidth * innerHeight) * 100) / 100 };
});
/** Unit starts of the active focus layer, from the reader's own layers (the oracle for "one step"). */
const unitStarts = (page: Page, layer: string) => page.evaluate((l) => window.__lab!.reader.session.ctx.layers[l as "phrase"]!.spans.map((s) => s.start), layer);

test.beforeEach(async ({ page }) => {
  await page.goto("/?ui=lab&clock=fake");
  await page.waitForFunction(() => Boolean(window.__lab?.reader && window.__lab.clock));
  await settle(page);
});

for (const device of ["desktop", "eink-touch"]) {
  test(`1. F-R1-7 on ${device}: with pacing, the right tap still steps forward; the centre tap pauses and resumes`, async ({ page }) => {
    await page.getByTestId("device").selectOption(device);
    await page.waitForFunction((d) => window.__lab!.reader.config.effective.resolvedFrom.device === d, device);
    await mode(page, "paced-phrase");
    const phrases = await unitStarts(page, "phrase");
    const start = (await describe(page)).state.progress.start as number;
    const i = phrases.indexOf(start);
    expect((await describe(page)).playback).toBe("paused");
    await tap(page, "right");
    let d = await describe(page);
    expect([d.state.progress.start, d.playback]).toEqual([phrases[i + 1], "paused"]); // next, never resume
    await tap(page, "center");
    expect((await describe(page)).playback).toBe("playing");
    await tap(page, "center");
    expect((await describe(page)).playback).toBe("paused");
    await tap(page, "left");
    expect((await describe(page)).state.progress.start).toBe(phrases[i]);
    // The same in the manual preset: the right tap is "next" there too.
    await mode(page, "phrase");
    await tap(page, "right");
    d = await describe(page);
    // R3.2b oracle change (O21 A1, O27 §4): a manual preset is idle with Play available ("paused"), not "manual".
    // Its playbackStart is controls-only, so the centre tap still has no resume binding there: nothing happens.
    expect([d.state.progress.start, d.playback]).toEqual([phrases[i + 1], "paused"]);
    await tap(page, "center"); // no resume binding outside the on-screen control: nothing happens
    expect((await describe(page)).state).toEqual(d.state);
    // Every bound input is journalled with its trigger; the unbound centre tap under manual progression is not.
    const triggers = await page.evaluate(() => window.__lab!.reader.session.journal.entries.flatMap((e) => (e.kind === "action" && e.source.kind === "input" ? [e.source.trigger] : [])));
    expect(triggers).toEqual(["tap.right", "tap.center", "tap.center", "tap.left", "tap.right"]);
  });
}

test("2. the on-screen controls are the profile's: Play/Pause sends pause while playing, resume while paused, and is journalled", async ({ page }) => {
  await mode(page, "rsvp-word");
  await expect(page.getByTestId("playpause")).toHaveText("Play");
  await page.getByTestId("playpause").click();
  await settle(page);
  expect((await describe(page)).playback).toBe("playing");
  await expect(page.getByTestId("playpause")).toHaveText("Pause");
  // Named by the action it performs now, with no toggle state (R2.6 AC-6, which replaced aria-pressed).
  expect(await page.getByTestId("playpause").getAttribute("aria-pressed")).toBeNull();
  await expect(page.getByTestId("playpause")).toHaveAccessibleName("Pause");
  await page.getByTestId("playpause").click();
  await settle(page);
  expect((await describe(page)).playback).toBe("paused");
  const words = await unitStarts(page, "word");
  const at = (await describe(page)).state.progress.start as number;
  await page.getByTestId("control-next").click();
  await settle(page);
  expect((await describe(page)).state.progress.start).toBe(words[words.indexOf(at) + 1]);
  await page.getByTestId("reader").focus();
  await page.keyboard.press("Space"); // resumes while paused (one key, two states)
  await settle(page);
  expect((await describe(page)).playback).toBe("playing");
  const journal = await page.evaluate(() => window.__lab!.reader.session.journal.entries.flatMap((e) => (e.kind === "action" && e.source.kind === "input" ? [[e.source.trigger, e.action.type]] : [])));
  expect(journal).toEqual([["control.playPause", "playback.resume"], ["control.playPause", "playback.pause"], ["control.next", "nav.next"], ["key.Space", "playback.resume"]]);
  // 6. The session exports, validates and replays with no problems or divergences.
  const r = await page.evaluate(async () => {
    const lab = window.__lab!;
    const x = await lab.exports();
    const manifest = JSON.parse(x.manifest);
    const v = await lab.core.validateExport({ manifest, journalText: x.journal, observationsText: x.observations });
    const ctx = lab.core.replayContext(manifest, lab.reader.session.ctx.doc, lab.reader.session.ctx.layers);
    const rep = lab.core.replayJournal(v.journal!, ctx, { configurations: lab.core.manifestModes(manifest), expect: { entries: manifest.files.journal.entries, finalDigest: manifest.finalDigest }, sessionId: manifest.sessionId });
    const iface = Object.values(manifest.configurations as Record<string, { effective: { resolvedFrom: { interface: string } } }>).map((c) => c.effective.resolvedFrom.interface);
    return { problems: [...v.problems, ...rep.problems], divergences: rep.divergences.length, iface };
  });
  expect(r).toMatchObject({ problems: [], divergences: 0 });
  expect(new Set(r.iface)).toEqual(new Set(["standard"]));
});

for (const size of [{ width: 375, height: 700 }, { width: 1000, height: 768 }]) {
  test(`3. F-R1-5 at ${size.width}×${size.height}: mode switches, an excursion and every panel leave the reading area unchanged`, async ({ page }) => {
    await page.setViewportSize(size);
    await mode(page, "conventional");
    const first = await area(page);
    const seen: Array<[string, typeof first]> = [];
    const check = async (what: string) => {
      await settle(page);
      const a = await area(page);
      seen.push([what, a]);
      expect([what, a.width, a.height]).toEqual([what, first.width, first.height]);
    };
    // Panels open over the reading area: same size, same page count.
    for (const panel of ["compose", "sessions"]) {
      await page.getByTestId(panel).click();
      await expect(page.getByTestId(`${panel}-panel`)).toBeVisible();
      await check(`${panel} open`);
      expect((await area(page)).pages).toBe(first.pages);
      await page.getByTestId(panel).click();
      await check(`${panel} closed`);
    }
    await page.getByRole("button", { name: /^config / }).click();
    await expect(page.getByRole("region", { name: "Resolution report" })).toBeVisible();
    await check("report open");
    expect((await area(page)).pages).toBe(first.pages);
    await page.getByRole("button", { name: /^config / }).click();
    // Timed modes add Play and Speed to the toolbar; they take space inside its one line.
    for (const id of ["rsvp-word", "paced-phrase", "phrase", "conventional"]) {
      await mode(page, id);
      await check(`mode ${id}`);
    }
    expect((await area(page)).pages).toBe(first.pages);
    // An excursion adds the Return control.
    await mode(page, "phrase");
    await page.getByRole("link", { name: "ran" }).click();
    await settle(page);
    await expect(page.getByTestId("return")).toBeVisible();
    await check("excursion");
    await page.getByTestId("return").click();
    await check("returned");
    // The reading controls stay on screen even at narrow widths (they come first in their toolbar).
    for (const name of ["Previous", "Next"]) await expect(page.getByRole("button", { name, exact: true })).toBeInViewport();
    test.info().annotations.push({ type: "reading-area", description: JSON.stringify({ size, first, seen: seen.length }) });
  });
}

test("4. review 3: at 375 px the reading controls stay on screen when the settings scroll or have focus", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 700 });
  await mode(page, "rsvp-word");
  await page.locator(".toolbar.reading .settings").evaluate((el) => { el.scrollLeft = el.scrollWidth; });
  for (const id of ["control-previous", "control-next", "playpause"]) await expect(page.getByTestId(id)).toBeInViewport();
  await page.getByTestId("wpm").focus();
  for (const id of ["control-previous", "control-next", "playpause"]) await expect(page.getByTestId(id)).toBeInViewport();
  // 44 px wide controls, at least 40 px tall (the floor is 24 px, WCAG 2.5.8).
  const box = (await page.getByTestId("control-next").boundingBox())!;
  expect(box.width).toBeGreaterThanOrEqual(44);
  expect(box.height).toBeGreaterThanOrEqual(40);
});

test("5. review 4 and 7: panels take focus and close with Escape; after a pointer press, reading keys still work", async ({ page }) => {
  for (const name of ["compose", "sessions", "report"]) {
    await page.getByTestId(name).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId(`${name}-panel`)).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId(`${name}-panel`)).toHaveCount(0);
    await expect(page.getByTestId(name)).toBeFocused();
  }
  await mode(page, "phrase");
  const phrases = await unitStarts(page, "phrase");
  await page.getByTestId("control-next").click();
  await settle(page);
  await page.keyboard.press("ArrowRight");
  await settle(page);
  expect((await describe(page)).state.progress.start).toBe(phrases[2]);
  const triggers = await page.evaluate(() => window.__lab!.reader.session.journal.entries.flatMap((e) => (e.kind === "action" && e.source.kind === "input" ? [e.source.trigger] : [])));
  expect(triggers).toEqual(["control.next", "key.ArrowRight"]);
});
