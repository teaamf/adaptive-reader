// R1: real documents in the practical reader.
import { existsSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";

const settle = (page: Page) => page.evaluate(() => window.__lab!.reader.settled());
const describe = (page: Page) => page.evaluate(() => JSON.parse(JSON.stringify(window.__lab!.reader.describe())));
async function openDoc(page: Page, id: string) {
  await page.getByTestId("document").selectOption(id);
  await page.waitForFunction((d) => window.__lab?.document.entry.id === d && window.__lab.reader.session.ctx.doc.docId === d, id, { timeout: 30_000 });
  await settle(page);
}
const chapterTitles = (page: Page) => page.evaluate(() => window.__lab!.document.chapters.map((c) => c.title));
const progress = async (page: Page) => (await describe(page)).state.progress.start as number;

// Whole books relayout on every mode or size change; under parallel workers that takes seconds per step.
test.describe.configure({ timeout: 90_000 });

test.beforeEach(async ({ page }) => {
  await page.goto("/?ui=lab");
  await page.waitForFunction(() => Boolean(window.__lab?.reader));
  await settle(page);
});

test("1. the shelf lists the fixture and the corpus; Alice opens with its twelve chapters", async ({ page }) => {
  const options = await page.getByTestId("document").locator("option").allTextContents();
  // The PLOS article is listed only where its page is bundled (the public distribution leaves it out).
  const plos = existsSync(new URL("../../../corpus/raw/plos-pone-0153786.html", import.meta.url));
  expect(options).toEqual(expect.arrayContaining([expect.stringContaining("Multilingual fixture"), "Alice's Adventures in Wonderland", "The Adventures of Sherlock Holmes", "O Mandarim", ...(plos ? [expect.stringContaining("Speed Limits")] : [])]));
  if (!plos) expect(options.some((o) => o.includes("Speed Limits"))).toBe(false);
  await openDoc(page, "alice");
  expect((await chapterTitles(page)).filter((t) => /^CHAPTER [IVX]+\./.test(t))).toHaveLength(12);
  // Provenance reaches the session manifest.
  const manifest = JSON.parse((await page.evaluate(() => window.__lab!.exports())).manifest);
  expect(manifest.document).toMatchObject({ docId: "alice", sourceHashBasis: "bytes", sourcePackageHash: "ed5ae759a00c294b8879001f791fdfab55bdf2062242135758c5c97f97c4c737" });
});

test("2. chapter navigation: table of contents and next/previous chapter", async ({ page }) => {
  await openDoc(page, "alice");
  const chapters = await page.evaluate(() => window.__lab!.document.chapters);
  const iii = chapters.findIndex((c) => c.title.startsWith("CHAPTER III."));
  await page.getByTestId("chapter").selectOption(String(iii));
  await settle(page);
  expect(await progress(page)).toBe(chapters[iii]!.start);
  await expect(page.getByTestId("status-chapter")).toContainText("CHAPTER III.");
  await page.getByTestId("chapter-next").click();
  await settle(page);
  expect(await progress(page)).toBe(chapters[iii + 1]!.start);
  // The page on screen contains the chapter start.
  const shown = await page.evaluate(() => {
    const r = window.__lab!.reader;
    const p = r.session.ctx.layers.page!.spans[(r.describe().layout as { page: number }).page]!;
    return p.start <= r.session.state.progress.start && r.session.state.progress.start < p.end;
  });
  expect(shown).toBe(true);
  await page.getByTestId("chapter-prev").click();
  await settle(page);
  expect(await progress(page)).toBe(chapters[iii]!.start);
});

test("3. each document keeps its own position, across a reload", async ({ page }) => {
  await openDoc(page, "alice");
  await page.getByTestId("chapter").selectOption("6");
  await settle(page);
  for (let i = 0; i < 2; i++) await page.getByRole("button", { name: "Next", exact: true }).click();
  await settle(page);
  const alice = await progress(page);
  await openDoc(page, "mandarim");
  await page.getByTestId("chapter").selectOption("4");
  await settle(page);
  const mandarim = await progress(page);
  expect(mandarim).toBeGreaterThan(0);
  await page.waitForTimeout(400); // positions are saved at most every 2 s while reading and always when leaving or hiding the page
  await page.reload();
  await page.waitForFunction(() => window.__lab?.document.entry.id === "mandarim");
  await settle(page);
  expect(await progress(page)).toBe(mandarim); // the last document reopens where it was left
  await openDoc(page, "alice");
  expect(await progress(page)).toBe(alice);
  await expect(page.getByTestId("position-notice")).toHaveCount(0); // same revision: exact, no question asked
});

test("4. switching modes and text size in a real book never moves the reader", async ({ page }) => {
  await openDoc(page, "sherlock");
  await page.getByTestId("chapter").selectOption("8");
  await settle(page);
  for (let i = 0; i < 3; i++) await page.getByRole("button", { name: "Next", exact: true }).click();
  await settle(page);
  const at = await progress(page);
  for (const m of ["phrase", "magnified-pane", "rsvp-word", "paced-sentence", "conventional"]) {
    await page.getByTestId("mode").selectOption(m);
    await settle(page);
    expect(await progress(page)).toBe(at);
  }
  const pages = (await describe(page)).pages;
  const before = (await describe(page)).effectiveHash;
  await page.getByTestId("font-size").selectOption("28");
  // Re-resolution is asynchronous: wait for the new configuration to reach the reader, then for its layout.
  await page.waitForFunction((h) => window.__lab!.reader.config.effectiveHash !== h, before);
  await settle(page);
  const d = await describe(page);
  expect(d.state.progress.start).toBe(at);
  expect(d.pages).toBeGreaterThan(pages);
  expect(d.report).toContainEqual(expect.objectContaining({ path: "presentation.typography.fontSizePx", source: "preference" }));
});

test("5. importing local HTML never runs its scripts; the document persists on this device", async ({ page }) => {
  const html = `<!doctype html><html lang="en"><head><script>window.pwned = 1</script></head><body>
    <h1>My notes</h1><p>First paragraph of my own document.</p>
    <img src="x" onerror="window.pwned = 2"><iframe srcdoc="<script>parent.pwned = 3</script>"></iframe>
    <h2>One</h2><p>Alpha.</p><h2>Two</h2><p>Beta.</p><h2>Three</h2><p>Gamma.</p>
    <a href="javascript:window.pwned = 4">bad link</a><script>window.pwned = 5</script></body></html>`;
  await page.getByTestId("import").setInputFiles({ name: "my-notes.html", mimeType: "text/html", buffer: Buffer.from(html) });
  await page.waitForFunction(() => window.__lab?.document.entry.origin === "local", undefined, { timeout: 15_000 });
  await settle(page);
  const r = await page.evaluate(() => ({
    pwned: (window as { pwned?: number }).pwned ?? null,
    text: window.__lab!.reader.session.ctx.doc.text,
    chapters: window.__lab!.document.chapters.map((c) => c.title),
    renderedScripts: document.querySelectorAll("[data-testid=reader] script, [data-testid=reader] img, [data-testid=reader] iframe").length,
    links: [...document.querySelectorAll("[data-testid=reader] a")].map((a) => a.getAttribute("href")),
  }));
  expect(r.pwned).toBeNull();
  expect(r.renderedScripts).toBe(0);
  expect(r.links).toEqual([]); // the javascript: link is text only
  expect(r.text).toContain("First paragraph of my own document.");
  expect(r.text).not.toContain("pwned");
  expect(r.chapters).toEqual(expect.arrayContaining(["One", "Two", "Three"])); // the three h2 headings
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await settle(page);
  await page.waitForTimeout(400);
  const at = await progress(page);
  await page.reload();
  await page.waitForFunction(() => window.__lab?.document.entry.origin === "local");
  await settle(page);
  expect(await progress(page)).toBe(at);
  await expect(page.getByTestId("document").locator("option", { hasText: "my-notes (imported)" })).toHaveCount(1);
});

test("6. importing plain text detects chapters without markup", async ({ page }) => {
  const txt = "A Small Book\n\nCHAPTER I.\nThe Start\n\nIt was a dark\nand stormy night.\n\nCHAPTER II.\nThe Middle\n\nThings <b>happened</b>.\n\nCHAPTER III.\nThe End\n\nAnd then it ended.\n";
  await page.getByTestId("import").setInputFiles({ name: "small.txt", mimeType: "text/plain", buffer: Buffer.from(txt) });
  await page.waitForFunction(() => window.__lab?.document.entry.origin === "local", undefined, { timeout: 15_000 });
  await settle(page);
  const r = await page.evaluate(() => ({ chapters: window.__lab!.document.chapters.map((c) => c.title), text: window.__lab!.reader.session.ctx.doc.text }));
  expect(r.chapters).toEqual(["Front matter", "CHAPTER I. The Start", "CHAPTER II. The Middle", "CHAPTER III. The End"]);
  expect(r.text).toContain("It was a dark and stormy night.");
  expect(r.text).toContain("Things <b>happened</b>."); // markup in text stays text
});

test("7. the page map of a real book matches word-by-word measurement", async ({ page }) => {
  await openDoc(page, "alice");
  const r = await page.evaluate(() => {
    const reader = window.__lab!.reader;
    const pages = reader.session.ctx.layers.page!.spans.map((s) => s.start);
    // Ground truth: the page of every word, measured individually.
    const content = reader.projection.root;
    const origin = content.getBoundingClientRect().left;
    const stride = (reader.describe().layout as { stride: number }).stride;
    const starts: number[] = [];
    let last = -1;
    for (const w of reader.session.ctx.layers.word!.spans) {
      const rect = reader.projection.rangeFor(w)?.getClientRects()[0];
      if (!rect) continue;
      const p = Math.max(0, Math.floor((rect.left - origin + 1) / stride));
      if (p > last) {
        starts.push(last < 0 ? 0 : w.start);
        last = p;
      }
    }
    return { pages, starts };
  });
  expect(r.pages.length).toBeGreaterThan(50);
  expect(r.pages).toEqual(r.starts);
});

// R3.1b (r3-spec 07 §9; O23 §3D): functional checks only. The wall-clock requirements of this test (open < 20 s, page
// turn < 1 s, relayout < 10 s) moved unchanged to the controlled benchmark, apps/lab/bench/long-book.bench.ts, run
// alone with one worker; they are still requirements and still exercised. Recorded as a specification-driven move.
test("8. a long book is usable: it opens, paginates, turns pages and lays out again", async ({ page }) => {
  await openDoc(page, "sherlock");
  const d = await describe(page);
  expect(d.pages).toBeGreaterThan(200);
  let at = await progress(page);
  for (let i = 0; i < 5; i++) {
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await settle(page);
    const next = await progress(page);
    expect(next).toBeGreaterThan(at);
    at = next;
  }
  await page.setViewportSize({ width: 700, height: 600 });
  await settle(page);
  expect((await describe(page)).pages).toBeGreaterThan(200);
  expect(await progress(page)).toBe(at); // the position survives the relayout
});

test("9. headings keep their semantics in the rendered text", async ({ page }) => {
  test.skip(!existsSync(new URL("../../../corpus/raw/plos-pone-0153786.html", import.meta.url)), "the PLOS page is not in this distribution");
  await openDoc(page, "plos-rsvp");
  const r = await page.evaluate(() => {
    const heads = [...document.querySelectorAll("[data-testid=reader] [role=heading]")].map((h) => h.textContent);
    const captions = document.querySelectorAll("[data-testid=reader] [data-block=caption]").length;
    return { heads, captions };
  });
  expect(r.heads).toEqual(expect.arrayContaining(["Abstract", "Introduction", "References"]));
  expect(r.captions).toBeGreaterThanOrEqual(6);
  const tree = await page.getByTestId("reader").ariaSnapshot();
  expect(tree).toContain('heading "Introduction" [level=2]');
});

test("10. a saved place awaiting confirmation is never overwritten until the reader answers (F1)", async ({ page }) => {
  // A place saved in an earlier session whose context no longer matches anything: restoring it needs the
  // reader's confirmation. Seeded once, before the app starts (seeding while a reader is open would let that
  // reader legitimately save over it when it closes).
  const key = "rf.position.fixture-multilingual";
  const seeded = JSON.stringify({
    schema: "saved-position/1", docId: "fixture-multilingual", revisionHash: "an-older-revision", configuration: "conventional", savedAt: "2026-11-01T00:00:00.000Z",
    locator: { revisionHash: "an-older-revision", anchor: { start: 999, side: "after" }, quote: { exact: "", prefix: "text that no longer exists anyw", suffix: "here in the current revision 12" }, sourceHint: { href: "fixtures/multilingual/rev1.html", start: null, end: null }, progression: 0.5 },
  });
  await page.addInitScript(([k, v]) => {
    if (sessionStorage.getItem("seeded-f1")) return;
    sessionStorage.setItem("seeded-f1", "1");
    localStorage.setItem(k!, v!);
  }, [key, seeded]);
  const stored = () => page.evaluate((k) => localStorage.getItem(k), key);
  for (let i = 0; i < 2; i++) {
    await page.reload();
    await page.waitForFunction(() => window.__lab?.reader.session.ctx.doc.docId === "fixture-multilingual");
    await settle(page);
    await expect(page.getByTestId("position-notice")).toBeVisible();
    expect(await progress(page)).toBe(0);
    expect(await stored()).toBe(seeded); // reload without answering: the saved place is untouched
  }
  await openDoc(page, "alice");
  expect(await stored()).toBe(seeded); // leaving without answering: untouched
  await openDoc(page, "fixture-multilingual");
  await expect(page.getByTestId("position-notice")).toBeVisible();
  expect(await stored()).toBe(seeded);
  // Answering moves the reader to the suggestion and only then replaces the saved place.
  await page.getByTestId("position-go").click();
  await settle(page);
  const at = await progress(page);
  // No context match: the suggestion is the saved proportion (0.5) of the text, snapped back to a grapheme boundary.
  const half = await page.evaluate(() => Math.round(0.5 * Array.from(window.__lab!.reader.session.ctx.doc.text).length));
  expect(half - at).toBeGreaterThanOrEqual(0);
  expect(half - at).toBeLessThan(8);
  await expect(page.getByTestId("position-notice")).toHaveCount(0);
  const after = JSON.parse((await stored())!);
  expect(after.locator.anchor.start).toBe(at);
});

test("11. importing a document makes no network request and triggers no blocked load (N7 oracle)", async ({ page }) => {
  const sentinel = "r1-sentinel.invalid";
  const requests: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes(sentinel)) requests.push(r.url());
  });
  await page.evaluate(() => {
    (window as unknown as { __violations: string[] }).__violations = [];
    document.addEventListener("securitypolicyviolation", (e) => (window as unknown as { __violations: string[] }).__violations.push(e.blockedURI));
  });
  const u = (p: string) => `https://${sentinel}/${p}`;
  const html = `<!doctype html><html lang="en"><head>
    <link rel="stylesheet" href="${u("style.css")}"><link rel="preload" as="image" href="${u("preload.png")}">
    <style>@import url("${u("import.css")}"); body { background: url("${u("bg.png")}") }</style></head>
    <body><h1>Network probe</h1><p>Text that should be read.</p>
    <img src="${u("img.png")}" srcset="${u("img-2x.png")} 2x"><picture><source srcset="${u("source.webp")}"><img src="${u("pic.png")}"></picture>
    <p style="background-image: url('${u("inline.png")}')">Styled paragraph.</p>
    <video poster="${u("poster.png")}" src="${u("video.mp4")}"></video><audio src="${u("audio.mp3")}"></audio>
    <iframe src="${u("frame.html")}"></iframe><object data="${u("object.swf")}"></object><embed src="${u("embed.swf")}">
    <svg><image href="${u("svg.png")}"></image></svg><script src="${u("script.js")}"></script>
    <h2>One</h2><p>A.</p><h2>Two</h2><p>B.</p><h2>Three</h2><p>C.</p></body></html>`;
  await page.getByTestId("import").setInputFiles({ name: "network-probe.html", mimeType: "text/html", buffer: Buffer.from(html) });
  await page.waitForFunction(() => window.__lab?.document.entry.origin === "local", undefined, { timeout: 15_000 });
  await settle(page);
  await page.waitForTimeout(1500); // give any stray load time to start
  const violations = await page.evaluate(() => (window as unknown as { __violations: string[] }).__violations);
  expect(await page.evaluate(() => window.__lab!.reader.session.ctx.doc.text)).toContain("Text that should be read.");
  expect(requests).toEqual([]);
  expect(violations.filter((v) => v.includes(sentinel))).toEqual([]);
});

