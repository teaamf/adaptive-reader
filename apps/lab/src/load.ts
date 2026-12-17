// Configuration files and their resolution for the lab. Documents come from ./library.
import { type CatalogueEntry, type Composition, type ConfigResolution, mergePatch, type PortableReport, type ReadingResolution, PolicyRegistry, resolveComposition, resolveConfiguration, validateCatalogue } from "@reader/core";
import catalogue from "../../../configurations/catalogue.json";
import { DOM_RENDERER } from "@reader/dom";
import { isDocumentBased, isPlain, resolveDocument } from "./documents";

const byId = (mods: Record<string, unknown>) =>
  Object.fromEntries(Object.values(mods).map((d) => [(d as { metadata: { id: string } }).metadata.id, d]));

export const library = byId(import.meta.glob("../../../configurations/modes/*.json", { eager: true, import: "default" }));
export const devices = byId(import.meta.glob("../../../configurations/devices/*.json", { eager: true, import: "default" }));
export const preferences = byId(import.meta.glob("../../../configurations/preferences/*.json", { eager: true, import: "default" }));
/** Interface profiles (ADR-012). The lab uses the standard one: the same inputs and controls in every mode. */
export const interfaces = byId(import.meta.glob("../../../configurations/interfaces/*.json", { eager: true, import: "default" }));
/** Control surfaces (R3.4): validated documents the front end executes. */
export const surfaceDocs = byId(import.meta.glob("../../../configurations/surfaces/*.json", { eager: true, import: "default" }));
export const INTERFACE = "standard";

/**
 * The presets come from the catalogue (configurations/catalogue.json, R3.1b R3-F7): order, reader-facing names and
 * whether the standard interface offers them. Adding a preset is a data change. The laboratory lists every preset;
 * the standard interface lists only the offered ones (the reserved inline magnifier is not offered, F-AUD-6).
 */
export type { CatalogueEntry };
const checked = validateCatalogue(catalogue, Object.keys(library));
/** O25 §2: catalogue problems (a missing preset, a malformed entry, an unlisted preset) are reported, not hidden. */
export const CATALOGUE_PROBLEMS = checked.problems;
for (const p of CATALOGUE_PROBLEMS) console.warn(`preset catalogue: ${p.message}${p.index !== null ? ` (entry ${p.index})` : ""}`);
export const CATALOGUE: readonly CatalogueEntry[] = checked.entries;
export const MODES: readonly string[] = CATALOGUE.map((p) => p.id);
export const OFFERED_MODES: readonly string[] = CATALOGUE.filter((p) => p.offered).map((p) => p.id);
export const READER_NAMES: Record<string, string> = Object.fromEntries(CATALOGUE.map((p) => [p.id, p.readerName]));
const POLICIES = new PolicyRegistry();

export interface ReaderPrefs {
  largeText: boolean;
  /** Overrides the font size of the mode (and of large text). */
  fontSizePx: number | null;
  wpm: number | null;
  /** Text width in characters per line (ADR-013); null keeps the reading style's own. */
  lineLengthCh: number | null;
}

/**
 * Resolve every mode for a device. Large text, font size and reading speed are
 * one preference layer (reported in each resolution report). Every style can
 * be played (R3.2b), so the speed applies to every style, not only to the
 * presets that were automatic by name (a defect until R3.3).
 */
/** Display names of the presets, for composition names. */
export const PRESET_NAMES: Record<string, string> = Object.fromEntries(MODES.map((id) => [id, (library[id] as { metadata: { name?: string } }).metadata.name ?? id]));

export function preferenceLayer(prefs: ReaderPrefs) {
  const large = preferences["large-text"] as { spec: Record<string, unknown> };
  let spec: unknown = prefs.largeText ? large.spec : {};
  if (prefs.fontSizePx !== null) spec = mergePatch(spec, { presentation: { typography: { fontSizePx: prefs.fontSizePx } } });
  if (prefs.lineLengthCh !== null) spec = mergePatch(spec, { presentation: { layout: { params: { maxLineLengthCh: prefs.lineLengthCh } } } });
  if (prefs.wpm !== null) spec = mergePatch(spec, { timing: { params: { wpm: prefs.wpm } } });
  const name = [prefs.largeText && "large-text", prefs.fontSizePx !== null && `font-${prefs.fontSizePx}`, prefs.lineLengthCh !== null && `width-${prefs.lineLengthCh}`, prefs.wpm !== null && `wpm-${prefs.wpm}`].filter(Boolean).join("-");
  return name ? { apiVersion: "reading.local/v0alpha1", kind: "PreferenceLayer", metadata: { id: name }, spec } : undefined;
}

/** Resolve one composition (ADR-011) with the reader's preferences; throws ConfigurationError if it is refused. */
export async function resolveOne(device: string, prefs: ReaderPrefs, composition: Composition): Promise<{ id: string; composition: Composition; resolution: ConfigResolution; reading: ReadingResolution; report?: PortableReport }> {
  const layer = preferenceLayer(prefs);
  // R3.5: a composition that refers to a stored configuration document is reconstructed from that document alone.
  if (isDocumentBased(composition)) return resolveDocument(device, layer, composition);
  return resolveComposition({ composition, library, device: devices[device], interfaceProfile: interfaces[INTERFACE], renderer: DOM_RENDERER, ...(layer ? { preferences: layer } : {}) });
}

/**
 * Every preset, plus the given compositions (the session's and those used or saved), resolved for a device.
 * A composition that no longer resolves (for example on another device) is left out and reported.
 */
export async function resolveModes(device: string, prefs: ReaderPrefs, compositions: readonly Composition[] = []): Promise<Record<string, ConfigResolution>> {
  const presets = await resolvePresets(device, prefs);
  for (const c of compositions) {
    if (isPlain(c)) continue;
    try {
      const r = await resolveOne(device, prefs, c);
      presets[r.id] = r.resolution;
    } catch (e) {
      console.warn("composition not available here", c, e);
    }
  }
  return presets;
}

async function resolvePresets(device: string, prefs: ReaderPrefs): Promise<Record<string, ConfigResolution>> {
  // O27 A: presets execute through the same single path as every composition (the lowered v0alpha2 representation).
  const entries = await Promise.all(MODES.map(async (id) => [id, (await resolveOne(device, prefs, { base: id })).resolution] as const));
  return Object.fromEntries(entries);
}

export function isTimedByInheritance(id: string): boolean {
  for (let cur: string | undefined = id; cur; ) {
    const d = library[cur] as { spec: { extends?: string; timing?: { policy: string; version: string } } } | undefined;
    if (!d) return false;
    if (d.spec.timing) return POLICIES.get(d.spec.timing.policy, d.spec.timing.version)?.automatic === true; // from the registry, not a policy name
    cur = d.spec.extends;
  }
  return false;
}
