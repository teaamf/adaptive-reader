// R3.5 (O30 §7) in real browser engines: regions discovered, added, changed and removed without source; presentation,
// configuration and surface documents exported and imported; a configuration rebuilt in a fresh browser profile from its
// document alone; and an integrated run of a configuration no named mode has, combining presentation, movement, timing,
// inputs and controls. Browser automation with a fake clock: no device, no screen reader, no readers.
import { readFileSync } from "node:fs";
import type { ActionEntry, Composition, JournalEntry } from "@reader/core";
import { type Browser, type BrowserContext, expect, type Page, test, type TestInfo } from "@playwright/test";

test.describe.configure({ timeout: 120_000 });

const settle = (page: Page) => page.evaluate(() => window.__lab!.reader.settled());
async function open(page: Page, ui = "lab", doc = "alice") {
  await page.setViewportSize({ width: 1000, height: 700 });
  await page.goto(`/?ui=${ui}&clock=fake&doc=${doc}`);
  await page.waitForFunction((d) => window.__lab?.reader.session.ctx.doc.docId === d && Boolean(window.__lab.clock), doc, { timeout: 60_000 });
  await settle(page);
}
async function compose(page: Page, composition: Composition) {
  expect(await page.evaluate((c) => window.__lab!.compose(c), composition), JSON.stringify(composition)).toBe(true);
  await settle(page);
}
/** A fresh browser profile: no stored compositions, documents or preferences. */
const fresh = (browser: Browser, info: TestInfo): Promise<BrowserContext> => browser.newContext({ ...(info.project.use.baseURL ? { baseURL: info.project.use.baseURL } : {}), acceptDownloads: true });
const reloadLab = async (page: Page) => {
  await page.reload();
  await page.waitForFunction(() => Boolean(window.__lab?.reader && window.__lab.clock), undefined, { timeout: 60_000 });
  await settle(page);
};
const regionIds = (page: Page) => page.evaluate(() => [...document.querySelectorAll<HTMLElement>(".rf-region")].map((e) => e.dataset.region!).sort());
const regionText = (page: Page, id: string) => page.evaluate((r) => document.querySelector<HTMLElement>(`[data-region="${r}"]`)!.innerText.replace(/\s+/g, " ").trim(), id);
const configuration = async (page: Page) => JSON.parse(await page.evaluate(() => window.__lab!.configuration()));
const downloaded = async (page: Page, click: () => Promise<void>): Promise<string> => {
  const d = page.waitForEvent("download");
  await click();
  return readFileSync((await (await d).path())!, "utf8");
};
const run = (page: Page, ms: number, step = 100) => page.evaluate(async ([total, s]) => {
  for (let t = 0; t < total!; t += s!) {
    window.__lab!.clock!.advance(s!);
    await new Promise((r) => requestAnimationFrame(() => r(null)));
  }
}, [ms, step]);
/** The lab stores its session composition after React commits it: wait for a document-based one to be stored before reloading. */
const storedAsDocument = (page: Page) => page.waitForFunction(() => Boolean((JSON.parse(localStorage.getItem("rf.prefs") ?? "{}") as { composition?: { document?: string } }).composition?.document));
const isPresentation = (path: string) => /^(layout[.[]|regions\.|typography\.|emphasis\.)/.test(path);
const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/** A configuration no named mode has (R3.5 integrated scenario). */
const UNNAMED: Composition = {
  base: "magnified-pane", focus: "sentence", navigation: "sentence", settings: {
    "context.layer": "sentence", "context.after": 2, "context.direction": "upcoming", "context.includeFocus": false,
    "regions.coming-up.scope": "context", "regions.coming-up.placement": "end", "regions.coming-up.sizeValue": 0.35, "regions.coming-up.typography.scale": 0.9,
    "progression.advance.unit": "sentence", "progression.advance.count": 2,
    "timing[timing.wpm@2].wpm": 260,
    // Pauses at sentence and paragraph ends, so the duration check covers the delay term too (closure P3-7).
    "timing[timing.wpm@2].sentencePauseMs": 150, "timing[timing.wpm@2].paragraphPauseMs": 400,
    "interaction.bindings.letterNext": { trigger: "key.j", action: "nav.next" },
    "layout[layout.paginated@1].maxLineLengthCh": 58, // a parameter of a layout that is not selected: retained, inactive
  },
};

test("regions are discovered from the running configuration, added by any name, changed one field at a time and removed, without source", async ({ page }) => {
  await open(page);
  await page.getByTestId("compose").click();
  await page.getByTestId("regions").locator("> summary").click();
  // Discovery: the running style's regions, with where they come from; the field catalogue lists every field.
  await expect(page.getByTestId("region-text").locator("> summary")).toContainText("from the layout (layout.paginated@1)");
  await page.getByTestId("region-fields").locator("> summary").click();
  await expect(page.getByTestId("region-fields")).toContainText("typography.scale");
  await expect(page.getByTestId("remove-region-text")).toHaveCount(0); // the layout's own region is hidden, not removed
  // A bad id is refused with why; a new one is listed, not drawn until it is told what to show.
  await page.getByTestId("region-new-id").fill("Coming Up");
  await page.getByTestId("region-add").click();
  await expect(page.getByTestId("region-add-problem")).toContainText("is not a region id");
  await page.getByTestId("region-new-id").fill("coming-up");
  await page.getByTestId("region-add").click();
  await expect(page.getByTestId("region-coming-up").locator("> summary")).toContainText("(not drawn)");
  await page.getByTestId("region-coming-up").locator("> summary").click();
  await page.getByTestId("set-regions.coming-up.scope").selectOption('"focus"');
  await page.waitForFunction(() => document.querySelector('[data-region="coming-up"]'));
  await page.getByTestId("set-regions.coming-up.placement").selectOption('"end"');
  await page.waitForFunction(() => document.querySelector<HTMLElement>('[data-region="coming-up"]')?.dataset.placement === "end");
  const hash = await page.evaluate(() => window.__lab!.reader.config.effectiveHash);
  await page.getByTestId("set-regions.coming-up.typography.scale").selectOption("2");
  await page.waitForFunction((h) => window.__lab!.reader.config.effectiveHash !== h, hash); // re-resolved before measuring
  await settle(page);
  const sizes = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll<HTMLElement>(".rf-region")].map((e) => [e.dataset.region, parseFloat(getComputedStyle(e).fontSize)])));
  expect(sizes["coming-up"]! / sizes.text!).toBeCloseTo(2, 2);
  expect(await regionIds(page)).toEqual(["coming-up", "text"]);
  await expect(page.getByTestId("region-coming-up").locator("> summary")).toContainText("from this session");
  // Removed: every setting of that region goes, as one change.
  await page.getByTestId("remove-region-coming-up").click();
  await page.waitForFunction(() => !document.querySelector('[data-region="coming-up"]'));
  expect(await page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem("rf.prefs")!).composition.settings ?? {}).filter((k) => k.startsWith("regions.")))).toEqual([]);
  expect(await regionIds(page)).toEqual(["text"]);
});

