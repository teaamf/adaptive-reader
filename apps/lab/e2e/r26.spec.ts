import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
// R2.6 acceptance criteria for the standard reader surface (ADR-013), in real
// browser engines. Browser automation only: no physical device, no screen reader, no readers.
import type { ActionEntry, Journal, JournalEntry } from "@reader/core";
import { expect, type Page, test } from "@playwright/test";
import { blankPoint, textPoint } from "./points";

test.describe.configure({ timeout: 120_000 }); // whole books lay out on every size change

const WIDTHS = [{ width: 320, height: 568 }, { width: 375, height: 700 }, { width: 768, height: 1024 }, { width: 1280, height: 800 }];
const settle = (page: Page) => page.evaluate(() => window.__lab!.reader.settled());
// R3.2b: playbackStatus is derived (r3-spec 02 §6), added here from the reader so the assertions keep their wording.
const state = (page: Page) => page.evaluate(() => ({ ...JSON.parse(JSON.stringify(window.__lab!.reader.session.state)), playbackStatus: window.__lab!.reader.playback }));
/** Engine identifiers that are not ordinary words ("phrase", "word" and "page" are both). */
const IDS = ["conventional", "magnified-pane", "magnified-inline", "rsvp-word", "paced-phrase", "paced-sentence", "eink-touch"];

async function open(page: Page, { doc = "alice", scheme = "light" as "light" | "dark", size = WIDTHS[1]!, ui = "" } = {}) {
  await page.setViewportSize(size);
  await page.emulateMedia({ colorScheme: scheme });
  await page.goto(`/?${ui ? `ui=${ui}&` : ""}clock=fake&doc=${doc}`);
  await page.waitForFunction((d) => window.__lab?.reader.session.ctx.doc.docId === d && Boolean(window.__lab.clock), doc, { timeout: 60_000 });
  await settle(page);
}
async function style(page: Page, id: string) {
  await page.getByTestId("std-settings").click();
  await page.getByTestId("std-style").selectOption(id);
  await page.waitForFunction((m) => window.__lab!.reader.session.state.activeConfiguration === m, id);
  await settle(page);
}
const inputTriggers = (page: Page) => page.evaluate(() => window.__lab!.reader.session.journal.entries.flatMap((e) => (e.kind === "action" && e.source.kind === "input" ? [e.source.trigger] : [])));

/**
 * Everything the reader can see or operate in the standard surface's regions and the open sheet: whether it is
 * inside the viewport, its size, whether its label is clipped, and the contrast of its text on its background.
 */
const audit = (page: Page) => page.evaluate(() => {
  const parse = (c: string) => {
    const srgb = c.match(/^color\(srgb ([\d.]+) ([\d.]+) ([\d.]+)(?: \/ ([\d.]+))?\)/);
    if (srgb) return [Number(srgb[1]) * 255, Number(srgb[2]) * 255, Number(srgb[3]) * 255, srgb[4] === undefined ? 1 : Number(srgb[4])];
    const v = c.match(/[\d.]+/g)!.map(Number);
    return [v[0]!, v[1]!, v[2]!, v[3] ?? 1];
  };
  const lum = (c: number[]) => {
    const [r, g, b] = c.slice(0, 3).map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const background = (el: Element) => {
    for (let e: Element | null = el; e; e = e.parentElement) {
      const c = parse(getComputedStyle(e).backgroundColor);
      if (c[3]! > 0.99) return c;
    }
    return parse(getComputedStyle(document.body).backgroundColor);
  };
  const ratio = (el: Element) => {
    const a = lum(parse(getComputedStyle(el).color));
    const b = lum(background(el));
    return Math.round(((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)) * 100) / 100;
  };
  // The out-of-sight copy that measures the requested surface (R3.4 closure, O30 §2) is not drawn: hidden, inert and
  // aria-hidden, and it may overflow on purpose. Only it is left out; everything a reader sees is audited as before.
  const scope = [...document.querySelectorAll(".std-region, .sheet, .overlay > .boundary, .overlay .notice")].filter((e) => !e.closest('.std-probe[inert][aria-hidden="true"]'));
  const items = scope.flatMap((s) => [...s.querySelectorAll("button, select, input:not([type=file]), label, .std-title, .std-progress > span, h2, h3, p, li")]);
  const out = items.filter((el) => (el as HTMLElement).offsetParent !== null).map((el) => {
    el.scrollIntoView({ block: "nearest" });
    const r = el.getBoundingClientRect();
    const h = el as HTMLElement;
    const interactive = el.matches("button, select, input, label.check, label.file");
    return {
      what: `${el.tagName.toLowerCase()}${h.dataset.testid ? `[${h.dataset.testid}]` : ""} "${(h.innerText ?? "").slice(0, 30)}"`,
      reading: Boolean(el.closest(".std-region")) && el.matches("button"),
      interactive,
      disabled: (el as HTMLButtonElement).disabled === true,
      inside: r.left >= -0.5 && r.top >= -0.5 && r.right <= innerWidth + 0.5 && r.bottom <= innerHeight + 0.5,
      w: r.width, h: r.height,
      clipped: el.matches("button") && h.scrollWidth > h.clientWidth + 1,
      contrast: ratio(el),
      hasText: (h.innerText ?? "").trim().length > 0 || el.matches("select"),
    };
  });
  const overflow = [document.documentElement, ...scope].filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.className || e.tagName);
  // Option texts must fit their select (AC-11); document titles are content, not interface labels.
  const canvas = document.createElement("canvas").getContext("2d")!;
  const tooLong: string[] = [];
  for (const sel of document.querySelectorAll<HTMLSelectElement>(".sheet select:not([data-testid=std-document])")) {
    const cs = getComputedStyle(sel);
    canvas.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    const room = sel.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - 24; // the arrow
    for (const o of sel.options) if (canvas.measureText(o.text).width > room) tooLong.push(`${sel.dataset.testid}: ${o.text}`);
  }
  return { items: out, overflow, tooLong };
});

