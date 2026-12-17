// R3.1b parameter honesty (r3-spec 03 §5; O23 §3B): unsupported settings are refused, ineffective ones reported,
// unavailable renderer capabilities resolved with a reason, producerless triggers inactive. Every report entry says
// whether the path is executed, resolved, inactive, unsupported or reserved.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ConfigurationError, resolveConfiguration, toModeConfig } from "@reader/core";
import { DOM_RENDERER } from "../src/profile.js";

const dir = (sub: string) => fileURLToPath(new URL(`../../../configurations/${sub}/`, import.meta.url));
const load = (sub: string): Record<string, any> =>
  Object.fromEntries(readdirSync(dir(sub)).map((f) => {
    const d = JSON.parse(readFileSync(dir(sub) + f, "utf8"));
    return [d.metadata.id, d];
  }));
const library = load("modes");
const devices = load("devices");
const ui = load("interfaces").standard;
const resolve = (modeId: string, lib = library, device = "desktop", interfaceProfile: unknown = ui) =>
  resolveConfiguration({ interfaceProfile, modeId, library: lib, device: devices[device], renderer: DOM_RENDERER });
const issuesOf = async (p: Promise<unknown>) => ((await p.catch((e: unknown) => e)) as ConfigurationError).issues;

describe("R3.1b parameter honesty against the DOM renderer", () => {
  it("every report entry of every shipped preset has a status from the five", async () => {
    for (const id of Object.keys(library)) {
      const r = await resolve(id);
      for (const e of r.report) expect(["executed", "resolved", "inactive", "unsupported", "reserved"], `${id} ${e.path}`).toContain(e.status);
    }
  });

  it("an animated transition is resolved to instant, because the DOM renderer draws only instant transitions (F-AUD-16)", async () => {
    expect(devices.desktop.spec.capabilities.animation).toBe(true); // the device could animate: the renderer cannot
    const r = await resolve("magnified-inline");
    expect(r.effective.spec.presentation.emphasis.focus!.transition).toBe("instant");
    expect(r.report).toContainEqual(expect.objectContaining({ path: "presentation.emphasis.focus.transition", requested: "animated", effective: "instant", source: "capability-fallback", status: "resolved", reason: 'renderer "dom" draws only instant transitions' }));
  });

  it("opacity together with color is a semantic error naming both, not a silently ignored opacity", async () => {
    const lib = structuredClone(library);
    lib.phrase.spec.presentation.emphasis.focus.style = { color: "accent", opacity: 0.5 };
    const issues = await issuesOf(resolve("phrase", lib));
    expect(issues).toContainEqual(expect.objectContaining({ stage: "semantic", path: "/spec/presentation/emphasis/focus/style/opacity", message: expect.stringMatching(/"opacity" and "color" cannot both be set/) }));
    lib.phrase.spec.presentation.emphasis.focus.style = { opacity: 0.95 }; // control: opacity alone is fine (and legible)
    await expect(resolve("phrase", lib)).resolves.toBeDefined();
  });

  it("a binding whose trigger nothing produces is inactive, reported, and not counted as a way to reach its action (F-AUD-7)", async () => {
    const lib = structuredClone(library);
    lib.phrase.spec.interaction.bindings.held = { trigger: "long_press", action: "nav.previous" };
    const r = await resolve("phrase", lib);
    expect(r.effective.spec.interaction.bindings.held).toBeUndefined();
    expect(r.report).toContainEqual(expect.objectContaining({ path: "interaction.bindings.held", source: "inactive", status: "inactive", reason: 'no producer: renderer "dom" produces no "long_press" trigger' }));
    // Excluded from reachability: if the only backward path were a producerless trigger, the configuration is refused.
    const only = structuredClone(ui);
    for (const [bid, b] of Object.entries(only.spec.bindings as Record<string, { action: string }>)) if (b.action === "nav.previous") delete only.spec.bindings[bid];
    for (const [bid, b] of Object.entries(lib.phrase.spec.interaction.bindings as Record<string, { action: string }>)) if (b.action === "nav.previous" && bid !== "held") delete lib.phrase.spec.interaction.bindings[bid];
    const issues = await issuesOf(resolve("phrase", lib, "desktop", only));
    expect(issues.map((i) => i.message).join("\n")).toMatch(/no backward path is reachable|a backward step \(nav\.previous, manual\) has no on-screen control/);
  });

  it("every trigger a shipped preset binds has a producer in the DOM renderer (nothing shipped is inactive for that reason)", async () => {
    for (const id of Object.keys(library)) {
      const r = await resolve(id);
      // R3.2b: bindings left inactive by interaction.playbackStart (controls-only) are a different reason, reported apart.
      expect(r.report.filter((e) => e.source === "inactive" && /no producer/.test(e.reason)), id).toEqual([]);
    }
  });

  // R3.2b oracle change (O27 §5, F-AUD-2 closed): the interim note is gone because the coupling is gone. The advance
  // unit is its own setting (default: the navigation step), the dwell is timed over that interval, and the focus unit
  // has no part in either. Was: an interim note that the timed unit differed from the step.
  it("the advancement unit follows the navigation step by default and is independent of the focus unit; no interim note", async () => {
    const lib = structuredClone(library);
    lib["rsvp-word"].spec.navigation = { step: "phrase" };
    const r = await resolve("rsvp-word", lib);
    expect([r.effective.spec.selection.focusUnit, r.effective.spec.progression.advance.unit]).toEqual(["word", "phrase"]);
    expect(r.effective.spec.timing).toEqual((await resolve("rsvp-word")).effective.spec.timing);
    expect(r.report.some((e) => e.source === "note" && e.path === "timing")).toBe(false);
  });

  it("O25 §2 → R3.2b: a legacy clock binding's explicit granularity becomes the advancement unit (upgrader stage two)", async () => {
    const lib = structuredClone(library);
    lib["rsvp-word"].spec.interaction.bindings.tick = { trigger: "clock.unitEnd", action: "nav.next", payload: { granularity: "sentence" } };
    const r = await resolve("rsvp-word", lib);
    expect([r.effective.spec.navigation.step, r.effective.spec.progression.advance.unit]).toEqual(["word", "sentence"]);
    expect(r.report).toContainEqual(expect.objectContaining({ path: "interaction.bindings.tick", source: "upgrade" }));
  });

  it("interim v1 check (R3-F5): the clock may only drive nav.next, at a granularity that resolves", async () => {
    const lib = structuredClone(library);
    lib["rsvp-word"].spec.interaction.bindings.tick = { trigger: "clock.unitEnd", action: "nav.previous" };
    expect((await issuesOf(resolve("rsvp-word", lib))).map((i) => i.message)).toContain("clock.unitEnd must be bound to nav.next, not nav.previous: the timeline can only advance");
    lib["rsvp-word"].spec.interaction.bindings.tick = { trigger: "clock.unitEnd", action: "nav.next", payload: { granularity: "page" } };
    await expect(resolve("rsvp-word", lib)).resolves.toBeDefined(); // a known layer resolves
  });

  it("the engine view keeps the timing policy's version (it was dropped before R3.1b)", async () => {
    const r = await resolve("rsvp-word");
    expect(toModeConfig(r.effective).timing).toEqual({ policy: "timing.wpm", version: "2", params: r.effective.spec.timing.params }); // R3.2b: stage two
  });

  it("a focus count outside the bound is refused against the DOM renderer too (r13; R3.3 oracle change: 2 now executes)", async () => {
    const lib = structuredClone(library);
    lib.phrase.spec.selection = { focusUnit: "phrase", count: 2 };
    expect((await resolve("phrase", lib)).effective.spec.selection.count).toBe(2);
    lib.phrase.spec.selection.count = 65;
    const issues = await issuesOf(resolve("phrase", lib));
    expect(issues).toContainEqual(expect.objectContaining({ path: "/spec/selection/count", message: expect.stringMatching(/^focus\.count 65 is outside 1 to 64/) }));
  });
});
