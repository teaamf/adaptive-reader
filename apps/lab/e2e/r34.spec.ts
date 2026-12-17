// R3.4 (O29 §9): control surfaces in real engines. What the core predicts a surface lets a reader reach is checked
// against what the browser actually drew and what a reader can operate: present, inside the window, not covered, not
// inert, by pointer and by keyboard. Browser automation only: no device, no screen reader, no readers.
import type { ActionEntry, JournalEntry, PlaybackStatus } from "@reader/core";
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

/** Controls a reader can operate now: drawn, with size, inside the window, the topmost element at their centre, not inert. */
const operable = (page: Page) => page.evaluate(() => [...document.querySelectorAll<HTMLElement>("[data-control]")].flatMap((el) => {
  const r = el.getBoundingClientRect();
  if (!(el instanceof HTMLButtonElement) || el.disabled || r.width < 24 || r.height < 24) return [];
  if (r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight || el.closest("[inert]")) return [];
  const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return hit && (hit === el || el.contains(hit)) ? [el.dataset.control!] : [];
}));
/** The core's prediction for the surface in use: control names reachable now (steps 0) and after one step. */
const predicted = (page: Page, action: string, state: PlaybackStatus) => page.evaluate(([a, s]) => {
  const lab = window.__lab!;
  const x = { bindings: lab.reader.config.effective.spec.interaction.bindings, surface: lab.surfaces.doc().spec, drawable: new Set(lab.surfaces.draws) };
  const w = lab.core.waysTo(a!, s as PlaybackStatus, x).ways.filter((w: { by: string }) => w.by === "control") as Array<{ name: string; steps: number }>;
  return { now: w.filter((x) => x.steps === 0).map((x) => x.name.replace(/^control\./, "")), later: w.filter((x) => x.steps === 1).map((x) => x.name.replace(/^control\./, "")) };
}, [action, state] as const);
const controlNames: Record<string, string> = { "nav.previous": "previous", "nav.next": "next", "playback.pause": "playPause", "playback.resume": "playPause" };
const journalActions = (page: Page) => page.evaluate(() => window.__lab!.reader.session.journal.entries
  .filter((e: JournalEntry): e is ActionEntry => e.kind === "action")
  .map((e) => ({ type: e.action.type, by: e.source.kind === "input" ? e.source.trigger : e.source.kind })));

for (const ui of ["standard", "immersive"] as const) {
  test(`${ui}: each reading control is drawn and operable exactly when the core counts it as reachable, or one step away after Controls`, async ({ page }) => {
    await open(page, ui);
    for (const [mode, states] of [["conventional", ["paused"]], ["paced-sentence", ["paused", "playing"]]] as const) {
      await style(page, mode);
      for (const s of states) {
        if (s === "playing") { await page.evaluate(() => void window.__lab!.reader.dispatch({ type: "playback.resume" })); await settle(page); }
        expect(await page.evaluate(() => window.__lab!.reader.playback)).toBe(s);
        for (const action of ["nav.previous", "nav.next", ...(s === "playing" ? ["playback.pause"] : ["playback.resume"])]) {
          const want = await predicted(page, action, s);
          const name = controlNames[action]!;
          const drawn = await operable(page);
          expect(drawn.includes(name), `${ui} ${mode} ${s}: ${action} drawn now`).toBe(want.now.includes(name));
          if (!want.now.includes(name)) {
            expect(want.later, `${ui} ${s}: ${action} one step away`).toContain(name);
            await page.getByTestId("std-reveal").click();
            expect(await operable(page), `${ui} ${s}: ${action} after Controls`).toContain(name);
            await page.getByTestId("std-reveal").click();
          }
        }
        if (s === "playing") await page.evaluate(() => void window.__lab!.reader.dispatch({ type: "playback.pause" }));
      }
    }
  });
}

test("the core refuses to count a control the front end does not draw, and the browser agrees", async ({ page }) => {
  await open(page, "standard");
  const r = await page.evaluate(() => {
    const lab = window.__lab!;
    const x = { bindings: lab.reader.config.effective.spec.interaction.bindings, surface: lab.surfaces.doc().spec, drawable: new Set(lab.surfaces.draws.filter((d) => d !== "next")) };
    return lab.core.surfaceGaps({ ...x, automatic: false }).map((p: { path: string }) => p.path);
  });
  expect(r).toEqual(["nav.next (manual)"]);
});

