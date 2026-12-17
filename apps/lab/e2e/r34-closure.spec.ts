// R3.4 closure (O30 §2–§5): what a surface lets a reader reach is counted from what the browser actually drew in this
// window, held keys repeat by the action they are bound to, and the moments where bars show, hide and give space are
// checked where they could go wrong. Browser automation only: no device, no screen reader, no readers.
import type { ActionEntry, Composition, JournalEntry } from "@reader/core";
import { expect, type Page, test } from "@playwright/test";

const settle = (page: Page) => page.evaluate(() => window.__lab!.reader.settled());
async function open(page: Page, ui: string, { doc = "alice", size = { width: 1000, height: 700 } } = {}) {
  await page.setViewportSize(size);
  await page.goto(`/?ui=${ui}&clock=fake&doc=${doc}`);
  await page.waitForFunction((d) => window.__lab?.reader.session.ctx.doc.docId === d && Boolean(window.__lab.clock), doc, { timeout: 60_000 });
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
const at = (page: Page) => page.evaluate(() => window.__lab!.reader.session.state.progress.start);
const inhibitions = (page: Page) => page.evaluate(() => window.__lab!.reader.session.inhibitions.map((i) => `${i.kind}:${i.source}`));
const actions = (page: Page) => page.evaluate(() => window.__lab!.reader.session.journal.entries
  .filter((e: JournalEntry): e is ActionEntry => e.kind === "action")
  .map((e) => ({ type: e.action.type, by: e.source.kind === "input" ? e.source.trigger : e.source.kind })));
const surfaceEvents = (page: Page) => page.evaluate(() => window.__lab!.reader.observations.entries.filter((o) => o.type === "interface" && o.payload.event === "surface").map((o) => o.payload as { surface: { id: string }; requested?: { id: string }; reasons?: string[] }));
/** Controls a reader can operate now: drawn, with size, inside the window, the topmost element at their centre, not inert. */
const operable = (page: Page) => page.evaluate(() => [...document.querySelectorAll<HTMLElement>("[data-control]")].flatMap((el) => {
  const r = el.getBoundingClientRect();
  if (!(el instanceof HTMLButtonElement) || el.disabled || r.width < 24 || r.height < 24) return [];
  if (r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight || el.closest("[inert]")) return [];
  const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return hit && (hit === el || el.contains(hit)) ? [el.dataset.control!] : [];
}));

type Doc = { metadata: Record<string, unknown>; spec: { hideRevealedOn?: string; bars: Record<string, Record<string, unknown> & { groups: unknown[][] }> } };
const shipped = async (page: Page, id: "standard" | "immersive"): Promise<Doc> => {
  await page.goto(`/?ui=${id}&clock=fake&doc=alice`);
  await page.waitForFunction(() => Boolean(window.__lab?.surfaces));
  return page.evaluate(() => structuredClone(window.__lab!.surfaces.doc())) as unknown as Promise<Doc>;
};
/** Stores a surface document as the laboratory's Controls panel does, and opens the reader with it. */
async function custom(page: Page, doc: Doc, mode?: string, size = { width: 1000, height: 700 }) {
  await page.setViewportSize(size);
  await page.goto("/?ui=lab&clock=fake&doc=alice");
  await page.waitForFunction(() => window.__lab?.reader.session.ctx.doc.docId === "alice");
  await page.evaluate((d) => localStorage.setItem("rf-surface-custom", JSON.stringify(d)), doc);
  await page.goto("/?ui=custom&clock=fake&doc=alice");
  await page.waitForFunction(() => window.__lab?.reader.session.ctx.doc.docId === "alice" && Boolean(window.__lab.clock));
  await settle(page);
  if (mode) await style(page, mode);
}
const surfaces = (page: Page) => page.evaluate(() => ({ current: window.__lab!.surfaces.current(), requested: window.__lab!.surfaces.requested() }));

// ---------- §2: actual reachability and space for the text ----------

test("a schema-valid surface whose Pause is clipped off a narrow bar falls back while it does not fit, keeps the request, says why, and comes back", async ({ page }) => {
  const doc = await shipped(page, "standard");
  doc.metadata = { ...doc.metadata, id: "mine-crowded", version: 1, name: "Crowded bottom bar" };
  // Every button labelled in words, Play or Pause last: it fits a wide window and not a phone's.
  doc.spec.bars.bottom!.groups = [["previous"], ["progress"], ["next"], ["contents"], ["settings"], [{ control: "return", show: "text" }], [{ control: "playPause", show: "both", prominent: true }]];
  await custom(page, doc, "paced-sentence");
  expect(await surfaces(page)).toEqual({ current: "custom", requested: "custom" });
  expect(await operable(page)).toContain("playPause");
  await page.setViewportSize({ width: 360, height: 700 });
  await expect.poll(() => surfaces(page)).toEqual({ current: "standard", requested: "custom" });
  await expect(page.getByRole("alert")).toContainText('"Crowded bottom bar" does not fit here');
  await expect(page.getByRole("alert")).toContainText("Pause has no control on this surface");
  expect(await operable(page), "the standard surface's Play is there instead").toContain("playPause");
  const fell = (await surfaceEvents(page)).at(-1)!;
  expect(fell.surface.id).toBe("standard");
  expect(fell.requested?.id, "the request is kept and recorded").toBe("mine-crowded");
  expect(fell.reasons).toContain("Pause has no control on this surface");
  // Reading settings still name the requested surface.
  await page.getByTestId("std-settings").click();
  await expect(page.getByTestId("std-surface")).toHaveValue("custom");
  await page.getByTestId("std-close").click();
  // The window grows again: the surface the reader chose comes back, recorded as such.
  await page.setViewportSize({ width: 1000, height: 700 });
  await expect.poll(() => surfaces(page)).toEqual({ current: "custom", requested: "custom" });
  await expect(page.getByRole("alert")).toHaveCount(0);
  const back = (await surfaceEvents(page)).at(-1)!;
  expect(back.surface.id).toBe("mine-crowded");
  expect(back.requested).toBeUndefined();
  // Its bars take the same space as the standard ones: the change itself is no relayout, so nothing is declared.
});

test("bars that take too much height leave too little for the text on a small window: fallback, and back when the window grows", async ({ page }) => {
  const doc = await shipped(page, "standard");
  doc.metadata = { ...doc.metadata, id: "mine-tall", version: 1, name: "Tall bars" };
  doc.spec.bars.top!.sizePx = 160;
  doc.spec.bars.bottom!.sizePx = 160;
  await custom(page, doc, "conventional");
  expect(await surfaces(page)).toEqual({ current: "custom", requested: "custom" });
  await page.setViewportSize({ width: 1000, height: 380 });
  await expect.poll(() => surfaces(page)).toEqual({ current: "standard", requested: "custom" });
  await expect(page.getByRole("alert")).toContainText("the bars leave 60 px of a 380 px window for the text");
  expect(await page.getByTestId("reader").evaluate((e) => e.getBoundingClientRect().height), "the standard bars leave the text its room").toBeGreaterThan(250);
  await page.setViewportSize({ width: 1000, height: 700 });
  await expect.poll(() => surfaces(page)).toEqual({ current: "custom", requested: "custom" });
});

test("the shipped surfaces fit a 320 by 480 window: nothing falls back", async ({ page }) => {
  for (const ui of ["standard", "immersive"]) {
    await open(page, ui, { size: { width: 320, height: 480 } });
    await style(page, "paced-sentence");
    const startAt = await at(page);
    await page.evaluate(() => void window.__lab!.reader.dispatch({ type: "playback.resume" }));
    await settle(page);
    // Play was accepted: the session is playing, not refused or held.
    expect(await page.evaluate(() => window.__lab!.reader.session.playback), `${ui}: Play accepted`).toBe("playing");
    expect(await surfaces(page), ui).toEqual({ current: ui, requested: ui });
    // F-R35-C1 (O32 §2): the controls are drawn from React state set by the reader's onChange, one or two frames
    // after the engine starts playing; settled() waits for layout only. So wait, within a bound, for the rendered
    // Pause, keeping the same operability check (drawn, sized, inside the window, topmost at its centre, not inert).
    await expect.poll(() => operable(page), { message: `${ui}: Pause while playing`, timeout: 2_000, intervals: [16, 32, 64, 125, 250] }).toContain("playPause");
    // Nothing advanced while the control was being drawn (the fake clock did not move), so no reading ran without
    // a reachable Pause; it is still playing, and the surface did not fall back meanwhile.
    expect(await at(page), `${ui}: no advance before Pause was reachable`).toBe(startAt);
    expect(await page.evaluate(() => window.__lab!.reader.session.playback), `${ui}: still playing`).toBe("playing");
    expect(await surfaces(page), ui).toEqual({ current: ui, requested: ui });
  }
});

test("a request that does not fit while the standard surface is drawn is recorded with its reasons, and so is withdrawing it", async ({ page }) => {
  await open(page, "standard", { size: { width: 1000, height: 140 } });
  const choose = (v: string) => page.evaluate((x) => {
    const s = document.querySelector<HTMLSelectElement>('[data-testid="std-surface"]')!;
    s.value = x; s.dispatchEvent(new Event("change", { bubbles: true }));
  }, v);
  await page.getByTestId("std-settings").click();
  await choose("immersive");
  await expect.poll(() => surfaces(page)).toEqual({ current: "standard", requested: "immersive" });
  await expect.poll(async () => (await surfaceEvents(page)).at(-1)).toMatchObject({ surface: { id: "standard" }, requested: { id: "immersive" } });
  expect((await surfaceEvents(page)).at(-1)!.reasons!.join()).toContain("px window for the text");
  // Nothing was resized, so nothing is declared: the window's next change of size is a resize (re-P2-b).
  const contexts = () => page.evaluate(() => window.__lab!.reader.session.journal.entries.filter((e) => e.kind === "context").map((e) => (e as { reason: string }).reason));
  const before = (await contexts()).length;
  await page.setViewportSize({ width: 1000, height: 150 });
  await expect.poll(async () => (await contexts()).slice(before)).toContain("layout:resize");
  expect((await contexts()).slice(before), "no surface layout was declared for a fallback that resized nothing").not.toContain("layout:surface");
  await choose("standard");
  await expect.poll(async () => (await surfaceEvents(page)).at(-1)).toEqual({ event: "surface", surface: expect.objectContaining({ id: "standard" }) });
  expect((await surfaceEvents(page)).every((e) => e.surface.id === "standard"), "immersive was never drawn, so never recorded as drawn").toBe(true);
});

test("the surface falls back while bars over the text are shown: nothing stays held", async ({ page }) => {
  await open(page, "immersive");
  await style(page, "paced-sentence");
  await page.evaluate(() => void window.__lab!.reader.dispatch({ type: "playback.resume" }));
  await settle(page);
  await page.getByTestId("std-reveal").click();
  await expect.poll(() => inhibitions(page)).toEqual(["obstructed:controls:revealed"]);
  await page.setViewportSize({ width: 1000, height: 140 });
  await expect.poll(() => surfaces(page)).toEqual({ current: "standard", requested: "immersive" });
  await expect.poll(() => inhibitions(page), "the cover went with the bars").toEqual([]);
  // A 36 px reading area may be too small to lay out, and then the reader pauses by itself: never the surface's doing.
  const pauses = (await actions(page)).filter((x) => x.type === "playback.pause");
  expect(pauses.every((x) => x.by === "system"), JSON.stringify(pauses)).toBe(true);
  await page.setViewportSize({ width: 1000, height: 700 });
  await expect.poll(() => surfaces(page)).toEqual({ current: "immersive", requested: "immersive" });
  await expect(page.getByTestId("std-bottom")).toHaveCount(0);
  if (await page.evaluate(() => window.__lab!.reader.playback) === "paused") await page.evaluate(() => void window.__lab!.reader.dispatch({ type: "playback.resume" }));
  await settle(page);
  const p0 = await at(page);
  await run(page, 10_000);
  expect(await at(page), "nothing holds reading once the window fits again").toBeGreaterThan(p0);
});

// ---------- §3: repeat follows the bound action ----------

async function compose(page: Page, c: Composition) {
  expect(await page.evaluate((x) => window.__lab!.compose(x), c), JSON.stringify(c)).toBe(true);
  await settle(page);
}
/** Holds a key down: one press and `repeats` auto-repeats (Playwright marks a second keydown of a held key as a repeat). */
async function hold(page: Page, key: string, repeats: number) {
  for (let i = 0; i <= repeats; i++) await page.keyboard.down(key);
  await page.keyboard.up(key);
  await settle(page);
}

test("a held key repeats a movement bound to it, whichever key, and never a return bound to a letter", async ({ page }) => {
  await open(page, "standard");
  await compose(page, { base: "conventional", settings: {
    "interaction.bindings.letterNext": { trigger: "key.n", action: "nav.next" },
    "interaction.bindings.letterReturn": { trigger: "key.r", action: "nav.return" },
  } });
  await page.getByTestId("reader").focus();
  const before = (await actions(page)).length;
  await hold(page, "n", 3);
  expect((await actions(page)).slice(before), "a letter bound to movement repeats").toEqual(Array(4).fill({ type: "nav.next", by: "key.n" }));
  // Two excursions, one inside the other: a held return key leaves one of them, not both.
  await page.evaluate(() => {
    const r = window.__lab!.reader;
    const s = r.session.state.progress.start;
    r.dispatch({ type: "nav.excursion", payload: { kind: "link", start: s + 200, end: s + 210 } });
    r.dispatch({ type: "nav.excursion", payload: { kind: "link", start: s + 400, end: s + 410 } });
  });
  await settle(page);
  await page.getByTestId("reader").focus();
  const mid = (await actions(page)).length;
  await hold(page, "r", 3);
  expect((await actions(page)).slice(mid)).toEqual([{ type: "nav.return", by: "key.r" }]);
  expect(await page.evaluate(() => window.__lab!.reader.session.state.excursions.length)).toBe(1);
});

test("Enter, a key the profile uses to start playing, bound to movement while playing: held, it steps on", async ({ page }) => {
  await open(page, "standard");
  // The profile's own Enter resumes while paused; while playing Enter is free, and here it moves.
  await compose(page, { base: "paced-sentence", settings: { "interaction.bindings.enterNext": { trigger: "key.Enter", action: "nav.next", when: ["playing"] } } });
  await page.evaluate(() => void window.__lab!.reader.dispatch({ type: "playback.resume" }));
  await settle(page);
  await page.getByTestId("reader").focus();
  const before = (await actions(page)).length;
  await hold(page, "Enter", 3);
  expect((await actions(page)).slice(before).filter((a) => a.by === "key.Enter")).toEqual(Array(4).fill({ type: "nav.next", by: "key.Enter" }));
  expect(await page.evaluate(() => window.__lab!.reader.playback), "still playing: no switch").toBe("playing");
  // Held while paused: the press resumes, and its repeats never go on to the binding that applies once playing.
  await page.evaluate(() => void window.__lab!.reader.dispatch({ type: "playback.pause" }));
  await settle(page);
  await page.getByTestId("reader").focus();
  const mid = (await actions(page)).length;
  await hold(page, "Enter", 4);
  expect((await actions(page)).slice(mid).filter((a) => a.by === "key.Enter")).toEqual([{ type: "playback.resume", by: "key.Enter" }]);
});

test("a letter bound to Play and Pause acts once per press: a held key never toggles back", async ({ page }) => {
  await open(page, "standard");
  await compose(page, { base: "paced-sentence", settings: {
    "interaction.bindings.letterResume": { trigger: "key.p", action: "playback.resume", when: ["paused"] },
    "interaction.bindings.letterPause": { trigger: "key.p", action: "playback.pause", when: ["playing"] },
  } });
  await page.getByTestId("reader").focus();
  const before = (await actions(page)).length;
  await hold(page, "p", 4);
  expect((await actions(page)).slice(before)).toEqual([{ type: "playback.resume", by: "key.p" }]);
  expect(await page.evaluate(() => window.__lab!.reader.playback)).toBe("playing");
  await hold(page, "p", 4);
  expect(await page.evaluate(() => window.__lab!.reader.playback)).toBe("paused");
  // A held Space bound to the same switch acts once as well, and the absorbed repeats are still the reader's keys.
  await page.evaluate(() => { (window as unknown as { held: boolean[] }).held = []; addEventListener("keydown", (e) => { if (e.repeat) (window as unknown as { held: boolean[] }).held.push(e.defaultPrevented); }); });
  await hold(page, "Space", 4);
  expect(await page.evaluate(() => window.__lab!.reader.playback)).toBe("playing");
  expect(await page.evaluate(() => (window as unknown as { held: boolean[] }).held), "each absorbed repeat is prevented").toEqual([true, true, true, true]);
});

// ---------- §4: obstruction and allocation transitions ----------

test("bars shown just before an automatic advance is due hold it: the cover is raised in the same event as the reveal", async ({ page }) => {
  await open(page, "immersive");
  await style(page, "paced-sentence");
  await page.evaluate(() => void window.__lab!.reader.dispatch({ type: "playback.resume" }));
  await settle(page);
  await run(page, 1_000);
  const p0 = await at(page);
  // In one task: run the dwell to 5 ms before its end, show the bars, and let 10 ms pass before React has drawn them.
  const r = await page.evaluate(() => {
    const lab = window.__lab!;
    const d = (lab.reader as unknown as { scheduler: { describe(): { remainingMs: number } | null } }).scheduler.describe();
    if (!d) return { due: null, after: null };
    lab.clock!.advance(Math.max(0, d.remainingMs - 5));
    const before = lab.reader.session.state.progress.start;
    document.querySelector<HTMLElement>('[data-testid="std-reveal"]')!.click();
    lab.clock!.advance(10);
    return { due: d.remainingMs, before, after: lab.reader.session.state.progress.start };
  });
  expect(r.due, "a dwell was running").not.toBeNull();
  expect(r.after, "nothing advanced between the reveal and its drawing").toBe(r.before);
  expect(r.before).toBe(p0);
  await expect.poll(() => inhibitions(page)).toEqual(["obstructed:controls:revealed"]);
  await run(page, 10_000);
  expect(await at(page), "nothing advances under the bars").toBe(p0);
  await page.getByTestId("std-reveal").click();
  await expect.poll(() => inhibitions(page)).toEqual([]);
  await run(page, 10_000);
  expect(await at(page)).toBeGreaterThan(p0);
});

test("a sheet opened from revealed bars and closed again leaves the bars' own cover: closing one obstruction never releases another", async ({ page }) => {
  await open(page, "immersive");
  await style(page, "paced-sentence");
  await page.evaluate(() => void window.__lab!.reader.dispatch({ type: "playback.resume" }));
  await settle(page);
  await page.getByTestId("std-reveal").click();
  await expect.poll(() => inhibitions(page)).toEqual(["obstructed:controls:revealed"]);
  const p0 = await at(page);
  await page.getByTestId("std-settings").click();
  await expect.poll(() => inhibitions(page)).toEqual(["obstructed:sheet:settings"]);
  await page.getByTestId("std-close").click();
  await expect(page.getByTestId("std-settings-panel")).toHaveCount(0);
  expect(await page.getByTestId("std-bottom").getAttribute("data-shown"), "the bars are still shown").toBe("true");
  await expect.poll(() => inhibitions(page)).toEqual(["obstructed:controls:revealed"]);
  // Never uninhibited in between: every release of one cover follows the raise of the next.
  const ops = await page.evaluate(() => window.__lab!.reader.session.journal.entries.filter((e) => e.kind === "execution").map((e) => { const x = e as unknown as { op: string; inhibition?: { source: string } }; return `${x.op}:${x.inhibition?.source ?? ""}`; }).filter((s) => /controls:revealed|sheet:settings/.test(s)));
  expect(ops).toEqual(["inhibit:controls:revealed", "inhibit:sheet:settings", "release:controls:revealed", "inhibit:controls:revealed", "release:sheet:settings"]);
  await run(page, 10_000);
  expect(await at(page), "still covered: nothing advances").toBe(p0);
  await page.getByTestId("std-reveal").click();
  await expect.poll(() => inhibitions(page)).toEqual([]);
  await run(page, 10_000);
  expect(await at(page)).toBeGreaterThan(p0);
});

test("Play by shortcut while bars cover the text: intent first, the first advance only after the bars are gone", async ({ page }) => {
  await open(page, "immersive");
  await style(page, "paced-sentence");
  await page.getByTestId("std-reveal").click();
  await expect.poll(() => inhibitions(page)).toEqual(["obstructed:controls:revealed"]);
  await page.getByTestId("reader").focus();
  await page.keyboard.press("Space"); // a reading input: plays, and (hideRevealedOn "reading") hides the bars
  await expect(page.getByTestId("std-bottom")).toHaveCount(0);
  await run(page, 10_000);
  const order = await page.evaluate(() => window.__lab!.reader.session.journal.entries.flatMap((e) => {
    if (e.kind === "action") { const a = e as ActionEntry; return [`${a.action.type}:${a.source.kind}`]; }
    if (e.kind === "execution") { const x = e as unknown as { op: string; inhibition?: { source: string } }; return x.inhibition?.source === "controls:revealed" ? [`${x.op}:controls`] : []; }
    return [];
  }));
  const resume = order.indexOf("playback.resume:input");
  const release = order.lastIndexOf("release:controls");
  const advance = order.findIndex((s, i) => i > resume && s === "nav.next:timeline");
  expect(resume).toBeGreaterThan(order.indexOf("inhibit:controls"));
  expect(release, "released after the resume").toBeGreaterThan(resume);
  expect(advance, "and only then the first advance").toBeGreaterThan(release);
});

test("a bar given space while shown, hidden by a reading key, gives the space back as a declared layout", async ({ page }) => {
  const doc = await shipped(page, "standard");
  doc.metadata = { ...doc.metadata, id: "mine-resizes", version: 1, name: "Bottom bar on request" };
  doc.spec.hideRevealedOn = "reading";
  doc.spec.bars.bottom = { ...doc.spec.bars.bottom!, allocation: "resizes", visibility: "revealed" };
  doc.spec.bars.top!.groups.push(["reveal"]);
  await custom(page, doc, "conventional");
  const reasons = () => page.evaluate(() => window.__lab!.reader.session.journal.entries.filter((e) => e.kind === "context").map((e) => (e as { reason: string }).reason));
  const height = () => page.getByTestId("reader").evaluate((e) => e.getBoundingClientRect().height);
  const h0 = await height();
  const before = (await reasons()).length;
  await page.getByTestId("std-reveal").click();
  await expect.poll(height).toBe(h0 - 56);
  await page.getByTestId("reader").focus();
  await page.keyboard.press("ArrowRight");
  await expect.poll(height).toBe(h0);
  await expect.poll(async () => (await reasons()).slice(before)).toEqual(["layout:allocation", "layout:allocation"]);
});

test("a click on text, a selection drag, Tab or an unbound key leave revealed bars; a tap the reader binds hides them", async ({ page }) => {
  await open(page, "immersive");
  await page.getByTestId("std-reveal").click();
  const shown = () => page.getByTestId("std-bottom").count();
  // A word near the middle of the reading area, away from the bars.
  const word = await page.getByTestId("reader").evaluate((host) => {
    const box = host.getBoundingClientRect();
    const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const t = n as Text;
      for (let i = 0; i + 4 < t.length; i++) {
        if (!/\w{4}/.test(t.data.slice(i, i + 4))) continue;
        const range = document.createRange(); range.setStart(t, i); range.setEnd(t, i + 4);
        const r = range.getBoundingClientRect();
        if (r.width > 0 && r.top > box.top + box.height * 0.35 && r.bottom < box.top + box.height * 0.65) return { x: r.left + r.width / 2, y: r.top + r.height / 2, x2: r.right + 60 };
      }
    }
    return null;
  });
  expect(word).not.toBeNull();
  await page.mouse.click(word!.x, word!.y);
  expect(await shown(), "a mouse click on text selects, it is not a reading action").toBe(1);
  await page.mouse.move(word!.x, word!.y);
  await page.mouse.down();
  await page.mouse.move(word!.x2, word!.y, { steps: 5 });
  await page.mouse.up();
  expect(await shown(), "a selection drag").toBe(1);
  await page.evaluate(() => getSelection()?.removeAllRanges());
  await page.getByTestId("reader").focus();
  await page.keyboard.press("q");
  await page.keyboard.press("Tab");
  expect(await shown(), "an unbound key and Tab").toBe(1);
  // A touch tap on the right of the text is bound to Next: a reading action, so the bars go.
  const box = (await page.getByTestId("reader").boundingBox())!;
  await page.evaluate(({ x, y }) => {
    const host = document.querySelector<HTMLElement>('[data-testid="reader"]')!;
    const init = { clientX: x, clientY: y, bubbles: true, isPrimary: true, pointerId: 7, pointerType: "touch" };
    host.dispatchEvent(new PointerEvent("pointerdown", init));
    host.dispatchEvent(new PointerEvent("pointerup", init));
    host.dispatchEvent(new MouseEvent("click", { clientX: x, clientY: y, bubbles: true }));
  }, { x: box.x + box.width * 0.9, y: box.y + box.height * 0.5 });
  await expect(page.getByTestId("std-bottom")).toHaveCount(0);
});

