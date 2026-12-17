// R3.3 in real browser engines (O28 §2, §7, §9; r3-spec 05 §2–§3, 04 §4): reading decisions that compose into
// presentations no shipped mode has. Expected visibility comes from an oracle here that looks at every word's boxes,
// never from the renderer's own measurement. Browser automation with a fake clock: no device, display or reader.
// R33_SHOTS=<dir> also writes the screenshots.
import { existsSync } from "node:fs";
import type { ActionEntry, Composition, JournalEntry } from "@reader/core";
import { expect, type Page, test } from "@playwright/test";

test.describe.configure({ timeout: 120_000 });

type Settings = NonNullable<Composition["settings"]>;
const settle = (page: Page) => page.evaluate(() => window.__lab!.reader.settled());
async function open(page: Page, width = 1000, doc = "alice") {
  await page.setViewportSize({ width, height: 700 });
  await page.goto(`/?ui=lab&clock=fake&doc=${doc}`);
  await page.waitForFunction((d) => window.__lab?.reader.session.ctx.doc.docId === d && Boolean(window.__lab.clock), doc, { timeout: 60_000 });
  await settle(page);
}
async function compose(page: Page, composition: Composition) {
  expect(await page.evaluate((c) => window.__lab!.compose(c), composition), JSON.stringify(composition)).toBe(true);
  await settle(page);
}
/** Go to the nth sentence of at least `min` words, away from the start of the book. */
const goto = (page: Page, n = 60, min = 8) => page.evaluate(([k, m]) => {
  const r = window.__lab!.reader;
  const { sentence, word } = r.session.ctx.layers;
  const long = sentence!.spans.filter((s) => word!.spans.filter((w) => w.start >= s.start && w.end <= s.end).length >= m!);
  r.dispatch({ type: "nav.goto", payload: { start: long[k!]!.start } });
}, [n, min]);
const run = (page: Page, ms: number, step = 100) => page.evaluate(async ([total, s]) => {
  for (let t = 0; t < total!; t += s!) {
    window.__lab!.clock!.advance(s!);
    await new Promise((r) => requestAnimationFrame(() => r(null)));
  }
}, [ms, step]);

/** The words of a region that a person could see: every client rect of the word inside the region and the reading area, to half a pixel (ADR-014). */
const seen = (page: Page) => page.evaluate(() => {
  const r = window.__lab!.reader;
  const words = r.session.ctx.layers.word!.spans;
  const host = document.querySelector(".rf-host")!.getBoundingClientRect();
  const out: Record<string, { oracle: number[]; reported: number[] }> = {};
  const surfaces = (r as unknown as { layout: { drawn: Array<{ id: string; box: HTMLElement; projection: { rangeFor(s: object): Range | null } | null; fragment: { rangeFor(s: object): Range | null } | null; selected: Array<{ start: number; end: number }> }> } }).layout.drawn;
  for (const d of surfaces) {
    const b = d.box.getBoundingClientRect();
    const box = { l: Math.max(b.left, host.left), r: Math.min(b.right, host.right), t: Math.max(b.top, host.top), b: Math.min(b.bottom, host.bottom) };
    const oracle: number[] = [];
    words.forEach((w, i) => {
      if (!d.selected.some((s) => w.start >= s.start && w.end <= s.end)) return;
      const rs = [...((d.projection ?? d.fragment)!.rangeFor(w)?.getClientRects() ?? [])].filter((q) => q.width > 0);
      if (rs.length && rs.every((q) => q.left >= box.l - 0.5 && q.right <= box.r + 0.5 && q.top >= box.t - 0.5 && q.bottom <= box.b + 0.5)) oracle.push(i);
    });
    const spans = r.describe().regions.find((x) => x.id === d.id)!.visible;
    const reported = words.flatMap((w, i) => (spans.some(([s, e]) => w.start >= s && w.end <= e) ? [i] : []));
    out[d.id] = { oracle, reported };
  }
  return out;
});
const honest = async (page: Page, what: string) => {
  const s = await seen(page);
  for (const [id, x] of Object.entries(s)) expect(x.reported, `${what}: region ${id} reports exactly the words that are visible`).toEqual(x.oracle);
  return s;
};
const boxes = (page: Page) => page.evaluate(() => Object.fromEntries([...document.querySelectorAll<HTMLElement>(".rf-region")].map((e) => {
  const b = e.getBoundingClientRect();
  return [e.dataset.region!, { x: b.x, y: b.y, w: b.width, h: b.height, font: parseFloat(getComputedStyle(e).fontSize), hidden: e.getAttribute("aria-hidden"), role: e.getAttribute("role"), label: e.getAttribute("aria-label"), text: e.innerText.trim().slice(0, 4000) }];
})));
const state = (page: Page) => page.evaluate(() => {
  const r = window.__lab!.reader;
  const d = r.describe();
  return {
    progress: r.session.state.progress.start, intent: r.session.state.intent, focus: d.focusText!, inhibitions: r.session.inhibitions.map((i) => `${i.kind}:${i.source}`),
    advances: r.session.journal.entries.filter((e: JournalEntry): e is ActionEntry => e.kind === "action" && e.source.kind === "timeline").map((e) => (e.source as unknown as { plan: { interval: [number, number]; coverage: { status: string; assessedBy: string | null } } }).plan),
  };
});
/** The running session replays with nothing to report. */
const replays = (page: Page) => page.evaluate(async () => {
  const lab = window.__lab!;
  const x = await lab.exports();
  const m = JSON.parse(x.manifest);
  const j = lab.core.journalFromJsonl(x.journal);
  const ctx = lab.core.replayContext(m, lab.reader.session.ctx.doc, lab.reader.session.ctx.layers);
  const r = lab.core.replayJournal(j, ctx, { configurations: lab.core.manifestModes(m) });
  return { refused: r.refused ?? false, divergences: r.divergences.length, problems: r.problems };
});
const shot = async (page: Page, name: string, browser: string) => {
  if (process.env.R33_SHOTS) await page.locator(".rf-host").screenshot({ path: `${process.env.R33_SHOTS}/${name}-${browser}.png` });
};
const squash = (s: string) => s.replace(/\s+/g, " ").trim();

const UPCOMING: Settings = { "context.layer": "sentence", "context.before": 0, "context.after": 2, "context.direction": "upcoming", "context.includeFocus": false };

