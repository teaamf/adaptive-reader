/**
 * v0alpha2 configuration documents (R3.2a; r3-spec 03 §7, O25 §5): `ReadingPreset`, `PresetFragment` and
 * `PreferenceSet`, each a sparse map of registry paths to literals. The upgrader from v0alpha1 is pure, deterministic
 * and idempotent, and never alters the original: it returns the original beside the upgraded document, which records
 * the original's apiVersion, kind and digest.
 *
 * The upgraded documents keep the v0alpha1 timing policies (`timing.manual@1`, `timing.wpm@1`) and the legacy
 * `clock.unitEnd` bindings as written: they are the faithful upgrade, kept for provenance. They execute through one path,
 * lowering (`lowerMode`, `lowerPreferences`) into the resolver, which applies upgrader stage two (`stage-two.ts`, R3.2b)
 * before preferences. A native preset may name `timing.wpm@2` and the progression settings directly (O27 A).
 */
import { canonicalHash } from "../hash.js";
import { type BindingSpec, ConfigurationError, type EmphasisRule, mergePatch, type ModeSpec, type PolicyRef, type PreferenceLayerDoc, type ReadingModeDoc } from "./resolve.js";
import { API_VERSION } from "./schema.js";
import { LEGACY_TIMING } from "./stage-two.js";
import { type Facet, parsePolicyPath, parseRegionPath, policyPath, type SettingsRegistry, splitPolicy } from "./settings.js";

import { API_VERSION_V2, checkV2 } from "./schema-v2.js";

export { API_VERSION_V2 };
export type Settings = Record<string, unknown>;

interface Meta { id: string; name?: string; description?: string }
/** Where an upgraded document came from (O20 §7: the original is preserved). */
export interface UpgradedFrom { apiVersion: string; kind: string; digest: string }

export interface ReadingPresetDoc {
  apiVersion: typeof API_VERSION_V2;
  kind: "ReadingPreset";
  metadata: Meta & { upgradedFrom?: UpgradedFrom };
  spec: { extends?: string; settings: Settings };
}
/**
 * A partial preset (03 §3). `replaces` names facets the fragment takes over whole: lower-layer values in them are
 * cleared before its settings apply. Without it the fragment is a sparse patch. A null setting clears that path.
 */
export interface PresetFragmentDoc {
  apiVersion: typeof API_VERSION_V2;
  kind: "PresetFragment";
  metadata: Meta;
  spec: { replaces?: Facet[]; settings: Settings };
}
/** A person's persistent preferences: only paths of scope `person` or `both`. */
export interface PreferenceSetDoc {
  apiVersion: typeof API_VERSION_V2;
  kind: "PreferenceSet";
  metadata: Meta & { upgradedFrom?: UpgradedFrom };
  spec: { settings: Settings };
}