test("after another book is opened, a reading action still hides revealed bars (closure review R-5)", async ({ page }) => {
  await open(page, "immersive");
  await page.getByTestId("std-reveal").click();
  await page.getByTestId("std-contents").click();
  await page.getByTestId("std-document").selectOption("sherlock");
  await page.waitForFunction(() => window.__lab?.reader.session.ctx.doc.docId === "sherlock", null, { timeout: 60_000 });
  await settle(page);
  await page.keyboard.press("Escape");
  if (await page.getByTestId("std-bottom").count() === 0) await page.getByTestId("std-reveal").click();
  await expect(page.getByTestId("std-bottom")).toHaveCount(1);
  const from = await at(page);
  await page.getByTestId("reader").focus();
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => at(page), "the key moved the new book").not.toBe(from);
  await expect(page.getByTestId("std-bottom"), "the bars follow the reader now in use").toHaveCount(0);
});

// ---------- §5: surface identity is recorded at once ----------

test("rapid surface changes: each is recorded in order with its identity, and the next obstruction names the last one", async ({ page }) => {
  await open(page, "standard");
  await page.getByTestId("std-settings").click();
  await page.evaluate(() => {
    const s = document.querySelector<HTMLSelectElement>('[data-testid="std-surface"]')!;
    const set = (v: string) => { s.value = v; s.dispatchEvent(new Event("change", { bubbles: true })); };
    set("immersive");
    set("standard");
  });
  await page.getByTestId("std-close").click();
  const events = (await surfaceEvents(page)).map((e) => e.surface.id);
  expect(events.slice(-2)).toEqual(["immersive", "standard"]);
  const last = () => page.evaluate(() => {
    const e = window.__lab!.reader.session.journal.entries.filter((x) => x.kind === "execution").at(-1) as unknown as { op: string; sourceIdentity: { surface?: { id: string } } };
    return { op: e.op, surface: e.sourceIdentity.surface?.id };
  });
  await expect.poll(last, "the sheet's release, after both changes, names the surface in use").toEqual({ op: "release", surface: "standard" });
});