test("12. moving without answering the question makes the new place the saved place (V1)", async ({ page }) => {
  const key = "rf.position.fixture-multilingual";
  const seeded = JSON.stringify({
    schema: "saved-position/1", docId: "fixture-multilingual", revisionHash: "an-older-revision", configuration: "conventional", savedAt: "2026-11-01T00:00:00.000Z",
    locator: { revisionHash: "an-older-revision", anchor: { start: 999, side: "after" }, quote: { exact: "", prefix: "text that no longer exists anyw", suffix: "here in the current revision 12" }, sourceHint: { href: "fixtures/multilingual/rev1.html", start: null, end: null }, progression: 0.5 },
  });
  await page.addInitScript(([k, v]) => {
    if (sessionStorage.getItem("seeded-v1")) return;
    sessionStorage.setItem("seeded-v1", "1");
    localStorage.setItem(k!, v!);
  }, [key, seeded]);
  await page.reload();
  await page.waitForFunction(() => window.__lab?.reader.session.ctx.doc.docId === "fixture-multilingual");
  await settle(page);
  await expect(page.getByTestId("position-notice")).toBeVisible();
  await page.getByRole("button", { name: "Next", exact: true }).click(); // the reader just starts reading
  await settle(page);
  const at = await progress(page);
  expect(at).toBeGreaterThan(0);
  await expect(page.getByTestId("position-notice")).toHaveCount(0);
  await page.reload();
  await page.waitForFunction(() => window.__lab?.reader.session.ctx.doc.docId === "fixture-multilingual");
  await settle(page);
  expect(await progress(page)).toBe(at); // the deliberate move answered the question
  await expect(page.getByTestId("position-notice")).toHaveCount(0);
});