function expectAudit(a: Awaited<ReturnType<typeof audit>>, where: string) {
  expect(a.overflow, `${where}: sideways overflow`).toEqual([]);
  expect(a.tooLong, `${where}: option texts that do not fit`).toEqual([]);
  for (const i of a.items) {
    expect(i.inside, `${where}: ${i.what} inside the viewport`).toBe(true);
    if (i.reading) expect(i.w >= 44 && i.h >= 44, `${where}: ${i.what} is ${i.w}×${i.h}, reading controls ≥ 44×44`).toBe(true);
    else if (i.interactive) expect(i.w >= 24 && i.h >= 24, `${where}: ${i.what} is ${i.w}×${i.h}, targets ≥ 24×24`).toBe(true);
    expect(i.clipped, `${where}: ${i.what} label clipped`).toBe(false);
    if (i.hasText && !i.disabled) expect(i.contrast, `${where}: ${i.what} contrast`).toBeGreaterThanOrEqual(4.5);
  }
}

// ---------- AC-1, AC-2, AC-5, AC-11 across the matrix ----------
for (const size of WIDTHS) {
  for (const scheme of ["light", "dark"] as const) {
    test(`AC-1/2/5/11 at ${size.width}×${size.height}, ${scheme}: every reader control is reachable, large enough, unclipped and legible`, async ({ page }) => {
      await open(page, { size, scheme });
      expectAudit(await audit(page), "reading view");
      // The regions are the surface data's (AC-12): 48 and 56 px.
      expect(await page.getByTestId("std-top").evaluate((e) => e.getBoundingClientRect().height)).toBe(48);
      expect(await page.getByTestId("std-bottom").evaluate((e) => e.getBoundingClientRect().height)).toBe(56);

      // Contents (1 activation): a chapter is reached; the library is there.
      await page.getByTestId("std-contents").click();
      await expect(page.getByTestId("std-contents-panel")).toBeVisible();
      expectAudit(await audit(page), "contents");
      await expect(page.getByTestId("std-document")).toBeVisible();
      await expect(page.getByTestId("std-import")).toBeAttached();
      const chapters = await page.evaluate(() => window.__lab!.document.chapters.map((c) => c.start));
      await page.getByTestId("std-chapter").nth(3).click();
      await settle(page);
      const at = (await state(page)).progress.start as number;
      expect(at >= chapters[3]! && at < chapters[4]!, `chapter 4 reached (at ${at})`).toBe(true);
      await expect(page.getByTestId("std-contents-panel")).toBeHidden();

      // Reading settings (1 activation) and Customise (2): each control is shown and works.
      await page.getByTestId("std-settings").click();
      expectAudit(await audit(page), "settings, manual");
      await page.getByTestId("std-font-size").selectOption("20");
      await page.waitForFunction(() => window.__lab!.reader.config.effective.spec.presentation.typography.fontSizePx === 20);
      await page.getByTestId("std-text-width").selectOption("narrow");
      await page.waitForFunction(() => window.__lab!.reader.config.effective.spec.presentation.layout.params.maxLineLengthCh === 50);
      await page.getByTestId("std-customise").click();
      expectAudit(await audit(page), "customise");
      for (const d of ["presentation", "focus", "navigation", "progression"]) await expect(page.getByTestId(`std-compose-${d}`)).toBeVisible();
      await page.getByTestId("std-compose-focus").selectOption("sentence");
      await page.waitForFunction(() => window.__lab!.reader.session.state.activeConfiguration !== "conventional");
      await page.getByTestId("std-reset-all").click();
      await page.waitForFunction(() => window.__lab!.reader.session.state.activeConfiguration === "conventional");
      await page.keyboard.press("Escape");

      // Automatic progression: Play shows and fits; the speed setting shows.
      await style(page, "rsvp-word");
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("std-playpause")).toBeVisible();
      expectAudit(await audit(page), "reading view, automatic");
      await page.getByTestId("std-settings").click();
      await expect(page.getByTestId("std-wpm")).toBeVisible();
      expectAudit(await audit(page), "settings, automatic");
    });
  }
}

/** A surface document as shipped (read from disk here), and its identity as the core computes it (R3.4). */
const surfaceOnDisk = (page: Page, id: string) => {
  const doc = JSON.parse(readFileSync(fileURLToPath(new URL(`../../../configurations/surfaces/${id}.json`, import.meta.url)), "utf8"));
  return page.evaluate(async (d) => window.__lab!.core.surfaceIdentity(window.__lab!.core.loadSurface(d)), doc);
};

test("AC-1 at 320: in an excursion, Return to reading fits beside Play and works", async ({ page }) => {
  await open(page, { doc: "fixture-multilingual", size: WIDTHS[0]! });
  await style(page, "rsvp-word");
  await page.keyboard.press("Escape");
  const before = (await state(page)).progress.start;
  await page.locator("a.rf-link").first().click();
  await settle(page);
  expect((await state(page)).excursions.length).toBe(1);
  await expect(page.getByTestId("std-return")).toBeVisible();
  expectAudit(await audit(page), "excursion");
  await page.getByTestId("std-return").click();
  await settle(page);
  expect((await state(page)).excursions.length).toBe(0);
  expect((await state(page)).progress.start).toBe(before);
});