test("immersive: the strip has Controls, and Play or Pause while automatic progression is on (F-R36-2); revealed bars cover the text, hold playing, and leave the reading area its size", async ({ page }) => {
  await open(page, "immersive");
  await style(page, "paced-sentence");
  const area = () => page.getByTestId("reader").evaluate((e) => { const r = e.getBoundingClientRect(); return [r.width, r.height]; });
  const inhibitions = () => page.evaluate(() => window.__lab!.reader.session.inhibitions.map((i) => `${i.kind}:${i.source}`));
  const at = () => page.evaluate(() => window.__lab!.reader.session.state.progress.start);
  const before = await area();
  expect(await operable(page), "paused: Controls, and Play on the strip (version 2)").toEqual(["reveal", "playPause"]);
  await page.getByTestId("std-reveal").click();
  expect(await area(), "an overlay does not resize the reading area").toEqual(before);
  await expect.poll(inhibitions).toEqual(["obstructed:controls:revealed"]);
  // Play while the bars are revealed hides them, so the text it plays is not covered (P2-2); since version 2 it is
  // the strip's Play, the only one (F-R36-2).
  await page.getByTestId("std-playpause").click();
  await settle(page);
  expect(await page.evaluate(() => window.__lab!.reader.playback)).toBe("playing");
  await expect(page.getByTestId("std-bottom")).toHaveCount(0);
  await expect.poll(inhibitions, { timeout: 5_000 }).toEqual([]);
  expect((await operable(page)).sort(), "the strip while playing").toEqual(["playPause", "reveal"]);
  const p0 = await at();
  await run(page, 10_000); // longer than any sentence's dwell here (the second takes 7.25 s)
  const p1 = await at();
  expect(p1).toBeGreaterThan(p0);
  // Shown again while playing: they cover the text, and nothing advances until they are hidden.
  await page.getByTestId("std-reveal").click();
  await expect.poll(inhibitions).toEqual(["obstructed:controls:revealed"]);
  expect(await page.evaluate(() => window.__lab!.reader.playback), "intent is untouched").toBe("playing");
  await run(page, 10_000); // longer than any sentence's dwell here (the second takes 7.25 s)
  expect(await at(), "nothing advances under the bars").toBe(p1);
  await page.getByTestId("std-reveal").click();
  await expect.poll(inhibitions, { timeout: 5_000 }).toEqual([]);
  await run(page, 10_000); // longer than any sentence's dwell here (the second takes 7.25 s)
  expect(await at()).toBeGreaterThan(p1);
  await page.locator('[data-control="playPause"]').click();
  expect(await page.evaluate(() => window.__lab!.reader.playback)).toBe("paused");
  expect(await operable(page), "paused: the strip keeps the control, now Play (F-R36-2)").toEqual(["reveal", "playPause"]);
  // Each show and hide is an interface observation, never a reading action.
  const reveals = await page.evaluate(() => window.__lab!.reader.observations.entries.filter((o) => o.type === "interface" && o.payload.event === "reveal").map((o) => o.payload));
  expect(reveals).toEqual([true, false, true, false].map((shown) => ({ event: "reveal", shown, surface: "immersive" })));
});

test("a reading key or a tap in the text hides revealed bars", async ({ page }) => {
  await open(page, "immersive");
  await page.getByTestId("std-reveal").click();
  expect(await page.getByTestId("std-bottom").getAttribute("data-shown")).toBe("true");
  await page.getByTestId("reader").focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByTestId("std-bottom")).toHaveCount(0);
});