test("a magnified sentence beside only what comes next: distinct text stays readable to assistive technology", async ({ page, browserName }) => {
  await open(page);
  await compose(page, { base: "magnified-pane", focus: "sentence", navigation: "sentence", settings: {
    ...UPCOMING, "regions.text.visibility": "hidden", "regions.pane.typography.scale": 1.5, "regions.pane.overflow": "scroll",
    "regions.extra.scope": "context", "regions.extra.placement": "end", "regions.extra.sizeValue": 0.4, "regions.extra.typography.scale": 0.9,
  } });
  await goto(page);
  const b = await boxes(page);
  expect(Object.keys(b).sort()).toEqual(["extra", "pane"]);
  const s = await state(page);
  expect(squash(b.pane!.text)).toBe(squash(s.focus));
  expect(b.extra!.text.length).toBeGreaterThan(10);
  expect(squash(b.extra!.text)).not.toContain(squash(s.focus)); // exclusive, upcoming only
  expect(b.extra!.x).toBeGreaterThanOrEqual(b.pane!.x + b.pane!.w - 1);
  expect(b.pane!.font / b.extra!.font).toBeCloseTo(1.5 / 0.9, 2);
  // Neither holds the other's text, so neither is hidden; the side region is a labelled region.
  expect([b.pane!.hidden, b.extra!.hidden, b.extra!.role, b.extra!.label]).toEqual([null, null, "region", "Context"]);
  await expect(page.getByRole("region", { name: "Context", exact: true })).toBeVisible();
  await honest(page, "beside");
  await shot(page, "01-sentence-with-upcoming-beside", browserName);
  const next = squash(b.extra!.text);
  await page.evaluate(() => void window.__lab!.reader.dispatch({ type: "nav.next" }));
  expect(next.startsWith(squash((await state(page)).focus)), "what was upcoming is now the focus").toBe(true);
});

test("the same text at two magnifications, styled differently, with one set of links and one reading for assistive technology", async ({ page, browserName }) => {
  await open(page);
  await compose(page, { base: "phrase", settings: {
    "regions.text.flow": "scroll", "regions.text.emphasis": ["rest"], "regions.extra.scope": "document", "regions.extra.placement": "end", "regions.extra.sizeValue": 0.4,
    "regions.extra.typography.scale": 0.8, "regions.extra.typography.lineHeight": 1.2, "regions.extra.emphasis": ["focus"],
  } });
  await goto(page);
  const b = await boxes(page);
  expect(b.text!.font / b.extra!.font).toBeCloseTo(1 / 0.8, 2);
  expect([b.text!.hidden, b.extra!.hidden]).toEqual([null, "true"]);
  const focus = squash((await state(page)).focus);
  const drawn = await page.evaluate(() => {
    const where = (n: string) => [...new Set([...(CSS.highlights.get(n) ?? [])].map((r) => (r as Range).startContainer.parentElement!.closest<HTMLElement>(".rf-region")!.dataset.region))];
    const text = [...(CSS.highlights.get("rf-focus") ?? [])].map((r) => (r as Range).toString()).join("");
    return { focus: where("rf-focus"), rest: where("rf-rest"), text };
  });
  expect(squash(drawn.text)).toBe(focus);
  expect([drawn.focus, drawn.rest]).toEqual([["extra"], ["text"]]); // each region draws the rules it lists
  expect(await page.evaluate(() => document.querySelectorAll('[data-region="extra"] a.rf-link:not([tabindex="-1"])').length)).toBe(0);
  const s = await honest(page, "two magnifications");
  expect(s.text!.oracle.length).toBeGreaterThan(20);
  expect(s.extra!.oracle.length).toBeGreaterThan(20);
  await shot(page, "02-same-text-two-magnifications", browserName);
});

test("one region above, below, at the start and at the end of the text: placement and order change nothing else", async ({ page, browserName }) => {
  await open(page);
  let ownership: unknown = null;
  for (const [placement, is] of [
    ["before", (p: any, t: any) => p.y + p.h <= t.y + 1 && Math.abs(p.x - t.x) < 1],
    ["after", (p: any, t: any) => t.y + t.h <= p.y + 1 && Math.abs(p.x - t.x) < 1],
    ["start", (p: any, t: any) => p.x + p.w <= t.x + 1 && Math.abs(p.y - t.y) < 1],
    ["end", (p: any, t: any) => t.x + t.w <= p.x + 1 && Math.abs(p.y - t.y) < 1],
  ] as const) {
    await compose(page, { base: "magnified-pane", settings: { "regions.pane.placement": placement, "regions.pane.overflow": "scroll" } });
    await goto(page);
    const b = await boxes(page);
    expect(is(b.pane, b.text), `${placement}: ${JSON.stringify([b.pane, b.text].map((x) => ({ ...x, text: "" })))}`).toBe(true);
    const own = [b.pane!.hidden, b.text!.hidden, squash(b.pane!.text) === squash((await state(page)).focus)];
    ownership ??= own;
    expect(own, placement).toEqual(ownership);
    await honest(page, placement);
    await shot(page, `03-pane-${placement}`, browserName);
  }
});

test("pages and a magnified word together: the page map follows the smaller page, and playing never advances past what is shown", async ({ page, browserName }) => {
  await open(page);
  await compose(page, { base: "conventional", focus: "word", navigation: "word", settings: { "regions.extra.scope": "focus", "regions.extra.placement": "after", "regions.extra.typography.scale": 2, "regions.extra.sizeValue": 1 } });
  await goto(page, 10);
  const before = await state(page);
  const page0 = await page.evaluate(() => window.__lab!.reader.describe().layout as { pages: number });
  expect(page0.pages).toBeGreaterThan(50);
  expect((await boxes(page)).extra!.text).toBe(before.focus);
  await honest(page, "pages with a word below");
  await page.evaluate(() => void window.__lab!.reader.dispatch({ type: "playback.resume" }));
  await run(page, 4_000);
  const s = await state(page);
  expect(s.advances.length).toBeGreaterThan(5);
  expect(new Set(s.advances.map((p) => p.coverage.assessedBy))).toEqual(new Set(["visible-extents"]));
  expect((await boxes(page)).extra!.text).toBe(s.focus);
  await shot(page, "04-pages-with-word-below", browserName);
  expect(await replays(page)).toEqual({ refused: false, divergences: 0, problems: [] });
});

test("text that does not fit: cut, scrolled or shrunk, and the visible extent is what can be seen", async ({ page, browserName }) => {
  await open(page, 600);
  const long: Composition = { base: "magnified-pane", focus: "paragraph", navigation: "paragraph", settings: { "regions.text.visibility": "hidden", "regions.pane.typography.scale": 2.5 } };
  const toLongest = () => page.evaluate(() => {
    const r = window.__lab!.reader;
    const p = [...r.session.ctx.layers.paragraph!.spans].sort((a, b) => b.end - b.start - (a.end - a.start))[0]!;
    r.dispatch({ type: "nav.goto", payload: { start: p.start } });
  });
  const results: Record<string, { shown: number; font: number; scrolls: boolean }> = {};
  for (const overflow of ["clip", "scroll", "fit-shrink"]) {
    await compose(page, { ...long, settings: { ...long.settings, "regions.pane.overflow": overflow } });
    await toLongest();
    const s = await honest(page, overflow);
    const d = await page.evaluate(() => {
      const box = document.querySelector<HTMLElement>('[data-region="pane"]')!;
      const f = box.querySelector(".rf-fragment")!;
      box.scrollTop = 40;
      const scrolls = box.scrollTop > 0;
      box.scrollTop = 0;
      return { font: parseFloat(getComputedStyle(f).fontSize), scrolls };
    });
    results[overflow] = { shown: s.pane!.oracle.length, ...d };
    expect(s.pane!.oracle[0], `${overflow}: the beginning is never cut`).toBe(await page.evaluate(() => { const r = window.__lab!.reader; return r.session.ctx.layers.word!.spans.findIndex((w) => w.start >= r.session.state.progress.start); }));
    await shot(page, `05-overflow-${overflow}`, browserName);
  }
  expect([results.clip!.scrolls, results.scroll!.scrolls]).toEqual([false, true]);
  expect(results["fit-shrink"]!.font).toBeLessThan(results.clip!.font);
  expect(results["fit-shrink"]!.font).toBeGreaterThanOrEqual(12);
  expect(results["fit-shrink"]!.shown).toBeGreaterThan(results.clip!.shown);
});