// ---------- AC-10 keyboard (and AC-1's keyboard half) ----------
/** Press Tab until the element with this test id has focus; fails if it is not reached within `max` presses. */
async function tabTo(page: Page, testid: string, max = 80) {
  for (let i = 0; i < max; i++) {
    if (await page.evaluate((t) => (document.activeElement as HTMLElement | null)?.dataset.testid === t, testid)) return;
    await page.keyboard.press("Tab");
  }
  throw new Error(`${testid} not reached by keyboard`);
}
for (const size of WIDTHS) {
  test(`AC-1/10 at ${size.width}: by keyboard, every panel and control is reachable; order top bar, reading area, bottom bar; Escape returns focus; reading keys work after`, async ({ page }) => {
    await open(page, { size });
    await page.locator("body").focus();
    const order: string[] = [];
    while (order.at(-1) !== "std-next" && order.length < 40) {
      await page.keyboard.press("Tab");
      // Links in the text belong to the reading area: they come after it and before the bottom bar.
      order.push(await page.evaluate(() => (document.activeElement!.closest("[data-testid=reader] *") ? "link in the text" : (document.activeElement as HTMLElement).dataset.testid ?? document.activeElement!.tagName)));
    }
    // R3.2b oracle change (O27 §4): the default conventional presentation can play, so its bar has Play between the steps.
    expect(order.filter((x) => x !== "link in the text")).toEqual(["std-contents", "std-settings", "reader", "std-previous", "std-playpause", "std-next"]);
    expect(order.indexOf("link in the text") === -1 || order.indexOf("link in the text") > order.indexOf("reader")).toBe(true);

    // Reading settings, then Customise (two activations), and every control in them.
    await page.getByTestId("std-settings").focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("std-settings-panel")).toBeFocused();
    for (const t of ["std-style", "std-font-size", "std-large-text", "std-text-width", "std-device"]) await tabTo(page, t);
    await tabTo(page, "std-customise");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("std-customise-panel")).toBeFocused();
    for (const d of ["presentation", "focus", "navigation", "progression"]) await tabTo(page, `std-compose-${d}`);
    await tabTo(page, "std-preset-name");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("std-customise-panel")).toBeHidden();
    // R3.1b oracle change (F-AUD-10, r3-spec 08): Escape returns focus to the reading area, not to the toggle.
    await expect(page.getByTestId("reader")).toBeFocused();

    // Contents: the library and import, then a chapter; the reading area has focus afterwards.
    await page.getByTestId("std-contents").focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("std-contents-panel")).toBeFocused();
    await tabTo(page, "std-document");
    await tabTo(page, "std-import");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("reader")).toBeFocused(); // R3.1b oracle change (F-AUD-10)
    await page.getByTestId("std-contents").focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab"); // Close
    await page.keyboard.press("Tab"); // first chapter
    await page.keyboard.press("Tab"); // second chapter
    await page.keyboard.press("Enter");
    await settle(page);
    const chapters = await page.evaluate(() => window.__lab!.document.chapters.map((c) => c.start));
    const at = (await state(page)).progress.start as number;
    expect(at >= chapters[1]! && at < chapters[2]!).toBe(true);
    await expect(page.getByTestId("reader")).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await settle(page);
    expect((await state(page)).progress.start).toBeGreaterThan(at);
  });
}

test("P1-1: reading keys do nothing while a sheet has focus", async ({ page }) => {
  await open(page, { doc: "fixture-multilingual" });
  await style(page, "rsvp-word"); // the Settings sheet stays open, with focus in it
  await page.getByTestId("std-settings-panel").focus();
  const before = await state(page);
  for (const key of ["Space", "PageDown", "ArrowRight", "ArrowDown", "Enter"]) await page.keyboard.press(key);
  await settle(page);
  const after = await state(page);
  expect([after.playbackStatus, after.progress.start]).toEqual([before.playbackStatus, before.progress.start]);
  await page.keyboard.press("Escape");
  await page.getByTestId("reader").focus();
  await page.keyboard.press("Space"); // and from the reading area, Space still works
  await settle(page);
  expect((await state(page)).playbackStatus).toBe("playing");
});

test("O17-3: sheets are modal: the rest is inert, Tab wraps inside, Escape or a click outside closes, focus returns", async ({ page }) => {
  await open(page);
  const where = () => page.evaluate(() => {
    const a = document.activeElement as HTMLElement | null;
    const sheet = a?.closest("[role=dialog]") as HTMLElement | null;
    return sheet ? `sheet:${sheet.dataset.testid}` : a?.dataset.testid ?? a?.tagName ?? "none";
  });
  const inert = () => page.evaluate(() => ["std-top", "reader", "std-bottom"].map((t) => document.querySelector<HTMLElement>(`[data-testid=${t}]`)!.inert));
  for (const [toggle, panel, controls] of [["std-settings", "std-settings-panel", 8], ["std-contents", "std-contents-panel", 12]] as const) {
    await page.getByTestId(toggle).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId(panel)).toBeFocused();
    await expect(page.getByTestId(panel)).toHaveAttribute("aria-modal", "true");
    expect(await inert()).toEqual([true, true, true]);
    // Forwards and backwards, more presses than there are controls: focus never leaves the sheet.
    const seen = new Set<string>();
    for (let i = 0; i < controls * 2; i++) {
      await page.keyboard.press("Tab");
      expect(await where()).toBe(`sheet:${panel}`);
      seen.add(await page.evaluate(() => (document.activeElement as HTMLElement).outerHTML.slice(0, 80)));
    }
    for (let i = 0; i < controls * 2; i++) {
      await page.keyboard.press("Shift+Tab");
      expect(await where()).toBe(`sheet:${panel}`);
    }
    expect(seen.size).toBeGreaterThan(2); // it moved, and wrapped (more presses than controls)
    await page.keyboard.press("Escape");
    await expect(page.getByTestId(panel)).toBeHidden();
    await expect(page.getByTestId("reader")).toBeFocused(); // R3.1b oracle change (F-AUD-10): was the toggle
    expect(await inert()).toEqual([false, false, false]);
  }
  // Shift+Tab from the sheet itself goes to its last control, not to a link hidden under it.
  await page.getByTestId("std-contents").click();
  await expect(page.getByTestId("std-contents-panel")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  expect(await where()).toBe("sheet:std-contents-panel");
  await page.keyboard.press("Escape");

  // A click outside the sheet, even on a page-turning zone of the text, only closes it; focus goes to the text.
  for (const zone of ["right", "left"] as const) {
    const at = (await state(page)).progress.start;
    await page.getByTestId("std-settings").click();
    await expect(page.getByTestId("std-settings-panel")).toBeVisible();
    // Above the sheet, in the zone that a tap would turn the page with.
    const box = (await page.getByTestId("reader").boundingBox())!;
    const pt = { x: box.x + box.width * (zone === "right" ? 0.85 : 0.15), y: box.y + 3 };
    expect(await page.evaluate(([x, y]) => (document.elementFromPoint(x!, y!) as HTMLElement).dataset.testid, [pt.x, pt.y])).toBe("std-scrim");
    await page.mouse.click(pt.x, pt.y);
    await expect(page.getByTestId("std-settings-panel")).toBeHidden();
    await settle(page);
    expect((await state(page)).progress.start).toBe(at);
    await expect(page.getByTestId("reader")).toBeFocused();
  }
  // The bars are behind the scrim too: Next under an open sheet only closes it.
  const at = (await state(page)).progress.start;
  await page.getByTestId("std-contents").click();
  const next = (await page.getByTestId("std-next").boundingBox())!;
  await page.mouse.click(next.x + next.width / 2, next.y + next.height / 2);
  await expect(page.getByTestId("std-contents-panel")).toBeHidden();
  await settle(page);
  expect((await state(page)).progress.start).toBe(at);
  // Close by mouse returns to the text; by keyboard, to the toggle (AC-10).
  await page.getByTestId("std-settings").click();
  await page.getByTestId("std-close").click();
  await expect(page.getByTestId("reader")).toBeFocused();
  await page.getByTestId("std-settings").click();
  await page.getByTestId("std-close").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("std-settings")).toBeFocused();
});

