// R3.1a / O22 §1: complete synthetic v3 session exports, captured by driving the ORIGINAL baseline lab (f9b988c) in
// Chromium on a fake clock. Run only through tools/history/capture-baseline.mjs, which serves the baseline tree from
// a temp sandbox and points HISTORY_OUT at fixtures/history-v3/. Synthetic content and sessions only.
//
// Every file is produced by the baseline's own code: the export is `window.__lab.exports()` (buildExport over the
// DOM Reader's journal, observation log and configuration history); stored and computed layers and the canonical
// document are taken from the running reader.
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
      const d = lab.reader.pacer.describe();
      if (!d) { lab.clock!.advance(left); break; }
      if (d.phase === "awaiting-presentation") {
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
const mode = async (page: Page, id: string) => { await page.getByTestId("mode").selectOption(id); await settle(page); };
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
  writeFileSync(join(dir, "scenario.json"), JSON.stringify({ schema: "history-v3-scenario/1", scenario: name, description, steps, exportNames: x.files.names }, null, 1) + "\n");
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

test("h1-timed-rsvp: ordinary timed progression", async ({ page }) => {
  await mode(page, "rsvp-word");
  await page.getByTestId("playpause").click();
  await tick(page, 2000);
  await page.getByTestId("playpause").click();
  await settle(page);
  await save(page, "h1-timed-rsvp", "RSVP word reading at the preset speed: Play, 2 s of timed progression, Pause (lab controls)",
    ["mode rsvp-word", "click Play", "tick 2000 ms", "click Pause"]);
});

test("h2-configuration-changes: speed change and mode switches during timed reading", async ({ page }) => {
  await mode(page, "rsvp-word");
  await page.getByTestId("playpause").click();
  await tick(page, 1000);
  await page.evaluate(() => window.__lab!.setWpm(300));
  await settle(page);
  await tick(page, 1000);
  await mode(page, "paced-phrase");
  await tick(page, 2000);
  await mode(page, "phrase");
  await settle(page);
  await save(page, "h2-configuration-changes", "Timed RSVP, a speed preference change to 300 wpm (a new effective configuration), a switch to paced phrases, then to manual phrases",
    ["mode rsvp-word", "click Play", "tick 1000 ms", "setWpm(300)", "tick 1000 ms", "mode paced-phrase", "tick 2000 ms", "mode phrase"]);
});

test("h3-computed-pages: page navigation over a computed page layer, with a relayout", async ({ page }) => {
  await mode(page, "conventional");
  for (let i = 0; i < 3; i++) await dispatch(page, { type: "nav.next" });
  await page.evaluate(() => window.__lab!.setLargeText(true));
  await settle(page);
  for (let i = 0; i < 2; i++) await dispatch(page, { type: "nav.next" });
  await dispatch(page, { type: "nav.previous" });
  await save(page, "h3-computed-pages", "Conventional paginated reading: three page turns, large text (relayout: a new computed page layer), two more turns and one back",
    ["mode conventional", "nav.next ×3", "setLargeText(true)", "nav.next ×2", "nav.previous"]);
});

test("h4-freeze: a page-lifecycle freeze and resume during timed reading", async ({ page }) => {
  await mode(page, "rsvp-word");
  await page.getByTestId("playpause").click();
  await tick(page, 700);
  await page.evaluate(() => document.dispatchEvent(new Event("freeze")));
  await settle(page);
  await page.evaluate(() => window.__lab!.clock!.advance(1000));
  await page.evaluate(() => document.dispatchEvent(new Event("resume")));
  await settle(page);
  await tick(page, 500);
  await save(page, "h4-freeze", "Timed RSVP; the page receives a lifecycle 'freeze' event (the baseline reader treats it like hiding: a system pause), 1 s passes, then 'resume' (visible again; playback does not restart by itself)",
    ["mode rsvp-word", "click Play", "tick 700 ms", "document freeze event", "clock +1000 ms", "document resume event", "tick 500 ms"]);
});