test("combined coverage: a paragraph too long for its region advances in the parts that were shown, every word once; it replays", async ({ page }) => {
  await open(page, 600);
  await compose(page, { base: "rsvp-word", focus: "paragraph", navigation: "paragraph", settings: {
    "regions.text.visibility": "hidden", "regions.pane.typography.scale": 2.5, "regions.pane.overflow": "scroll", "progression.advance.unit": "paragraph", "timing[timing.wpm@2].wpm": 1200,
  } });
  await page.evaluate(() => {
    const r = window.__lab!.reader;
    const p = [...r.session.ctx.layers.paragraph!.spans].sort((a, b) => b.end - b.start - (a.end - a.start))[0]!;
    r.dispatch({ type: "nav.goto", payload: { start: p.start } });
    r.dispatch({ type: "playback.resume" });
  });
  // At each step, every word of the interval being timed is one a person could see now (by the oracle).
  let parts = 0;
  for (let i = 0; i < 60 && parts < 4; i++) {
    const iv = await page.evaluate(() => window.__lab!.reader.scheduler.describe()?.interval ?? null);
    expect(iv, `part ${i}: playing has not stopped`).not.toBeNull();
    const s = await seen(page);
    const wanted = await page.evaluate(([a, b]) => window.__lab!.reader.session.ctx.layers.word!.spans.flatMap((w, k) => (w.start >= a! && w.start < b! ? [k] : [])), iv!);
    expect(wanted.every((k) => s.pane!.oracle.includes(k)), `interval ${iv} is visible`).toBe(true);
    const n = (await state(page)).advances.length;
    await run(page, 30_000, 500).catch(() => {});
    if ((await state(page)).advances.length > n) parts++;
  }
  const s = await state(page);
  expect(parts).toBeGreaterThanOrEqual(3);
  expect(await page.evaluate(() => window.__lab!.reader.session.state.progress.start), "past the line of asterisks, which has no words").toBeGreaterThan(53_885);
  s.advances.forEach((p, i) => { if (i) expect(p.interval[0]).toBe(s.advances[i - 1]!.interval[1]); });
  expect(s.advances.some((p) => p.coverage.status === "subdivided" && p.coverage.assessedBy === "visible-extents")).toBe(true);
  expect(await replays(page)).toEqual({ refused: false, divergences: 0, problems: [] });
});

test("the union rule: the pane shows one word, the text region the rest, so a sentence advances whole", async ({ page }) => {
  await open(page);
  await compose(page, { base: "rsvp-word", settings: { "progression.advance.unit": "sentence" } });
  await goto(page);
  const pane = await seen(page);
  expect(pane.pane!.oracle).toHaveLength(1);
  await page.evaluate(() => void window.__lab!.reader.dispatch({ type: "playback.resume" }));
  await run(page, 60_000, 250); // a 70-word sentence takes about 18 s
  const s = await state(page);
  expect(s.advances.length).toBeGreaterThan(1);
  expect(s.advances[0]!.coverage).toEqual({ status: "complete", assessedBy: "visible-extents" });
});

test("nothing advances while the reader has scrolled the timed text away; it continues when it is back, and Next also ends the wait", async ({ page }) => {
  await open(page);
  await compose(page, { base: "rsvp-word" });
  await goto(page);
  // Without the pane: with it, the word being timed would still be in view however far the text is scrolled.
  await compose(page, { base: "rsvp-word", settings: { "regions.pane.visibility": "hidden" } });
  await page.evaluate(() => void window.__lab!.reader.dispatch({ type: "playback.resume" }));
  await run(page, 1_000);
  const before = await state(page);
  expect(before.advances.length).toBeGreaterThan(1);
  const top = await page.evaluate(async () => {
    const b = document.querySelector<HTMLElement>('[data-region="text"]')!;
    const t = b.scrollTop;
    b.scrollTop += 2000;
    for (let i = 0; i < 3; i++) await new Promise((r) => requestAnimationFrame(() => r(null)));
    return t;
  });
  const held = (await state(page)).progress;
  await run(page, 30_000, 500);
  const away = await state(page);
  expect([away.progress, away.intent, away.inhibitions]).toEqual([held, "playing", ["exposure-unestablished:scroll"]]);
  // The emphasis follows what is on screen, and the region reports what is really visible now.
  await honest(page, "scrolled away");
  await page.evaluate(async (t) => {
    document.querySelector<HTMLElement>('[data-region="text"]')!.scrollTop = t;
    for (let i = 0; i < 3; i++) await new Promise((r) => requestAnimationFrame(() => r(null)));
  }, top);
  await run(page, 2_000);
  const back = await state(page);
  expect(back.inhibitions).toEqual([]);
  expect(back.progress).toBeGreaterThan(held);
  await page.evaluate(async () => {
    document.querySelector<HTMLElement>('[data-region="text"]')!.scrollTop += 2000;
    for (let i = 0; i < 3; i++) await new Promise((r) => requestAnimationFrame(() => r(null)));
    window.__lab!.reader.dispatch({ type: "nav.next" });
  });
  await run(page, 2_000);
  const next = await state(page);
  expect([next.intent, next.inhibitions]).toEqual(["playing", []]);
  expect(next.progress).toBeGreaterThan(back.progress);
  expect(await replays(page)).toEqual({ refused: false, divergences: 0, problems: [] });
});

test("review: a small scroll during a dwell, then a speed change: the advance is applied once and the session replays", async ({ page }) => {
  await open(page);
  await compose(page, { base: "rsvp-word", settings: { "regions.pane.visibility": "hidden" } });
  await goto(page);
  await page.evaluate(() => void window.__lab!.reader.dispatch({ type: "playback.resume" }));
  await run(page, 500);
  for (const wpm of [120, 400]) {
    await page.evaluate(async () => {
      document.querySelector<HTMLElement>('[data-region="text"]')!.scrollTop += 27; // one line: the word stays in view
      for (let i = 0; i < 3; i++) await new Promise((r) => requestAnimationFrame(() => r(null)));
    });
    await page.evaluate((v) => window.__lab!.setWpm(v), wpm);
    await page.waitForFunction((v) => window.__lab!.reader.describe().timing.params.wpm === v, wpm);
    await run(page, 2_000);
  }
  const rejected = await page.evaluate(() => window.__lab!.reader.session.journal.entries.filter((e: JournalEntry) => e.kind === "action" && e.outcome.status === "rejected").length);
  expect(rejected).toBe(0);
  expect((await state(page)).advances.length).toBeGreaterThan(5);
  expect(await replays(page)).toEqual({ refused: false, divergences: 0, problems: [] });
});