test("a presentation document: the current one as text, a region added and one removed in it, checked, applied; nothing but the presentation changes, and it survives a reload", async ({ page }) => {
  await open(page);
  await compose(page, UNNAMED);
  expect(await regionIds(page)).toEqual(["coming-up", "pane", "text"]);
  const before = (await configuration(page)).spec.requested as Record<string, unknown>;
  await page.getByTestId("compose").click();
  await page.getByTestId("presentation-document").locator("> summary").click();
  await page.getByTestId("presentation-current").click();
  await expect(page.getByTestId("presentation-text")).toHaveValue(/regions\.coming-up\.scope/);
  const doc = JSON.parse(await page.getByTestId("presentation-text").inputValue());
  expect(doc.kind).toBe("PresetFragment");
  expect(doc.spec.replaces).toEqual(["layout", "regions", "typography", "emphasis"]);
  // A document that sets a timing value is not a presentation document.
  await page.getByTestId("presentation-text").fill(JSON.stringify({ ...doc, spec: { ...doc.spec, settings: { ...doc.spec.settings, "timing[timing.wpm@2].wpm": 900 } } }));
  await page.getByTestId("presentation-check").click();
  await expect(page.getByTestId("presentation-result")).toHaveAttribute("data-ok", "false");
  await expect(page.getByTestId("presentation-result")).toContainText("is a timing setting");
  // Remove coming-up, add a glossary strip below, as data.
  for (const k of Object.keys(doc.spec.settings)) if (k.startsWith("regions.coming-up.")) delete doc.spec.settings[k];
  Object.assign(doc.spec.settings, { "regions.glossary-strip.scope": "focus", "regions.glossary-strip.placement": "after", "regions.glossary-strip.size": "px", "regions.glossary-strip.sizeValue": 80 });
  doc.metadata.id = "strip-below";
  await page.getByTestId("presentation-text").fill(JSON.stringify(doc, null, 2));
  await page.getByTestId("presentation-check").click();
  await expect(page.getByTestId("presentation-result")).toHaveAttribute("data-ok", "true");
  await expect(page.getByTestId("presentation-result")).toContainText("glossary-strip: focus, after, shown");
  expect(await regionIds(page), "checking changes nothing").toEqual(["coming-up", "pane", "text"]);
  await page.getByTestId("presentation-apply").click();
  await page.waitForFunction(() => document.querySelector('[data-region="glossary-strip"]') && !document.querySelector('[data-region="coming-up"]'));
  await settle(page);
  expect(await regionIds(page)).toEqual(["glossary-strip", "pane", "text"]);
  const after = (await configuration(page)).spec.requested as Record<string, unknown>;
  const rest = (s: Record<string, unknown>) => Object.fromEntries(Object.entries(s).filter(([k]) => !isPresentation(k)));
  expect(rest(after), "focus, context, movement, timing and inputs are untouched").toEqual(rest(before));
  expect(after["regions.glossary-strip.sizeValue"]).toBe(80);
  await page.reload();
  await page.waitForFunction(() => Boolean(window.__lab?.reader));
  await settle(page);
  expect(await regionIds(page), "the document-based configuration is kept on this device").toEqual(["glossary-strip", "pane", "text"]);
});

