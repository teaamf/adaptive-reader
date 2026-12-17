// M4 review fixes: rest emphasis target, honest resolution against the DOM renderer, legibility floor.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ConfigurationError, emphasisRegions, MIN_TEXT_CONTRAST, PolicyRegistry, resolveConfiguration } from "@reader/core";
import { DOM_RENDERER } from "../src/profile.js";
import { contrast, lowestContrast, THEMES } from "../src/theme.js";

const dir = (sub: string) => fileURLToPath(new URL(`../../../configurations/${sub}/`, import.meta.url));
const load = (sub: string): Record<string, any> =>
  Object.fromEntries(readdirSync(dir(sub)).map((f) => {
    const d = JSON.parse(readFileSync(dir(sub) + f, "utf8"));
    return [d.metadata.id, d];
  }));
const library = load("modes");
const devices = load("devices");
/** The interface profile every resolution uses (ADR-012): shared gestures, keys and on-screen controls. */
const ui = load("interfaces").standard;
const resolve = (modeId: string, lib = library, device = "desktop", policies?: PolicyRegistry) => resolveConfiguration({ interfaceProfile: ui, modeId, library: lib, device: devices[device], renderer: DOM_RENDERER, ...(policies ? { policies } : {}) });
// R3.1b oracle change (F-AUD-6): the inline magnifier is reserved. The renderer-implementation checks below use a registry
// in which it is treated as implemented, so the "no implementation in renderer" path stays tested.
const IMPLEMENTED_INLINE = new PolicyRegistry(new PolicyRegistry().all().map(({ status, ...d }) => (d.name === "layout.inline-magnify" ? d : { ...d, ...(status ? { status } : {}) })));

describe("emphasis regions", () => {
  it("are disjoint and cover the presented text: focus, context \ focus, rest", () => {
    const r = emphasisRegions([{ start: 0, end: 100 }], { start: 30, end: 40 }, [{ start: 20, end: 50 }, { start: 45, end: 60 }]);
    expect(r.focus).toEqual([{ start: 30, end: 40 }]);
    expect(r.context).toEqual([{ start: 20, end: 30 }, { start: 40, end: 60 }]);
    expect(r.rest).toEqual([{ start: 0, end: 20 }, { start: 60, end: 100 }]);
  });
  it("clip to the presented text", () => {
    const r = emphasisRegions([{ start: 10, end: 20 }], { start: 0, end: 15 }, [{ start: 15, end: 30 }]);
    expect(r).toEqual({ focus: [{ start: 10, end: 15 }], context: [{ start: 15, end: 20 }], rest: [] });
  });
});

describe("resolution against the DOM renderer", () => {
  it("never claims an unimplemented layout: inline-magnify falls back to the pane, with the reason", async () => {
    const r = await resolve("magnified-inline", library, "desktop", IMPLEMENTED_INLINE);
    expect(r.effective.spec.presentation.layout.policy).toBe("layout.focus-panel");
    const entry = r.report.find((e) => e.path === "presentation.layout")!;
    expect(entry.source).toBe("capability-fallback");
    expect(entry.reason).toContain('no implementation in renderer "dom@');
    expect(r.engine.renderer).toBe(`dom@${DOM_RENDERER.version}`);
    expect(r.engine.policies["layout.focus-panel@1"]).toBe(DOM_RENDERER.layouts["layout.focus-panel@1"]);
    expect(r.effective.resolvedFrom.renderer).toBe("dom");
  });

  it("fails explicitly when an unimplemented layout has no fallback", async () => {
    const lib = structuredClone(library);
    delete lib["magnified-inline"].spec.presentation.layout.fallback;
    const err = await resolve("magnified-inline", lib, "desktop", IMPLEMENTED_INLINE).catch((e: unknown) => e);
    // desktop has fast refresh, so the only missing piece is the implementation
    expect(err).toBeInstanceOf(ConfigurationError);
    expect((err as ConfigurationError).issues[0]).toMatchObject({ stage: "capability" });
    expect((err as Error).message).toContain("no implementation in renderer");
  });

  it("drops metric emphasis the renderer cannot draw, and reports it instead of silently ignoring it", async () => {
    const lib = structuredClone(library);
    lib.phrase.spec.presentation.emphasis.bold = { target: "focus", class: "metric", style: { weight: 700 } };
    const r = await resolve("phrase", lib);
    expect(r.effective.spec.presentation.emphasis.bold).toBeUndefined();
    expect(r.report.find((e) => e.path === "presentation.emphasis.bold")).toMatchObject({ source: "capability-drop" });
    // Without a renderer (abstract resolution) the rule is kept and nothing claims to draw it.
    const abstract = await resolveConfiguration({ interfaceProfile: ui, modeId: "phrase", library: lib, device: devices.desktop });
    expect(abstract.effective.spec.presentation.emphasis.bold).toBeDefined();
    expect(abstract.engine.renderer).toBeNull();
  });
});

describe("legibility of emphasised text", () => {
  it("every shipped mode passes the contrast floor in both themes", async () => {
    for (const id of Object.keys(library)) await expect(resolve(id)).resolves.toBeDefined();
    const phrase = await resolve("phrase");
    expect(phrase.effective.spec.presentation.emphasis.rest).toMatchObject({ target: "rest", style: { color: "muted" } });
    expect(lowestContrast({ color: "muted" })!.ratio).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);
  });

  it("rejects a rest style that would make surrounding text illegible", async () => {
    const lib = structuredClone(library);
    lib.phrase.spec.presentation.emphasis.rest.style = { opacity: 0.35 };
    const err = await resolve("phrase", lib).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigurationError);
    expect((err as ConfigurationError).issues).toEqual([expect.objectContaining({ stage: "accessibility", path: "/spec/presentation/emphasis/rest/style" })]);
  });

  it("theme ink on paper meets the floor (sanity check of the contrast function)", () => {
    const hex = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255) as [number, number, number];
    expect(contrast(hex("#000000"), hex("#ffffff"))).toBeCloseTo(21, 5);
    for (const t of Object.values(THEMES)) expect(contrast(hex(t.ink), hex(t.paper))).toBeGreaterThan(12);
  });
});