test("review: pages keep room beside regions that ask for all of it, and no page is claimed that is not wholly on screen", async ({ page }) => {
  await open(page);
  for (const settings of [
    { ...UPCOMING, "regions.extra.scope": "context", "regions.extra.sizeValue": 8, "regions.extra.typography.scale": 3 },
    { "regions.extra.scope": "focus", "regions.extra.placement": "start", "regions.extra.sizeValue": 0.5, "regions.more.scope": "context", "regions.more.placement": "end", "regions.more.sizeValue": 0.5 },
  ] as Settings[]) {
    await compose(page, { base: "conventional", settings });
    await goto(page);
    const b = (await boxes(page)).text!;
    expect([b.w > 150, b.h > 150], JSON.stringify(b)).toEqual([true, true]);
    const s = await honest(page, "crowded pages");
    expect(s.text!.oracle.length).toBeGreaterThan(0);
  }
  // With the page pushed out of sight and no other region showing its text, Play passes nothing and says why.
  await compose(page, { base: "conventional" });
  await goto(page);
  await page.evaluate(() => { document.querySelector<HTMLElement>('[data-region="text"]')!.style.transform = "translateY(800px)"; }); // O29 §4: wholly out; partly out is the next test
  await page.evaluate(() => { const r = window.__lab!.reader; r.dispatch({ type: "nav.next" }); r.dispatch({ type: "nav.previous" }); });
  const at = (await state(page)).progress;
  await page.evaluate(() => void window.__lab!.reader.dispatch({ type: "playback.resume" }));
  await run(page, 120_000, 1_000);
  const s = await state(page);
  expect([s.intent, s.advances.length]).toEqual(["idle", 0]);
  expect(s.progress).toBe(at);
});

test("O29: of a page that is partly out of sight, playing passes the part on screen and stops there", async ({ page }) => {
  await open(page);
  await compose(page, { base: "conventional" });
  await goto(page);
  await page.evaluate(() => { document.querySelector<HTMLElement>('[data-region="text"]')!.style.transform = "translateY(300px)"; });
  await page.evaluate(() => { const r = window.__lab!.reader; r.dispatch({ type: "nav.next" }); r.dispatch({ type: "nav.previous" }); });
  const from = (await state(page)).progress;
  const before = (await honest(page, "shifted page")).text!;
  const [start, end] = await page.evaluate((i) => { const w = window.__lab!.reader.session.ctx.layers.word!.spans; return [w[i]!.end, w[i + 1]!.start]; }, before.oracle.at(-1)!);
  await page.evaluate(() => void window.__lab!.reader.dispatch({ type: "playback.resume" }));
  await run(page, 120_000, 1_000);
  const s = await state(page);
  expect(s.intent).toBe("idle");
  expect(s.progress).toBeGreaterThan(from);
  expect(s.progress, "the end of the last visible word, or the start of the next").toBeGreaterThanOrEqual(start!);
  expect(s.progress).toBeLessThanOrEqual(end!);
  expect(await replays(page)).toEqual({ refused: false, divergences: 0, problems: [] });
});

test("review: words of a region that reaches past the side of the reading area are not visible", async ({ page }) => {
  await open(page, 375);
  await compose(page, { base: "magnified-pane", focus: "sentence", settings: {
    "regions.pane.placement": "start", "regions.pane.overflow": "scroll", "regions.pane.typography.scale": 4,
    "regions.extra.scope": "focus", "regions.extra.placement": "end", "regions.extra.typography.scale": 4,
  } });
  await goto(page);
  const b = (await boxes(page)).extra!;
  expect(b.x + b.w, "the region is cut at the side").toBeGreaterThan(375 + 5);
  const s = await honest(page, "cut at the side");
  const tops = await page.evaluate(() => { // words wholly inside from top to bottom, whatever their sides
    const r = window.__lab!.reader as unknown as { layout: { drawn: Array<{ id: string; box: HTMLElement; fragment: { rangeFor(s: object): Range | null } | null; selected: Array<{ start: number; end: number }> }> }; session: { ctx: { layers: { word: { spans: Array<{ start: number; end: number }> } } } } };
    const d = r.layout.drawn.find((x) => x.id === "extra")!;
    const q = d.box.getBoundingClientRect();
    return r.session.ctx.layers.word.spans.filter((w) => d.selected.some((x) => w.start >= x.start && w.end <= x.end) && [...d.fragment!.rangeFor(w)!.getClientRects()].every((c) => c.top >= q.top && c.bottom <= q.bottom)).length;
  });
  expect(s.extra!.oracle.length, "some words are cut only at the side").toBeLessThan(tops);
});

for (const [w, h] of [[568, 320], [640, 360], [320, 480], [375, 620]] as const) {
  test(`review 2: in a ${w}×${h} window the shipped styles lose no text and play, at every size the menu offers`, async ({ page }) => {
    await page.setViewportSize({ width: w, height: h });
    await page.goto("/?clock=fake&doc=alice");
    await page.waitForFunction(() => window.__lab?.reader.session.ctx.doc.docId === "alice" && Boolean(window.__lab.clock), undefined, { timeout: 60_000 });
    for (const base of ["conventional", "magnified-pane", "rsvp-word"]) for (const size of [18, 28]) {
      await compose(page, { base, settings: { "typography.fontSizePx": size } });
      await goto(page);
      const what = `${base} at ${size}px`;
      const fit = await page.evaluate(() => {
        const q = document.querySelector(".rf-host")!.getBoundingClientRect();
        return [...document.querySelectorAll(".rf-region")].every((e) => { const b = e.getBoundingClientRect(); return b.bottom <= q.bottom + 1 && b.right <= q.right + 1 && b.top >= q.top - 1; });
      });
      expect(fit, `${what}: every region is inside the reading area`).toBe(true);
      await honest(page, what);
      await page.evaluate(() => void window.__lab!.reader.dispatch({ type: "playback.resume" }));
      const from = (await state(page)).progress;
      await run(page, 90_000, 500);
      const s = await state(page);
      expect([s.intent, s.progress > from], what).toEqual(["playing", true]);
      await page.evaluate(() => void window.__lab!.reader.dispatch({ type: "playback.pause" }));
    }
  });
}

test("review 2: a click in the hidden duplicate leaves focus on the reading area", async ({ page }) => {
  await open(page);
  await compose(page, { base: "magnified-pane" });
  await goto(page);
  const pane = page.locator('[data-region="pane"]');
  expect(await pane.getAttribute("tabindex")).toBe("-1");
  await pane.click({ position: { x: 20, y: 20 } });
  expect(await page.evaluate(() => Boolean(document.activeElement?.closest('[aria-hidden="true"]')))).toBe(false);
});

