// R3.1a (O20 §3; r3-spec 07 §1): the redo's reproductions R-A…R-H, plus two known gaps, as assertion-based tests.
//
// Each case has two parts:
//   1. "today:"  asserts the behaviour of the code at f9b988c, labelled KNOWN DEFECT (contradicts a design decision or
//      the specification) or SPECIFIED TODAY (correct under the current ADRs, changed by a ruling). A known-defect
//      assertion is never counted as an acceptance criterion.
//   2. "target:" the expected result stated independently from the governing ruling (O20 r1–r24 / r3-spec), written
//      with `target(...)` (it.fails that accepts only the intended assertion failure): it must fail today, on that assertion. When R3.2b implements the ruling, the target starts passing, `it.fails`
//      reports it, and the pair is converted through a documented oracle change (r3-spec 08 §3) — never silently.
//
// R3.2b (O27 §7): the rulings behind R-A, R-B, R-C, R-D, R-E, R-G, R-H and both known gaps are implemented, so each pair
// is converted: the target becomes an ordinary acceptance test with the same independently stated expectation, and the
// "today" assertion (behaviour at f9b988c, no longer executable against the replaced pacer) is recorded, with the old
// assertion text, in the (unpublished) development notes. R-B is rewritten with an explicitly disabled configuration,
// because the shipped phrase preset is no longer a configuration without progression (O21 A1). No targets remain.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  type ActionEntry, type ConfigResolution, ConfigurationError, FakeClock, initialState, intervalDuration, makeLayer, Scheduler, schedulerPort, type ReadingContext,
  ReadingSession, replayJournal, resolveConfiguration, runtimeInfo, toModeConfig, WPM_V2_DEFAULTS,
} from "../src/index.js";
import { readingContext } from "./modes.js";

const dir = (sub: string) => fileURLToPath(new URL(`../../../configurations/${sub}/`, import.meta.url));
const load = (sub: string): Record<string, any> =>
  Object.fromEntries(readdirSync(dir(sub)).map((f) => {
    const d = JSON.parse(readFileSync(dir(sub) + f, "utf8"));
    return [d.metadata.id, d];
  }));

let base: ReadingContext;
let library: Record<string, any>;
let ui: any;
let devices: Record<string, any>;

beforeAll(async () => {
  library = load("modes");
  ui = load("interfaces").standard;
  devices = load("devices");
  const ctx = await readingContext();
  const configs: Record<string, ConfigResolution> = Object.fromEntries(await Promise.all(["rsvp-word", "conventional", "phrase"].map(async (id) => [id, await resolveConfiguration({ interfaceProfile: ui, modeId: id, library, device: devices.desktop })] as const)));
  base = { ...ctx, modes: Object.fromEntries(Object.entries(configs).map(([id, r]) => [id, { ...toModeConfig(r.effective), effectiveHash: r.effectiveHash }])) };
});

function rig({ ack = true, mode = "rsvp-word" } = {}) {
  const clock = new FakeClock();
  const session = new ReadingSession(base, initialState(base, mode, 0), undefined, { now: () => clock.now(), sessionId: "repro" });
  const scheduler = new Scheduler(schedulerPort(session), clock);
  if (ack) session.subscribe((e) => {
    if (e.kind === "execution" && e.entry.op !== "release") return;
    scheduler.acknowledge(scheduler.requestPresentation());
  });
  const sources = () => session.journal.entries.filter((e): e is ActionEntry => e.kind === "action").map((e) => `${e.action.type}:${e.outcome.status}:${e.source.kind === "system" ? e.source.reason : e.source.kind}`);
  const sheet = (on: boolean) => session.setObstructed("sheet:settings", on);
  return { clock, session, scheduler, sources, sheet };
}

/**
 * An expected-failure target (O22 §4). It must fail today, and only on its intended assertion: `intended` is matched
 * against the failure message of that labelled assertion. Any other outcome makes the body return normally, so
 * `it.fails` reports the target as failing: an unrelated exception, a different assertion, or the target being met
 * (then it is converted into an ordinary acceptance test through a documented oracle change, r3-spec 08 §3).
 * An expected-failure target is never a completed requirement.
 */