test("a configuration exported in one browser profile is rebuilt exactly in a fresh one, from its document alone; the surface keeps its own identity", async ({ page, browser }, info) => {
  await open(page);
  await compose(page, UNNAMED);
  await page.getByTestId("compose").click();
  await page.getByTestId("configuration-document").locator("> summary").click();
  const text = await downloaded(page, () => page.getByTestId("configuration-export").click());
  const exported = JSON.parse(text);
  expect(exported.kind).toBe("PortableConfiguration");
  expect(Object.keys(exported.spec.presets).sort()).toEqual(["magnified-pane", "phrase"]);
  expect(text).not.toContain("ControlSurface");
  // The inactive parameter is part of the request, and the running configuration says it does not execute.
  await page.getByTestId("requested-effective").locator("> summary").click();
  await expect(page.locator('[data-testid="requested-effective"] tr[data-path="layout[layout.paginated@1].maxLineLengthCh"]')).toHaveAttribute("data-status", "inactive");

  const ctx = await fresh(browser, info);
  const other = await ctx.newPage();
  await open(other, "immersive");
  const surface = await other.evaluate(() => window.__lab!.core.surfaceIdentity(window.__lab!.surfaces.doc()));
  const was = await other.evaluate(() => window.__lab!.reader.config.effectiveHash);
  expect(await other.evaluate((t) => window.__lab!.importConfiguration(t), text)).toEqual([]);
  await settle(other);
  expect(await other.evaluate(() => window.__lab!.reader.config.effectiveHash)).not.toBe(was);
  const rebuilt = await configuration(other);
  expect(rebuilt.spec.recorded.identities, "composition, request and effective configuration as exported").toEqual(exported.spec.recorded.identities);
  expect(rebuilt.spec.requested).toEqual(exported.spec.requested);
  expect(await other.evaluate(() => window.__lab!.core.surfaceIdentity(window.__lab!.surfaces.doc())), "importing a configuration leaves the surface").toEqual(surface);
  expect(await regionIds(other)).toEqual(["coming-up", "pane", "text"]);
  // And a surface switch leaves the configuration's identities.
  await other.goto("/?ui=standard&clock=fake&doc=alice");
  await other.waitForFunction(() => Boolean(window.__lab?.reader && window.__lab.clock));
  await settle(other);
  expect(await other.evaluate(() => window.__lab!.surfaces.current())).toBe("standard");
  expect((await configuration(other)).spec.recorded.identities).toEqual(exported.spec.recorded.identities);
  await ctx.close();
});

test("the laboratory's import check reports compatibility, dependencies and reconstruction; a tampered or unknown document is refused and leaves the reader as it was", async ({ page, browser }, info) => {
  await open(page);
  await compose(page, UNNAMED);
  const text = await page.evaluate(() => window.__lab!.configuration());
  const ctx = await fresh(browser, info);
  const other = await ctx.newPage();
  await open(other);
  await other.getByTestId("compose").click();
  await other.getByTestId("configuration-document").locator("> summary").click();
  const was = await other.evaluate(() => window.__lab!.reader.config.effectiveHash);
  const check = async (t: string) => {
    await other.getByTestId("configuration-file").setInputFiles({ name: "configuration.portable.json", mimeType: "application/json", buffer: Buffer.from(t) });
    await expect(other.getByTestId("configuration-text")).toHaveValue(t);
    await other.getByTestId("configuration-check").click();
    return other.getByTestId("configuration-result");
  };
  const ok = await check(text);
  await expect(ok).toHaveAttribute("data-ok", "true");
  await expect(other.getByTestId("report-reconstruction")).toHaveText("the requested configuration is rebuilt exactly as the document records"); // wording of F7
  await expect(other.getByTestId("report-dependencies")).toHaveText("preset:magnified-pane embedded, local copy same; preset:phrase embedded, local copy same; fragment:legacy-focus-sentence embedded, local copy absent; fragment:legacy-navigation-sentence embedded, local copy absent");
  await expect(other.getByTestId("report-identities")).toContainText("requested");
  await expect(other.getByTestId("report-identities")).not.toContainText("(recorded ");
  // Tampered: an embedded preset changed after export.
  const tampered = JSON.parse(text);
  tampered.spec.presets.phrase.spec.settings["focus.unit"] = "word";
  await expect(await check(JSON.stringify(tampered))).toHaveAttribute("data-ok", "false");
  await expect(other.getByTestId("configuration-problems")).toContainText("the embedded preset:phrase does not match the digest recorded at export");
  // A version this engine does not read.
  await expect(await check(JSON.stringify({ ...JSON.parse(text), apiVersion: "reading.local/v9" }))).toHaveAttribute("data-ok", "false");
  await expect(other.getByTestId("report-format")).toContainText('not read: version "reading.local/v9" is not one this engine reads');
  await other.getByTestId("configuration-apply").click();
  await expect(other.getByTestId("configuration-result")).toHaveAttribute("data-ok", "false");
  expect(await other.evaluate(() => window.__lab!.reader.config.effectiveHash), "refused documents change nothing").toBe(was);
  // The good one applies.
  await check(text);
  await other.getByTestId("configuration-apply").click();
  await other.waitForFunction(() => document.querySelector('[data-region="coming-up"]'));
  await ctx.close();
});

test("a configuration whose presets exist nowhere on this device runs from its document; a missing document is reported, not silently dropped", async ({ page }) => {
  await open(page);
  await compose(page, UNNAMED);
  const doc = await configuration(page);
  // Rename the base preset to one this lab does not have, as a hand-written document would: no records, no provenance.
  const own = doc.spec.presets["magnified-pane"];
  delete doc.spec.presets["magnified-pane"];
  delete own.metadata.upgradedFrom;
  own.metadata.id = "my-own-style";
  own.metadata.name = "My own style";
  doc.spec.presets["my-own-style"] = own;
  delete doc.spec.originals["magnified-pane"];
  delete doc.spec.recorded;
  delete doc.spec.requested;
  doc.spec.composition.base = { preset: "my-own-style", digest: await page.evaluate((d) => window.__lab!.core.canonicalHash(d), own) };
  doc.metadata.name = "My own style";
  expect(await page.evaluate((t) => window.__lab!.importConfiguration(t), JSON.stringify(doc))).toEqual([]);
  await settle(page);
  expect(await regionIds(page)).toEqual(["coming-up", "pane", "text"]);
  expect(await page.evaluate(() => window.__lab!.reader.session.state.activeConfiguration)).toMatch(/^document-/);
  await expect(page.getByTestId("mode")).toContainText("My own style (document)");
  // The stored document is removed behind the lab's back: on reload the reader says so and opens with a shipped style.
  await page.evaluate(() => localStorage.removeItem("rf.documents"));
  await page.reload();
  await page.waitForFunction(() => Boolean(window.__lab?.reader));
  await expect(page.getByTestId("restore-problems")).toContainText("is no longer kept on this device");
  expect(await page.evaluate(() => window.__lab!.reader.session.state.activeConfiguration)).toBe("conventional");
});