test("review 2: a speed change does not take back a reader who has scrolled away; playing goes on when the text is back", async ({ page }) => {
  await open(page);
  await compose(page, { base: "rsvp-word", settings: { "regions.pane.visibility": "hidden" } });
  await goto(page);
  await page.evaluate(() => void window.__lab!.reader.dispatch({ type: "playback.resume" }));
  await run(page, 1_000);
  const scroll = (to: number | null, by = 0) => page.evaluate(async ([t, d]) => {
    const b = document.querySelector<HTMLElement>('[data-region="text"]')!;
    const was = b.scrollTop;
    b.scrollTop = t ?? was + d!;
    for (let i = 0; i < 3; i++) await new Promise((r) => requestAnimationFrame(() => r(null)));
    return [was, b.scrollTop] as const;
  }, [to, by] as const);
  const [top, away] = await scroll(null, 3000);
  const held = (await state(page)).progress;
  await page.evaluate(() => window.__lab!.setWpm(400));
  await page.waitForFunction(() => window.__lab!.reader.describe().timing.params.wpm === 400);
  await run(page, 5_000, 250);
  expect((await scroll(null))[0], "not taken back").toBe(away);
  await scroll(null, 30); // a further scroll, still away, releases nothing
  await run(page, 5_000, 250);
  const s = await state(page);
  expect([s.progress, s.intent, s.inhibitions]).toEqual([held, "playing", ["exposure-unestablished:scroll"]]);
  await scroll(top);
  await run(page, 3_000);
  const back = await state(page);
  expect([back.intent, back.inhibitions, back.progress > held]).toEqual(["playing", [], true]);
  expect(await replays(page)).toEqual({ refused: false, divergences: 0, problems: [] });
});

test("review 2: text passing by during one long scroll is credited to nothing", async ({ page }) => {
  await open(page);
  await compose(page, { base: "magnified-pane" });
  await goto(page);
  await run(page, 1_000);
  const x = await page.evaluate(async () => {
    const r = window.__lab!.reader;
    const b = document.querySelector<HTMLElement>('[data-region="text"]')!;
    const from = r.observations.entries.length;
    for (let i = 0; i < 100; i++) { // 10 s of session time without a pause
      b.scrollTop += 60;
      window.__lab!.clock!.advance(100);
      await new Promise((q) => requestAnimationFrame(() => q(null)));
    }
    await new Promise((q) => setTimeout(q, 400));
    window.__lab!.clock!.advance(5_000);
    r.dispatch({ type: "nav.next" });
    for (let i = 0; i < 3; i++) await new Promise((q) => requestAnimationFrame(() => q(null)));
    const first = r.observations.entries[from]!.id;
    return window.__lab!.core.subjectExposures(r.observations.entries).filter((e) => e.kind === "region" && e.regionId === "text" && e.fromObservation >= first).map((e) => e.ui_subject_exposure_ms);
  });
  expect(x[0]).toBeGreaterThanOrEqual(5_000); // where it stopped
  expect(x[0]).toBeLessThan(6_000);
  expect(x.reduce((a, b) => a + b, 0), "nothing else from the scroll").toBeLessThan(6_000);
});

test("review: links past the edge of a clipped region, and everything in a hidden duplicate, are not Tab stops", async ({ page }) => {
  test.skip(!existsSync(new URL("../../../corpus/raw/plos-pone-0153786.html", import.meta.url)), "the PLOS page is not in this distribution");
  await open(page, 600, "plos-rsvp");
  const go = () => page.evaluate(() => {
    const r = window.__lab!.reader;
    const links = r.session.ctx.doc.structure.links;
    // A paragraph with a link near its start and another far into it.
    const p = r.session.ctx.layers.paragraph!.spans.find((q) => links.some((l) => l.start >= q.start && l.end < q.start + 150) && links.some((l) => l.start > q.start + 500 && l.end <= q.end))!;
    r.dispatch({ type: "nav.goto", payload: { start: p.start } });
  });
  const pane = () => page.evaluate(() => {
    const box = document.querySelector<HTMLElement>('[data-region="pane"]')!;
    const b = box.getBoundingClientRect();
    return { tab: box.tabIndex, links: [...box.querySelectorAll<HTMLElement>("a.rf-link")].map((a) => ({ stop: a.tabIndex >= 0, seen: [...a.getClientRects()].some((r) => r.top >= b.top - 1 && r.bottom <= b.bottom + 1) })) };
  });
  const base: Composition = { base: "magnified-pane", focus: "paragraph", navigation: "paragraph" };
  await compose(page, { ...base, settings: { "regions.text.visibility": "hidden", "regions.pane.typography.scale": 2.5 } });
  await go();
  const own = (await pane()).links;
  expect([own.some((l) => l.seen), own.some((l) => !l.seen)]).toEqual([true, true]);
  for (const l of own) expect(l.stop).toBe(l.seen);
  await compose(page, { ...base, settings: { "regions.pane.overflow": "scroll" } });
  await go();
  const copy = await pane();
  expect([copy.tab, copy.links.length > 0, copy.links.some((l) => l.stop)]).toEqual([-1, true, false]);
});

test("review: a focus nearly as tall as its region is shown whole, and playing goes through it", async ({ page }) => {
  await open(page);
  await compose(page, { base: "rsvp-word", focus: "paragraph", settings: { "regions.pane.visibility": "hidden", "progression.advance.unit": "word", "timing[timing.wpm@2].wpm": 600 } });
  // A paragraph of 70 to 95 per cent of the region's height.
  const found = await page.evaluate(() => {
    const r = window.__lab!.reader;
    const box = document.querySelector<HTMLElement>('[data-region="text"]')!;
    const p = r.session.ctx.layers.paragraph!.spans.find((s) => { const h = r.projection.rangeFor(s)!.getBoundingClientRect().height; return s.start > 3000 && h > box.clientHeight * 0.4; })!;
    const h = r.projection.rangeFor(p)!.getBoundingClientRect().height;
    document.querySelector<HTMLElement>(".rf-host")!.style.height = `${Math.round(h / 0.8)}px`;
    return p;
  });
  await settle(page);
  await page.evaluate((s) => { const r = window.__lab!.reader; r.dispatch({ type: "nav.goto", payload: { start: s } }); r.dispatch({ type: "playback.resume" }); }, found.start);
  await honest(page, "tall focus");
  for (let t = 0; t < 60 && (await state(page)).progress < found.end; t++) await run(page, 1_000);
  const s = await state(page);
  expect([s.intent, s.progress >= found.end]).toEqual(["playing", true]);
});

test("review: after a scroll the exposure of the text that was shown ends, and the text now on screen has its own", async ({ page }) => {
  await open(page);
  await compose(page, { base: "magnified-pane" });
  await goto(page);
  await run(page, 1_000);
  const first = await page.evaluate(() => window.__lab!.reader.describe().regions.find((r) => r.id === "text")!.visible);
  await page.evaluate(() => { document.querySelector<HTMLElement>('[data-region="text"]')!.scrollTop += 3000; });
  await page.waitForTimeout(500);
  await run(page, 60_000, 2_000);
  const now = await page.evaluate(() => window.__lab!.reader.describe().regions.find((r) => r.id === "text")!.visible);
  await page.evaluate(() => void window.__lab!.reader.dispatch({ type: "nav.next" })); // back to the position: the second exposure ends
  await run(page, 100);
  const x = await page.evaluate(() => ({
    all: window.__lab!.core.subjectExposures(window.__lab!.reader.observations.entries).filter((e) => e.kind === "region" && e.regionId === "text"),
  }));
  const of = (v: unknown) => x.all.filter((e) => JSON.stringify(e.spans) === JSON.stringify(v)).reduce((n, e) => n + e.ui_subject_exposure_ms, 0);
  expect(now).not.toEqual(first);
  expect(of(first)).toBeLessThan(3_000);
  expect(of(now)).toBeGreaterThan(50_000);
});

