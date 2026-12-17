// R3.6 findings (O33) in real browser engines, at an e-ink tablet's CSS viewport (642×818) and smaller windows:
// F-R36-1, a sheet's last control scrolled fully into view, readable (the topmost element over all of it) and operable,
// with the bars arrangement and the reading area as they were on the return to reading; F-R36-2, the immersive strip's
// miniature Play/Pause stays while automatic progression is on. Browser automation only: no E Ink panel, no real touch.
import { expect, type Page, test } from "@playwright/test";

test.describe.configure({ timeout: 120_000 });

const settle = (page: Page) => page.evaluate(() => window.__lab!.reader.settled());
async function open(page: Page, ui: string, size: { width: number; height: number }) {
  await page.setViewportSize(size);
  await page.goto(`/?ui=${ui}&clock=fake&doc=alice`);
  await page.waitForFunction(() => window.__lab?.reader.session.ctx.doc.docId === "alice" && Boolean(window.__lab.clock), undefined, { timeout: 60_000 });
  await settle(page);
}
async function style(page: Page, id: string) {
  await page.evaluate((m) => void window.__lab!.reader.switchMode(m), id);
  await page.waitForFunction((m) => window.__lab!.reader.session.state.activeConfiguration === m, id);
  await settle(page);
}
const run = (page: Page, ms: number, step = 250) => page.evaluate(async ([total, s]) => {
  for (let t = 0; t < total!; t += s!) {
    window.__lab!.clock!.advance(s!);
    await new Promise((r) => requestAnimationFrame(() => r(null)));
  }
}, [ms, step]);
const area = (page: Page) => page.getByTestId("reader").evaluate((e) => { const r = e.getBoundingClientRect(); return [r.top, r.width, r.height]; });
const position = (page: Page) => page.evaluate(() => window.__lab!.reader.session.state.progress.start);
const bars = (page: Page) => page.evaluate(() => [...document.querySelectorAll<HTMLElement>(".std > .std-region, .std-overbars > .std-region")]
  .map((e) => ({ bar: e.dataset.bar, shown: e.dataset.shown, rect: [e.getBoundingClientRect().top, e.getBoundingClientRect().height] })));

/**
 * The last focusable control of the open sheet, after scrolling the sheet to its end the way a reader does: the whole
 * control inside the window and the sheet's visible box, and every probe point over it hits the control itself (no bar,
 * scrim or other element painted over any part of its label).
 */
const lastControl = (page: Page) => page.evaluate(() => {
  const sheet = document.querySelector<HTMLElement>(".std .sheet")!;
  sheet.scrollTop = sheet.scrollHeight;
  const all = [...sheet.querySelectorAll<HTMLElement>("button, select, input, label.std-btn")].filter((e) => e.getClientRects().length > 0);
  const el = all[all.length - 1]!;
  const r = el.getBoundingClientRect();
  const s = sheet.getBoundingClientRect();
  const inside = r.top >= s.top && r.bottom <= s.bottom && r.left >= s.left && r.right <= s.right && r.top >= 0 && r.bottom <= innerHeight;
  const points = [[0.08, 0.2], [0.5, 0.2], [0.92, 0.2], [0.08, 0.5], [0.5, 0.5], [0.92, 0.5], [0.08, 0.8], [0.5, 0.8], [0.92, 0.8]];
  const covered = points.map(([fx, fy]) => document.elementFromPoint(r.left + r.width * fx!, r.top + r.height * fy!))
    .filter((hit) => !(hit && (hit === el || el.contains(hit) || (el.tagName === "INPUT" && el.closest("label")?.contains(hit)))))
    .map((hit) => (hit as HTMLElement | null)?.closest("[data-bar]")?.getAttribute("data-bar") ?? (hit as HTMLElement | null)?.className ?? "nothing");
  return { label: (el.textContent || el.getAttribute("aria-label") || el.tagName).trim(), testid: el.dataset.testid ?? null, inside, covered, height: r.height };
});

const SIZES = [{ width: 642, height: 818 }, { width: 375, height: 667 }, { width: 320, height: 480 }];

for (const ui of ["standard", "immersive"] as const) {
  for (const size of SIZES) {
    test(`F-R36-1 ${ui} ${size.width}×${size.height}: the last control of Settings, Customise and Contents is in view, uncovered and operable; reading resumes as it was`, async ({ page }) => {
      await open(page, ui, size);
      await style(page, "paced-sentence");
      if (ui === "immersive") await page.getByTestId("std-reveal").click();
      await settle(page);
      const before = { area: await area(page), at: await position(page), bars: await bars(page), playback: await page.evaluate(() => window.__lab!.reader.playback) };

      await page.getByTestId("std-settings").click();
      const settings = await lastControl(page);
      expect(settings, "Settings").toMatchObject({ testid: "std-customise", inside: true, covered: [] });
      expect(settings.label).toBe("Customise…");
      expect(settings.height).toBeGreaterThanOrEqual(24);
      // Operated by a real pointer at its position (not by a DOM click): it opens Customise.
      await page.getByTestId("std-customise").click();
      await expect(page.locator(".std .sheet")).toHaveAttribute("aria-label", /Customise/);
      expect(await lastControl(page), "Customise").toMatchObject({ inside: true, covered: [] });
      await page.keyboard.press("Escape");
      if (await page.locator(".std .sheet").count()) await page.keyboard.press("Escape");

      await page.getByTestId("std-contents").click();
      expect(await lastControl(page), "Contents").toMatchObject({ inside: true, covered: [] });
      await page.keyboard.press("Escape");
      await settle(page);
      await expect(page.locator(".std .sheet")).toHaveCount(0);

      // Back to reading: the same place, the same reading area, and every bar where and as it was.
      if (ui === "immersive" && (await page.getByTestId("std-reveal").getAttribute("aria-expanded")) === "false") await page.getByTestId("std-reveal").click();
      await settle(page);
      expect({ area: await area(page), at: await position(page), bars: await bars(page), playback: await page.evaluate(() => window.__lab!.reader.playback) }).toEqual(before);
    });
  }
}