test("13. during automatic progression the place is saved without leaving the page (V7, F6)", async ({ page }) => {
  await page.goto("/?ui=lab&clock=fake");
  await page.waitForFunction(() => Boolean(window.__lab?.reader && window.__lab.clock));
  await settle(page);
  await page.getByTestId("mode").selectOption("rsvp-word");
  await settle(page);
  await page.getByTestId("playpause").click();
  const storedAt = () => page.evaluate(() => JSON.parse(localStorage.getItem("rf.position.fixture-multilingual") ?? "null")?.locator.anchor.start ?? null);
  // Advance the fake clock in small steps with frames between (presentation-driven pacing), for ~3 s of real time.
  const t0 = Date.now();
  while (Date.now() - t0 < 3000) {
    await page.evaluate(async () => {
      window.__lab!.clock!.advance(250);
      await new Promise((r) => requestAnimationFrame(() => r(null)));
    });
  }
  const at = await progress(page);
  expect(at).toBeGreaterThan(0);
  const stored = await storedAt();
  expect(stored).not.toBeNull();
  expect(stored).toBeGreaterThan(0); // saved while playing, not only on leave (a debounce would never have fired)
});

/** A saved place for the fixture that needs the reader's confirmation (no context match), seeded once before the app starts. */
async function seedPending(page: Page, flag: string): Promise<{ key: string; seeded: string }> {
  const key = "rf.position.fixture-multilingual";
  const seeded = JSON.stringify({
    schema: "saved-position/1", docId: "fixture-multilingual", revisionHash: "an-older-revision", configuration: "conventional", savedAt: "2026-11-01T00:00:00.000Z",
    locator: { revisionHash: "an-older-revision", anchor: { start: 999, side: "after" }, quote: { exact: "", prefix: "text that no longer exists anyw", suffix: "here in the current revision 12" }, sourceHint: { href: "fixtures/multilingual/rev1.html", start: null, end: null }, progression: 0.5 },
  });
  await page.addInitScript(([f, k, v]) => {
    if (sessionStorage.getItem(f!)) return;
    sessionStorage.setItem(f!, "1");
    localStorage.setItem(k!, v!);
  }, [flag, key, seeded]);
  return { key, seeded };
}