test("no region shows the text at the position: Play says so by pausing with its reason, and passes nothing", async ({ page }) => {
  await open(page);
  await compose(page, { base: "rsvp-word", settings: { ...UPCOMING, "regions.pane.visibility": "hidden", "regions.text.scope": "context" } });
  await goto(page);
  const at = (await state(page)).progress;
  await page.evaluate(() => void window.__lab!.reader.dispatch({ type: "playback.resume" }));
  await run(page, 5_000);
  const s = await state(page);
  expect([s.progress, s.intent, s.advances]).toEqual([at, "idle", []]);
  expect(await page.evaluate(() => (window.__lab!.reader.session.journal.entries.at(-1) as { source?: unknown }).source)).toEqual({ kind: "system", reason: "incomplete-exposure" });
});

test("three sentences in focus with the next words to be advanced marked inside them; each subject keeps its own exposure", async ({ page, browserName }) => {
  await open(page);
  await compose(page, { base: "conventional", focus: "paragraph", navigation: "word", settings: {
    "regions.text.flow": "scroll", "progression.advance.unit": "word", "progression.advance.count": 2,
    "emphasis.focus": { target: "focus", class: "paint", transition: "instant", style: { background: "highlight" } },
    "emphasis.next": { target: "advancement", class: "paint", transition: "instant", style: { underline: true } },
  } });
  await goto(page, 60, 20);
  await page.evaluate(() => void window.__lab!.reader.dispatch({ type: "playback.resume" }));
  await run(page, 3_000);
  const x = await page.evaluate(() => {
    const lab = window.__lab!;
    const marked = [...(CSS.highlights.get("rf-next") ?? [])].map((r) => (r as Range).toString()).join("");
    const iv = lab.reader.scheduler.describe()!.interval;
    const all = lab.core.subjectExposures(lab.reader.observations.entries);
    const last = all.filter((e) => e.kind === "focal" && e.quantity === "selected").at(-1)!;
    const during = all.filter((e) => e.kind === "highlighted" && e.quantity === "intended" && e.rule === "next" && e.fromObservation >= last.fromObservation);
    return { marked, expected: lab.reader.projection.textOf({ start: iv[0], end: iv[1] }), focal: last, marks: during.length, sum: during.reduce((s, e) => s + e.ui_subject_exposure_ms, 0) };
  });
  expect(x.marked.trim()).toBe(x.expected.trim());
  expect(x.marks, "the mark moved several times").toBeGreaterThan(3);
  expect(x.focal.ui_subject_exposure_ms, "within one exposure of the focus").toBeGreaterThanOrEqual(x.sum - 1);
  await shot(page, "06-paragraph-focus-next-words-marked", browserName);
});

test("A12 with regions: which emphasis a region draws, and moving it, changes no line box in any region", async ({ page }) => {
  await open(page);
  const lines = () => page.evaluate(() => {
    const out: number[][] = [];
    // Relative to the region's own text: how far a region is scrolled is not layout.
    for (const t of document.querySelectorAll(".rf-region .rf-text")) {
      const o = t.getBoundingClientRect();
      const all = document.createRange();
      all.selectNodeContents(t);
      for (const r of all.getClientRects()) out.push([r.x - o.x, r.y - o.y, r.width, r.height].map((n) => Math.round(n * 100) / 100));
    }
    if (out.length < 1000) throw new Error("too few boxes to compare");
    return JSON.stringify(out);
  });
  const base: Composition = { base: "phrase", settings: { "regions.text.flow": "scroll", "regions.extra.scope": "document", "regions.extra.placement": "end" } };
  const seenLines = new Set<string>();
  const painted = new Set<number>();
  for (const [text, extra] of [[[], []], [["focus", "rest"], []], [[], ["focus", "rest"]], [["rest"], ["focus"]]]) {
    await compose(page, { ...base, settings: { ...base.settings, "regions.text.emphasis": text!, "regions.extra.emphasis": extra! } });
    await goto(page);
    seenLines.add(await lines());
    painted.add(await page.evaluate(() => [...(CSS.highlights.get("rf-focus") ?? [])].length + [...(CSS.highlights.get("rf-rest") ?? [])].length));
  }
  expect(painted.size, "the four differ in what they paint").toBeGreaterThan(1);
  expect(seenLines.size, "and in nothing that is laid out").toBe(1);
});

test("focus quantity: three words in focus, Next still moves one, and the pane shows all three", async ({ page, browserName }) => {
  await open(page);
  await compose(page, { base: "rsvp-word", settings: { "focus.count": 3 } });
  await goto(page);
  const words = (from: number) => page.evaluate((p) => {
    const r = window.__lab!.reader;
    const ws = r.session.ctx.layers.word!.spans;
    const i = ws.findIndex((w) => w.start >= p);
    return { text: r.projection.textOf({ start: ws[i]!.start, end: ws[i + 2]!.end }), second: ws[i + 1]!.start };
  }, from);
  const a = await state(page);
  const w = await words(a.progress);
  expect(a.focus).toBe(w.text);
  expect(squash((await boxes(page)).pane!.text)).toBe(squash(w.text));
  await shot(page, "07-three-words", browserName);
  await page.evaluate(() => void window.__lab!.reader.dispatch({ type: "nav.next" }));
  expect((await state(page)).progress).toBe(w.second);
});

for (const ui of ["standard", "lab"] as const) {
  test(`Automatic progression on the ${ui} reader: off keeps the speed and removes Play; on again never starts by itself`, async ({ page }) => {
    const std = ui === "standard";
    await page.setViewportSize({ width: 1000, height: 700 });
    await page.goto(`/?${std ? "" : "ui=lab&"}clock=fake&doc=alice`);
    await page.waitForFunction(() => window.__lab?.reader.session.ctx.doc.docId === "alice" && Boolean(window.__lab.clock), undefined, { timeout: 60_000 });
    await settle(page);
    const play = page.getByTestId(std ? "std-playpause" : "playpause");
    const speed = () => page.evaluate(() => window.__lab!.reader.describe().timing.params.wpm);
    await page.evaluate(() => window.__lab!.setWpm(400));
    await page.waitForFunction(() => window.__lab!.reader.describe().timing.params.wpm === 400);
    await settle(page);
    await page.evaluate(() => void window.__lab!.reader.dispatch({ type: "playback.resume" }));
    await run(page, 500);
    expect((await state(page)).intent).toBe("playing");
    const choose = async (value: string) => {
      if (std) {
        await page.getByTestId("std-settings").click();
        await page.getByTestId("std-customise").click();
        await page.getByTestId("std-set-progression.automatic").selectOption(value);
      } else {
        if (!(await page.getByTestId("set-progression.automatic").count())) await page.getByTestId("compose").click();
        await page.getByTestId("set-progression.automatic").selectOption(value);
      }
      await page.waitForFunction((v) => JSON.stringify(window.__lab!.reader.config.effective.spec.progression.automatic) === v, value);
      await settle(page);
      await page.keyboard.press("Escape");
      if (std && (await page.getByTestId("std-customise").count())) await page.keyboard.press("Escape");
    };
    await choose('"disabled"');
    const at = (await state(page)).progress;
    expect([(await state(page)).intent, await speed()]).toEqual(["idle", 400]);
    await expect(play).toHaveCount(0);
    expect((await page.evaluate(() => window.__lab!.reader.dispatch({ type: "playback.resume" }))).status).toBe("rejected");
    await run(page, 5_000, 250);
    expect((await state(page)).progress).toBe(at);
    await choose('"enabled"');
    await run(page, 5_000, 250);
    expect([(await state(page)).intent, (await state(page)).progress, await speed()]).toEqual(["idle", at, 400]);
    await expect(play).toBeVisible();
    if (!std) { // the laboratory's panel covers the text: playing is held under it and goes on once it is closed
      await play.click();
      await run(page, 2_000, 250);
      const s = await state(page);
      expect([s.intent, s.progress, s.inhibitions.length]).toEqual(["playing", at, 1]);
      await page.getByTestId("compose").click();
    } else await play.click();
    await run(page, 90_000, 500); // a page of text at 400 words a minute
    expect((await state(page)).intent).toBe("playing");
    expect((await state(page)).progress).toBeGreaterThan(at);
    expect(await replays(page)).toEqual({ refused: false, divergences: 0, problems: [] });
  });
}

