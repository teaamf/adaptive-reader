// R3.4 (O29 §9, r3-spec 05 §5): control surfaces as validated documents, and what they let a reader reach.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { allocationGaps, classifyActions, coreRegistry, MIN_READING_AREA_PX, loadSurface, resolveComposition, type ReachInput, surfaceGaps, surfaceIdentity, SurfaceError, SURFACE_CONTROLS, waysTo } from "../src/index.js";

const root = fileURLToPath(new URL("../../../configurations/", import.meta.url));
const load = (dir: string) => Object.fromEntries(readdirSync(join(root, dir)).map((f) => { const d = JSON.parse(readFileSync(join(root, dir, f), "utf8")); return [d.metadata.id, d]; }));
const docs = load("surfaces");
const surfaces = Object.fromEntries(Object.entries(docs).map(([k, d]) => [k, loadSurface(d)]));
const library = load("modes");
const ui = load("interfaces").standard;
const devices = load("devices");
const ALL = new Set(Object.keys(SURFACE_CONTROLS));
// The path the application takes: every preset resolves through a composition (stage two), so every style can play.
const bindingsOf = async (mode: string, device = "desktop") => (await resolveComposition({ composition: { base: mode }, library, device: devices[device], interfaceProfile: ui })).resolution.effective.spec.interaction.bindings;
const input = async (surface: string, mode = "conventional", device = "desktop", drawable: ReadonlySet<string> = ALL): Promise<ReachInput> => ({ bindings: await bindingsOf(mode, device), surface: surfaces[surface]!.spec, drawable });
const clone = <T>(x: T): T => structuredClone(x);

describe("surface documents", () => {
  it("the three shipped surfaces load, with every default stated", () => {
    expect(Object.keys(surfaces).sort()).toEqual(["immersive", "lab", "standard"]);
    expect(surfaces.standard!.spec.bars.top!.allocation).toBe("reserved");
    expect(surfaces.immersive!.spec.bars.top).toMatchObject({ allocation: "overlay", visibility: "revealed" });
    // Play and Pause take prominence from the document (O30 §5): Play is prominent while paused, Pause is not.
    expect(surfaces.standard!.spec.bars.bottom!.groups[2]).toEqual([
      { control: "playPause", show: "both", prominent: true, states: ["manual", "paused"] },
      { control: "playPause", show: "both", prominent: false, states: ["playing"] },
      { control: "return", show: "text", prominent: true, states: [] },
    ]);
  });
  it("unknown fields, controls and values are refused with where and why, never repaired", () => {
    const bad = (f: (d: any) => void) => { const d = clone(docs.standard); f(d); try { loadSurface(d); return null; } catch (e) { return (e as SurfaceError).problems.map((p) => `${p.path}: ${p.message}`); } };
    expect(bad((d) => { d.spec.colour = "red"; })).toEqual(['/spec: unknown property "colour"']);
    expect(bad((d) => { d.spec.bars.top.groups[0].push("dance"); })![0]).toMatch(/^\/spec\/bars\/top\/groups\/0\/1: must be one of previous, next/);
    expect(bad((d) => { d.spec.bars.top.sizePx = 12; })![0]).toMatch(/sizePx: must be >= 24/);
    expect(bad((d) => { d.spec.bars.top.allocation = "overlay"; })).toEqual(["/spec/bars/top: a bar that always shows cannot be an overlay: it would cover the text, and hold automatic progression, all the time"]);
    expect(bad((d) => { d.spec.bars.top.visibility = "revealed"; })).toEqual(["/spec/bars: some bars must be revealed, but no bar that always shows has the reveal control"]);
    expect(bad((d) => { d.spec.bars.top.groups.push(["contents"]); })).toEqual(['/spec/bars/top/groups: "contents" appears twice in the same bar and state']);
    expect(bad((d) => { d.spec.bars.top.groups[0] = [{ control: "contents", states: ["playing"] }]; })).toEqual(['/spec/bars/top/groups: "contents" does not depend on playback, so it takes no states']);
  });
  it("a loaded document, with every default stated, loads again to itself (review: it was refused)", () => {
    for (const s of Object.values(surfaces)) expect(loadSurface(structuredClone(s))).toEqual(s);
  });
  it("identity is the executed document: names and descriptions do not change it, any executed field does", async () => {
    const a = await surfaceIdentity(surfaces.standard!);
    const renamed = clone(docs.standard); renamed.metadata.name = "Other"; renamed.metadata.description = "x";
    expect(await surfaceIdentity(loadSurface(renamed))).toEqual(a);
    const moved = clone(docs.standard); moved.spec.bars.top.sizePx = 49;
    expect((await surfaceIdentity(loadSurface(moved))).hash).not.toBe(a.hash);
    const defaulted = clone(docs.standard); defaulted.spec.bars.top.allocation = "reserved";
    expect(await surfaceIdentity(loadSurface(defaulted)), "a stated default is the same document").toEqual(a);
    expect(a).toMatchObject({ id: "standard", version: 3 });
  });
});

