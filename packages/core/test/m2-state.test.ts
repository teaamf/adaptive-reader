// M2: reading state, reducer, actions, navigation and selections (A4–A9 + review tests).
import { beforeAll, describe, expect, it } from "vitest";
import {
  type Action, actionEntries, ActionRegistry, deriveContext, deriveFocus, initialState, type ModeConfig, reduce,
  type ReadingContext, ReadingSession, type ReadingState, spanText, validateMode, playbackWhen,
} from "../src/index.js";
import { cpOffsetOf } from "./helpers.js";
import { conventional, magnified, phrase, phraseTimed, readingContext } from "./modes.js";

let ctx: ReadingContext;
const registry = new ActionRegistry();

function deepFreeze<T>(o: T): T {
  if (o && typeof o === "object" && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

/** Reduce on deep-frozen inputs: any mutation throws in strict mode. */
function run(state: ReadingState, ...actions: Action[]): ReadingState {
  let s = state;
  for (const a of actions) s = reduce(ctx, registry, deepFreeze(structuredClone(s)), deepFreeze(a)).state;
  return s;
}

const word43 = () => ctx.layers.word!.spans[43]!;

beforeAll(async () => {
  ctx = await readingContext();
});

describe("A4 mode switching preserves the exact progress anchor", () => {
  it("switching from word 43 to paragraph mode widens focus but keeps progress at word 43", () => {
    const at = word43().start;
    const s0 = initialState(ctx, "phrase", at);
    const s1 = run(s0, { type: "mode.switch", payload: { configuration: "conventional" } });
    expect(s1.progress).toEqual(s0.progress);
    const focus = deriveFocus(ctx, s1)!;
    expect(focus.span.start).toBeLessThanOrEqual(at);
    expect(focus.span.end).toBeGreaterThan(at);
    expect(focus.span.start).not.toBe(at); // widened to the containing paragraph
  });

  it("repeated mode switching causes zero drift", () => {
    const s0 = initialState(ctx, "phrase", word43().start);
    let s = s0;
    const cycle = ["conventional", "magnified", "phrase", "conventional", "phrase"];
    for (let i = 0; i < 100; i++) s = run(s, { type: "mode.switch", payload: { configuration: cycle[i % cycle.length]! } });
    expect(s.progress).toEqual(s0.progress);
  });

  it("the same state drives three different focus units without knowing the mode by name", () => {
    // A word inside the long multi-phrase paragraph (word 43 sits in a one-phrase paragraph).
    const s = initialState(ctx, "phrase", cpOffsetOf(ctx.doc, "latitude"));
    const views = ["conventional", "phrase", "magnified"].map((m) => {
      const st = run(s, { type: "mode.switch", payload: { configuration: m } });
      return { focus: spanText(ctx.doc, deriveFocus(ctx, st)!.span), context: deriveContext(ctx, st) };
    });
    expect(new Set(views.map((v) => v.focus)).size).toBe(2); // paragraph vs phrase (phrase == magnified focus)
    expect(views[1]!.focus).toBe(views[2]!.focus);
    expect(views[1]!.context).not.toEqual(views[2]!.context); // same focus, different context policies (sentence vs paragraph)
  });
});

describe("A5 selections and excursions never move progress", () => {
  it("selecting a phrase elsewhere does not modify progress", () => {
    const s0 = initialState(ctx, "phrase", word43().start);
    const ph = ctx.layers.phrase!.spans[2]!;
    const s1 = run(s0, { type: "selection.set", payload: { start: ph.start, end: ph.end } });
    expect(s1.progress).toEqual(s0.progress);
    expect(s1.selection).toMatchObject({ start: ph.start, end: ph.end });
  });

  it("a footnote excursion and nav.return restore the prior view", () => {
    const fn = cpOffsetOf(ctx.doc, "Footnote one");
    const s0 = initialState(ctx, "phrase", word43().start);
    const withFocus = run(s0, { type: "focus.set", payload: { start: word43().start, end: word43().end } });
    const inFootnote = run(withFocus, { type: "nav.excursion", payload: { kind: "footnote", start: fn, end: fn + 12 } }, { type: "nav.next" });
    expect(inFootnote.progress).toEqual(s0.progress);
    expect(deriveFocus(ctx, inFootnote)!.source).toBe("excursion");
    expect(inFootnote.excursions[0]!.at.start).toBeGreaterThan(fn); // navigating inside the excursion
    const back = run(inFootnote, { type: "nav.return" });
    expect(back.progress).toEqual(s0.progress);
    expect(back.explicitFocus).toEqual(withFocus.explicitFocus);
    expect(back.excursions).toHaveLength(0);
  });

  it("nested excursions return in LIFO order", () => {
    const fn = cpOffsetOf(ctx.doc, "Footnote one");
    const ref = cpOffsetOf(ctx.doc, "Return");
    const s0 = initialState(ctx, "conventional", word43().start);
    const s1 = run(s0,
      { type: "nav.excursion", payload: { kind: "footnote", start: fn, end: fn + 12 } },
      { type: "selection.set", payload: { start: fn, end: fn + 8 } },
      { type: "nav.excursion", payload: { kind: "link", start: ref, end: ref + 6 } });
    expect(s1.excursions.map((e) => e.kind)).toEqual(["footnote", "link"]);
    const s2 = run(s1, { type: "nav.return" });
    expect(s2.excursions.map((e) => e.kind)).toEqual(["footnote"]);
    expect(s2.selection).toMatchObject({ start: fn, end: fn + 8 }); // restored from the inner excursion
    const s3 = run(s2, { type: "nav.return" });
    expect(s3.excursions).toHaveLength(0);
    expect(s3.progress).toEqual(s0.progress);
    expect(reduce(ctx, registry, s3, { type: "nav.return" }).outcome.status).toBe("noop");
  });

  it("nav.adopt is the only way an excursion position becomes progress", () => {
    const fn = cpOffsetOf(ctx.doc, "Footnote one");
    const s = run(initialState(ctx, "conventional"), { type: "nav.excursion", payload: { kind: "footnote", start: fn, end: fn + 12 } }, { type: "nav.adopt" });
    expect(s.progress.start).toBe(fn);
    expect(s.excursions).toHaveLength(0);
  });
});

describe("A6 (state level) layout is not reading state", () => {
  it("ReadingState carries no viewport, font or layout fields", () => {
    expect(Object.keys(initialState(ctx, "conventional")).sort()).toEqual(
      ["activeConfiguration", "documentRevision", "excursions", "explicitFocus", "intent", "progress", "schema", "selection"]);
  });
});

describe("A7 input remapping is configuration only", () => {
  it("swapping tap zones changes behaviour without touching engine code", () => {
    const swapped: ModeConfig = {
      ...conventional, id: "conventional-swapped",
      bindings: { fwd: { trigger: "tap.left", action: "nav.next" }, back: { trigger: "tap.right", action: "nav.previous" } },
    };
    const c2: ReadingContext = { ...ctx, modes: { ...ctx.modes, [swapped.id]: swapped } };
    const start = ctx.layers.paragraph!.spans[3]!.start;
    const a = new ReadingSession(c2, initialState(c2, "conventional", start));
    const b = new ReadingSession(c2, initialState(c2, "conventional-swapped", start));
    a.input("tap.right");
    b.input("tap.left");
    expect(a.state.progress).toEqual(b.state.progress);
    expect(a.state.progress.start).toBe(ctx.layers.paragraph!.spans[4]!.start);
    expect(a.input("long_press")).toBeNull(); // unbound trigger does nothing
    expect(actionEntries(a.journal)[0]!.source).toEqual({ kind: "input", trigger: "tap.right" });
  });
});

describe("A8 unknown actions and invalid payloads are rejected", () => {
  it.each<[Action, RegExp]>([
    [{ type: "nav.teleport" }, /unknown action/],
    [{ type: "nav.goto" }, /missing field "start"/],
    [{ type: "nav.goto", payload: { start: -1 } }, /non-negative integer/],
    [{ type: "nav.goto", payload: { start: 1, extra: true } }, /unexpected field "extra"/],
    [{ type: "nav.next", payload: { granularity: "chapter" } }, /available layer/],
    [{ type: "mode.switch", payload: { configuration: "nope" } }, /known configuration/],
    [{ type: "selection.set", payload: { start: 10, end: 5 } }, /must not precede/],
  ])("%j", (action, message) => {
    const s0 = initialState(ctx, "phrase");
    const r = reduce(ctx, registry, s0, action);
    expect(r.outcome.status).toBe("rejected");
    if (r.outcome.status === "rejected") expect(r.outcome.reason).toMatch(message);
    expect(r.state).toBe(s0);
  });

  it("rejects anchors that split a grapheme cluster", () => {
    const emoji = cpOffsetOf(ctx.doc, "\u{1F468}‍");
    const r = reduce(ctx, registry, initialState(ctx, "phrase"), { type: "focus.set", payload: { start: emoji + 1, end: emoji + 3 } });
    expect(r.outcome).toMatchObject({ status: "rejected" });
  });

  it("mode validation rejects bindings to unknown actions or triggers", () => {
    const bad: ModeConfig = { ...phrase, id: "bad", bindings: { ...phrase.bindings, x: { trigger: "tap.right2", action: "nav.warp" } } };
    const errors = validateMode(bad, ctx, registry);
    expect(errors.join("\n")).toMatch(/unknown trigger "tap.right2"/);
    expect(errors.join("\n")).toMatch(/unknown action "nav.warp"/);
  });

  it("extensions must use the x.<owner>.* namespace", () => {
    const r = new ActionRegistry();
    expect(() => r.register({ id: "nav.warp", version: 1, targetPosition: "progress", sideEffect: "navigation", a11yLabel: "", validate: () => null })).toThrow();
    r.register({ id: "x.lab.flag", version: 1, targetPosition: "selection", sideEffect: "annotation", a11yLabel: "Flag", validate: () => null });
    const out = reduce(ctx, r, initialState(ctx, "phrase"), { type: "x.lab.flag" });
    expect(out.outcome).toMatchObject({ status: "rejected", reason: expect.stringMatching(/no reducer/) });
  });
});

describe("A9 every mode exposes a validated regression path", () => {
  it.each(["conventional", "phrase", "magnified", "phrase-timed"])("%s is valid", (id) => {
    expect(validateMode(ctx.modes[id]!, ctx, registry)).toEqual([]);
  });

  it("a mode without nav.previous, or a timed mode without pause, fails validation", () => {
    const noBack: ModeConfig = { ...magnified, id: "no-back", bindings: { fwd: magnified.bindings.fwd! } };
    expect(validateMode(noBack, ctx, registry).join()).toMatch(/regression path/);
    const timedNoPause: ModeConfig = { ...phrase, id: "t", timing: phraseTimed.timing!, progression: phraseTimed.progression! };
    expect(validateMode(timedNoPause, ctx, registry).join()).toMatch(/playback.pause/);
  });
});

describe("navigation behaviour", () => {
  it("stops cleanly at document boundaries", () => {
    const s0 = initialState(ctx, "phrase", 0);
    expect(reduce(ctx, registry, s0, { type: "nav.previous" }).outcome).toEqual({ status: "boundary", edge: "start" });
    const last = ctx.layers.phrase!.spans.at(-1)!;
    const sEnd = initialState(ctx, "phrase", last.start);
    const r = reduce(ctx, registry, sEnd, { type: "nav.next" });
    expect(r.outcome).toEqual({ status: "boundary", edge: "end" });
    expect(r.state).toBe(sEnd);
  });

  it("backwards then forwards returns to the same unit, never skipping (every phrase position)", () => {
    const phrases = ctx.layers.phrase!.spans;
    for (let i = 1; i < phrases.length; i++) {
      for (const at of [phrases[i]!.start, phrases[i]!.end - 1]) {
        const s = run(initialState(ctx, "phrase", at), { type: "nav.previous" }, { type: "nav.next" });
        expect(s.progress.start).toBe(phrases[i]!.start);
      }
    }
  });

  it("forward stepping visits every phrase exactly once", () => {
    const phrases = ctx.layers.phrase!.spans;
    const session = new ReadingSession(ctx, initialState(ctx, "phrase", phrases[0]!.start));
    const visited = [session.state.progress.start];
    while (session.dispatch({ type: "nav.next" }).status === "applied") visited.push(session.state.progress.start);
    expect(visited).toEqual(phrases.map((p) => p.start));
  });

  it("an explicit granularity overrides the mode's step (sentence back from phrase mode)", () => {
    const sentences = ctx.layers.sentence!.spans;
    const target = sentences[5]!;
    const midSentence6 = sentences[6]!.start + 3;
    const s = run(initialState(ctx, "phrase", midSentence6), { type: "nav.previous", payload: { granularity: "sentence" } });
    expect(s.progress.start).toBe(target.start);
  });
});

describe("playback rules (ADR-008, reducer level)", () => {
  // R3.2b oracle change (reading-state/2, r3-spec 02 §2, §4): the state stores intent; manual/paused/playing is derived.
  // A switch to a configuration without the capability is no longer a reducer rule: the session journals a system pause
  // (progression-unavailable), so switching back never resumes by itself (was: the reducer set manual, then paused).
  it("resume is refused without the capability; focus and excursions pause timed playback", () => {
    const pb = (s: ReturnType<typeof initialState>) => playbackWhen(ctx, s);
    expect(reduce(ctx, registry, initialState(ctx, "phrase"), { type: "playback.resume" }).outcome.status).toBe("rejected");
    const playing = run(initialState(ctx, "phrase-timed"), { type: "playback.resume" });
    expect([playing.intent, pb(playing)]).toEqual(["playing", "playing"]);
    expect(pb(run(playing, { type: "focus.set", payload: { start: 0, end: 3 } }))).toBe("paused");
    const fn = cpOffsetOf(ctx.doc, "Footnote one");
    expect(pb(run(playing, { type: "nav.excursion", payload: { kind: "footnote", start: fn, end: fn + 3 } }))).toBe("paused");
    const session = new ReadingSession(ctx, initialState(ctx, "phrase-timed"));
    session.dispatch({ type: "playback.resume" });
    session.dispatch({ type: "mode.switch", payload: { configuration: "conventional" } });
    expect([session.state.intent, session.playback]).toEqual(["idle", "manual"]);
    expect(session.journal.entries.at(-1)).toMatchObject({ kind: "action", action: { type: "playback.pause" }, source: { kind: "system", reason: "progression-unavailable" } });
    session.dispatch({ type: "mode.switch", payload: { configuration: "phrase-timed" } });
    expect(session.playback).toBe("paused");
  });

  it("pausing preserves the exact position", () => {
    const at = word43().start;
    const playing = run(initialState(ctx, "phrase-timed", at), { type: "playback.resume" });
    expect(run(playing, { type: "playback.pause" }).progress).toEqual(playing.progress);
  });
});

describe("determinism and purity", () => {
  const script: Action[] = [
    { type: "nav.next" }, { type: "nav.next" }, { type: "mode.switch", payload: { configuration: "conventional" } },
    { type: "nav.next" }, { type: "selection.set", payload: { start: 10, end: 20 } }, { type: "nav.previous" },
    { type: "mode.switch", payload: { configuration: "magnified" } }, { type: "nav.next" }, { type: "nav.bogus" },
  ];

  it("identical actions on identical state produce identical results", () => {
    // Same time source for both (journal entries carry monotonic timestamps since M5).
    const now = () => 0;
    const a = new ReadingSession(ctx, initialState(ctx, "phrase", word43().start), undefined, { now });
    const b = new ReadingSession(ctx, initialState(ctx, "phrase", word43().start), undefined, { now });
    for (const act of script) expect(a.dispatch(act)).toEqual(b.dispatch(act));
    expect(a.state).toEqual(b.state);
    expect(a.journal).toEqual(b.journal);
  });

  it("the reducer never mutates its input state or action (inputs are deep-frozen)", () => {
    expect(() => run(initialState(ctx, "phrase", word43().start), ...script)).not.toThrow();
  });

  it("journalling is the dispatcher's job: reduce() has no side effects on any session", () => {
    const s = new ReadingSession(ctx, initialState(ctx, "phrase"));
    reduce(ctx, registry, s.state, { type: "nav.next" });
    expect(s.journal.entries).toHaveLength(0);
    s.dispatch({ type: "nav.next" });
    expect(s.journal.entries).toHaveLength(1);
  });

  it("the journal records every dispatched action with its outcome, in order", () => {
    const s = new ReadingSession(ctx, initialState(ctx, "phrase"));
    for (const act of script) s.dispatch(act);
    expect(s.journal.entries.map((e) => e.seq)).toEqual(script.map((_, i) => i));
    expect(actionEntries(s.journal).at(-1)!.outcome.status).toBe("rejected");
    expect(s.journal.initialState).toEqual(initialState(ctx, "phrase"));
  });
});