export interface Upgrade<T> {
  document: T;
  /** The stored document, untouched (structurally cloned). */
  original: unknown;
  /** False when the document was already v0alpha2 (idempotence). */
  changed: boolean;
  notes: string[];
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const sorted = (s: Settings): Settings => Object.fromEntries(Object.entries(s).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

/** Settings of one v0alpha1 mode specification, as written (not inherited). */
export function settingsOfModeSpec(spec: ModeSpec): Settings {
  const s: Settings = {};
  if (spec.selection?.focusUnit !== undefined) s["focus.unit"] = spec.selection.focusUnit;
  if (spec.selection?.count !== undefined) s["focus.count"] = spec.selection.count;
  for (const k of ["layer", "before", "after", "direction", "includeFocus"] as const) if (spec.context?.[k] !== undefined) s[`context.${k}`] = spec.context[k];
  const ref = (slot: "layout" | "timing", r: PolicyRef) => {
    const key = `${r.policy}@${r.version}`;
    s[`${slot}.policy`] = key;
    for (const [k, v] of Object.entries(r.params ?? {})) s[policyPath(slot, key, k)] = structuredClone(v);
    if (r.requires !== undefined) s[policyPath(slot, key, "requires")] = structuredClone(r.requires);
    if (r.fallback !== undefined) s[policyPath(slot, key, "fallback")] = structuredClone(r.fallback);
  };
  if (spec.presentation?.layout) ref("layout", spec.presentation.layout);
  for (const [k, v] of Object.entries(spec.presentation?.typography ?? {})) s[`typography.${k}`] = v;
  for (const [k, v] of Object.entries(spec.presentation?.emphasis ?? {})) s[`emphasis.${k}`] = structuredClone(v);
  for (const [id, r] of Object.entries(spec.presentation?.regions ?? {})) {
    for (const [k, v] of Object.entries(r)) {
      if (k === "typography") for (const [t, x] of Object.entries(v as Record<string, unknown>)) s[`regions.${id}.typography.${t}`] = x;
      else s[`regions.${id}.${k}`] = structuredClone(v);
    }
  }
  if (spec.navigation?.step !== undefined) s["navigation.step"] = spec.navigation.step;
  for (const [k, v] of Object.entries(spec.interaction?.bindings ?? {})) s[`interaction.bindings.${k}`] = structuredClone(v);
  if (spec.interaction?.playbackStart !== undefined) s["interaction.playbackStart"] = spec.interaction.playbackStart;
  if (spec.timing) ref("timing", spec.timing);
  if (spec.progression?.automatic !== undefined) s["progression.automatic"] = spec.progression.automatic;
  for (const k of ["unit", "count", "stopAt"] as const) if (spec.progression?.advance?.[k] !== undefined) s[`progression.advance.${k}`] = spec.progression.advance[k];
  return s;
}

/** Paths whose value is a literal object: v0alpha1 merged them field by field across `extends`. */
export const isObjectPath = (path: string) =>
  path.startsWith("interaction.bindings.") || path.startsWith("emphasis.") || /\]\.(requires|fallback)$/.test(path);

/**
 * The most presets a chain may hold (a base and the presets it extends), for `flattenPresetSettings` and portable
 * documents. Not yet shared by every reader of chains (closure P3-9): the v1 resolver in compose.ts accepts five
 * levels, and the composition checks and the upgrade traversal stop after five. Aligning them is a recorded follow-up.
 */
export const MAX_PRESET_CHAIN = 4;

/** Settings with `extends` applied: a child's path replaces the parent's; a null removes it. */
export function flattenPresetSettings(presets: Record<string, ReadingPresetDoc>, id: string): { settings: Settings; origins: Record<string, string> } {
  const chain: ReadingPresetDoc[] = [];
  for (let cur: string | undefined = id; cur !== undefined; ) {
    const doc: ReadingPresetDoc | undefined = Object.hasOwn(presets, cur) ? presets[cur] : undefined;
    if (!doc) throw new Error(`unknown preset "${cur}"`);
    if (chain.includes(doc) || chain.length >= MAX_PRESET_CHAIN) throw new Error(`circular or too deep preset chain at "${cur}"`);
    chain.push(doc);
    cur = doc.spec.extends;
  }
  const settings: Settings = {};
  const origins: Record<string, string> = {};
  for (const doc of chain.reverse()) {
    for (const [p, v] of Object.entries(doc.spec.settings)) {
      if (v === null) {
        delete settings[p];
        delete origins[p];
      } else {
        settings[p] = structuredClone(v);
        origins[p] = doc.metadata.id;
      }
    }
  }
  return { settings, origins };
}

/**
 * Upgrade a library of v0alpha1 reading modes (parents first). Where a child writes an object-valued path its
 * parent chain also has (a binding, an emphasis rule, `requires`, `fallback`), v0alpha1 merged the two field by
 * field; the upgraded child holds that merged literal, so inheritance needs no deep merge in v0alpha2.
 */
export async function upgradeModes(library: Record<string, unknown>, registry?: SettingsRegistry): Promise<Record<string, Upgrade<ReadingPresetDoc>>> {
  const out: Record<string, Upgrade<ReadingPresetDoc>> = {};
  const presets: Record<string, ReadingPresetDoc> = {};
  const visit = async (id: string, depth = 0): Promise<void> => {
    if (out[id] || depth > 4) return;
    const doc = library[id];
    if (!isObj(doc)) throw new Error(`unknown configuration "${id}"`);
    if (doc.apiVersion === API_VERSION_V2) {
      // Idempotence: an already-upgraded preset is returned unchanged, after checking it when a registry is given.
      const issues = registry ? checkV2("ReadingPreset", doc, registry, `preset:${id}`) : [];
      if (issues.length) throw new Error(issues.map((i) => `${i.path}: ${i.message}`).join("; "));
      out[id] = { document: structuredClone(doc) as unknown as ReadingPresetDoc, original: structuredClone(doc), changed: false, notes: [] };
      presets[id] = out[id].document;
      return;
    }
    const v1 = doc as unknown as ReadingModeDoc;
    if (v1.apiVersion !== API_VERSION || v1.kind !== "ReadingMode") throw new Error(`"${id}" is not a ${API_VERSION} ReadingMode`);
    if (v1.spec.extends) await visit(v1.spec.extends, depth + 1);
    const own = settingsOfModeSpec(v1.spec);
    const notes: string[] = [];
    if (v1.spec.extends) {
      const inherited = flattenPresetSettings(presets, v1.spec.extends).settings;
      for (const [p, v] of Object.entries(own)) {
        if (isObjectPath(p) && isObj(inherited[p]) && isObj(v)) {
          own[p] = mergePatch(inherited[p], v);
          notes.push(`${p}: merged with the inherited value, as v0alpha1 did`);
        }
      }
    }
    // O21 A1: a manual timing policy is not a decision to disable progression. Nothing is written for it.
    if (v1.spec.timing && v1.spec.timing.policy === "timing.manual") notes.push("timing.manual@1: progression.automatic is not written; its registry default (enabled, intent idle) applies, with the registry's pacing defaults retained (O21 A1). Executed by upgrader stage two at resolution (R3.2b)");
    const meta: ReadingPresetDoc["metadata"] = { id: v1.metadata.id, upgradedFrom: { apiVersion: v1.apiVersion, kind: v1.kind, digest: await canonicalHash(v1) } };
    if (v1.metadata.name !== undefined) meta.name = v1.metadata.name;
    if (v1.metadata.description !== undefined) meta.description = v1.metadata.description;
    const spec: ReadingPresetDoc["spec"] = { settings: sorted(own) };
    if (v1.spec.extends) spec.extends = v1.spec.extends;
    const document: ReadingPresetDoc = { apiVersion: API_VERSION_V2, kind: "ReadingPreset", metadata: meta, spec };
    out[id] = { document, original: structuredClone(doc), changed: true, notes };
    presets[id] = document;
  };
  for (const id of Object.keys(library).sort()) await visit(id);
  return out;
}

/**
 * Upgrade a v0alpha1 preference layer. Its policy parameters were not tied to a policy (`timing.params.wpm` applied to
 * whatever timing policy was selected), so each becomes the parameter of every registered policy that declares it.
 */
export async function upgradePreferences(doc: unknown, registry: SettingsRegistry): Promise<Upgrade<PreferenceSetDoc>> {
  if (isObj(doc) && doc.apiVersion === API_VERSION_V2) return { document: structuredClone(doc) as unknown as PreferenceSetDoc, original: structuredClone(doc), changed: false, notes: [] };
  const v1 = doc as PreferenceLayerDoc;
  if (!isObj(doc) || v1.apiVersion !== API_VERSION || v1.kind !== "PreferenceLayer") throw new Error(`not a ${API_VERSION} PreferenceLayer`);
  const s: Settings = {};
  const notes: string[] = [];
  for (const k of ["before", "after"] as const) if (v1.spec.context?.[k] !== undefined) s[`context.${k}`] = v1.spec.context[k];
  for (const [k, v] of Object.entries(v1.spec.presentation?.typography ?? {})) s[`typography.${k}`] = v;
  // O27 C: a v0alpha1 preference binding was a merge patch onto the inherited binding; v0alpha2 values are literal. A
  // patch is migrated only when it is a complete binding (trigger and action), which then replaces the inherited one
  // whole: properties it omits (`when`, `payload`) are not inherited. A partial patch cannot be made literal without the
  // binding it patched, so it is refused rather than guessed.
  for (const [k, v] of Object.entries(v1.spec.interaction?.bindings ?? {})) {
    const b = v as Partial<BindingSpec> | null;
    if (!b || typeof b.trigger !== "string" || typeof b.action !== "string") {
      throw new ConfigurationError([{ stage: "schema", source: "preferences", path: `/spec/interaction/bindings/${k}`, message: `binding "${k}" is a partial patch (it needs both trigger and action); v0alpha2 bindings are literal, so a partial v0alpha1 patch is not migrated` }]);
    }
    s[`interaction.bindings.${k}`] = structuredClone(v);
    notes.push(`binding ${k}: migrated as a literal binding; it replaces the inherited binding whole (v0alpha1 merged it)`);
  }
  const fanOut = (slot: "layout" | "timing", params: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(params)) {
      const owners = registry.policies.all().filter((d) => d.slot === slot && k in d.params).map((d) => `${d.name}@${d.version}`).sort();
      if (!owners.length) throw new ConfigurationError([{ stage: "schema", source: "preferences", path: slot === "layout" ? `/spec/presentation/layout/params/${k}` : `/spec/timing/params/${k}`, message: `parameter "${k}" belongs to no registered ${slot} policy` }]);
      for (const p of owners) s[policyPath(slot, p, k)] = v;
      notes.push(`${slot} parameter ${k}: set for ${owners.join(", ")} (v0alpha1 applied it to whichever policy was selected)`);
    }
  };
  fanOut("layout", v1.spec.presentation?.layout?.params ?? {});
  fanOut("timing", v1.spec.timing?.params ?? {});
  const meta: PreferenceSetDoc["metadata"] = { id: v1.metadata.id, upgradedFrom: { apiVersion: v1.apiVersion, kind: v1.kind, digest: await canonicalHash(v1) } };
  if (v1.metadata.name !== undefined) meta.name = v1.metadata.name;
  return { document: { apiVersion: API_VERSION_V2, kind: "PreferenceSet", metadata: meta, spec: { settings: sorted(s) } }, original: structuredClone(doc), changed: true, notes };
}