test("a surface document is saved as a file and loaded in another profile with the same identity, apart from any configuration", async ({ page, browser }, info) => {
  await open(page);
  await page.getByTestId("surfaces").click();
  await page.getByTestId("surface-from").selectOption("immersive");
  const doc = JSON.parse(await page.getByTestId("surface-text").inputValue());
  doc.metadata.id = "my-strip";
  await page.getByTestId("surface-text").fill(JSON.stringify(doc, null, 2));
  const text = await downloaded(page, () => page.getByTestId("surface-save").click());
  expect(JSON.parse(text).metadata.id).toBe("my-strip");
  const ctx = await fresh(browser, info);
  const other = await ctx.newPage();
  await open(other);
  const before = (await configuration(other)).spec.recorded.identities;
  await other.getByTestId("surfaces").click();
  await other.getByTestId("surface-file").setInputFiles({ name: "my-strip.surface.json", mimeType: "application/json", buffer: Buffer.from(text) });
  await expect(other.getByTestId("surface-text")).toHaveValue(text);
  await other.getByTestId("surface-check").click();
  const want = await other.evaluate((t) => window.__lab!.core.surfaceIdentity(window.__lab!.core.loadSurface(JSON.parse(t))), text);
  await expect(other.getByTestId("surface-result")).toContainText(`my-strip v${want.version}, ${want.hash.slice(0, 12)}`);
  expect((await configuration(other)).spec.recorded.identities, "a surface document is not part of the configuration").toEqual(before);
  await ctx.close();
});