/** Only an assertion failure whose message matches `intended` counts; any other error never does. */
function isIntendedFailure(intended: RegExp, e: unknown): boolean {
  return e instanceof Error && e.name === "AssertionError" && intended.test(e.message);
}

describe("expected-failure target rule (O22 §4)", () => {
  it("an unrelated exception or a different assertion is never accepted as the intended failure", () => {
    const intended = /R-X value: expected 1 to be 2/;
    const assertion = (f: () => void) => { try { f(); } catch (e) { return e; } return null; };
    expect(isIntendedFailure(intended, assertion(() => expect(1, "R-X value").toBe(2)))).toBe(true);
    expect(isIntendedFailure(intended, assertion(() => expect(3, "R-X value").toBe(2)))).toBe(false); // same assertion, other value
    expect(isIntendedFailure(intended, assertion(() => expect(1, "R-Y other").toBe(2)))).toBe(false); // another assertion
    expect(isIntendedFailure(intended, new TypeError("R-X value: expected 1 to be 2"))).toBe(false); // an exception, not an assertion
    expect(isIntendedFailure(intended, "R-X value: expected 1 to be 2")).toBe(false); // a thrown non-error
  });
});

function target(name: string, intended: RegExp, body: () => void | Promise<void>) {
  it.fails(name, async () => {
    try {
      await body();
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (isIntendedFailure(intended, e)) throw e;
      if (process.env.TARGET_DEBUG) console.error(`[target] ${name}: ${e instanceof Error ? e.name : typeof e}: ${message}`);
      return; // not the intended failure: it.fails will report this target
    }
  });
}

describe("R-A resume during obstruction (governing: O20 r1, r3-spec 02 §4)", () => {
  // Converted in R3.2b (was a target; the "today" half asserted that the resume advanced text behind the sheet).
  it("acceptance (r1): Play under obstruction records intent but nothing advances until the obstruction ends", () => {
    const r = rig();
    r.session.dispatch({ type: "playback.resume" });
    r.sheet(true);
    const at = r.session.state.progress.start;
    r.session.dispatch({ type: "playback.resume" });
    r.clock.advance(5000);
    expect([r.session.state.intent, r.session.state.progress.start]).toEqual(["playing", at]);
    r.sheet(false);
    r.clock.advance(250);
    expect(r.session.state.progress.start).toBeGreaterThan(at);
  });
});

describe("R-B round trip through a configuration without progression during an obstruction (governing: O20 r3)", () => {
  // Converted and rewritten in R3.2b: the shipped phrase preset now has progression (O21 A1), so the round trip goes
  // through an explicitly disabled variant. The "today" half asserted that playback restarted by itself on closing.
  it("acceptance (r3): once progression became unavailable, intent is idle and restoring availability never resumes", () => {
    const r = rig();
    const off = { ...base.modes.phrase!, id: "off", progression: { ...base.modes.phrase!.progression!, automatic: "disabled" as const } };
    r.session.replaceContext({ ...r.session.ctx, modes: { ...r.session.ctx.modes, off } }, "disabled variant");
    r.session.dispatch({ type: "playback.resume" });
    r.sheet(true);
    r.session.dispatch({ type: "mode.switch", payload: { configuration: "off" } });
    expect([r.session.state.intent, r.session.playback]).toEqual(["idle", "manual"]);
    r.session.dispatch({ type: "mode.switch", payload: { configuration: "rsvp-word" } });
    r.sheet(false);
    r.clock.advance(5000);
    expect([r.session.state.intent, r.session.playback, r.session.state.progress.start]).toEqual(["idle", "paused", 0]);
    expect(r.sources()).toContain("playback.pause:applied:progression-disabled");
  });
});

describe("R-C a no-op action during an obstruction (governing: O20 r2; ADR-013:104 amendment)", () => {
  // Converted in R3.2b (the "today" half asserted that the no-op ended the hold and closing resumed nothing).
  it("acceptance (r2): a no-op or rejected action leaves playback intent unchanged, so closing the sheet continues playback", () => {
    const r = rig();
    r.session.dispatch({ type: "playback.resume" });
    r.sheet(true);
    expect(r.session.dispatch({ type: "selection.clear" }).status).toBe("noop"); // nothing to clear
    expect(r.session.dispatch({ type: "x.unknown" } as never).status).toBe("rejected");
    r.sheet(false);
    expect(r.session.playback).toBe("playing");
    r.clock.advance(250);
    expect(r.session.state.progress.start).toBeGreaterThan(0);
  });
});