test("P2-2: opening another book announces nothing and shows no old boundary message", async ({ page }) => {
  await open(page);
  await page.getByTestId("std-contents").click();
  await page.getByTestId("std-chapter").nth(4).click();
  await settle(page);
  await page.evaluate(() => window.__lab!.reader.dispatch({ type: "nav.goto", payload: { start: window.__lab!.reader.session.ctx.layers.page!.spans.at(-1)!.start } }));
  await settle(page);
  await page.getByTestId("std-next").click();
  await expect(page.getByTestId("boundary")).toHaveText("End of the book");
  const said = () => page.getByTestId("announcer").evaluate((e) => e.textContent!.replace(/\u00a0/g, ""));
  const before = await said();
  await page.getByTestId("std-contents").click();
  await page.getByTestId("std-document").selectOption("sherlock");
  await page.waitForFunction(() => window.__lab?.reader.session.ctx.doc.docId === "sherlock", null, { timeout: 60_000 });
  await settle(page);
  await expect(page.getByTestId("boundary")).toHaveCount(0);
  expect(await said()).toBe(before);
});

// ---------- AC-3, AC-4 ----------
test("AC-3/4: the standard surface shows no engine identifiers or diagnostics, and has one polite live region", async ({ page }) => {
  await open(page, { doc: "fixture-multilingual" });
  // The interface's own words: everything outside the reading area (the book's text is content, not interface).
  const texts = async () => page.evaluate(() => {
    const all = [...document.querySelectorAll(".std-region, .overlay, [aria-live]")].map((e) => (e as HTMLElement).innerText);
    for (const el of document.querySelectorAll("option, [aria-label], [title]")) if (!el.closest("[data-testid=reader]")) all.push((el as HTMLElement).innerText ?? "", el.getAttribute("aria-label") ?? "", el.getAttribute("title") ?? "", (el as HTMLOptionElement).text ?? "");
    return all.join("\n");
  });
  const hash = await page.evaluate(() => window.__lab!.reader.describe().effectiveHash.slice(0, 8));
  const seen: string[] = [await texts()];
  for (const open of ["std-contents", "std-settings"]) {
    await page.getByTestId(open).click();
    seen.push(await texts());
    if (open === "std-settings") {
      await page.getByTestId("std-customise").click();
      await page.getByTestId("std-compose-focus").selectOption("phrase");
      await page.waitForFunction(() => window.__lab!.reader.session.state.activeConfiguration !== "conventional");
      seen.push(await texts());
      await page.getByTestId("std-reset-all").click();
    }
    await page.keyboard.press("Escape");
  }
  const text = seen.join("\n");
  for (const id of IDS) expect(text, `engine id ${id}`).not.toContain(id);
  for (const word of ["computed", "explicit", hash, "wpm", "export session", "config "]) expect(text).not.toContain(word);
  expect(text).not.toMatch(/\bat \d+\b/); // an offset
  for (const t of ["export", "compose", "sessions", "report", "mode", "device"]) await expect(page.getByTestId(t)).toHaveCount(0);
  // One live region, polite; no other status or log roles (errors alone use role=alert).
  expect(await page.locator("[aria-live]").count()).toBe(1);
  await expect(page.locator("[aria-live]")).toHaveAttribute("aria-live", "polite");
  expect(await page.locator("[role=status], [role=log], [role=marquee], [role=timer]").count()).toBe(0);
});

test("AC-4: the announcer says chapter changes, boundaries and playback, never page turns", async ({ page }) => {
  await open(page);
  const announcer = page.getByTestId("announcer");
  const said = () => announcer.evaluate((e) => e.textContent!.replace(/\u00a0/g, ""));
  await page.getByTestId("std-next").click();
  await settle(page);
  expect(await said()).toBe(""); // a page turn is not announced
  await page.getByTestId("std-contents").click();
  await page.getByTestId("std-chapter").nth(2).click();
  await settle(page);
  const title = await page.evaluate(() => window.__lab!.document.chapters[2]!.title);
  expect(await said()).toBe(title);
  await page.getByTestId("std-contents").click();
  await page.getByTestId("std-chapter").nth(0).click();
  await settle(page);
  await page.evaluate(() => window.__lab!.reader.dispatch({ type: "nav.goto", payload: { start: 0 } }));
  await settle(page);
  await page.getByTestId("std-previous").click();
  await expect.poll(said).toBe("Start of the book");
  await style(page, "rsvp-word");
  await page.keyboard.press("Escape");
  await page.getByTestId("std-playpause").click();
  await expect.poll(said).toBe("Playing");
  await page.getByTestId("std-playpause").click();
  await expect.poll(said).toBe("Paused");
});