test("regions are chosen in the laboratory's panel, one decision at a time; a refused one leaves the reader as it was and says why", async ({ page }) => {
  await open(page);
  await page.getByTestId("compose").click();
  await page.getByTestId("regions").locator("> summary").click();
  // R3.5: region ids are no longer a fixed list; "extra" is added by name first (UI path changed, claim unchanged).
  await page.getByTestId("region-new-id").fill("extra");
  await page.getByTestId("region-add").click();
  await page.getByTestId("region-extra").locator("> summary").click();
  await page.getByTestId("set-regions.extra.placement").selectOption('"end"');
  await expect(page.getByTestId("compose-note")).toContainText("needs a scope");
  expect(Object.keys(await boxes(page))).toEqual(["text"]);
  await page.getByTestId("set-regions.extra.scope").selectOption('"focus"');
  await page.waitForFunction(() => document.querySelector('[data-region="extra"]'));
  await page.getByTestId("set-regions.extra.placement").selectOption('"end"');
  await page.waitForFunction(() => document.querySelector<HTMLElement>('[data-region="extra"]')?.dataset.placement === "end");
  await settle(page);
  await page.reload(); // the session's composition is kept on this device
  await page.waitForFunction(() => Boolean(window.__lab?.reader));
  await settle(page);
  expect(Object.keys(await boxes(page)).sort()).toEqual(["extra", "text"]);
});

// ---------- O29 §4: coverage measured, not derived, and the moment a scroll has not been reported yet ----------

for (const [w, h, size, more] of [[320, 480, 40, {}], [375, 620, 32, { "typography.lineHeight": 1.2 }], [568, 320, 28, {}], [1000, 700, 40, { "typography.letterSpacingEm": 0.12 }]] as const) {
  test(`O29: pages at ${w}×${h} with ${size}px text claim exactly the words on screen, page by page`, async ({ page }) => {
    await page.setViewportSize({ width: w, height: h });
    await page.goto("/?clock=fake&doc=alice");
    await page.waitForFunction(() => window.__lab?.reader.session.ctx.doc.docId === "alice" && Boolean(window.__lab.clock), undefined, { timeout: 60_000 });
    await compose(page, { base: "conventional", settings: { "typography.fontSizePx": size, ...more } });
    await goto(page);
    let shown = 0;
    for (let i = 0; i < 15; i++) {
      const s = await honest(page, `page ${i}`);
      shown += s.text!.oracle.length;
      await page.evaluate(() => void window.__lab!.reader.dispatch({ type: "nav.next" }));
    }
    expect(shown, "the pages hold text").toBeGreaterThan(50);
  });
}

test("O29: text of a page that is cut is not claimed, whatever the page map says", async ({ page }) => {
  await open(page);
  await compose(page, { base: "conventional" });
  await goto(page);
  const before = (await seen(page)).text!;
  await page.evaluate(() => { document.querySelector<HTMLElement>(".rf-paged > *")!.style.position = "relative"; document.querySelector<HTMLElement>(".rf-paged > *")!.style.top = "200px"; });
  await page.evaluate(() => void window.__lab!.reader.dispatch({ type: "nav.goto", payload: { start: window.__lab!.reader.session.state.progress.start } }));
  const s = await honest(page, "shifted text");
  expect(s.text!.reported.length).toBeGreaterThan(0);
  expect(s.text!.reported.length).toBeLessThan(before.reported.length);
});

test("O29: a word broken over two pages: each page holds the part it draws, and playing crosses it without stopping or passing anything unseen", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 300 });
  // Reader settings only: text this large in a window this narrow breaks long words over lines (overflow-wrap), and some
  // page then begins inside one. (Narrower lines forced by an injected style made WebKit draw text off the page it shows.)
  await page.goto("/?ui=lab&clock=fake&doc=alice");
  await page.waitForFunction(() => window.__lab?.reader.session.ctx.doc.docId === "alice" && Boolean(window.__lab.clock), undefined, { timeout: 60_000 });
  await compose(page, { base: "conventional", settings: { "typography.fontSizePx": 48 } });
  // Independent oracle, from what is drawn: on the page shown, a word with ink both inside the page and to the right of it
  // continues on the next page, and the next page must start inside it.
  const at = await page.evaluate(async () => {
    const r = window.__lab!.reader;
    const { page: pages, word } = r.session.ctx.layers;
    const box = () => document.querySelector('[data-region="text"]')!.getBoundingClientRect();
    for (let k = 1; k < Math.min(pages!.spans.length - 1, 400); k++) {
      const q = pages!.spans[k]!;
      r.dispatch({ type: "nav.goto", payload: { start: q.start } });
      await r.settled();
      const b = box();
      const last = word!.spans.filter((w) => w.start < q.end + 40 && w.end > q.end - 40);
      for (const w of last) {
        const ink = [...((r.projection as unknown as { rangeFor(s: { start: number; end: number }): Range | null }).rangeFor(w)?.getClientRects() ?? [])].filter((x) => x.width > 0);
        if (ink.some((x) => x.right <= b.right + 0.5 && x.left >= b.left - 0.5) && ink.some((x) => x.left >= b.right)) {
          const next = pages!.spans[k + 1]!;
          return { before: q.start, cut: next.start, word: [w.start, w.end], inside: next.start > w.start && next.start < w.end, visible: r.describe().regions.find((x) => x.id === "text")!.visible };
        }
      }
    }
    return null;
  });
  expect(at, "a word drawn on two pages").not.toBeNull();
  expect(at!.inside, "the next page starts inside the broken word").toBe(true);
  expect(at!.visible.at(-1)![1], "this page's part of the word is visible").toBe(at!.cut);
  await page.evaluate((p) => void window.__lab!.reader.dispatch({ type: "nav.goto", payload: { start: p } }), at!.before);
  await settle(page);
  await page.evaluate(() => void window.__lab!.reader.dispatch({ type: "playback.resume" }));
  await run(page, 6_000, 250);
  const s = await state(page);
  expect(s.intent, "playing never stopped").toBe("playing");
  expect(s.progress, "past the broken word").toBeGreaterThan(at!.word[1]!);
  expect(s.advances.map((a) => a.interval[1]), "the first page's part is advanced on its own, cut at the page end").toContain(at!.cut);
  expect(s.advances.some((a) => a.interval[0] === at!.cut), "the rest is advanced from the next page").toBe(true);
  expect(await replays(page)).toEqual({ refused: false, divergences: 0, problems: [] });
});

