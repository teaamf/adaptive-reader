// O29 §2: complete synthetic v4 exports with advancement-plan/2, captured by driving the accepted R3.2b lab (c1654ac) in
// Chromium on a fake clock. Run only through tools/history/capture-r32b.mjs. Synthetic content and sessions only; every
// file is produced by that commit's own code (window.__lab.exports(), the running reader's document and layers).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Page, test } from "@playwright/test";

const OUT = process.env.HISTORY_OUT!;

const settle = (page: Page) => page.evaluate(() => window.__lab!.reader.settled());
/** Advance the fake clock with frames between (pacing is presentation-driven), as the baseline m5 tests do. */
const tick = async (page: Page, ms: number) => {
  await page.evaluate(async (total) => {
    const lab = window.__lab!;
    const frame = () => new Promise((r) => requestAnimationFrame(() => r(null)));
    let left = total;
    let waits = 0;
    while (left > 0) {
      const d = lab.reader.scheduler.describe();
      if (!d) { lab.clock!.advance(left); break; }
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
const mode = (page: Page, id: string) => dispatch(page, { type: "mode.switch", payload: { configuration: id } });
const dispatch = async (page: Page, a: { type: string; payload?: unknown }) => { await page.evaluate((x) => window.__lab!.reader.dispatch(x as never), a); await settle(page); };

async function save(page: Page, name: string, description: string, steps: string[]) {
  const x = await page.evaluate(async () => {
    const lab = window.__lab!;
    const files = await lab.exports();
    const layers = lab.reader.session.ctx.layers as Record<string, { origin: string }>;
    const stored = Object.fromEntries(Object.entries(layers).filter(([, l]) => l.origin !== "computed"));
    const computed = Object.fromEntries(Object.entries(layers).filter(([, l]) => l.origin === "computed"));
    return { files, doc: JSON.parse(JSON.stringify(lab.document.doc)), stored: JSON.parse(JSON.stringify(stored)), computed: JSON.parse(JSON.stringify(computed)) };
  });
  const dir = join(OUT, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), x.files.manifest.endsWith("\n") ? x.files.manifest : x.files.manifest + "\n");
  writeFileSync(join(dir, "journal.jsonl"), x.files.journal);
  writeFileSync(join(dir, "observations.jsonl"), x.files.observations);
  writeFileSync(join(dir, "document.json"), JSON.stringify(x.doc) + "\n");
  writeFileSync(join(dir, "stored-layers.json"), JSON.stringify(x.stored) + "\n");
  writeFileSync(join(dir, "computed-layers.json"), JSON.stringify(x.computed) + "\n");
  writeFileSync(join(dir, "scenario.json"), JSON.stringify({ schema: "history-v4-plan2-scenario/1", scenario: name, description, steps, exportNames: x.files.names }, null, 1) + "\n");
}

test.beforeEach(async ({ page }) => {
  // A dev server may still reload the page once after optimising dependencies; that aborts the navigation before
  // anything is recorded. Retry the navigation (bounded); nothing from an aborted load reaches an export.
  for (let i = 0; ; i++) {
    try {
      await page.goto("/?ui=lab&clock=fake");
      await page.waitForFunction(() => Boolean(window.__lab?.reader && window.__lab.clock), null, { timeout: 20_000 });
      break;
    } catch (e) {
      if (i >= 3) throw e;
      await page.waitForTimeout(2000);
    }
  }
  await settle(page);
});

test("p1-rate-change: timed words, a speed change during a dwell, an obstruction, a pause", async ({ page }) => {
  await mode(page, "rsvp-word");
  await dispatch(page, { type: "playback.resume" });
  await tick(page, 1100);
  await page.evaluate(() => window.__lab!.setWpm(300));
  await settle(page);
  await tick(page, 900);
  await page.evaluate(() => window.__lab!.reader.setObstructed(true, "sheet:settings"));
  await tick(page, 500);
  await page.evaluate(() => window.__lab!.reader.setObstructed(false));
  await settle(page);
  await tick(page, 900);
  await dispatch(page, { type: "playback.pause" });
  await save(page, "p1-rate-change", "Timed words at the preset speed, 300 wpm from within a dwell (the elapsed part is kept), an obstruction that holds execution, then a pause",
    ["mode rsvp-word", "playback.resume", "tick 1100 ms", "setWpm(300)", "tick 900 ms", "obstructed by sheet:settings", "tick 500 ms", "unobstructed", "tick 900 ms", "playback.pause"]);
});

test("p2-timed-pages: plans over a computed page map, cut at page ends, with a relayout", async ({ page }) => {
  await page.setViewportSize({ width: 480, height: 330 }); // several pages, some ending inside a paragraph
  await page.evaluate(() => new Promise((r) => setTimeout(r, 300)));
  await settle(page);
  if (!(await page.evaluate(() => window.__lab!.compose({ base: "conventional", navigation: "sentence", progression: "paced-sentence" })))) throw new Error("composition refused");
  await settle(page);
  await dispatch(page, { type: "playback.resume" });
  await tick(page, 12_000);
  await page.evaluate(() => window.__lab!.setLargeText(true));
  await page.evaluate(() => new Promise((r) => setTimeout(r, 300))); // the preference reaches the reader with the next render
  await settle(page);
  await tick(page, 12_000);
  await dispatch(page, { type: "nav.previous" });
  await tick(page, 2_000);
  await dispatch(page, { type: "playback.pause" });
  await save(page, "p2-timed-pages", "Conventional pages advancing by sentence, large text in between (a new computed page layer), one page back while playing, then a pause",
    ["viewport 480x330", "compose conventional, navigation sentence, progression paced-sentence", "playback.resume", "tick 12000 ms", "setLargeText(true)", "tick 12000 ms", "nav.previous", "tick 2000 ms", "playback.pause"]);
});

test("p3-modes-and-freeze: a mode switch while playing, a lifecycle freeze, manual steps", async ({ page }) => {
  await mode(page, "paced-phrase");
  await dispatch(page, { type: "playback.resume" });
  await tick(page, 3000);
  await mode(page, "paced-sentence");
  await tick(page, 3000);
  await page.evaluate(() => document.dispatchEvent(new Event("freeze")));
  await page.evaluate(() => window.__lab!.clock!.advance(1000));
  await page.evaluate(() => document.dispatchEvent(new Event("resume")));
  await settle(page);
  await mode(page, "phrase");
  for (let i = 0; i < 2; i++) await dispatch(page, { type: "nav.next" });
  await dispatch(page, { type: "nav.previous" });
  await save(page, "p3-modes-and-freeze", "Timed phrases, a switch to timed sentences, a lifecycle freeze (system pause) and resume, then manual phrases",
    ["mode paced-phrase", "playback.resume", "tick 3000 ms", "mode paced-sentence", "tick 3000 ms", "document freeze event", "clock +1000 ms", "document resume event", "mode phrase", "nav.next x2", "nav.previous"]);
});