test("integrated: an imported configuration no mode has, on the immersive surface: its regions, two-sentence advances at its speed, a letter bound to Next, Play by a control and Pause by a key; the session replays", async ({ page, browser }, info) => {
  await open(page);
  await compose(page, UNNAMED);
  const text = await page.evaluate(() => window.__lab!.configuration());
  const ctx = await fresh(browser, info);
  const p = await ctx.newPage();
  await open(p, "immersive");
  expect(await p.evaluate((t) => window.__lab!.importConfiguration(t), text)).toEqual([]);
  await settle(p);
  // Start away from the beginning, at a sentence of at least eight words.
  await p.evaluate(() => {
    const r = window.__lab!.reader;
    const { sentence, word } = r.session.ctx.layers;
    const long = sentence!.spans.filter((s) => word!.spans.filter((w) => w.start >= s.start && w.end <= s.end).length >= 8);
    r.dispatch({ type: "nav.goto", payload: { start: long[40]!.start } });
  });
  await settle(p);
  // Presentation: the focus magnified in the pane, only what comes next in the region at the end.
  const focus = await p.evaluate(() => window.__lab!.reader.describe().focusText!);
  expect(squash(await regionText(p, "pane"))).toBe(squash(focus));
  const coming = await regionText(p, "coming-up");
  expect(coming.length).toBeGreaterThan(10);
  expect(coming).not.toContain(squash(focus));
  // Interaction: the letter moves one sentence (the manual step), journalled as that key.
  const sentences = await p.evaluate(() => window.__lab!.reader.session.ctx.layers.sentence!.spans.map((s) => [s.start, s.end] as [number, number]));
  const at = () => p.evaluate(() => window.__lab!.reader.session.state.progress.start);
  const index = (pos: number) => sentences.findIndex(([s, e]) => pos >= s && pos < e);
  const s0 = index(await at());
  await p.getByTestId("reader").focus();
  await p.keyboard.press("j");
  await settle(p);
  expect(index(await at())).toBe(s0 + 1);
  expect(squash(await regionText(p, "pane")).startsWith(squash(coming).slice(0, 20)), "what was coming up is now the focus").toBe(true);
  // Controls: Play on the revealed bars; movement and timing: advances of two sentences.
  await p.getByTestId("std-reveal").click();
  await p.getByTestId("std-playpause").click();
  await settle(p);
  expect(await p.evaluate(() => window.__lab!.reader.playback)).toBe("playing");
  await run(p, 40_000);
  await p.getByTestId("reader").focus();
  await p.keyboard.press("Space");
  expect(await p.evaluate(() => window.__lab!.reader.playback)).toBe("paused");
  const journal = await p.evaluate(() => window.__lab!.reader.session.journal.entries.filter((e: JournalEntry): e is ActionEntry => e.kind === "action").map((e) => ({
    type: e.action.type, by: e.source.kind === "input" ? e.source.trigger : e.source.kind,
    interval: e.source.kind === "timeline" ? (e.source as unknown as { plan: { interval: [number, number] } }).plan.interval : null,
  })));
  expect(journal.filter((e) => e.by !== "timeline" && e.type !== "nav.goto" && e.type !== "mode.switch").map((e) => `${e.type} ${e.by}`)).toEqual(["nav.next key.j", "playback.resume control.playPause", "playback.pause key.Space"]);
  const advances = journal.filter((e) => e.by === "timeline");
  expect(advances.length).toBeGreaterThanOrEqual(2);
  for (const a of advances) {
    // Each advance traverses two whole sentences (or stops at a cut the coverage rule makes, never more than two).
    const [s, e] = a.interval!;
    const covered = sentences.filter(([x, y]) => x >= s && y <= e).length;
    expect(covered, JSON.stringify(a)).toBeLessThanOrEqual(2);
    expect(index(s)).toBeGreaterThanOrEqual(0);
  }
  expect(advances.some((a) => sentences.filter(([x, y]) => x >= a.interval![0] && y <= a.interval![1]).length === 2), "two-sentence advances happen").toBe(true);
  // Timing: the speed of the document, 260 wpm, is what ran.
  expect(await p.evaluate(() => window.__lab!.reader.config.effective.spec.timing.params.wpm)).toBe(260);
  // O31 §3 (F10): the actual durations, against intervals calculated here from the declared policy timing.wpm@2:
  // d = 60 000 × N / wpm + a pause at every sentence and paragraph end e with p₀ < e ≤ p₁; dwell = max(d, minDwellMs, one
  // word's time when the interval holds readable text), N = the words that start inside [p₀, p₁) (r3-spec 04 §3). N and
  // the ends are counted here from the segmentation layers, not taken from the plan.
  const timed = await p.evaluate(() => {
    const r = window.__lab!.reader;
    const { word, sentence, paragraph } = r.session.ctx.layers;
    return {
      params: r.config.effective.spec.timing.params as Record<string, unknown>,
      words: word!.spans.map((w) => w.start), sentenceEnds: sentence!.spans.map((x) => x.end), paragraphEnds: (paragraph?.spans ?? []).map((x) => x.end),
      text: r.session.ctx.doc.text,
      fired: r.session.journal.entries.filter((e: JournalEntry): e is ActionEntry => e.kind === "action" && e.source.kind === "timeline").map((e) => {
        const src = e.source as unknown as { startedAt: number; continuedFrom?: unknown; plan: { interval: [number, number]; dwellMs: number; wpm: number; basis: { quantity: number } } };
        return { t: e.t, startedAt: src.startedAt, continued: src.continuedFrom !== undefined, ...src.plan };
      }),
    };
  });
  expect(timed.params).toMatchObject({ wpm: 260 });
  expect(timed.params.rate ?? "base+delays", "the rule above is the base+delays rate").toBe("base+delays");
  const pause = (name: string) => Number(timed.params[name] ?? 0);
  expect([pause("sentencePauseMs"), pause("paragraphPauseMs")], "the pauses this configuration sets").toEqual([150, 400]);
  let withPause = 0;
  for (const f of timed.fired) {
    const [s, e] = f.interval;
    const n = timed.words.filter((w) => w >= s && w < e).length;
    const inside = (ends: number[]) => ends.filter((x) => x > s && x <= e).length;
    const readable = /\S/u.test([...timed.text].slice(s, e).join(""));
    const d = (60_000 * n) / 260 + inside(timed.sentenceEnds) * pause("sentencePauseMs") + inside(timed.paragraphEnds) * pause("paragraphPauseMs");
    const expected = Math.max(d, pause("minDwellMs"), readable ? 60_000 / 260 : 0);
    if (inside(timed.sentenceEnds) > 0 && expected === d) withPause++;
    expect(f.basis.quantity, `words in ${s}–${e}`).toBe(n);
    expect(f.wpm).toBe(260);
    expect(f.dwellMs, `dwell of ${s}–${e} (${n} words)`).toBeCloseTo(expected, 6);
    if (!f.continued) {
      // What actually elapsed on the session clock: at least the dwell, and within one 100 ms step of the fake clock.
      expect(f.t - f.startedAt).toBeGreaterThanOrEqual(f.dwellMs);
      expect(f.t - f.startedAt).toBeLessThan(f.dwellMs + 100 + 1);
    }
  }
  expect(timed.fired.filter((f) => !f.continued).length, "advances whose whole dwell was observed").toBeGreaterThanOrEqual(2);
  expect(withPause, "advances whose dwell includes a sentence pause").toBeGreaterThanOrEqual(1);
  const replay = await p.evaluate(async () => {
    const lab = window.__lab!;
    const x = await lab.exports();
    const m = JSON.parse(x.manifest);
    const r = lab.core.replayJournal(lab.core.journalFromJsonl(x.journal), lab.core.replayContext(m, lab.reader.session.ctx.doc, lab.reader.session.ctx.layers), { configurations: lab.core.manifestModes(m) });
    return { refused: r.refused ?? false, divergences: r.divergences.length, surface: m.surface?.id ?? null };
  });
  expect(replay).toEqual({ refused: false, divergences: 0, surface: "immersive" });
  await ctx.close();
});