/** Up to just before the running plan fires; then, in one task and so before any scroll event or frame: scroll, and let its time pass. */
const scrollThenFire = (page: Page, id: string, by: number) => page.evaluate(async ([region, d]) => {
  const { reader, clock } = window.__lab!;
  const frame = () => new Promise((q) => requestAnimationFrame(() => q(null)));
  for (let i = 0; i < 20 && reader.scheduler.describe()?.phase !== "dwelling"; i++) await frame();
  clock!.advance(reader.scheduler.describe()!.remainingMs - 1);
  const before = reader.session.state.progress.start;
  document.querySelector<HTMLElement>(`[data-region="${region}"]`)!.scrollTop += d as number;
  clock!.advance(2);
  return { before, after: reader.session.state.progress.start, held: reader.session.inhibitions.map((i) => `${i.kind}:${i.source}`) };
}, [id, by] as const);

test("O29: an advance due before the scroll is even reported does not rely on text that has left the screen", async ({ page }) => {
  await open(page);
  await compose(page, { base: "rsvp-word", settings: { "regions.pane.visibility": "hidden" } });
  await goto(page);
  await page.evaluate(() => void window.__lab!.reader.dispatch({ type: "playback.resume" }));
  const x = await scrollThenFire(page, "text", 3000);
  expect(x.after).toBe(x.before);
  expect(x.held).toEqual(["exposure-unestablished:scroll"]);
  await run(page, 5_000, 250);
  expect((await state(page)).progress, "and it stays held").toBe(x.before);
  expect(await replays(page)).toEqual({ refused: false, divergences: 0, problems: [] });
});

test("O29: scrolling one region away does not interrupt while another still shows the timed text", async ({ page }) => {
  await open(page);
  await compose(page, { base: "rsvp-word" });
  await goto(page);
  await page.evaluate(() => void window.__lab!.reader.dispatch({ type: "playback.resume" }));
  const x = await scrollThenFire(page, "text", 3000);
  expect(x.after).toBeGreaterThan(x.before);
  expect(x.held).toEqual([]);
  const held = await page.evaluate(() => window.__lab!.reader.session.journal.entries.some((e) => e.kind === "execution" && e.op === "inhibit" && e.inhibition.source === "scroll"));
  expect(held, "execution was never held").toBe(false);
});

// ---------- O29 §5: what was selected or intended is not what was visible ----------

type Subject = { kind: string; quantity: string; rule?: string; regionId?: string; spans: Array<[number, number]>; extent: string };
const subjects = async (page: Page): Promise<Subject[]> => {
  await page.evaluate(async () => { for (let i = 0; i < 4; i++) await new Promise((q) => requestAnimationFrame(() => q(null))); });
  return page.evaluate(() => window.__lab!.reader.observations.entries.filter((o) => o.type === "presented").at(-1)!.payload.subjects as never);
};
const of = (xs: Subject[], kind: string, quantity: string) => xs.filter((x) => x.kind === kind && x.quantity === quantity);

test("O29: a focus no region shows is recorded as selected, never as visible; marks outside the shown text as intended only", async ({ page }) => {
  await open(page);
  await compose(page, { base: "magnified-inline", focus: "sentence", navigation: "sentence", settings: { ...UPCOMING, "regions.text.scope": "context", "regions.pane.visibility": "hidden" } });
  await goto(page);
  const s = await subjects(page);
  expect(of(s, "region", "visible").length, "the region shows text").toBe(1);
  expect(of(s, "focal", "selected")).toHaveLength(1);
  expect(of(s, "focal", "visible")).toEqual([]);
  expect(of(s, "highlighted", "intended").length, "a rule marks the focus").toBeGreaterThan(0);
  expect(of(s, "highlighted", "visible")).toEqual([]);
});

test("O29: of a clipped focus only the part on screen is visible exposure", async ({ page }) => {
  await open(page);
  await compose(page, { base: "magnified-pane", focus: "paragraph", settings: { "regions.text.visibility": "hidden", "regions.pane.placement": "main", "regions.pane.overflow": "clip", "regions.pane.typography.scale": 4 } });
  await goto(page, 60, 25);
  const s = await subjects(page);
  const [[a, b]] = of(s, "focal", "selected")[0]!.spans as [[number, number]];
  const vis = of(s, "focal", "visible").flatMap((x) => x.spans);
  expect(vis.length).toBeGreaterThan(0);
  expect(vis[0]![0]).toBe(a);
  expect(vis.at(-1)![1]).toBeLessThan(b);
  expect(vis).toEqual(of(s, "region", "visible")[0]!.spans);
});

test("O29: scrolling away ends the visible exposure of the focus and its marks at once; the selection goes on", async ({ page }) => {
  await open(page);
  await compose(page, { base: "magnified-inline", focus: "sentence", settings: { "regions.pane.visibility": "hidden" } });
  await goto(page);
  const before = await subjects(page);
  expect(of(before, "focal", "visible")).toHaveLength(1);
  expect(of(before, "highlighted", "visible").length).toBeGreaterThan(0);
  await page.evaluate(() => window.__lab!.clock!.advance(1000));
  const scrollable = await page.evaluate(() => { const b = document.querySelector<HTMLElement>('[data-region="text"]')!; const t = b.scrollTop; b.scrollTop += 3000; return b.scrollTop !== t; });
  expect(scrollable).toBe(true);
  const during = await subjects(page);
  expect(of(during, "focal", "visible")).toEqual([]);
  expect(of(during, "highlighted", "visible")).toEqual([]);
  expect(of(during, "focal", "selected")).toEqual(of(before, "focal", "selected"));
  await page.evaluate(() => new Promise((q) => setTimeout(q, 400)));
  await page.evaluate(() => window.__lab!.clock!.advance(5000));
  const after = await subjects(page);
  expect(of(after, "region", "visible").length, "other text is visible now").toBe(1);
  expect(of(after, "focal", "visible")).toEqual([]);
  const x = await page.evaluate(() => window.__lab!.core.subjectExposures(window.__lab!.reader.observations.entries, { status: "in-progress" }).filter((e) => e.kind === "focal").slice(-2).map((e) => [e.quantity, e.ui_subject_exposure_ms, e.closedBy]));
  expect(x.find((e) => e[0] === "visible")).toEqual(["visible", 1000, "no-longer-shown"]);
});