test("switching surface keeps the session and the configuration: one interface observation with the new identity, no reading action", async ({ page }) => {
  await open(page, "standard");
  const before = await page.evaluate(() => ({ session: window.__lab!.reader.session.journal.entries.filter((e) => e.kind === "action").length, id: window.__lab!.reader.observations.entries[0]!.payload, hash: window.__lab!.reader.describe().effectiveHash }));
  await page.getByTestId("std-settings").click();
  await page.getByTestId("std-surface").selectOption("immersive");
  await page.waitForFunction(() => window.__lab!.surfaces.current() === "immersive");
  await page.waitForFunction(() => window.__lab!.reader.observations.entries.some((o) => o.type === "interface"));
  const after = await page.evaluate(() => ({ session: window.__lab!.reader.session.journal.entries.filter((e) => e.kind === "action").length, hash: window.__lab!.reader.describe().effectiveHash, obs: window.__lab!.reader.observations.entries.filter((o) => o.type === "interface").map((o) => o.payload) }));
  expect(after.session, "no reading action (a sheet over the text journals only its execution inhibition)").toBe(before.session);
  expect(after.hash, "the configuration's identity is unchanged").toBe(before.hash);
  const immersive = await page.evaluate(async () => window.__lab!.core.surfaceIdentity(window.__lab!.surfaces.doc()));
  expect(after.obs).toEqual([{ event: "surface", surface: immersive }]);
  // Bars of another size relay out the text: recorded as a declared surface layout, not as a resize (P2-3).
  await expect.poll(() => page.evaluate(() => window.__lab!.reader.session.journal.entries.filter((e) => e.kind === "context").map((e) => (e as { reason: string }).reason).slice(-1))).toEqual(["layout:surface"]);
  // The choice is kept for the next visit.
  await page.goto("/?clock=fake&doc=alice");
  await page.waitForFunction(() => window.__lab?.reader.session.ctx.doc.docId === "alice");
  expect(await page.evaluate(() => window.__lab!.surfaces.current())).toBe("immersive");
  expect(await page.evaluate(() => window.__lab!.reader.observations.entries[0]!.payload.context)).toEqual({ surface: immersive });
});

test("keyboard: Tab reaches every drawn control in order, Enter and Space operate them natively, and browser shortcuts stay the browser's", async ({ page }) => {
  await open(page, "standard");
  await style(page, "paced-sentence");
  await page.getByTestId("reader").focus();
  const order: string[] = [];
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press("Tab");
    const c = await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.control ?? document.activeElement?.getAttribute("data-testid") ?? "");
    if (order.includes(c)) break;
    order.push(c);
  }
  expect(order.filter((c) => ["previous", "next", "playPause", "contents", "settings"].includes(c)).sort()).toEqual(["contents", "next", "playPause", "previous", "settings"]);
  // Space on a focused Play button plays: the button's own activation, sent as control.playPause.
  await page.getByTestId("std-playpause").focus();
  await page.keyboard.press(" ");
  expect(await page.evaluate(() => window.__lab!.reader.playback)).toBe("playing");
  await page.keyboard.press("Enter");
  expect(await page.evaluate(() => window.__lab!.reader.playback)).toBe("paused");
  // From the text, Ctrl+ArrowRight and Shift+Space are not reading keys.
  await page.getByTestId("reader").focus();
  const at = await page.evaluate(() => window.__lab!.reader.session.state.progress.start);
  await page.keyboard.press("Control+ArrowRight");
  await page.keyboard.press("Shift+Space");
  await settle(page);
  expect(await page.evaluate(() => [window.__lab!.reader.session.state.progress.start, window.__lab!.reader.playback])).toEqual([at, "paused"]);
  const triggers = (await journalActions(page)).filter((t) => t.by !== "direct"); // the style was set directly, above
  expect(triggers.map((t) => t.by)).toEqual(["control.playPause", "control.playPause"]);
});

test("the same reading, by keys, by the standard controls and by the immersive controls: the same semantic transitions", async ({ page }) => {
  test.setTimeout(90_000); // three sessions in one test: WebKit with two workers needed more than the default 30 s (31 s, three times)
  const steps = ["next", "next", "previous", "play", "pause", "next"] as const;
  const by = {
    keys: async (s: (typeof steps)[number]) => { await page.getByTestId("reader").focus(); await page.keyboard.press(s === "next" ? "ArrowRight" : s === "previous" ? "ArrowLeft" : "Space"); },
    standard: async (s: (typeof steps)[number]) => { await page.getByTestId(s === "next" ? "std-next" : s === "previous" ? "std-previous" : "std-playpause").click(); },
    // Show the bars only when the control is not already on the strip, and hide them again after.
    immersive: async (s: (typeof steps)[number]) => {
      const name = s === "next" ? "next" : s === "previous" ? "previous" : "playPause";
      const reveal = !(await operable(page)).includes(name);
      if (reveal) await page.getByTestId("std-reveal").click();
      await page.locator(`[data-control="${name}"]`).click();
      if (reveal) await page.getByTestId("std-reveal").click();
    },
  };
  const results: Record<string, unknown> = {};
  for (const [name, act] of Object.entries(by)) {
    await open(page, name === "immersive" ? "immersive" : "standard");
    await style(page, "paced-sentence");
    // The saved place carries over from the previous run: every run starts at the beginning (a direct jump, not compared).
    await page.evaluate(() => void window.__lab!.reader.dispatch({ type: "nav.goto", payload: { start: 0 } }));
    await settle(page);
    const places: number[] = [];
    for (const s of steps) { await act(s); await settle(page); places.push(await page.evaluate(() => window.__lab!.reader.session.state.progress.start)); }
    results[name] = await page.evaluate((p) => ({ places: p,
      actions: window.__lab!.reader.session.journal.entries.filter((e: JournalEntry): e is ActionEntry => e.kind === "action" && e.source.kind === "input").map((e) => e.action.type),
      progress: window.__lab!.reader.session.state.progress, playback: window.__lab!.reader.playback,
    }), places);
  }
  expect(results.standard).toEqual(results.keys);
  expect(results.immersive).toEqual(results.keys);
  expect((results.keys as { actions: string[] }).actions).toEqual(["nav.next", "nav.next", "nav.previous", "playback.resume", "playback.pause", "nav.next"]);
});