test("F1–F3: an imported configuration's regions are the document's; the presentation applies twice; the standard reader shows it as its own mix and resets to its style", async ({ page, browser }, info) => {
  await open(page);
  await compose(page, UNNAMED);
  const text = await page.evaluate(() => window.__lab!.configuration());
  const ctx = await fresh(browser, info);
  const other = await ctx.newPage();
  await open(other);
  expect(await other.evaluate((t) => window.__lab!.importConfiguration(t), text)).toEqual([]);
  await settle(other);
  // F1: the region came from the document, not from this session, and the session cannot remove what it did not add.
  await other.getByTestId("compose").click();
  await other.getByTestId("regions").locator("> summary").click();
  // The panel resolves the running configuration on its own (asynchronously): wait for it, as a reader would.
  await expect(other.getByTestId("region-coming-up").locator("> summary")).toContainText("from the configuration document", { timeout: 20_000 });
  await expect(other.getByTestId("region-coming-up").locator("> summary")).not.toContainText("this session");
  await expect(other.getByTestId("remove-region-coming-up")).toHaveCount(0);
  // F2: the current presentation applied, then the current presentation again: a free id is offered, and it applies.
  await other.getByTestId("presentation-document").locator("> summary").click();
  await other.getByTestId("presentation-current").click();
  await expect(other.getByTestId("presentation-text")).toHaveValue(/"id": "presentation"/);
  await other.getByTestId("presentation-apply").click();
  await expect(other.getByTestId("presentation-result")).toHaveAttribute("data-ok", "true");
  await expect(other.getByTestId("presentation-result")).toContainText("Applied.", { timeout: 30_000 }); // apply re-exports and re-resolves; slow in WebKit
  await settle(other);
  await other.getByTestId("presentation-current").click();
  await expect(other.getByTestId("presentation-text")).toHaveValue(/"id": "presentation-2"/);
  await other.getByTestId("presentation-apply").click();
  await expect(other.getByTestId("presentation-result")).toHaveAttribute("data-ok", "true");
  await expect(other.getByTestId("presentation-result")).toContainText("Applied.", { timeout: 30_000 }); // apply re-exports and re-resolves; slow in WebKit
  await settle(other);
  expect(await regionIds(other)).toEqual(["coming-up", "pane", "text"]);
  // F3: on the standard surface the configuration is the reader's own mix, its parts are not offered one at a time,
  // and Reset all returns to the style it is based on.
  await other.goto("/?ui=standard&clock=fake&doc=alice");
  await other.waitForFunction(() => Boolean(window.__lab?.reader && window.__lab.clock));
  await settle(other);
  await other.getByTestId("std-settings").click();
  expect(await other.getByTestId("std-style").evaluate((s: HTMLSelectElement) => s.selectedOptions[0]?.textContent)).toBe("Your own mix");
  await other.getByTestId("std-customise").click();
  await expect(other.getByTestId("std-from-file")).toBeVisible();
  await expect(other.getByTestId("std-compose-presentation")).toBeDisabled();
  await expect(other.getByTestId("std-reset-all")).toBeEnabled();
  await other.getByTestId("std-reset-all").click();
  await expect(other.getByTestId("std-reset-all")).toBeDisabled();
  await settle(other);
  const reset = await configuration(other);
  expect(reset.spec.composition.base.preset).toBe("magnified-pane");
  expect(reset.spec.composition.fragments).toEqual([]);
  expect(reset.spec.composition.set).toEqual({});
  await ctx.close();
});

test("O31 §3 (F10): personal preferences set in the laboratory stay out of an exported configuration; explicit composition overrides stay in", async ({ page }) => {
  await open(page);
  // Overrides on paths the person's controls do not set, so that both can be seen at once.
  await compose(page, { base: "phrase", settings: { "typography.lineHeight": 1.8, "typography.letterSpacingEm": 0.05, "timing[timing.wpm@2].wpm": 260 } });
  const before = await configuration(page);
  // The person's own text size, width and speed, set with the laboratory's controls.
  await page.getByTestId("font-size").selectOption("28");
  await page.waitForFunction(() => window.__lab!.reader.config.effective.spec.presentation.typography.fontSizePx === 28);
  await page.getByTestId("text-width").selectOption("narrow");
  await page.waitForFunction(() => window.__lab!.reader.config.effective.spec.presentation.layout.params.maxLineLengthCh === 50);
  await page.getByTestId("wpm").selectOption("400");
  await settle(page);
  const doc = await configuration(page);
  // The composition's own overrides are carried, in what it sets and in the request it records.
  expect(doc.spec.composition.set).toMatchObject({ "typography.lineHeight": 1.8, "typography.letterSpacingEm": 0.05, "timing[timing.wpm@2].wpm": 260 });
  expect(doc.spec.requested).toMatchObject({ "typography.lineHeight": 1.8, "typography.letterSpacingEm": 0.05, "timing[timing.wpm@2].wpm": 260 });
  // And they ran beside the person's values.
  expect(await page.evaluate(() => window.__lab!.reader.config.effective.spec.presentation.typography.lineHeight)).toBe(1.8);
  // The person's values are nowhere in the document, and it has no place for a person layer.
  const values = (o: unknown): unknown[] => (o && typeof o === "object" ? Object.values(o).flatMap(values) : [o]);
  const own = { ...doc.spec.composition.set, ...doc.spec.requested } as Record<string, unknown>;
  expect(own["typography.fontSizePx"]).not.toBe(28);
  expect(own["layout[layout.paginated@1].maxLineLengthCh"]).not.toBe(50);
  expect(Object.entries(own).filter(([k, v]) => /wpm\]?\.wpm$|\.wpm$/.test(k) && v === 400)).toEqual([]);
  expect(Object.keys(doc.spec)).not.toContain("person");
  expect(values(doc.spec.composition).includes(400)).toBe(false);
  // P3-6: the whole portable composition is what it was before the person's values were set.
  const portable = (d: typeof doc) => ({ composition: d.spec.composition, presets: d.spec.presets, fragments: d.spec.fragments, requested: d.spec.requested, composed: d.spec.recorded?.identities.composition, ownRequest: d.spec.recorded?.identities.ownRequest });
  expect(portable(doc)).toEqual(portable(before));
});