/** The policy reference of a slot from flat settings (only the selected policy's keyed entries). */
function refOf(s: Settings, slot: "layout" | "timing"): PolicyRef | undefined {
  const sel = s[`${slot}.policy`];
  if (typeof sel !== "string") return undefined;
  const { name, version } = splitPolicy(sel);
  const ref: PolicyRef = { policy: name, version };
  const params: Record<string, unknown> = {};
  for (const [p, v] of Object.entries(s)) {
    const k = parsePolicyPath(p);
    if (!k || k.slot !== slot || k.policy !== sel) continue;
    if (k.param === "requires") ref.requires = structuredClone(v) as Record<string, string | boolean>;
    else if (k.param === "fallback") ref.fallback = structuredClone(v) as PolicyRef | "error";
    else params[k.param] = structuredClone(v);
  }
  if (Object.keys(params).length) ref.params = params;
  return ref;
}

/**
 * Lower flat composition settings (explicit values only, no defaults) to a v0alpha1 reading-mode document for the
 * stage-one resolver. Settings with no v0alpha1 counterpart (`progression.automatic`, parameters of policies that are
 * not selected) are retained in the request and not lowered: they do not execute in stage one.
 */
export function lowerMode(s: Settings, id: string, name: string): ReadingModeDoc {
  const spec: ModeSpec = {};
  if (s["focus.unit"] !== undefined || s["focus.count"] !== undefined) {
    spec.selection = {};
    if (s["focus.unit"] !== undefined) spec.selection.focusUnit = s["focus.unit"] as string;
    if (s["focus.count"] !== undefined) spec.selection.count = s["focus.count"] as number;
  }
  const ctx: NonNullable<ModeSpec["context"]> = {};
  for (const k of ["layer", "before", "after", "direction", "includeFocus"] as const) if (s[`context.${k}`] !== undefined) (ctx as Record<string, unknown>)[k] = s[`context.${k}`];
  if (Object.keys(ctx).length) spec.context = ctx;
  const presentation: NonNullable<ModeSpec["presentation"]> = {};
  const layout = refOf(s, "layout");
  if (layout) presentation.layout = layout;
  const typo: Record<string, string | number> = {};
  const emphasis: Record<string, EmphasisRule> = {};
  const bindings: Record<string, BindingSpec> = {};
  const regions: Record<string, Record<string, unknown>> = {};
  for (const [p, v] of Object.entries(s)) {
    const region = parseRegionPath(p);
    if (region) {
      const r = (regions[region.id] ??= {});
      if (region.field.startsWith("typography.")) ((r.typography ??= {}) as Record<string, unknown>)[region.field.slice("typography.".length)] = v;
      else r[region.field] = structuredClone(v);
    } else if (p.startsWith("typography.")) typo[p.slice("typography.".length)] = v as string | number;
    else if (p.startsWith("emphasis.")) emphasis[p.slice("emphasis.".length)] = structuredClone(v) as EmphasisRule;
    else if (p.startsWith("interaction.bindings.")) bindings[p.slice("interaction.bindings.".length)] = structuredClone(v) as BindingSpec;
  }
  if (Object.keys(typo).length) presentation.typography = typo;
  if (Object.keys(emphasis).length) presentation.emphasis = emphasis;
  if (Object.keys(regions).length) presentation.regions = regions as NonNullable<ModeSpec["presentation"]>["regions"] & {};
  if (Object.keys(presentation).length) spec.presentation = presentation;
  if (s["navigation.step"] !== undefined) spec.navigation = { step: s["navigation.step"] as string };
  if (Object.keys(bindings).length || s["interaction.playbackStart"] !== undefined) {
    spec.interaction = {};
    if (Object.keys(bindings).length) spec.interaction.bindings = bindings;
    if (s["interaction.playbackStart"] !== undefined) spec.interaction.playbackStart = s["interaction.playbackStart"] as "controls-only" | "controls-and-shortcuts";
  }
  const timing = refOf(s, "timing");
  if (timing) spec.timing = timing;
  const prog: NonNullable<ModeSpec["progression"]> = {};
  if (s["progression.automatic"] !== undefined) prog.automatic = s["progression.automatic"] as "enabled" | "disabled";
  const adv: Record<string, unknown> = {};
  for (const k of ["unit", "count", "stopAt"]) if (s[`progression.advance.${k}`] !== undefined) adv[k] = s[`progression.advance.${k}`];
  if (Object.keys(adv).length) prog.advance = adv as NonNullable<NonNullable<ModeSpec["progression"]>["advance"]>;
  if (Object.keys(prog).length) spec.progression = prog;
  return { apiVersion: API_VERSION, kind: "ReadingMode", metadata: { id, name }, spec };
}