test("laboratory: every control its own surface document names is drawn (reading controls whenever they are bound)", async ({ page }) => {
  await open(page, "lab");
  await style(page, "paced-sentence");
  const missing = await page.evaluate(() => {
    const lab = window.__lab!;
    const bound = Object.keys(lab.reader.controls());
    const named = Object.values(lab.surfaces.doc().spec.bars).flatMap((b) => b.groups.flat().map((c) => c.control as string));
    // Return is drawn only inside an excursion (as on the standard surface); outside one it sends nothing.
    return named.filter((n) => n === "return" ? false : ["previous", "next", "playPause"].includes(n) ? bound.includes(n) && !document.querySelector(`[data-control="${n}"]`) : n === "chapters" ? false : !document.querySelector(`[data-control="${n}"]`));
  });
  expect(missing).toEqual([]);
  // Chapters are drawn only for a document that has them (Alice has twelve); Return only inside an excursion.
  expect(await page.locator('[data-control="chapters"]').count()).toBe(1);
});

test("laboratory Controls panel: a document is checked without changing source, refused with where and why, and a checked one runs in the reader", async ({ page, context }) => {
  await open(page, "lab");
  await page.getByTestId("surfaces").click();
  expect(await page.evaluate(() => window.__lab!.reader.session.inhibitions.map((i) => `${i.kind}:${i.source}`))).toEqual(["obstructed:panel:surfaces"]);
  const text = page.getByTestId("surface-text");
  const doc = JSON.parse(await text.inputValue());
  await text.fill(JSON.stringify({ ...doc, spec: { ...doc.spec, colour: "red" } }));
  await page.getByTestId("surface-check").click();
  await expect(page.getByTestId("surface-problems")).toHaveText('/spec: unknown property "colour"');
  await expect(page.getByTestId("surface-try")).toHaveCount(0);
  // Taller bars, and Play shown as text only: a different document with its own identity.
  const mine = structuredClone(doc);
  mine.metadata = { ...mine.metadata, id: "mine", version: 1, name: "Taller bars" };
  mine.spec.bars.top.sizePx = 64;
  await text.fill(JSON.stringify(mine));
  await page.getByTestId("surface-check").click();
  await expect(page.getByTestId("surface-gaps")).toHaveText("Predicted from the document: every required action has a control with the running configuration.");
  const [reader] = await Promise.all([context.waitForEvent("page"), page.getByTestId("surface-try").click()]);
  await reader.waitForFunction(() => window.__lab?.reader.session.ctx.doc.docId && window.__lab.surfaces.current() === "custom", undefined, { timeout: 60_000 });
  expect(await reader.getByTestId("std-top").evaluate((e) => e.getBoundingClientRect().height)).toBe(64);
  const start = await reader.evaluate(() => window.__lab!.reader.observations.entries[0]!.payload.context as { surface: { id: string; version: number; hash: string } });
  expect(start.surface).toMatchObject({ id: "mine", version: 1 });
  expect(start.surface.hash).toMatch(/^[0-9a-f]{64}$/);
  // A stored document that no longer validates is refused with its problems; the standard surface opens.
  await reader.evaluate(() => localStorage.setItem("rf-surface-custom", JSON.stringify({ kind: "ControlSurface" })));
  await reader.reload();
  await reader.waitForFunction(() => window.__lab?.reader.session.ctx.doc.docId);
  expect(await reader.evaluate(() => window.__lab!.surfaces.current())).toBe("standard");
  await expect(reader.getByRole("alert")).toContainText("The surface from the laboratory was refused");
});