test("AC-4: the laboratory keeps its diagnostics, its status line is not a live region, and its links are ≥ 24 px", async ({ page }) => {
  await open(page, { doc: "fixture-multilingual", ui: "lab" });
  await expect(page.locator("footer.status")).not.toHaveAttribute("aria-live", /.*/);
  expect(await page.locator("[aria-live]").count()).toBe(1);
  for (const t of ["export", "compose", "sessions", "report"]) {
    const h = await page.getByTestId(t).evaluate((e) => e.getBoundingClientRect().height);
    expect(h, t).toBeGreaterThanOrEqual(24);
  }
  // Display names beside identifiers (AC-3).
  await expect(page.getByTestId("mode").locator("option[value=conventional]")).toHaveText("Conventional reading (conventional)");
});

// ---------- AC-5, AC-6 ----------
for (const ui of ["", "lab"]) {
  test(`AC-5/6 ${ui || "standard"}: Play/Pause is named by its action, has no aria-pressed, and is legible in both themes`, async ({ page }) => {
    for (const scheme of ["light", "dark"] as const) {
      await open(page, { doc: "fixture-multilingual", scheme, ui });
      if (ui) {
        await page.getByTestId("mode").selectOption("rsvp-word");
        await page.waitForFunction(() => window.__lab!.reader.session.state.activeConfiguration === "rsvp-word");
      } else {
        await style(page, "rsvp-word");
        await page.keyboard.press("Escape");
      }
      const button = page.getByTestId(ui ? "playpause" : "std-playpause");
      await expect(button).toHaveAccessibleName("Play");
      expect(await button.getAttribute("aria-pressed")).toBeNull();
      const contrast = await button.evaluate((el) => {
        const v = (c: string) => c.match(/[\d.]+/g)!.slice(0, 3).map(Number).map((x) => (x / 255 <= 0.03928 ? x / 255 / 12.92 : ((x / 255 + 0.055) / 1.055) ** 2.4));
        const l = (c: string) => { const [r, g, b] = v(c); return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!; };
        const a = l(getComputedStyle(el).color);
        const b = l(getComputedStyle(el).backgroundColor);
        return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      });
      expect(contrast, `${scheme} primary button`).toBeGreaterThanOrEqual(4.5);
      await button.click();
      await expect(button).toHaveAccessibleName("Pause");
      expect((await state(page)).playbackStatus).toBe("playing");
      await button.click();
      await expect(button).toHaveAccessibleName("Play");
    }
  });
}

// ---------- AC-7 ----------
for (const ui of ["", "lab"]) {
  test(`AC-7 ${ui || "standard"}: a step past either end says so; the engine's boundary outcome is unchanged`, async ({ page }) => {
    await open(page, { doc: "fixture-multilingual", ui });
    const prev = page.getByTestId(ui ? "control-previous" : "std-previous");
    const next = page.getByTestId(ui ? "control-next" : "std-next");
    await prev.click();
    await expect(page.getByTestId("boundary")).toHaveText("Start of the book");
    const last = await page.evaluate(() => {
      const e = window.__lab!.reader.session.journal.entries.at(-1) as ActionEntry;
      return { type: e.action.type, outcome: e.outcome };
    });
    expect(last).toEqual({ type: "nav.previous", outcome: { status: "boundary", edge: "start" } });
    await next.click(); // the next move clears it
    await expect(page.getByTestId("boundary")).toBeHidden();
    const lastPage = await page.evaluate(() => window.__lab!.reader.session.ctx.layers.page!.spans.at(-1)!.start);
    await page.evaluate((s) => window.__lab!.reader.dispatch({ type: "nav.goto", payload: { start: s } }), lastPage);
    await settle(page);
    await next.click();
    await expect(page.getByTestId("boundary")).toHaveText("End of the book");
    await expect(page.getByTestId("boundary")).toBeHidden({ timeout: 6000 }); // and it goes after a few seconds
  });
}

