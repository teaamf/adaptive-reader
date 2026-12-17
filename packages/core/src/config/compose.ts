/**
 * The v0alpha1 composition format (ADR-011): a base preset and, per "dimension", a replacement source. Since R3.2a
 * this is a legacy format. The engine composes generically (`composition.ts`): a legacy composition is upgraded to a
 * v0alpha2 composition whose fragments are derived from the named presets and replace whole facets, and resolved
 * through the generic engine (`resolveComposition`). The dimension names survive only here, in the legacy format and
 * the lab's four choices that still write it; the composition engine itself names none of them (O25 §4).
 *
 * `composeMode` is the v0alpha1 implementation, kept unchanged as the stage-one reference: the equivalence tests
 * check that the generic engine executes exactly what it produced. Nothing at runtime calls it.
 */
import { canonicalHash } from "../hash.js";
import { API_VERSION } from "./schema.js";
import { applyFragment, applyPreset, buildLibrary, type CompositionLibrary, type ReadingComposition, resolveReading, setValue } from "./composition.js";
import { flattenPresetSettings, type PresetFragmentDoc, type ReadingPresetDoc, type Settings, upgradeModes, upgradePreferences, API_VERSION_V2 } from "./documents.js";
import { type BindingSpec, checkPreferenceLayer, type ConfigResolution, ConfigurationError, mergeModeSpec, type ModeSpec, type ReadingModeDoc, resolveConfiguration, type ResolveInput } from "./resolve.js";
import { type Facet, parsePolicyPath, SettingsRegistry } from "./settings.js";

export const DIMENSIONS = ["presentation", "focus", "navigation", "progression"] as const;
export type Dimension = (typeof DIMENSIONS)[number];

/** A literal value of one registered setting. */
export type SettingLiteral = string | number | boolean | readonly string[] | { [key: string]: unknown };

export interface Composition {
  /** The preset everything not overridden comes from. */
  base: string;
  /** Preset whose presentation (layout, emphasis, typography, context) is used. */
  presentation?: string;
  /** Layer kind of the focus unit. */
  focus?: string;
  /** Layer kind a manual step moves by. */
  navigation?: string;
  /** Preset whose progression (timing and the clock and playback bindings) is used. */
  progression?: string;
  /**
   * Session settings by registry path (R3.3), applied after the dimensions as v0alpha2 `set` entries. The generic way to
   * change one decision; kept even when equal to the inherited value (r3-spec 03 §4).
   */
  settings?: Record<string, SettingLiteral>;
}

/** A binding that belongs to progression: driven by a clock, or controlling playback (ADR-011). */
export const isProgressionBinding = (b: BindingSpec): boolean => b.trigger.startsWith("clock.") || b.action.startsWith("playback.");

/** True when the composition overrides nothing: it is then its base preset. */
export const isPlainPreset = (c: Composition): boolean => DIMENSIONS.every((d) => c[d] === undefined) && Object.keys(c.settings ?? {}).length === 0;

/** The composition without one dimension's override (reset component): the others are untouched. */
export function resetDimension(c: Composition, d: Dimension): Composition {
  const out = { ...c };
  delete out[d];
  return out;
}