describe("R-D Play from a manual configuration (governing: O20 r8, r9)", () => {
  // Converted in R3.2b (the "today" half asserted that Play was rejected and no Play binding applied).
  it("acceptance (r8, r9; O21 A1): Play from the shipped phrase preset is one intent action that is applied", () => {
    const s = new ReadingSession(base, initialState(base, "phrase", 0));
    expect(s.input("control.playPause")).toMatchObject({ status: "applied" });
    expect(s.journal.entries.filter((e) => e.kind === "action")).toHaveLength(1);
    expect([s.state.intent, s.state.activeConfiguration]).toEqual(["playing", "phrase"]); // the presentation is not replaced
  });
});

describe("R-E stale acknowledgement on a revisit (governing: r3-spec 04 §6; R3-F4)", () => {
  // Converted in R3.2b (the "today" half asserted that the stale report started the new visit's duration).
  it("acceptance (04 §6): only an acknowledgement of the current presentation generation starts a timer", () => {
    const r = rig({ ack: false });
    r.session.dispatch({ type: "playback.resume" });
    const stale = r.scheduler.requestPresentation(); // the frame requested for the first visit
    r.session.dispatch({ type: "nav.next" });
    r.session.dispatch({ type: "nav.previous" }); // back to the same span: a new visit, the same plan
    expect(r.scheduler.describe()?.phase).toBe("awaiting-acknowledgement");
    expect(r.scheduler.acknowledge(stale)).toBeNull(); // the old report arrives late
    expect(r.scheduler.describe()?.phase).toBe("awaiting-acknowledgement");
    expect(r.scheduler.acknowledge(r.scheduler.requestPresentation())).not.toBeNull();
    expect(r.scheduler.describe()?.phase).toBe("dwelling");
  });

  it("acceptance (04 §6): of two generations requested for the same state, only the later one starts the dwell", () => {
    // P2-6: both requests come after the plan's state, so only the generation comparison can tell them apart.
    const r = rig({ ack: false });
    r.session.dispatch({ type: "playback.resume" });
    const a = r.scheduler.requestPresentation();
    const b = r.scheduler.requestPresentation(); // a newer frame superseded the first before it was reached
    expect(r.scheduler.acknowledge(a)).toBeNull();
    expect(r.scheduler.describe()?.phase).toBe("awaiting-acknowledgement");
    expect(r.scheduler.acknowledge(b)).not.toBeNull();
  });
});

describe("R-F focus count (governing: O20 r13)", () => {
  const resolveWithCount = async (count: number) => {
    const lib = structuredClone(library);
    lib.phrase.spec.selection = { focusUnit: "phrase", count };
    return resolveConfiguration({ interfaceProfile: ui, modeId: "phrase", library: lib, device: devices.desktop });
  };
  // R3.1b: the requirement is implemented, so the R3.1a target became these acceptance tests (O23 §4). The old
  // "today" test recorded the defect (count accepted, then dropped) and was removed with it. Specification-driven
  // oracle change, recorded in the (unpublished) development notes.
  // R3.3 oracle change (r13, O28 §9): the refusal lasted "until R3.3 implements multi-unit focus". The count now reaches
  // the engine (behaviour: r33-scopes.test.ts); a value outside the bound is still refused, naming setting and value.
  it("acceptance (r13, R3.3): a focus count of 3 resolves and reaches the engine; one outside the bound is refused", async () => {
    const r = await resolveWithCount(3);
    expect(toModeConfig(r.effective).focus).toEqual({ layer: "phrase", count: 3 });
    const err = await resolveWithCount(65).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigurationError);
    const issues = (err as ConfigurationError).issues;
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ stage: "semantic", path: "/spec/selection/count", source: "mode:phrase" });
    expect(issues[0]!.message).toMatch(/^focus\.count 65 is outside 1 to 64/);
  });
  it("acceptance (r13, R3.1b): a focus count of exactly 1 still resolves and reaches the engine (control)", async () => {
    const lib = structuredClone(library);
    lib.phrase.spec.selection = { focusUnit: "phrase", count: 1 };
    const r = await resolveConfiguration({ interfaceProfile: ui, modeId: "phrase", library: lib, device: devices.desktop });
    expect(r.effective.spec.selection).toEqual({ focusUnit: "phrase", count: 1 });
    expect(toModeConfig(r.effective).focus).toEqual({ layer: "phrase", count: 1 });
  });
});