// ---------- AC-8 gestures (synthetic events; no physical touch) ----------
test("AC-8: mouse drags and selections never turn pages; cancelled pointers are discarded; touch and pen swipes and plain taps work", async ({ page }) => {
  await open(page, { doc: "fixture-multilingual" });
  const box = (await page.getByTestId("reader").boundingBox())!;
  const y = box.y + box.height * 0.4;
  const right = box.x + box.width * 5 / 6;
  const at = async () => (await state(page)).progress.start as number;
  // Start on a middle page, so a wrong turn in either direction would move (P3).
  await page.evaluate(() => window.__lab!.reader.dispatch({ type: "nav.goto", payload: { start: window.__lab!.reader.session.ctx.layers.page!.spans[1]!.start } }));
  await settle(page);
  const start = await at();

  // (a) a mouse drag across the text (selecting) turns no page, wherever it ends.
  await page.mouse.move(box.x + box.width * 0.2, y);
  await page.mouse.down();
  await page.mouse.move(right, y, { steps: 8 });
  await page.mouse.up();
  await settle(page);
  expect(await at()).toBe(start);

  // (b) a click that ends with selected text in the reading area is not a tap. (A fresh press first, so
  // nothing left over from the drag can be what suppresses it.)
  await page.evaluate(() => {
    const host = document.querySelector("[data-testid=reader]")!;
    for (const t of ["pointerdown", "pointerup"]) host.dispatchEvent(new PointerEvent(t, { bubbles: true, pointerType: "mouse", clientX: innerWidth - 20, clientY: 200, pointerId: 1, isPrimary: true }));
    const p = document.querySelector("[data-testid=reader] p")!;
    getSelection()!.selectAllChildren(p);
    document.querySelector("[data-testid=reader]")!.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: innerWidth - 20, clientY: 200 }));
  });
  await settle(page);
  expect(await at()).toBe(start);
  await page.evaluate(() => getSelection()!.removeAllRanges());

  const pointer = (type: string, kind: string, x: number, id: number) => page.evaluate(([t, k, cx, cy, pid]) => {
    document.querySelector("[data-testid=reader]")!.dispatchEvent(new PointerEvent(t as string, { bubbles: true, pointerType: k as string, clientX: cx as number, clientY: cy as number, pointerId: pid as number, isPrimary: true }));
  }, [type, kind, x, y, id] as const);

  // (c) a cancelled touch never completes as a swipe, nor as a tap.
  await pointer("pointerdown", "touch", right, 7);
  await pointer("pointercancel", "touch", right, 7);
  await pointer("pointerup", "touch", box.x + 10, 7);
  await page.evaluate(([cx, cy]) => document.querySelector("[data-testid=reader]")!.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: cx!, clientY: cy! })), [box.x + 10, y]);
  await settle(page);
  expect(await at()).toBe(start);

  // (d) touch and pen swipes still turn pages: a touch swipe forward, a pen swipe back.
  let before = await at();
  await pointer("pointerdown", "touch", right, 8);
  await pointer("pointerup", "touch", box.x + 20, 8);
  await settle(page);
  expect(await at(), "touch swipe").toBeGreaterThan(before);
  before = await at();
  await pointer("pointerdown", "pen", box.x + 20, 9);
  await pointer("pointerup", "pen", right, 9);
  await settle(page);
  expect(await at(), "pen swipe").toBeLessThan(before);
  // (e) a plain tap still works (the left third: back one page), with a mouse where there is no text.
  before = await at();
  const blank = (await blankPoint(page, "left"))!;
  await page.mouse.click(blank.x, blank.y);
  await settle(page);
  expect(await at()).toBeLessThan(before);
  // Only the swipes and the tap were inputs: no tap, swipe or drag from the selection, the drag or the cancelled pointer.
  expect(await inputTriggers(page)).toEqual(["swipe.left", "swipe.right", "tap.left"]);
});

// ---------- F-R26-5: desktop selection never navigates (input-specific defaults) ----------
test("F-R26-5: a mouse click, double-click or triple-click on text never turns the page; mouse clicks in the margins and touch taps on text still do", async ({ page }) => {
  await open(page, { doc: "fixture-multilingual" });
  await page.evaluate(() => window.__lab!.reader.dispatch({ type: "nav.goto", payload: { start: window.__lab!.reader.session.ctx.layers.page!.spans[1]!.start } }));
  await settle(page);
  const at = async () => (await state(page)).progress.start as number;
  const start = await at();
  for (const zone of ["left", "center", "right"] as const) {
    const p = await textPoint(page, zone);
    expect(p, `${zone}: a character to click`).not.toBeNull(); // every zone is exercised
    if (!p) continue;
    await page.mouse.click(p.x, p.y);
    await page.mouse.dblclick(p.x, p.y);
    await page.mouse.click(p.x, p.y, { clickCount: 3 });
    await settle(page);
    expect(await at(), `${zone}: clicks on text`).toBe(start);
  }
  const word = (await textPoint(page, "right")) ?? (await textPoint(page, "center"))!;
  await page.mouse.dblclick(word.x, word.y);
  expect(await page.evaluate(() => getSelection()!.toString().trim().length)).toBeGreaterThan(0); // the word is selected
  await page.evaluate(() => getSelection()!.removeAllRanges());
  expect(await inputTriggers(page)).toEqual([]);
  // A mouse click where there is no text still turns the page.
  const blank = (await blankPoint(page, "right"))!;
  await page.mouse.click(blank.x, blank.y);
  await settle(page);
  expect(await at()).toBeGreaterThan(start);
  // A touch tap on text still turns the page (touch has no click-to-select).
  const back = await at();
  const t = (await textPoint(page, "left")) ?? (await textPoint(page, "center"))!;
  await page.evaluate(({ x, y }) => {
    const host = document.querySelector("[data-testid=reader]")!;
    for (const type of ["pointerdown", "pointerup"]) host.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: "touch", clientX: x, clientY: y, pointerId: 3, isPrimary: true }));
    host.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: x, clientY: y }));
  }, t);
  await settle(page);
  expect(await at()).not.toBe(back);
});

test("O17 P2-2: under automatic progression a mouse click on the word in the centre still pauses", async ({ page }) => {
  await open(page);
  await style(page, "rsvp-word");
  await page.keyboard.press("Escape");
  await page.getByTestId("std-playpause").click();
  await settle(page);
  expect((await state(page)).playbackStatus).toBe("playing");
  const w = (await textPoint(page, "center"))!;
  expect(w).not.toBeNull();
  await page.mouse.click(w.x, w.y);
  await settle(page);
  expect((await state(page)).playbackStatus).toBe("paused");
  expect((await inputTriggers(page)).at(-1)).toBe("tap.center");
});

test("O17 P1-1: with focus fallen to the page under a modal sheet, reading keys do nothing and Tab returns to the sheet", async ({ page }) => {
  await open(page);
  await style(page, "rsvp-word");
  await page.keyboard.press("Escape");
  await page.getByTestId("std-playpause").click();
  await page.getByTestId("std-settings").click();
  await page.getByTestId("std-customise").click();
  await page.getByTestId("std-compose-focus").selectOption("sentence");
  await page.waitForFunction(() => JSON.parse(localStorage.getItem("rf.prefs")!).composition.focus === "sentence");
  await settle(page);
  expect(await page.evaluate(() => window.__lab!.reader.session.inhibitions.some((i) => i.kind === "obstructed"))).toBe(true);
  const before = await state(page);
  // A Reset button removes itself; focus goes to the sheet, not to the page body.
  await page.getByTestId("std-reset-focus").focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => !document.querySelector("[data-testid=std-reset-focus]"));
  await expect(page.getByTestId("std-customise-panel")).toBeFocused();
  // Even with focus on the page body, the inert reading area takes no reading keys.
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  for (const key of ["Space", "ArrowRight", "PageDown"]) await page.keyboard.press(key);
  await settle(page);
  const after = await state(page);
  expect([after.playbackStatus, after.progress.start]).toEqual([before.playbackStatus, before.progress.start]);
  expect(await page.evaluate(() => window.__lab!.reader.session.inhibitions.some((i) => i.kind === "obstructed"))).toBe(true);
  await page.keyboard.press("Tab");
  expect(await page.evaluate(() => Boolean(document.activeElement?.closest("[role=dialog]")))).toBe(true);
});

