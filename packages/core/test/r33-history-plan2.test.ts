// O29 §2: synthetic exports of the accepted R3.2b checkpoint (c1654ac, advancement-plan/2), through the same import path
// an analyst uses. They are the evidence that the adapter in semantics/plan2.ts reproduces that engine: nothing here is
// resolved, segmented or planned anew. The journals are never rewritten; results name the plan version they used.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  type ActionEntry, type CanonicalDocument, type Journal, JOURNAL_SEMANTICS, manifestModes, presentationDurations, replayContext, replayJournal, type SessionManifest, type SpanLayer, subjectExposures, validateExport,
} from "../src/index.js";

const dir = fileURLToPath(new URL("../../../fixtures/history-v4-plan2/", import.meta.url));
const SCENARIOS = ["p1-rate-change", "p2-timed-pages", "p3-modes-and-freeze"];
async function load(name: string) {
  const p = (f: string) => readFileSync(join(dir, name, f), "utf8");
  const manifest = JSON.parse(p("manifest.json")) as SessionManifest;
  const v = await validateExport({ manifest, journalText: p("journal.jsonl"), observationsText: p("observations.jsonl") });
  const ctx = replayContext(manifest, JSON.parse(p("document.json")) as CanonicalDocument, JSON.parse(p("stored-layers.json")) as Record<string, SpanLayer>);
  const opts = { configurations: manifestModes(manifest), expect: { entries: manifest.files.journal.entries, finalDigest: manifest.finalDigest }, sessionId: manifest.sessionId };
  return { manifest, v, ctx, opts, journal: v.journal as Journal };
}
type Plan = Record<string, unknown> & { to: number; dwellMs: number; interval: [number, number]; facts: Record<string, unknown>; coverage: { status: string } };
const timeline = (j: Journal) => j.entries.filter((e): e is ActionEntry => e.kind === "action" && e.source.kind === "timeline").map((e) => (e.source as unknown as { plan: Plan }).plan);

describe("R3.2b history (advancement-plan/2) stays replayable", () => {
  it("the captured files are byte-identical to their recorded SHA-256 and come from the accepted commit", () => {
    const sums = Object.fromEntries(readFileSync(join(dir, "SHA256SUMS"), "utf8").trim().split("\n").map((l) => l.split(/\s+/)).map(([h, f]) => [f!, h!]));
    const found: string[] = [];
    const walk = (d: string) => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else found.push(relative(dir, p).split(sep).join("/")); } };
    walk(dir);
    expect(found.filter((f) => f !== "SHA256SUMS").sort()).toEqual(Object.keys(sums).sort());
    for (const [f, h] of Object.entries(sums)) expect(createHash("sha256").update(readFileSync(join(dir, f))).digest("hex"), f).toBe(h);
    expect(JSON.parse(readFileSync(join(dir, "provenance.json"), "utf8")).baseCommit).toMatch(/^c1654ac/);
  });
  for (const name of SCENARIOS) it(`${name}: validates and replays with no problem or divergence, as plan/2`, async () => {
    const { v, ctx, opts, journal } = await load(name);
    expect(v.problems).toEqual([]);
    expect(journal.semantics.plan).toBe("advancement-plan/2");
    const r = replayJournal(journal, ctx, opts);
    expect({ refused: r.refused ?? false, problems: r.problems, divergences: r.divergences, plan: r.plan }).toEqual({ refused: false, problems: [], divergences: [], plan: "advancement-plan/2" });
    expect(timeline(journal).length).toBeGreaterThan(2);
  });
  it("the set covers what differs between the versions: pages, a plan cut at a page end, layouts nothing measured, a rate change", async () => {
    const plans = (await Promise.all(SCENARIOS.map(load))).flatMap((x) => timeline(x.journal));
    expect(new Set(plans.map((p) => p.coverage.status))).toEqual(new Set(["complete", "subdivided", "unassessed"]));
    expect(plans.every((p) => Object.keys(p.facts).join() === "pages")).toBe(true);
    const { journal } = await load("p1-rate-change");
    expect(journal.entries.some((e) => e.kind === "execution" && e.op === "cancel" && e.reason === "superseded-rate-change")).toBe(true);
  });
  it("an altered plan is still detected, and so is a plan that claims facts its version did not have", async () => {
    const { journal, ctx, opts } = await load("p2-timed-pages");
    const dwell = structuredClone(journal);
    timeline(dwell)[0]!.dwellMs -= 100;
    expect(replayJournal(dwell, ctx, opts).problems.length).toBeGreaterThan(0);
    const pages = structuredClone(journal);
    (timeline(pages)[0]!.facts.pages as Array<[number, number]>)[0]![1] += 1;
    expect(replayJournal(pages, ctx, opts).problems.length).toBeGreaterThan(0);
    const extra = structuredClone(journal);
    timeline(extra)[0]!.facts.visible = [0, 10];
    expect(replayJournal(extra, ctx, opts)).toMatchObject({ refused: true });
  });
  it("is never read as the current version, and other headers are refused", async () => {
    const { journal, ctx, opts } = await load("p1-rate-change");
    const relabelled = { ...structuredClone(journal), semantics: structuredClone(JOURNAL_SEMANTICS) };
    expect(replayJournal(relabelled, ctx, opts)).toMatchObject({ refused: true }); // /3 evidence lacks nothing silently
    for (const semantics of [{ ...journal.semantics, plan: "advancement-plan/1" }, { ...journal.semantics, execution: "execution-evidence/1" }, { ...journal.semantics, reducer: "reading-reducer/1" }]) {
      expect(replayJournal({ ...structuredClone(journal), semantics }, ctx, opts)).toMatchObject({ refused: true });
    }
  });
  it("its observations keep their version: /3 metrics, and subjects that say only what was selected", async () => {
    const { v } = await load("p1-rate-change");
    const d = presentationDurations(v.observations);
    expect(new Set(d.map((x) => x.metric))).toEqual(new Set(["ui_presentation_ms/3"]));
    const s = subjectExposures(v.observations);
    expect(new Set(s.filter((x) => x.kind === "focal").map((x) => x.quantity))).toEqual(new Set(["selected"]));
    expect(s.some((x) => x.quantity === "visible")).toBe(false); // nothing in R3.2b was measured on screen
    expect(new Set(s.filter((x) => x.kind === "region").map((x) => x.quantity))).toEqual(new Set(["page-derived"]));
  });
});