/** Controls a reader can operate now: drawn, inside the window, the topmost element at their centre, not inert. */
const operable = (page: Page) => page.evaluate(() => [...document.querySelectorAll<HTMLElement>("[data-control]")].flatMap((el) => {
  const r = el.getBoundingClientRect();
  if (!(el instanceof HTMLButtonElement) || el.disabled || r.width < 24 || r.height < 24) return [];
  if (r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight || el.closest("[inert]")) return [];
  const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return hit && (hit === el || el.contains(hit)) ? [`${el.closest("[data-bar]")?.getAttribute("data-bar")}:${el.dataset.control}:${el.textContent!.replace(/[^A-Za-z]/g, "")}`] : [];
}));

test("F-R36-2 immersive 642×818: the strip's miniature control is Play when idle and Pause while playing, never moves the text, is not doubled on the revealed bars, and is gone without automatic progression", async ({ page }) => {
  await open(page, "immersive", { width: 642, height: 818 });
  await style(page, "paced-sentence");
  const strip = () => page.getByTestId("std-strip").evaluate((e) => { const r = e.getBoundingClientRect(); return [r.top, r.height]; });
  const geometry = { area: await area(page), strip: await strip() };
  const playback = () => page.evaluate(() => window.__lab!.reader.playback);

  expect(await playback()).toBe("paused");
  expect((await operable(page)).sort(), "idle").toEqual(["strip:playPause:Play", "strip:reveal:Controls"]);
  await page.getByTestId("std-playpause").click();
  await settle(page);
  expect(await playback()).toBe("playing");
  expect((await operable(page)).sort(), "playing").toEqual(["strip:playPause:Pause", "strip:reveal:Controls"]);
  const p0 = await position(page);
  await run(page, 10_000);
  expect(await position(page)).toBeGreaterThan(p0);
  await page.getByTestId("std-playpause").click();
  await settle(page);
  expect(await playback()).toBe("paused");
  expect((await operable(page)).sort(), "paused again: the control stays, now Play").toEqual(["strip:playPause:Play", "strip:reveal:Controls"]);
  expect({ area: await area(page), strip: await strip() }, "Play and Pause leave the reading area and strip as they were").toEqual(geometry);

  // Revealed: one Play/Pause only (the strip's); Play from it hides the covering bars, so the text it plays is not held.
  await page.getByTestId("std-reveal").click();
  await settle(page);
  expect((await operable(page)).filter((c) => c.includes(":playPause:")), "no duplicate on the revealed bars").toEqual(["strip:playPause:Play"]);
  await expect(page.locator('.std-overbars [data-control="playPause"]'), "none drawn on the revealed bars, covered or not").toHaveCount(0);
  await expect.poll(() => page.evaluate(() => window.__lab!.reader.session.inhibitions.map((i) => `${i.kind}:${i.source}`))).toEqual(["obstructed:controls:revealed"]);
  await page.getByTestId("std-playpause").click();
  await settle(page);
  expect(await playback()).toBe("playing");
  await expect(page.getByTestId("std-bottom")).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => window.__lab!.reader.session.inhibitions.length), { timeout: 5_000 }).toBe(0);
  // Pause while a sheet holds playing: the sheet is modal, the strip under it inert, the intent untouched.
  await page.getByTestId("std-reveal").click();
  await page.getByTestId("std-settings").click();
  await expect.poll(() => page.evaluate(() => window.__lab!.reader.session.inhibitions.length)).toBeGreaterThan(0);
  expect(await operable(page), "nothing of the bars is operable under a sheet").toEqual([]);
  expect(await playback(), "a sheet holds playing; it does not pause it").toBe("playing");
  const held = await position(page);
  await run(page, 10_000); // longer than any sentence's dwell here
  expect(await position(page), "nothing advances under the sheet").toBe(held);

  // Automatic progression off (Customise): no Play/Pause anywhere, the pacing kept.
  await page.getByTestId("std-customise").click();
  await page.getByTestId("std-set-progression.automatic").selectOption('"disabled"');
  await page.waitForFunction(() => JSON.stringify(window.__lab!.reader.config.effective.spec.progression.automatic) === '"disabled"');
  await page.keyboard.press("Escape");
  if (await page.locator(".std .sheet").count()) await page.keyboard.press("Escape");
  await settle(page);
  if ((await page.getByTestId("std-reveal").getAttribute("aria-expanded")) === "true") await page.getByTestId("std-reveal").click();
  await settle(page);
  expect(await operable(page), "manual: only Controls on the strip").toEqual(["strip:reveal:Controls"]);
  await page.getByTestId("std-reveal").click();
  await settle(page);
  expect((await operable(page)).filter((c) => c.includes(":playPause:")), "manual: no Play/Pause on the revealed bars either").toEqual([]);
  expect({ area: await area(page), strip: await strip() }).toEqual(geometry);
});