test("O31 §3: stored documents of the wrong shape, a malformed record or a full storage never stop the reader, are reported, and are left as they were", async ({ page }) => {
  test.setTimeout(300_000); // about ten page loads and three imports in sequence; WebKit needs more than the default
  await open(page);
  await compose(page, { base: "phrase" });
  const other = await page.evaluate(() => window.__lab!.configuration());
  await compose(page, UNNAMED);
  const docText = await page.evaluate(() => window.__lab!.configuration());
  expect(await page.evaluate((t) => window.__lab!.importConfiguration(t), docText)).toEqual([]);
  await settle(page);
  await storedAsDocument(page);
  const good = await page.evaluate(() => localStorage.getItem("rf.documents")!);
  const id = Object.keys(JSON.parse(good))[0]!;
  const reload = async () => {
    await page.reload();
    await page.waitForFunction(() => Boolean(window.__lab?.reader && window.__lab.clock), undefined, { timeout: 60_000 });
    await settle(page);
  };
  // A malformed record beside the good one: the good one runs, the bad one is reported and kept as it was.
  const withBad = JSON.stringify({ ...JSON.parse(good), "doc-bad": { kind: "Something" } });
  await page.evaluate((v) => localStorage.setItem("rf.documents", v), withBad);
  await reload();
  expect(await page.evaluate(() => window.__lab!.reader.session.state.activeConfiguration)).toMatch(/^document-/);
  await expect(page.getByTestId("restore-problems")).toContainText('"doc-bad" is malformed');
  expect(await page.evaluate(() => localStorage.getItem("rf.documents"))).toBe(withBad);
  // The referenced record itself malformed: reported as such, a shipped style meanwhile, nothing erased.
  const brokenRef = JSON.stringify({ [id]: { broken: true } });
  await page.evaluate((v) => localStorage.setItem("rf.documents", v), brokenRef);
  await reload();
  expect(await page.evaluate(() => window.__lab!.reader.session.state.activeConfiguration)).toBe("magnified-pane");
  await expect(page.getByTestId("restore-problems")).toContainText("is kept but malformed"); // the fallback is the shipped style it is based on
  // A collection that is not a collection: the reader starts (with the style it fell back to above), says why, and the
  // value is untouched. (After a fallback the lab keeps the style it fell back to as the session's composition.)
  for (const bad of ["null", "[]", "5", '"text"', "{not json"]) {
    await page.evaluate((b) => localStorage.setItem("rf.documents", b), bad);
    await reload();
    expect(await page.evaluate(() => window.__lab!.reader.session.state.activeConfiguration), bad).toBe("magnified-pane");
    await expect(page.getByTestId("restore-problems"), bad).toContainText("Stored configuration documents could not be used");
    expect(await page.evaluate(() => localStorage.getItem("rf.documents")), bad).toBe(bad);
  }
  // The standard reader says so in its own words, where it is seen, without engine identifiers (F5): the document
  // is adopted again, its record then broken, and the standard reader opened.
  await page.evaluate((v) => localStorage.setItem("rf.documents", v), good);
  await reload();
  expect(await page.evaluate((t) => window.__lab!.importConfiguration(t), docText)).toEqual([]);
  await settle(page);
  await storedAsDocument(page);
  await page.evaluate((v) => localStorage.setItem("rf.documents", v), brokenRef);
  await page.goto("/?ui=standard&clock=fake&doc=alice");
  await page.waitForFunction(() => Boolean(window.__lab?.reader && window.__lab.clock));
  await expect(page.getByTestId("std-restore-notice")).toContainText("could not be restored on this device");
  await expect(page.getByTestId("std-restore-notice")).not.toContainText("doc-");
  await page.getByTestId("std-restore-dismiss").click();
  await expect(page.getByTestId("std-restore-notice")).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem("rf.documents"))).toBe(brokenRef);
  // Storage full while applying another configuration: the failure is shown, what was kept is unchanged, the reader too.
  await page.evaluate((v) => localStorage.setItem("rf.documents", v), withBad);
  await page.goto("/?ui=lab&clock=fake&doc=alice");
  await page.waitForFunction(() => Boolean(window.__lab?.reader && window.__lab.clock));
  await settle(page);
  const running = await page.evaluate(() => window.__lab!.reader.config.effectiveHash);
  await page.evaluate(() => {
    const set = Storage.prototype.setItem;
    (window as unknown as { __realSetItem: typeof set }).__realSetItem = set;
    Storage.prototype.setItem = function (k: string, v: string) {
      if (k === "rf.documents") throw new DOMException("full", "QuotaExceededError");
      return set.call(this, k, v);
    };
  });
  await page.getByTestId("compose").click();
  await page.getByTestId("configuration-document").locator("> summary").click();
  await page.getByTestId("configuration-text").fill(other);
  await page.getByTestId("configuration-apply").click();
  await expect(page.getByTestId("configuration-problems")).toContainText("could not be kept on this device");
  expect(await page.evaluate(() => localStorage.getItem("rf.documents"))).toBe(withBad);
  expect(await page.evaluate(() => window.__lab!.reader.config.effectiveHash)).toBe(running);
  // Storage works again before the page is left (WebKit did not close a page whose storage still refused writes).
  await page.evaluate(() => { Storage.prototype.setItem = (window as unknown as { __realSetItem: Storage["setItem"] }).__realSetItem; });
  await page.goto("about:blank");
});