test("14. a stored place with a broken structure never stops the reader opening (W1)", async ({ page }) => {
  const key = "rf.position.fixture-multilingual";
  const broken = JSON.stringify({ schema: "saved-position/1", docId: "fixture-multilingual", revisionHash: "x", configuration: "conventional", savedAt: "2026-11-01T00:00:00.000Z", locator: null });
  await page.addInitScript(([k, v]) => {
    if (sessionStorage.getItem("seeded-w1")) return;
    sessionStorage.setItem("seeded-w1", "1");
    localStorage.setItem(k!, v!);
  }, [key, broken]);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  for (let i = 0; i < 2; i++) { // and again after a reload, since the lab reopens the last document
    await page.reload();
    await page.waitForFunction(() => window.__lab?.reader.session.ctx.doc.docId === "fixture-multilingual", undefined, { timeout: 15_000 });
    await settle(page);
    expect(await progress(page)).toBe(0);
    await expect(page.getByTestId("position-notice")).toHaveCount(0);
  }
  expect(errors).toEqual([]);
});

test("15. after switching away from a pending question, its notice cannot act on the closed reader (V2)", async ({ page }) => {
  const { key, seeded } = await seedPending(page, "seeded-v2");
  const stored = () => page.evaluate((k) => localStorage.getItem(k), key);
  await page.reload();
  await page.waitForFunction(() => window.__lab?.reader.session.ctx.doc.docId === "fixture-multilingual");
  await settle(page);
  await openDoc(page, "alice"); // Alice is now cached: opening it again needs no hashing
  await openDoc(page, "fixture-multilingual");
  await expect(page.getByTestId("position-notice")).toBeVisible();
  // Hold every SHA-256 digest, so the next reader stays in configuration resolution after the old one has closed.
  await page.evaluate(() => {
    const w = window as unknown as { __held: number; __release: () => void };
    const subtle = crypto.subtle;
    const original = subtle.digest.bind(subtle);
    w.__held = 0;
    const gate = new Promise<void>((r) => (w.__release = () => {
      delete (subtle as unknown as { digest?: unknown }).digest; // back to the prototype's method
      r();
    }));
    (subtle as unknown as { digest: typeof original }).digest = async (...a: Parameters<typeof original>) => {
      w.__held++;
      await gate;
      return original(...a);
    };
  });
  await page.getByTestId("document").selectOption("alice");
  // The fixture's reader has closed (its session ended) and the next one is held in configuration resolution;
  // two frames let React render whatever the closing reader left on screen.
  await page.waitForFunction(() => window.__lab!.reader.observations.entries.at(-1)?.type === "session.end" && (window as unknown as { __held: number }).__held > 0, undefined, { timeout: 30_000 });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(null)))));
  const noticeCount = await page.getByTestId("position-notice").count();
  if (noticeCount > 0) await page.getByTestId("position-start").click(); // what a reader could do in that window
  await page.evaluate(() => (window as unknown as { __release: () => void }).__release());
  await page.waitForFunction(() => window.__lab?.reader.session.ctx.doc.docId === "alice", undefined, { timeout: 30_000 });
  await settle(page);
  expect(await stored()).toBe(seeded); // the fixture's place is still the one awaiting an answer
  expect(noticeCount).toBe(0);
});

test("16. hiding the page saves a place the throttle has not saved yet (V7)", async ({ page }) => {
  const r = await page.evaluate(() => {
    const lab = window.__lab!;
    const storedAt = () => JSON.parse(localStorage.getItem("rf.position.fixture-multilingual") ?? "null")?.locator.anchor.start ?? null;
    // Two moves in one task: the second is always inside the 2 s throttle window, so it is not saved yet.
    lab.reader.dispatch({ type: "nav.next" });
    lab.reader.dispatch({ type: "nav.next" });
    const at = lab.reader.session.state.progress.start;
    const before = storedAt();
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    const after = storedAt();
    delete (document as unknown as { visibilityState?: unknown }).visibilityState;
    return { at, before, after };
  });
  expect(r.at).toBeGreaterThan(0);
  expect(r.before).not.toBe(r.at); // precondition: the throttle held the second move back
  expect(r.after).toBe(r.at);
});