describe("predicted reachability", () => {
  it("every shipped surface gives every required action, with manual and with automatic progression", async () => {
    for (const s of Object.keys(surfaces)) {
      for (const [mode, automatic] of [["conventional", true], ["rsvp-word", true]] as const) expect(surfaceGaps({ ...(await input(s, mode)), automatic }), `${s} ${mode}`).toEqual([]);
      expect(surfaceGaps({ ...(await input(s)), automatic: false }), s).toEqual([]);
    }
  });
  it("Play and Pause in the immersive surface are on the strip, in one place (F-R36-2, version 2); the rest is one step away", async () => {
    const x = await input("immersive");
    expect(waysTo("playback.pause", "playing", x).ways.filter((w) => w.by === "control")).toEqual([{ by: "control", name: "control.playPause", bar: "strip", steps: 0 }]);
    expect(waysTo("nav.next", "paused", x).ways.filter((w) => w.by === "control")).toEqual([{ by: "control", name: "control.next", bar: "bottom", steps: 1 }]);
    // Until version 2 Play was only on the revealed bottom bar (steps 1); now on the strip only, never twice.
    expect(waysTo("playback.resume", "paused", x).ways.filter((w) => w.by === "control")).toEqual([{ by: "control", name: "control.playPause", bar: "strip", steps: 0 }]);
    // Without automatic progression the binding does not apply: no Play anywhere.
    expect(waysTo("playback.resume", "manual", x).ways.filter((w) => w.by === "control")).toEqual([]);
  });
  it("one semantic action, several producers: a key, a gesture and a control all reach Next", async () => {
    const ways = waysTo("nav.next", "manual", await input("standard"));
    expect(new Set(ways.ways.map((w) => w.by))).toEqual(new Set(["key", "gesture", "control"]));
  });
  it("a control the front end cannot draw, a hidden bar or a missing reveal control is never counted", async () => {
    const x = await input("standard");
    const without = new Set([...ALL].filter((n) => n !== "previous"));
    expect(surfaceGaps({ ...x, drawable: without, automatic: false }).map((p) => p.path)).toEqual(["nav.previous (manual)"]);
    const hidden = clone(docs.standard); hidden.spec.bars.bottom.visibility = "hidden";
    expect(surfaceGaps({ ...x, surface: loadSurface(hidden).spec, automatic: false }).map((p) => p.path)).toEqual(["nav.previous (manual)", "nav.next (manual)", "nav.return (manual)"]);
    const imm = await input("immersive");
    const noReveal = new Set([...ALL].filter((n) => n !== "reveal"));
    // Play on the strip (version 2) can start playing without the bars, so Previous is also missing while playing.
    expect(surfaceGaps({ ...imm, drawable: noReveal, automatic: true }).map((p) => p.path)).toEqual(["nav.previous (paused)", "nav.previous (playing)", "nav.next (paused)", "nav.return (paused)", "/spec/bars"]);
  });
  it("on an E Ink device without a keyboard, keys are not ways at all", async () => {
    const ways = waysTo("nav.next", "manual", await input("standard", "conventional", "eink-touch"));
    expect(ways.ways.some((w) => w.by === "key")).toBe(false);
    expect(ways.onSurface).toBe(true);
  });
  it("availability, intent and visibility stay apart: a surface without Play turns nothing off, but needs Pause wherever playing can run", async () => {
    const noPlay = clone(docs.standard);
    noPlay.spec.bars.bottom.groups[2] = [{ control: "return", show: "text", prominent: true }];
    const x = { ...(await input("standard")), surface: loadSurface(noPlay).spec };
    expect(surfaceGaps({ ...x, automatic: true }), "nothing can start playing: no Pause needed").toEqual([]);
    expect(surfaceGaps({ ...x, automatic: true, playing: true }).map((p) => p.path), "already playing (a switch of surface while playing)").toEqual(["playback.pause (playing)"]);
    const shortcuts = { ...x, bindings: { ...x.bindings, spaceResume: { trigger: "key.Space", action: "playback.resume", when: ["paused"] } } } as ReachInput;
    expect(surfaceGaps({ ...shortcuts, automatic: true }).map((p) => p.path), "a shortcut can start it").toEqual(["playback.pause (playing)"]);
  });
  it("measured (O30 §2): a control the window clips is never counted, however the document names it", async () => {
    const x = await input("immersive");
    const clippedPause = { ...x, rendered: (bar: string, control: string) => !(bar === "strip" && control === "playPause") };
    expect(waysTo("playback.pause", "playing", x).basis).toBe("predicted");
    const r = waysTo("playback.pause", "playing", clippedPause);
    expect(r.basis).toBe("rendered");
    expect(r.ways.filter((w) => w.by === "control"), "only the revealed bar's Play or Pause is left, one step away").toEqual([]);
    expect(surfaceGaps({ ...clippedPause, automatic: true, playing: true }).map((p) => p.path)).toEqual(["playback.pause (playing)"]);
    // Without the control that shows them, bars shown on request are not reachable at all.
    const clippedReveal = { ...x, rendered: (_: string, control: string) => control !== "reveal" };
    expect(surfaceGaps({ ...clippedReveal, automatic: true }).map((p) => p.path)).toContain("nav.next (paused)");
    expect(surfaceGaps({ ...x, rendered: () => true, automatic: true, playing: true })).toEqual([]);
  });
  it("space for the text: bars that take space must leave a reading area, and bars over the text must not cover one another", () => {
    const tall = clone(docs.standard);
    tall.spec.bars.top.sizePx = 160; tall.spec.bars.bottom.sizePx = 160;
    expect(allocationGaps(loadSurface(tall).spec, 700)).toEqual([]);
    expect(allocationGaps(loadSurface(tall).spec, 420).map((p) => p.message)).toEqual([`the bars leave 100 px of a 420 px window for the text, less than ${MIN_READING_AREA_PX} px`]);
    expect(allocationGaps(loadSurface(docs.immersive).spec, 230)).toEqual([]);
    const overlays = clone(docs.immersive);
    overlays.spec.bars.top.sizePx = 160; overlays.spec.bars.bottom.sizePx = 160;
    expect(allocationGaps(loadSurface(overlays).spec, 400)).toEqual([]);
    expect(allocationGaps(loadSurface(overlays).spec, 350).map((p) => p.message)).toEqual(["the bars shown over the text would cover one another in a 350 px window"]);
  });
  it("a link in the text is a way only where the text has one", async () => {
    expect(waysTo("nav.excursion", "manual", await input("standard")).ways.find((w) => w.by === "text-link")).toMatchObject({ steps: 0, only: "where the text being read has a link" });
  });
  it("a surface needs a way to another surface", async () => {
    const trap = clone(docs.standard); trap.spec.bars.top.groups = [["contents"], ["title"]];
    expect(surfaceGaps({ ...(await input("standard")), surface: loadSurface(trap).spec, automatic: false }).map((p) => p.message)).toEqual(["no control leads to the choice of another surface"]);
  });
  it("classifies every core action honestly: programmatic ones are implemented, not accessible", async () => {
    const c = classifyActions(coreRegistry().ids(), { ...(await input("standard")), automatic: true });
    const status = Object.fromEntries(c.map((x) => [x.action, x.status]));
    expect(status).toMatchObject({ "nav.next": "accessible", "nav.previous": "accessible", "nav.goto": "accessible", "nav.excursion": "accessible", "nav.return": "accessible", "mode.switch": "accessible", "playback.pause": "accessible", "playback.resume": "accessible", "nav.adopt": "implemented", "focus.set": "implemented", "selection.set": "implemented" });
  });
});