test("O17 P2-4: the reader records the sheet over the text, and that time is not presentation", async ({ page }) => {
  await open(page);
  const advance = (ms: number) => page.evaluate(async (t) => {
    window.__lab!.clock!.advance(t);
    await new Promise((r) => requestAnimationFrame(() => r(null)));
  }, ms);
  await advance(1000);
  await page.getByTestId("std-settings").click();
  await page.getByTestId("std-customise").click(); // another sheet: only what covers the text changes
  await advance(5000);
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => window.__lab!.reader.observations.entries.filter((o) => o.type === "obstruction").at(-1)?.payload.obstructed === false);
  await settle(page);
  await advance(700);
  const r = await page.evaluate(() => {
    const lab = window.__lab!;
    const entries = lab.reader.observations.entries;
    const obs = entries.filter((o) => o.type === "obstruction").map((o) => ({ t: o.tMono, obstructed: o.payload.obstructed, by: o.payload.by }));
    const d = lab.core.presentationDurations(entries);
    return { obs, d: d.map((x: { tStart?: number; ui_presentation_ms: number; closedBy: string; censored: boolean }) => ({ ms: x.ui_presentation_ms, closedBy: x.closedBy, censored: x.censored })), presentedUnder: entries.filter((o) => o.type === "presented").map((o) => o.tMono) };
  });
  expect(r.obs.map((o) => [o.obstructed, o.by])).toEqual([[true, "sheet:settings"], [true, "sheet:customise"], [false, null]]);
  const [on, , off] = r.obs;
  // An interval was closed by the obstruction, censored; and none spans the 5 s under the sheets.
  expect(r.d.some((x) => x.closedBy === "obstructed" && x.censored)).toBe(true);
  expect(r.d.every((x) => x.ms < 5000)).toBe(true);
  // Presentation resumes once the sheet has gone.
  expect(r.presentedUnder.some((t) => t >= off!.t)).toBe(true);
  expect(off!.t - on!.t).toBeGreaterThanOrEqual(5000);
});

// ---------- AC-9 invariants ----------
test("AC-9: panels and settings keep the place, the request, the playback state and the reading area; the interface can change by reload", async ({ page }) => {
  await open(page);
  for (let i = 0; i < 3; i++) await page.getByTestId("std-next").click();
  await settle(page);
  const place = (await state(page)).progress.start as number;
  const area = () => page.getByTestId("reader").evaluate((e) => { const r = e.getBoundingClientRect(); return [r.width, r.height]; });
  const size = await area();
  for (const t of ["std-contents", "std-settings"]) {
    await page.getByTestId(t).click();
    expect(await area()).toEqual(size);
    if (t === "std-settings") {
      await page.getByTestId("std-customise").click();
      expect(await area()).toEqual(size);
    }
    await page.keyboard.press("Escape");
    expect((await state(page)).progress.start).toBe(place);
  }
  // Settings and one dimension at a time: the place stays, and the other dimensions stay as requested.
  await page.getByTestId("std-settings").click();
  await page.getByTestId("std-font-size").selectOption("22");
  await page.waitForFunction(() => window.__lab!.reader.config.effective.spec.presentation.typography.fontSizePx === 22);
  await settle(page);
  await page.getByTestId("std-text-width").selectOption("wide");
  await page.waitForFunction(() => window.__lab!.reader.config.effective.spec.presentation.layout.params.maxLineLengthCh === 80);
  await settle(page);
  expect((await state(page)).progress.start).toBe(place);
  await page.getByTestId("std-customise").click();
  // Two changes back to back, the second before the first has resolved (F-R26-1).
  await page.getByTestId("std-compose-focus").selectOption("sentence");
  await page.getByTestId("std-compose-navigation").selectOption("paragraph");
  await page.waitForFunction(() => JSON.parse(localStorage.getItem("rf.prefs")!).composition.navigation === "paragraph");
  await settle(page);
  const prefs = await page.evaluate(() => JSON.parse(localStorage.getItem("rf.prefs")!));
  expect(prefs.composition).toEqual({ base: "conventional", focus: "sentence", navigation: "paragraph" });
  expect(prefs.lineLengthCh).toBe(80);
  expect((await state(page)).progress.start).toBe(place);
  const config = (await state(page)).activeConfiguration;
  await page.keyboard.press("Escape");

  // Switch interface by reload: the place and the request come back in the laboratory, and back again.
  for (const ui of ["lab", ""]) {
    await open(page, { ui });
    expect((await state(page)).progress.start).toBe(place);
    expect((await state(page)).activeConfiguration).toBe(config);
  }

  // Playback: no panel or setting starts it; changing a setting keeps "playing" playing.
  page.on("dialog", (d) => void d.accept()); // replacing an unsaved combination asks first (reader-design §1)
  await style(page, "rsvp-word");
  await page.keyboard.press("Escape");
  for (const t of ["std-contents", "std-settings"]) {
    await page.getByTestId(t).click();
    await page.keyboard.press("Escape");
  }
  expect((await state(page)).playbackStatus).toBe("paused");
  await page.getByTestId("std-playpause").click();
  await page.getByTestId("std-settings").click();
  await page.getByTestId("std-wpm").selectOption("300");
  await page.waitForFunction(() => window.__lab!.reader.config.effective.spec.timing.params.wpm === 300);
  const hash = await page.evaluate(() => window.__lab!.reader.config.effectiveHash);
  await page.getByTestId("std-large-text").check();
  await page.waitForFunction((h) => window.__lab!.reader.config.effectiveHash !== h, hash);
  await settle(page);
  // O17, R3.2b oracle change (r3-spec 02 §3, O27 §4): while the sheet covers the text, execution is held by a
  // source-keyed inhibition; the intent stays "playing" (was: paused by the system) and nothing advances behind it.
  expect((await state(page)).playbackStatus).toBe("playing");
  expect(await page.evaluate(() => window.__lab!.reader.session.inhibitions.some((i) => i.kind === "obstructed"))).toBe(true);
  const held = (await state(page)).progress;
  await page.evaluate(async () => {
    window.__lab!.clock!.advance(5000);
    await new Promise((r) => requestAnimationFrame(() => r(null)));
  });
  expect((await state(page)).progress).toEqual(held);
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !window.__lab!.reader.session.inhibitions.some((i) => i.kind === "obstructed"));
  await settle(page);
  // …and the settings changes did not end the hold; closing the sheet releases it, still playing. The hold is journalled
  // as execution evidence with its source (R3.2b: was a system pause/resume pair "obstructed", "obstruction-ended").
  expect((await state(page)).playbackStatus).toBe("playing");
  const ops = await page.evaluate(() => window.__lab!.reader.session.journal.entries.flatMap((e) => (e.kind === "execution" && (e.op === "inhibit" || e.op === "release") ? [`${e.op}:${(e as { inhibition: { source: string } }).inhibition.source}`] : [])));
  // O28 §6 oracle change: the large-text change needs a new layout, which is its own hold inside the sheet's (was: the
  // sheet's two entries alone). The speed change needs none, and the sheet's hold is never interrupted.
  expect(ops.slice(-4)).toEqual(["inhibit:sheet:settings", "inhibit:layout", "release:layout", "release:sheet:settings"]);
  const reasons = await page.evaluate(() => window.__lab!.reader.session.journal.entries.flatMap((e) => (e.kind === "action" && e.source.kind === "system" ? [e.source.reason] : [])));
  expect(reasons).not.toContain("obstructed");
});

