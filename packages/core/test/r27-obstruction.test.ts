// O17 item 1: an interface obstruction (a sheet over the text) holds paced playback without changing
// progression, and presentation while obstructed is not counted as exposure.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  type ActionEntry, type ConfigResolution, FakeClock, initialState, ObservationLog, Scheduler, schedulerPort, presentationDurations,
  type ReadingContext, ReadingSession, replayJournal, resolveConfiguration, toModeConfig,
} from "../src/index.js";
import { readingContext } from "./modes.js";

const dir = (sub: string) => fileURLToPath(new URL(`../../../configurations/${sub}/`, import.meta.url));
const load = (sub: string): Record<string, any> =>
  Object.fromEntries(readdirSync(dir(sub)).map((f) => {
    const d = JSON.parse(readFileSync(dir(sub) + f, "utf8"));
    return [d.metadata.id, d];
  }));
let base: ReadingContext;

beforeAll(async () => {
  const library = load("modes");
  const ui = load("interfaces").standard;
  const devices = load("devices");
  const ctx = await readingContext();
  const configs: Record<string, ConfigResolution> = Object.fromEntries(await Promise.all(["rsvp-word", "conventional"].map(async (id) => [id, await resolveConfiguration({ interfaceProfile: ui, modeId: id, library, device: devices.desktop })] as const)));
  base = { ...ctx, modes: Object.fromEntries(Object.entries(configs).map(([id, r]) => [id, { ...toModeConfig(r.effective), effectiveHash: r.effectiveHash }])) };
});

function rig() {
  const clock = new FakeClock();
  const session = new ReadingSession(base, initialState(base, "rsvp-word", 0), undefined, { now: () => clock.now(), sessionId: "s1" });
  const scheduler = new Scheduler(schedulerPort(session), clock);
  session.subscribe((e) => {
    if (e.kind === "execution" && e.entry.op !== "release") return;
    scheduler.acknowledge(scheduler.requestPresentation());
  });
  const sources = () => session.journal.entries.filter((e): e is ActionEntry => e.kind === "action").map((e) => `${e.action.type}:${e.source.kind === "system" ? e.source.reason : e.source.kind}`);
  const execution = () => session.journal.entries.flatMap((e) => (e.kind === "execution" && e.op !== "cancel" ? [`${e.op}:${e.inhibition.kind}:${e.inhibition.source}`] : []));
  const sheet = (name: string, on: boolean) => session.setObstructed(`sheet:${name}`, on);
  return { clock, session, scheduler, sources, execution, sheet };
}