describe("R-G hidden versus obstructed (governing: O20 r1, r5)", () => {
  // Converted in R3.2b (the "today" half asserted a resume applied, then answered by a system pause).
  it("acceptance (r5): Play while the document is hidden is rejected with an explicit reason", () => {
    const { session, sources } = rig();
    session.setHidden(true);
    const out = session.dispatch({ type: "playback.resume" });
    expect(out).toMatchObject({ status: "rejected" });
    expect(String((out as { reason?: unknown }).reason)).toMatch(/hidden/);
    expect([session.state.intent, sources()]).toEqual(["idle", ["playback.resume:rejected:direct"]]);
  });
});

describe("R-H replay and obstruction (governing: O20 r4; O21 A3)", () => {
  // Converted in R3.2b (the "today" half asserted that advances behind a sheet replayed with no problem and no trace).
  it("acceptance (r4): inhibition transitions are journalled with their source, nothing advances behind the sheet, and replay checks it", () => {
    const { clock, session, scheduler, sheet } = rig();
    session.dispatch({ type: "playback.resume" });
    clock.advance(600);
    sheet(true);
    session.dispatch({ type: "playback.resume" });
    clock.advance(900);
    scheduler.stop();
    const inhibit = session.journal.entries.filter((e) => e.kind === "execution" && e.op === "inhibit");
    expect(inhibit).toMatchObject([{ inhibition: { kind: "obstructed", source: "sheet:settings" }, sourceIdentity: { element: "sheet:settings" } }]);
    expect(session.journal.entries.filter((e) => e.kind === "action" && e.source.kind === "timeline" && e.t > 600)).toEqual([]);
    const r = replayJournal(session.journal, session.ctx);
    expect([r.divergences, r.problems]).toEqual([[], []]);
  });
});

describe("overlapping hide and obstruction (governing: r3-spec 02 §3–4, O20 r5)", () => {
  // Converted in R3.2b (was a known gap: after sheet → hide → show → close sheet, playback resumed by itself).
  it("acceptance (r5, 02 §4): becoming hidden clears intent; returning to visibility and closing the sheet resume nothing", () => {
    const r = rig();
    r.session.dispatch({ type: "playback.resume" });
    r.clock.advance(500);
    r.sheet(true);
    r.session.setHidden(true);
    r.session.setHidden(false);
    r.sheet(false);
    expect([r.session.state.intent, r.session.playback, r.session.inhibitions]).toEqual(["idle", "paused", []]);
    expect(r.sources()).toContain("playback.pause:applied:document-hidden");
  });
});

describe("a word straddling a page boundary (governing: r3-spec 04 §2 start-inclusion)", () => {
  const pagesSplittingAWord = async () => {
    const words = base.layers.word!.spans;
    const w = words[5]!; // a word of at least two code points, split in the middle by the page boundary
    expect(w.end - w.start).toBeGreaterThan(1);
    const cut = w.start + 1;
    return makeLayer(base.doc, {
      layerKind: "page", origin: "computed", partition: false, nestedIn: null,
      fingerprint: { name: "layout.test-split", version: "1", locale: null, granularity: "page", params: {}, runtime: runtimeInfo() },
      spans: [{ start: 0, end: cut }, { start: cut, end: words[12]!.end }],
    });
  };
  // Converted in R3.2b (was a known gap: the straddling word was counted in both pages, 14 × 250 ms).
  it("acceptance (start-inclusion): adjacent intervals partition the words, so the pages together count 13 words", async () => {
    const page = await pagesSplittingAWord();
    const params = { ...WPM_V2_DEFAULTS, wpm: 240 };
    const parts = page.spans.map((p) => intervalDuration(base, [p.start, p.end], params));
    expect(parts.map((x) => x.quantity)).toEqual([6, 7]); // words[0..5] start in the first page, words[6..12] in the second
    expect(parts.reduce((a, x) => a + x.parts.base, 0)).toBe(13 * 250);
  });
});
