// M5.1 durability in real browser engines (ADR-010 integrity amendment, M5-8): the running session is
// checkpointed to IndexedDB, a closed session is written as completed, and a session whose page was lost
// before its final write is recovered as interrupted, never as completed. Stored files must still verify.
import { expect, type Page, test } from "@playwright/test";

const settle = (page: Page) => page.evaluate(() => window.__lab!.reader.settled());

/** Validate and replay one stored session inside the page, with the lab's own core. */
const verifyStored = (page: Page, sessionId: string) =>
  page.evaluate(async (id) => {
    const lab = window.__lab!;
    const s = (await lab.sessions()).find((x) => x.sessionId === id);
    if (!s) return null;
    const v = await lab.core.validateExport({ manifest: s.manifest, journalText: s.journalText, observationsText: s.observationsText });
    const ctx = lab.core.replayContext(s.manifest, lab.reader.session.ctx.doc, lab.reader.session.ctx.layers);
    const r = v.journal && s.manifest.document.docId === lab.reader.session.ctx.doc.docId
      ? lab.core.replayJournal(v.journal, ctx, { configurations: lab.core.manifestModes(s.manifest), expect: { entries: s.manifest.files.journal.entries, finalDigest: s.manifest.finalDigest }, sessionId: s.manifest.sessionId })
      : null;
    return { status: s.status, manifestState: s.manifest.status.state, entries: s.entries, problems: [...v.problems, ...(r?.problems ?? [])], divergences: r?.divergences.length ?? null };
  }, sessionId);

test.beforeEach(async ({ page }) => {
  await page.goto("/?ui=lab&clock=fake");
  await page.waitForFunction(() => Boolean(window.__lab?.reader && window.__lab.clock));
  await settle(page);
});

test("1. a running session is checkpointed as open; closing it writes it as completed, and both verify", async ({ page }) => {
  const id = await page.evaluate(async () => {
    const lab = window.__lab!;
    lab.reader.dispatch({ type: "nav.next" });
    lab.reader.dispatch({ type: "nav.next" });
    await lab.checkpoint();
    return lab.reader.session.journal.sessionId;
  });
  const open = await verifyStored(page, id);
  expect(open).toMatchObject({ status: "active", manifestState: "in-progress", problems: [], divergences: 0 });
  expect(open!.entries).toBeGreaterThanOrEqual(2);
  // Closing the document ends its session: the final write replaces the checkpoint.
  await page.getByTestId("document").selectOption("alice");
  await page.waitForFunction(() => window.__lab?.reader.session.ctx.doc.docId === "alice", undefined, { timeout: 30_000 });
  await expect.poll(async () => (await page.evaluate((i) => window.__lab!.sessions().then((l) => l.find((s) => s.sessionId === i)?.status), id))).toBe("completed");
  const done = await page.evaluate((i) => window.__lab!.sessions().then((l) => l.find((s) => s.sessionId === i)!), id);
  expect(done.manifest.status.state).toBe("completed");
  expect(done.entries).toBeGreaterThanOrEqual(open!.entries);
  // (The fixture's layers are not loaded any more, so this one is checked for file integrity only.)
  const v = await page.evaluate((s) => window.__lab!.core.validateExport({ manifest: s.manifest, journalText: s.journalText, observationsText: s.observationsText }).then((r) => r.problems), done);
  expect(v).toEqual([]);
});

test("2. a page lost before its final write is recovered as interrupted; its files still verify; the live session is untouched", async ({ page }) => {
  const { id, atCheckpoint } = await page.evaluate(async () => {
    const lab = window.__lab!;
    lab.reader.dispatch({ type: "nav.next" });
    await lab.checkpoint();
    const atCheckpoint = lab.reader.session.journal.entries.length;
    // From now on no write reaches storage: the page is lost before the session could be written as ended.
    IDBObjectStore.prototype.put = function () {
      throw new DOMException("simulated loss of the page", "AbortError");
    };
    lab.reader.dispatch({ type: "nav.next" });
    return { id: lab.reader.session.journal.sessionId, atCheckpoint };
  });
  await page.reload();
  await page.waitForFunction(() => Boolean(window.__lab?.reader && window.__lab.clock));
  await settle(page);
  await page.evaluate(() => window.__lab!.checkpoint());
  // Recovery at start leaves a session that checkpointed within the last minute alone (it may be open in
  // another tab); a minute later the lost one is stale. This page's own session is never touched.
  expect((await verifyStored(page, id))!.status).toBe("active");
  expect(await page.evaluate(() => window.__lab!.recover(Date.now() + 61_000))).toBeGreaterThanOrEqual(1);
  const lost = await verifyStored(page, id);
  expect(lost).toMatchObject({ status: "interrupted", manifestState: "interrupted", problems: [], divergences: 0 });
  expect(lost!.entries).toBe(atCheckpoint); // ends at the last checkpoint: the move after it was never stored
  const liveId = await page.evaluate(() => window.__lab!.reader.session.journal.sessionId);
  expect(liveId).not.toBe(id);
  expect(await verifyStored(page, liveId)).toMatchObject({ status: "active", manifestState: "in-progress" });
  // The reader sees it in the sessions panel.
  await page.getByTestId("sessions").click();
  const panel = page.getByTestId("sessions-panel");
  await expect(panel.locator('tr[data-status="interrupted"]').first()).toBeVisible();
  await expect(panel.locator('tr[data-status="active"]').first()).toContainText("open");
});

test("3. a closed reader accepts no configuration and lays out nothing (M5-12)", async ({ page }) => {
  const before = await page.evaluate(async () => {
    const r = window.__lab!.reader;
    r.destroy("test");
    const counts = { journal: r.session.journal.entries.length, observations: r.observations.entries.length };
    r.reconfigure((r as unknown as { configs: Parameters<typeof r.reconfigure>[0] }).configs); // what a late resolution would do
    return counts;
  });
  await page.setViewportSize({ width: 700, height: 600 }); // a resize would re-measure pages on a live reader
  await page.evaluate(() => new Promise((res) => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(() => res(null))), 300)));
  const after = await page.evaluate(() => ({ journal: window.__lab!.reader.session.journal.entries.length, observations: window.__lab!.reader.observations.entries.length }));
  expect(after).toEqual(before);
});