/** Only the fields a composition may hold, in a fixed order (so equal compositions hash equally). */
export function normalizeComposition(c: Composition): Composition {
  const out: Composition = { base: c.base };
  for (const d of DIMENSIONS) if (typeof c[d] === "string" && c[d] !== "") out[d] = c[d];
  const set = Object.entries(c.settings ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (set.length) out.settings = Object.fromEntries(set);
  return out;
}

/** The configuration id of a composition: its base preset if it overrides nothing, else a hash of it. */
export async function compositionId(c: Composition): Promise<string> {
  const n = normalizeComposition(c);
  return isPlainPreset(n) ? n.base : `composed-${(await canonicalHash(n)).slice(0, 12)}`;
}

/**
 * The name of a composition, built from ids only, so it is the same wherever it is computed and does not
 * change when a preset's display name does (it is part of the hashed effective configuration). It reads
 * like "rsvp-word · modified (presentation: phrase, focus: word)" (reader-design §1: never "Custom").
 */
export const compositionName = (c: Composition): string => {
  const n = normalizeComposition(c);
  const changed = [...DIMENSIONS.filter((d) => n[d] !== undefined).map((d) => `${d}: ${n[d]}`), ...Object.entries(n.settings ?? {}).map(([p, v]) => `${p}: ${typeof v === "string" ? v : JSON.stringify(v)}`)];
  return changed.length ? `${n.base} · modified (${changed.join(", ")})` : n.base;
};

const ownedBy = (spec: ModeSpec, d: Dimension, manual: Record<string, BindingSpec>): unknown => {
  switch (d) {
    case "presentation": return [spec.presentation ?? null, spec.context ?? null];
    case "focus": return spec.selection?.focusUnit ?? null;
    case "navigation": return spec.navigation?.step ?? null;
    case "progression": return [spec.timing ?? null, Object.values(spec.interaction?.bindings ?? {}).filter(isProgressionBinding), manual];
  }
};

/**
 * The composition with every override that would change nothing removed (a source equal to the base for
 * that dimension), so equivalent compositions share one id and one effective configuration (ADR-011).
 */
export function canonicalComposition(library: Record<string, unknown>, composition: Composition): Composition {
  const c = normalizeComposition(composition);
  const base = flattenMode(library, c.base);
  const baseManual = manualBindings(library, c.base);
  const out: Composition = { base: c.base };
  for (const d of DIMENSIONS) {
    const v = c[d];
    if (v === undefined) continue;
    let same: boolean;
    if (d === "focus" || d === "navigation") same = JSON.stringify(ownedBy(base, d, {})) === JSON.stringify(v);
    else same = v === c.base || JSON.stringify(ownedBy(flattenMode(library, v), d, d === "progression" ? baseManual : {})) === JSON.stringify(ownedBy(base, d, baseManual));
    if (!same) out[d] = v;
  }
  if (c.settings) out.settings = c.settings;
  return out;
}

/** A preset's specification with its `extends` chain applied (the resolver does the same merge). */
export function flattenMode(library: Record<string, unknown>, id: string): ModeSpec {
  const chain: ReadingModeDoc[] = [];
  for (let cur: string | undefined = id; cur !== undefined; ) {
    const doc = library[cur] as ReadingModeDoc | undefined;
    if (!doc) throw new ConfigurationError([{ stage: "reference", source: "composition", path: "", message: `unknown preset "${cur}"` }]);
    // The resolver's own limits: at most 4 levels of `extends`, no cycles.
    if (chain.includes(doc) || chain.length > 4) throw new ConfigurationError([{ stage: "reference", source: `mode:${id}`, path: "/spec/extends", message: `circular or too deep preset chain at "${cur}"` }]);
    chain.push(doc);
    cur = doc.spec.extends;
  }
  let spec: ModeSpec = {};
  for (const doc of chain.reverse()) spec = mergeModeSpec(spec, doc.spec);
  delete spec.extends;
  return spec;
}

/**
 * A preset's manual bindings: its flattened bindings without progression's. Should a preset take over an
 * inherited input for progression, the input keeps its earlier, manual meaning here (review of ADR-011,
 * finding 1). Since ADR-012 the shipped presets bind no physical input to progression (the interface profile
 * holds them), so this guards configurations written that way rather than today's presets.
 */
export function manualBindings(library: Record<string, unknown>, id: string): Record<string, BindingSpec> {
  const chain: ReadingModeDoc[] = [];
  for (let cur: string | undefined = id; cur !== undefined && chain.length <= 4; ) {
    const doc = library[cur] as ReadingModeDoc | undefined;
    if (!doc) break;
    chain.push(doc);
    cur = doc.spec.extends;
  }
  const out: Record<string, BindingSpec> = {};
  for (const doc of chain.reverse()) {
    for (const [k, b] of Object.entries(doc.spec.interaction?.bindings ?? {})) {
      if (b === null) delete out[k];
      else if (!isProgressionBinding(b)) out[k] = structuredClone(b);
      // A progression binding never replaces a manual one here: the manual meaning is what remains.
    }
  }
  return out;
}

/**
 * The flat reading-mode document of a composition, under `id`. Each dimension named in the composition
 * replaces exactly the fields it owns (ADR-011); everything else comes from the base preset.
 */
export function composeMode(library: Record<string, unknown>, composition: Composition, id: string, name: string): ReadingModeDoc {
  const c = normalizeComposition(composition);
  const spec = structuredClone(flattenMode(library, c.base));
  if (c.presentation) {
    const src = flattenMode(library, c.presentation);
    if (src.presentation) spec.presentation = structuredClone(src.presentation);
    else delete spec.presentation;
    if (src.context) spec.context = structuredClone(src.context);
    else delete spec.context;
  }
  if (c.focus) spec.selection = { focusUnit: c.focus }; // focus owns the whole selection, count included
  if (c.navigation) spec.navigation = { step: c.navigation };
  if (c.progression) {
    const src = flattenMode(library, c.progression);
    if (src.timing) spec.timing = structuredClone(src.timing);
    else delete spec.timing;
    const bindings = Object.entries(manualBindings(library, c.base));
    const progression = Object.entries(src.interaction?.bindings ?? {}).filter(([, b]) => isProgressionBinding(b));
    // A progression binding wins its trigger. Since ADR-012 the shipped presets' progression is only the
    // clock binding, so no physical input is taken; a configuration that did take one would also collide
    // with the interface profile and be refused by the resolver.
    const taken = new Set(progression.map(([, b]) => b.trigger));
    const out: Record<string, BindingSpec> = {};
    for (const [k, b] of bindings) if (!taken.has(b.trigger)) out[k] = structuredClone(b);
    for (const [k, b] of progression) out[k in out ? `progression-${k}` : k] = structuredClone(b);
    spec.interaction = { ...(spec.interaction ?? {}), bindings: out };
  }
  return { apiVersion: API_VERSION, kind: "ReadingMode", metadata: { id, name }, spec };
}

export interface ComposedResolution {
  /** The configuration id: the base preset's, or `composed-…`. */
  id: string;
  composition: Composition;
  resolution: ConfigResolution;
  /** The generic resolution behind it (R3.5): the v0alpha2 request with origins, the setting report and the identities. */
  reading: import("./composition.js").ReadingResolution;
}

/** Facets each legacy dimension replaces (ADR-011's ownership, unchanged). */
export const LEGACY_DIMENSION_FACETS: Readonly<Record<Dimension, readonly Facet[]>> = {
  presentation: ["layout", "regions", "typography", "emphasis", "context"],
  focus: ["focus"],
  navigation: ["navigation"],
  progression: ["timing", "progression"],
};

/**
 * Upgrade a legacy composition (stage one). Each overridden dimension becomes a fragment that replaces the dimension's
 * facets: with the source preset's values in them (presentation, progression), or with the named layer (focus,
 * navigation). The fragments are derived data, generated deterministically from the presets.
 */
export async function upgradeLegacyComposition(library: Record<string, unknown>, composition: Composition, registry = new SettingsRegistry(), upgraded?: Record<string, ReadingPresetDoc>): Promise<{ library: CompositionLibrary; composition: ReadingComposition }> {
  const c = normalizeComposition(composition);
  // `upgraded`: the library already upgraded (callers resolving many compositions); it must be `upgradeModes(library)`.
  const presets: Record<string, ReadingPresetDoc> = upgraded ?? Object.fromEntries(Object.entries(await upgradeModes(library)).map(([k, u]) => [k, u.document]));
  const fragments: Record<string, PresetFragmentDoc> = {};
  const order: string[] = [];
  for (const d of DIMENSIONS) {
    const v = c[d];
    if (v === undefined) continue;
    const facets = LEGACY_DIMENSION_FACETS[d];
    let settings: Settings;
    if (d === "focus") settings = { "focus.unit": v };
    else if (d === "navigation") settings = { "navigation.step": v };
    else {
      if (!presets[v]) throw new ConfigurationError([{ stage: "reference", source: "composition", path: "", message: `unknown preset "${v}"` }]);
      const flat = flattenPresetSettings(presets, v).settings;
      settings = Object.fromEntries(Object.entries(flat).filter(([p, x]) => facets.includes(registry.facetOf(p, x)!)));
    }
    const id = `legacy-${d}-${v}`;
    fragments[id] = { apiVersion: API_VERSION_V2, kind: "PresetFragment", metadata: { id, name: `${d} of ${v}` }, spec: { replaces: [...facets], settings } };
    order.push(id);
  }
  const lib = await buildLibrary(presets, fragments);
  let out = applyPreset(lib, null, c.base);
  for (const id of order) out = applyFragment(registry, lib, out, id);
  for (const [path, value] of Object.entries(c.settings ?? {})) out = setValue(registry, out, path, value);
  return { library: lib, composition: out };
}

/**
 * The upgraded presets of a library object, computed once per object (the lab resolves many compositions over one
 * library). Libraries are treated as immutable: a changed library must be a new object.
 */
const upgradedCache = new WeakMap<object, Promise<Record<string, ReadingPresetDoc>>>();
function upgradedOnce(library: Record<string, unknown>): Promise<Record<string, ReadingPresetDoc>> {
  let p = upgradedCache.get(library);
  if (!p) {
    p = upgradeModes(library).then((u) => Object.fromEntries(Object.entries(u).map(([k, x]) => [k, x.document])));
    upgradedCache.set(library, p);
    p.catch(() => upgradedCache.delete(library));
  }
  return p;
}

/**
 * Resolve a legacy composition. A composition that overrides nothing resolves as its base preset; any other goes
 * through the generic engine (R3.2a), under the legacy id and name. Throws `ConfigurationError` when refused.
 */
export async function resolveComposition(input: Omit<ResolveInput, "modeId"> & { composition: Composition }): Promise<ComposedResolution> {
  const { composition, ...rest } = input;
  const c = canonicalComposition(rest.library, composition);
  const id = await compositionId(c);
  // O27 A: an unmodified preset takes the same path as any composition (no shortcut to its v0alpha1 original).
  const registry = new SettingsRegistry(rest.policies);
  const up = await upgradeLegacyComposition(rest.library, c, registry, await upgradedOnce(rest.library));
  // Review M1: a v0alpha1 preference layer is checked against its own schema before it is upgraded, as before R3.2a.
  if (rest.preferences !== undefined) {
    const bad = checkPreferenceLayer(rest.preferences);
    if (bad.length) throw new ConfigurationError(bad);
  }
  const person = rest.preferences !== undefined ? (await upgradePreferences(rest.preferences, registry)).document : undefined;
  const r = await resolveReading({
    registry, library: up.library, originals: rest.library, composition: up.composition, device: rest.device, id, name: compositionName(c),
    ...(person ? { person } : {}),
    ...(rest.interfaceProfile !== undefined ? { interfaceProfile: rest.interfaceProfile } : {}),
    ...(rest.renderer ? { renderer: rest.renderer } : {}),
    ...(rest.policies ? { policies: rest.policies } : {}),
    ...(rest.actions ? { actions: rest.actions } : {}),
  }).catch((e: unknown) => {
    // A fanned-out preference parameter (one v0alpha1 value, one path per policy) is reported once, at its v0alpha1 path.
    if (!(e instanceof ConfigurationError)) throw e;
    const seen = new Set<string>();
    const issues = e.issues.map((i) => {
      const k = i.source.startsWith("preferences") ? parsePolicyPath(i.path.replace(/^\/spec\/settings\//, "")) : null;
      return k ? { ...i, source: "preferences", path: k.slot === "layout" ? `/spec/presentation/layout/params/${k.param}` : `/spec/timing/params/${k.param}` } : i;
    }).filter((i) => {
      const key = `${i.stage}|${i.source}|${i.path}|${i.message}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    throw new ConfigurationError(issues);
  });
  return { id, composition: c, resolution: r.resolution, reading: r };
}