/** Stores a surface document as the laboratory's Controls panel does, and opens the reader with it. */
async function custom(page: Page, doc: unknown, mode?: string) {
  await page.setViewportSize({ width: 1000, height: 700 });
  await page.goto("/?ui=lab&clock=fake&doc=alice");
  await page.waitForFunction(() => window.__lab?.reader.session.ctx.doc.docId === "alice");
  await page.evaluate((d) => localStorage.setItem("rf-surface-custom", JSON.stringify(d)), doc);
  await page.goto("/?ui=custom&clock=fake&doc=alice");
  await page.waitForFunction(() => window.__lab?.reader.session.ctx.doc.docId === "alice" && Boolean(window.__lab.clock));
  await settle(page);
  if (mode) await style(page, mode);
}
const standardDoc = async (page: Page) => { await page.goto("/?clock=fake&doc=alice"); await page.waitForFunction(() => Boolean(window.__lab?.surfaces)); return page.evaluate(() => structuredClone(window.__lab!.surfaces.doc())); };

test("a bar given space only while shown changes the reading area on purpose, recorded as a declared layout", async ({ page }) => {
  const doc = await standardDoc(page) as unknown as { metadata: Record<string, unknown>; spec: { bars: Record<string, Record<string, unknown>> } };
  doc.metadata = { ...doc.metadata, id: "mine-resizes", version: 1, name: "Bottom bar on request" };
  doc.spec.bars.bottom = { ...doc.spec.bars.bottom, allocation: "resizes", visibility: "revealed" };
  (doc.spec.bars.top!.groups as unknown[]).push(["reveal"]);
  await custom(page, doc);
  const height = () => page.getByTestId("reader").evaluate((e) => e.getBoundingClientRect().height);
  const reasons = () => page.evaluate(() => window.__lab!.reader.session.journal.entries.filter((e) => e.kind === "context").map((e) => (e as { reason: string }).reason));
  const h0 = await height();
  const before = (await reasons()).length;
  await page.getByTestId("std-reveal").click();
  await expect.poll(height).toBe(h0 - 56);
  await expect.poll(async () => (await reasons()).slice(before)).toEqual(["layout:allocation"]);
  expect(await page.evaluate(() => window.__lab!.reader.session.inhibitions.length), "space given, not covered: nothing is held").toBe(0);
});

test("a laboratory surface is refused when it takes a shipped name, and falls back while it lacks Pause for the style that runs", async ({ page }) => {
  const doc = await standardDoc(page) as unknown as { metadata: Record<string, unknown>; spec: { bars: Record<string, { groups: unknown[][] }> } };
  await custom(page, doc);
  expect(await page.evaluate(() => window.__lab!.surfaces.current())).toBe("standard");
  await expect(page.getByRole("alert")).toContainText('"standard" is the id of a shipped surface');
  // Without Play or Pause: fine for a style that cannot play, refused as soon as one that can is chosen.
  const noPause = structuredClone(doc);
  noPause.metadata = { ...noPause.metadata, id: "mine-no-pause", version: 1, name: "No Pause" };
  // A loaded document states each control as an object.
  noPause.spec.bars.bottom!.groups = noPause.spec.bars.bottom!.groups.map((g) => g.filter((c) => (c as { control: string }).control !== "playPause"));
  expect(JSON.stringify(noPause)).not.toContain("playPause");
  await custom(page, noPause, "conventional");
  expect(await page.evaluate(() => window.__lab!.surfaces.current())).toBe("custom");
  await page.evaluate(() => window.__lab!.reader.switchMode("rsvp-word"));
  await page.waitForFunction(() => window.__lab!.surfaces.current() === "standard");
  await expect(page.getByRole("alert")).toContainText('"No Pause" does not fit here: Pause has no control on this surface');
  expect(await page.evaluate(() => window.__lab!.surfaces.requested()), "the request is kept (O30 §2)").toBe("custom");
  expect(await operable(page), "Pause is on screen again").toContain("playPause");
});