test("AC-9: a session driven through the standard surface exports, validates and replays with no problems or divergences", async ({ page }) => {
  await open(page);
  await page.getByTestId("std-next").click();
  await page.getByTestId("std-next").click();
  await page.getByTestId("std-previous").click();
  await page.getByTestId("std-contents").click();
  await page.getByTestId("std-chapter").nth(2).click();
  await settle(page);
  await page.getByTestId("std-settings").click();
  await page.getByTestId("std-font-size").selectOption("24");
  await page.waitForFunction(() => window.__lab!.reader.config.effective.spec.presentation.typography.fontSizePx === 24);
  await settle(page);
  await page.keyboard.press("Escape");
  await style(page, "rsvp-word");
  await page.keyboard.press("Escape");
  await page.getByTestId("std-playpause").click();
  await page.evaluate(async () => {
    for (let i = 0; i < 15; i++) {
      window.__lab!.clock!.advance(100);
      await new Promise((r) => requestAnimationFrame(() => r(null)));
    }
  });
  await settle(page);
  await page.getByTestId("std-playpause").click();
  await page.getByTestId("std-previous").click(); // the boundary message is feedback only; this is an ordinary step
  await settle(page);
  const exported = await page.evaluate(() => window.__lab!.exports());
  const result = await page.evaluate(async (x) => {
    const lab = window.__lab!;
    const manifest = JSON.parse(x.manifest);
    const checked = await lab.core.validateExport({ manifest, journalText: x.journal, observationsText: x.observations });
    const ctx = lab.core.replayContext(manifest, lab.reader.session.ctx.doc, lab.reader.session.ctx.layers);
    const r = lab.core.replayJournal(checked.journal!, ctx, { configurations: lab.core.manifestModes(manifest), expect: { entries: manifest.files.journal.entries, finalDigest: manifest.finalDigest }, sessionId: manifest.sessionId });
    const triggers = (checked.journal! as Journal).entries.flatMap((e: JournalEntry) => (e.kind === "action" && e.source.kind === "input" && e.source.trigger.startsWith("control.") ? [e.source.trigger] : []));
    return { problems: [...checked.problems, ...r.problems], divergences: r.divergences, same: JSON.stringify(r.state) === JSON.stringify(lab.reader.session.state), triggers };
  }, exported);
  expect(result.problems).toEqual([]);
  expect(result.divergences).toEqual([]);
  expect(result.same).toBe(true);
  // The surface's controls are the profile's inputs, journalled as such.
  expect(result.triggers).toEqual(["control.next", "control.next", "control.previous", "control.playPause", "control.playPause", "control.previous"]);
  // O17-5: the exported observations say which surface (and which version of it) the session was read on, as
  // context, apart from the configuration: the manifest's configurations and hashes do not mention it.
  const start = exported.observations.split("\n").filter(Boolean).map((l: string) => JSON.parse(l)).find((o: { type: string }) => o.type === "session.start");
  // R3.4: the identity of the shipped document, recomputed here from the file on disk.
  const shipped = await surfaceOnDisk(page, "standard");
  expect(shipped).toMatchObject({ id: "standard", version: 3 });
  expect(start.payload.context).toEqual({ surface: shipped });
  // R3.2b oracle change (r3-spec r22, session-manifest/3): the manifest records the surface at its top level; the
  // configurations and their hashes still do not mention it (was: the whole manifest did not contain "surface").
  const m = JSON.parse(exported.manifest);
  expect(m.surface).toEqual(shipped);
  expect(JSON.stringify(m.configurations)).not.toContain("surface");
  expect(JSON.stringify(m.activeConfigurations)).not.toContain("surface");
  // The laboratory records its own.
  await open(page, { ui: "lab" });
  expect(await page.evaluate(() => window.__lab!.reader.observations.entries[0]!.payload.context)).toEqual({ surface: await surfaceOnDisk(page, "lab") });
});
