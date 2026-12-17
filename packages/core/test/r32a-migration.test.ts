// R3.2a (O25 §5, §8): the v0alpha1 → v0alpha2 upgrader. Deterministic, idempotent, preserving the original stored
// documents, and, in stage one, preserving executed behaviour for every shipped preset on every shipped device.
// Expected values come from the specification (O21 A1, r3-spec 03 §7) and from the preset files read here, not from
// the upgrader.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  API_VERSION_V2, applyPreset, buildLibrary, canonicalHash, flattenComposition, flattenPresetSettings, lowerMode, lowerPreferences, resolveConfiguration,
  resolveReading, SettingsRegistry, upgradeModes, upgradePreferences,
} from "../src/index.js";

const dir = (sub: string) => fileURLToPath(new URL(`../../../configurations/${sub}/`, import.meta.url));
const load = (sub: string): Record<string, any> =>
  Object.fromEntries(readdirSync(dir(sub)).map((f) => {
    const d = JSON.parse(readFileSync(dir(sub) + f, "utf8"));
    return [d.metadata.id, d];
  }));
const library = load("modes");
const devices = load("devices");
const ui = load("interfaces").standard;
const PRESETS = Object.keys(library).sort();
const registry = new SettingsRegistry();

describe("R3.2a upgrader (v0alpha1 → v0alpha2)", () => {
  it("is deterministic, and idempotent on its own output", async () => {
    const a = await upgradeModes(library);
    const b = await upgradeModes(library);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    const upgraded = Object.fromEntries(Object.entries(a).map(([k, u]) => [k, u.document]));
    const again = await upgradeModes(upgraded);
    for (const id of PRESETS) {
      expect(again[id]!.changed, id).toBe(false);
      expect(again[id]!.document).toEqual(a[id]!.document);
    }
  });

  it("preserves the original stored documents: inputs are not mutated, originals are returned, digests recorded", async () => {
    const before = JSON.stringify(library);
    const up = await upgradeModes(library);
    expect(JSON.stringify(library)).toBe(before);
    for (const id of PRESETS) {
      expect(up[id]!.original).toEqual(library[id]);
      expect(up[id]!.document.apiVersion).toBe(API_VERSION_V2);
      expect(up[id]!.document.metadata.upgradedFrom).toEqual({ apiVersion: "reading.local/v0alpha1", kind: "ReadingMode", digest: await canonicalHash(library[id]) });
      expect(up[id]!.document.spec.extends).toBe(library[id].spec.extends);
    }
  });

  it("stage one keeps the v0alpha1 timing policies and the legacy clock bindings (O25 §5, O21 A6a)", async () => {
    const up = await upgradeModes(library);
    expect(flattenPresetSettings(Object.fromEntries(Object.entries(up).map(([k, u]) => [k, u.document])), "rsvp-word").settings).toMatchObject({
      "timing.policy": "timing.wpm@1", "timing[timing.wpm@1].wpm": 240, "interaction.bindings.tick": { trigger: "clock.unitEnd", action: "nav.next" },
    });
    expect(up.conventional!.document.spec.settings["timing.policy"]).toBe("timing.manual@1");
  });

  it("a manual legacy preset is not upgraded to disabled progression: absence never means disabled (O21 A1, O25 §5)", async () => {
    const up = await upgradeModes(library);
    for (const id of ["conventional", "phrase"]) {
      expect(up[id]!.document.spec.settings, "absence of pacing is not an explicit disable").not.toHaveProperty("progression.automatic");
      expect(up[id]!.notes.join(" ")).toMatch(/not written.*enabled, intent idle/);
    }
    const presets = Object.fromEntries(Object.entries(up).map(([k, u]) => [k, u.document]));
    const lib = await buildLibrary(presets);
    const flat = flattenComposition(registry, lib, applyPreset(lib, null, "conventional"));
    expect([flat.settings["progression.automatic"], flat.origins["progression.automatic"]]).toEqual(["enabled", { layer: "default", source: "registry" }]);
    // The retained pacing defaults: the registry's documented defaults of the rate policy, conventions not evidence.
    expect(flat.settings["timing[timing.wpm@1].wpm"]).toBe(250);
    const r = await resolveReading({ registry, library: lib, originals: library, composition: applyPreset(lib, null, "conventional"), device: devices.desktop, interfaceProfile: ui });
    const entry = (p: string) => r.report.find((e) => e.path === p)!;
    // R3.2b oracle change (O21 A1, O27 B): the setting and the retained pacing now execute (were retained / inactive);
    // the preset stays idle because intent is idle, not because progression is off.
    expect(entry("progression.automatic")).toMatchObject({ status: "executed", effective: "enabled" });
    expect(entry("timing[timing.wpm@1].wpm").status).toBe("inactive"); // wpm@1 does not run; wpm@2 does
    expect(entry("timing[timing.wpm@2].wpm")).toMatchObject({ status: "executed", effective: 250, origin: { layer: "default" } });
    expect(entry("timing.policy")).toMatchObject({ requested: "timing.manual@1", effective: "timing.wpm@2" });
    expect(r.resolution.effective.spec.timing.automatic).toBe(true);
  });

  it("every shipped preset executes identically after upgrade and lowering, on every shipped device", async () => {
    const up = await upgradeModes(library);
    const presets = Object.fromEntries(Object.entries(up).map(([k, u]) => [k, u.document]));
    for (const id of PRESETS) {
      const flat = flattenPresetSettings(presets, id).settings;
      const lowered = lowerMode(flat, id, library[id].metadata.name);
      for (const device of Object.keys(devices)) {
        const original = await resolveConfiguration({ modeId: id, library, device: devices[device], interfaceProfile: ui });
        // Resolved alone (no extends chain): the same executed specification, binding for binding.
        const again = await resolveConfiguration({ modeId: id, library: { [id]: lowered }, device: devices[device], interfaceProfile: ui });
        expect(again.effective.spec, `${id} on ${device}`).toEqual(original.effective.spec);
      }
    }
  });

  it("preference layers upgrade with each policy parameter owned by every policy that declares it, and lower back", async () => {
    const v1 = { apiVersion: "reading.local/v0alpha1", kind: "PreferenceLayer", metadata: { id: "p" }, spec: { presentation: { typography: { fontSizePx: 24 }, layout: { params: { maxLineLengthCh: 50 } } }, timing: { params: { wpm: 300 } } } };
    const a = await upgradePreferences(v1, registry);
    expect(a.document.spec.settings).toEqual({
      "layout[layout.focus-panel@1].maxLineLengthCh": 50, "layout[layout.inline-magnify@1].maxLineLengthCh": 50, "layout[layout.paginated@1].maxLineLengthCh": 50,
      "timing[timing.wpm@1].wpm": 300, "timing[timing.wpm@2].wpm": 300, "typography.fontSizePx": 24, // R3.2b: wpm@2 also declares wpm
    });
    expect((await upgradePreferences(a.document, registry)).changed).toBe(false);
    expect(lowerPreferences(a.document.spec.settings, "p", "layout.paginated@1", "timing.wpm@1")).toEqual(v1);
    // R3.2b oracle change (O27 §4 "pausing and resuming without losing configured speed"): under a manual preset the
    // person's rate is lowered for timing.wpm@2, which is what runs on Play (was: retained, not lowered).
    expect(lowerPreferences(a.document.spec.settings, "p", "layout.paginated@1", "timing.manual@1")!.spec.timing).toEqual({ params: { wpm: 300 } });
  });
});