// R3.2b oracle change (r3-spec 02 §3, O27 §4): an obstruction is a source-keyed inhibition of execution, journalled as an
// `execution` entry; intent is unchanged. Was: a journalled system pause "obstructed" and a resume "obstruction-ended",
// with a hold the reader's later actions ended. The derived playback state stays "playing" (the bar keeps Pause, F-AUD-11).
describe("O17/R3.2b: an obstruction inhibits execution; it changes neither intent nor progression", () => {
  it("playing → inhibited while obstructed (no progress) → continues when the obstruction ends", () => {
    const { clock, session, scheduler, sources, execution, sheet } = rig();
    session.dispatch({ type: "playback.resume" });
    clock.advance(1000);
    const at = session.state.progress.start;
    expect(at).toBeGreaterThan(0);
    sheet("settings", true);
    expect([session.state.intent, session.playback, scheduler.actual().state]).toEqual(["playing", "playing", "inhibited"]);
    clock.advance(10_000);
    expect(session.state.progress.start).toBe(at); // nothing advances behind the sheet
    expect(session.ctx.modes[session.state.activeConfiguration]!.progression?.automatic).toBe("enabled");
    sheet("settings", false);
    clock.advance(1000);
    expect(session.state.progress.start).toBeGreaterThan(at);
    expect(sources().filter((s) => s.startsWith("playback."))).toEqual(["playback.resume:direct"]);
    expect(execution()).toEqual(["inhibit:obstructed:sheet:settings", "release:obstructed:sheet:settings"]);
  });

  it("idle stays idle: an obstruction never starts playback (its inhibit and release are journalled as execution evidence)", () => {
    const { session, sheet, sources, execution } = rig();
    sheet("settings", true);
    sheet("settings", false);
    expect([session.state.intent, session.playback]).toEqual(["idle", "paused"]);
    expect(sources()).toEqual([]);
    expect(execution()).toEqual(["inhibit:obstructed:sheet:settings", "release:obstructed:sheet:settings"]);
  });

  it("a manual step during the obstruction ends playing intent: the reader's choice is never overridden", () => {
    const { session, sheet, sources } = rig();
    session.dispatch({ type: "playback.resume" });
    sheet("settings", true);
    session.dispatch({ type: "nav.next" }); // the reader steps while the sheet is open
    sheet("settings", false);
    expect([session.state.intent, session.playback]).toEqual(["idle", "paused"]);
    expect(sources().at(-1)).toBe("nav.next:direct");
  });

  it("Play under an obstruction records intent and waits; a no-op Play leaves the inhibition in place", () => {
    const { clock, session, sheet } = rig();
    sheet("contents", true);
    expect(session.dispatch({ type: "playback.resume" })).toMatchObject({ status: "applied" });
    expect(session.dispatch({ type: "playback.resume" })).toMatchObject({ status: "noop" });
    clock.advance(5000);
    expect([session.state.progress.start, session.inhibitions]).toEqual([0, [{ kind: "obstructed", source: "sheet:contents" }]]);
    sheet("contents", false);
    clock.advance(250);
    expect(session.state.progress.start).toBeGreaterThan(0);
  });

  it("two obstructions: closing one keeps the other; a rejected action clears neither", () => {
    const { clock, session, sheet } = rig();
    session.dispatch({ type: "playback.resume" });
    sheet("settings", true);
    sheet("contents", true);
    expect(session.dispatch({ type: "x.unknown" } as never)).toMatchObject({ status: "rejected" });
    sheet("settings", false);
    clock.advance(5000);
    expect([session.state.progress.start, session.inhibitions]).toEqual([0, [{ kind: "obstructed", source: "sheet:contents" }]]);
    sheet("contents", false);
    clock.advance(250);
    expect(session.state.progress.start).toBeGreaterThan(0);
  });

  it("the inhibition, its release and the resumed advances replay like any journalled entry", () => {
    const { clock, session, scheduler, sheet } = rig();
    session.dispatch({ type: "playback.resume" });
    clock.advance(700);
    sheet("settings", true);
    clock.advance(5000);
    sheet("settings", false);
    clock.advance(700);
    scheduler.stop();
    const r = replayJournal(session.journal, session.ctx);
    expect([r.divergences, r.problems]).toEqual([[], []]);
    expect(JSON.stringify(r.state)).toBe(JSON.stringify(session.state));
  });
});

describe("O17: presentation while obstructed is not exposure", () => {
  it("an obstruction closes the open interval as censored, and none opens until it ends", () => {
    let t = 0;
    const log = new ObservationLog("s1", () => t, () => null);
    const key = (unit: number, playback: string) => ({ focus: { start: unit, end: unit + 5 }, configuration: "rsvp-word", effectiveHash: "h", playback });
    log.record("session.start", { configuration: "rsvp-word", visible: true });
    log.record("presented", key(0, "manual"));
    t += 300;
    log.record("obstruction", { obstructed: true, by: "sheet:settings" });
    log.record("presented", key(0, "manual")); // repainted under the sheet: not counted
    t += 5000;
    log.record("obstruction", { obstructed: false, by: null });
    log.record("presented", key(0, "manual"));
    t += 400;
    log.record("session.end", { reason: "closed" });
    const d = presentationDurations(log.entries);
    expect(d.map((x) => [x.ui_presentation_ms, x.closedBy, x.censored])).toEqual([[300, "obstructed", true], [400, "session-end", true]]);
    expect(d.reduce((s, x) => s + x.ui_presentation_ms, 0)).toBe(700); // the 5 s under the sheet are not presentation
  });
});