test("O31 §2: a configuration that differs from the record of its export is a valid import, adopted only once its differences are accepted", async ({ page }) => {
  await open(page);
  await compose(page, UNNAMED);
  const doc = await configuration(page);
  await compose(page, { base: "conventional" });
  doc.spec.requested["focus.count"] = 3; // the record no longer matches what the document rebuilds
  await page.getByTestId("compose").click();
  await page.getByTestId("configuration-document").locator("> summary").click();
  await page.getByTestId("configuration-text").fill(JSON.stringify(doc));
  await page.getByTestId("configuration-check").click();
  await expect(page.getByTestId("report-restoration")).toHaveAttribute("data-status", "differs");
  await expect(page.getByTestId("configuration-scope")).toContainText("not who made it");
  const before = await page.evaluate(() => window.__lab!.reader.config.effectiveHash);
  await page.getByTestId("configuration-apply").click();
  await expect(page.getByTestId("configuration-problems")).toContainText("Accept the differences");
  expect(await page.evaluate(() => window.__lab!.reader.config.effectiveHash), "not adopted without acceptance").toBe(before);
  expect(await page.evaluate((t) => window.__lab!.importConfiguration(t), JSON.stringify(doc))).toEqual(["differs from its record: adopting it needs explicit acceptance"]);
  await page.getByTestId("configuration-accept").check();
  await page.getByTestId("configuration-apply").click();
  await page.waitForFunction((h) => window.__lab!.reader.config.effectiveHash !== h, before, { timeout: 30_000 });
  await settle(page);
  expect(await regionIds(page)).toEqual(["coming-up", "pane", "text"]);
  // The acceptance is kept with the document: it still runs after a reload.
  await storedAsDocument(page);
  await page.reload();
  await page.waitForFunction(() => Boolean(window.__lab?.reader && window.__lab.clock));
  await settle(page);
  expect(await page.evaluate(() => window.__lab!.reader.session.state.activeConfiguration)).toMatch(/^document-/);
  // P2-4: when the acceptance is no longer kept, the document is not adopted at start, and the standard
  // reader says so in its own words.
  await page.evaluate(() => localStorage.removeItem("rf.documents.accepted"));
  await page.goto("/?ui=standard&clock=fake&doc=alice");
  await page.waitForFunction(() => Boolean(window.__lab?.reader && window.__lab.clock));
  await expect(page.getByTestId("std-restore-notice")).toContainText("cannot be used on this device just now");
  await expect(page.getByTestId("std-restore-notice")).not.toContainText("doc-");
  await page.goto("/?ui=lab&clock=fake&doc=alice");
  await page.waitForFunction(() => Boolean(window.__lab?.reader && window.__lab.clock));
  await settle(page);
  // A verified export needs no acceptance.
  const clean = await page.evaluate(() => window.__lab!.configuration());
  expect(await page.evaluate((t) => window.__lab!.importConfiguration(t), clean)).toEqual([]);
});

test("closure P2-2: an acceptance ticked for one document is not carried to another", async ({ page }) => {
  await open(page);
  await compose(page, UNNAMED);
  const a = await configuration(page);
  await compose(page, { base: "conventional" });
  const b = structuredClone(a);
  a.spec.requested["focus.count"] = 3;
  b.spec.requested["focus.count"] = 4;
  await page.getByTestId("compose").click();
  await page.getByTestId("configuration-document").locator("> summary").click();
  await page.getByTestId("configuration-text").fill(JSON.stringify(a));
  await page.getByTestId("configuration-check").click();
  await expect(page.getByTestId("report-restoration")).toHaveAttribute("data-status", "differs");
  await page.getByTestId("configuration-accept").check();
  // Another differing document arrives from a file: the tick does not apply to it.
  await page.getByTestId("configuration-file").setInputFiles({ name: "b.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(b)) });
  await expect(page.getByTestId("configuration-text")).toHaveValue(JSON.stringify(b));
  const before = await page.evaluate(() => window.__lab!.reader.config.effectiveHash);
  await page.getByTestId("configuration-apply").click();
  await expect(page.getByTestId("configuration-problems")).toContainText("Accept the differences");
  expect(await page.evaluate(() => window.__lab!.reader.config.effectiveHash)).toBe(before);
  expect(await page.evaluate(() => localStorage.getItem("rf.documents.accepted"))).toBeNull();
  await expect(page.getByTestId("configuration-accept")).not.toBeChecked();
});

test("closure P1-1, P2-1, P3-12, P3-15: what cannot be used at start is kept as it was, across reloads", async ({ page }) => {
  test.setTimeout(300_000);
  await open(page);
  await compose(page, UNNAMED);
  const docText = await page.evaluate(() => window.__lab!.configuration());
  expect(await page.evaluate((t) => window.__lab!.importConfiguration(t), docText)).toEqual([]);
  await settle(page);
  await storedAsDocument(page);
  const prefs = JSON.parse(await page.evaluate(() => localStorage.getItem("rf.prefs")!));
  const preset = { id: "mine", name: "Mine", composition: prefs.composition, savedHash: "x", savedDevice: "desktop", savedAt: "2026-12-15T00:00:00Z" };
  await page.evaluate((v) => localStorage.setItem("rf.customPresets", v), JSON.stringify([preset]));
  const good = await page.evaluate(() => localStorage.getItem("rf.documents")!);
  // The documents become unreadable: the session composition and the preset that run from one are kept, twice over.
  await page.evaluate(() => localStorage.setItem("rf.documents", "null"));
  for (let i = 0; i < 2; i++) {
    await reloadLab(page);
    await expect(page.getByTestId("restore-problems")).toContainText('Your preset "Mine" is kept but cannot be used');
    expect(JSON.parse(await page.evaluate(() => localStorage.getItem("rf.customPresets")!))).toEqual([preset]);
    expect(JSON.parse(await page.evaluate(() => localStorage.getItem("rf.prefs")!)).composition).toEqual(prefs.composition);
  }
  // A new document cannot be kept over a collection that cannot be read; the collection stays as it is.
  const refused = await page.evaluate((t) => window.__lab!.importConfiguration(t), docText);
  expect(refused.join(" ")).toContain("not overwritten");
  expect(await page.evaluate(() => localStorage.getItem("rf.documents"))).toBe("null");
  // Once the documents are readable again, the kept request runs again.
  await page.evaluate((v) => localStorage.setItem("rf.documents", v), good);
  await reloadLab(page);
  expect(await page.evaluate(() => window.__lab!.reader.session.state.activeConfiguration)).toMatch(/^document-/);
  // Saved presets that are not a list: reported, the lab starts, and the value stays until a preset is saved.
  await page.evaluate(() => localStorage.setItem("rf.customPresets", "{not a list"));
  await reloadLab(page);
  await expect(page.getByTestId("restore-problems")).toContainText("saved presets could not be read");
  expect(await page.evaluate(() => localStorage.getItem("rf.customPresets"))).toBe("{not a list");
  await page.goto("about:blank");
});