/**
 * Lower a person's settings to a v0alpha1 preference layer for the stage-one resolver: only the selected policies'
 * parameters (the others stay retained) and only what v0alpha1 preferences could hold. Undefined when empty.
 */
export function lowerPreferences(s: Settings, id: string, layoutPolicy: string | undefined, timingPolicy: string | undefined): PreferenceLayerDoc | undefined {
  // The preferences apply after upgrader stage two: a legacy timing selection executes as timing.wpm@2 (R3.2b).
  if (timingPolicy !== undefined && LEGACY_TIMING.includes(timingPolicy)) timingPolicy = "timing.wpm@2";
  const spec: PreferenceLayerDoc["spec"] = {};
  const ctx: { before?: number; after?: number } = {};
  const typo: Record<string, string | number> = {};
  const bindings: Record<string, BindingSpec> = {};
  const layoutParams: Record<string, unknown> = {};
  const timingParams: Record<string, unknown> = {};
  for (const [p, v] of Object.entries(s)) {
    const k = parsePolicyPath(p);
    if (p === "context.before" || p === "context.after") ctx[p.slice(8) as "before" | "after"] = v as number;
    else if (p.startsWith("typography.")) typo[p.slice(11)] = v as string | number;
    else if (p.startsWith("interaction.bindings.")) bindings[p.slice(21)] = structuredClone(v) as BindingSpec;
    else if (k?.slot === "layout" && k.policy === layoutPolicy) layoutParams[k.param] = v;
    else if (k?.slot === "timing" && k.policy === timingPolicy) timingParams[k.param] = v;
  }
  if (Object.keys(ctx).length) spec.context = ctx;
  if (Object.keys(typo).length || Object.keys(layoutParams).length) {
    spec.presentation = {};
    if (Object.keys(typo).length) spec.presentation.typography = typo;
    if (Object.keys(layoutParams).length) (spec.presentation as Record<string, unknown>).layout = { params: layoutParams };
  }
  if (Object.keys(bindings).length) spec.interaction = { bindings };
  if (Object.keys(timingParams).length) spec.timing = { params: timingParams };
  return Object.keys(spec).length ? { apiVersion: API_VERSION, kind: "PreferenceLayer", metadata: { id }, spec } : undefined;
}
