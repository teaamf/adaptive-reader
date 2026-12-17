/**
 * Generic composition (R3.2a; r3-spec 03 §3–§5, O25 §4–§7). A stored composition is
 * `{schema, base: {preset, digest}, fragments: [{id, digest}], set: {path: literal}, research?}`. Operations act on
 * registry paths; no operation or layer names a composition dimension, so a newly registered setting composes with
 * no change here.
 *
 * Precedence, lowest to highest (03 §3), with the origin of every requested value reported:
 *   1 registry default or declared derived default · 2 interface profile bindings, then the base preset ·
 *   3 fragments in order · 4 device overlays (none are defined yet) · 5 persistent personal preferences ·
 *   6 explicit session modifications (`set`) · 7 mandatory accessibility and document constraints (the resolver's
 *   accessibility stage: veto, never silent) · 8 research locks (a conflicting lower layer is a resolution error) ·
 *   9 capability and renderer fallbacks (reported, never written back to the request).
 *
 * Stage one (O25 §5): the requested settings are lowered to v0alpha1 documents and executed by the v0alpha1 resolver,
 * so executed behaviour is unchanged. A composition with no fragments, no `set` and no locks resolves as its base
 * preset's original stored document.
 */
import { canonicalHash, canonicalJson } from "../hash.js";
import { type ActionRegistry } from "../state/actions.js";
import { isObjectPath, lowerMode, upgradeModes, lowerPreferences, settingsOfModeSpec, type PreferenceSetDoc, type PresetFragmentDoc, type ReadingPresetDoc, type Settings, flattenPresetSettings } from "./documents.js";
import { checkV2, COMPOSITION_SCHEMA } from "./schema-v2.js";
import { type PolicyRegistry } from "./policies.js";
import { type ConfigIssue, type ConfigResolution, ConfigurationError, type InterfaceProfileDoc, type ModeSpec, type RendererProfile, type ReportEntry, resolveConfiguration } from "./resolve.js";
import { type Facet, parsePolicyPath, policyPath, type SettingsRegistry } from "./settings.js";
import { LEGACY_TIMING } from "./stage-two.js";

export { COMPOSITION_SCHEMA };

/** A fragment as applied. `omitFacets`: facets reset after it was applied (multi-facet fragments, O21 A6d). */
export interface FragmentRef { id: string; digest: string; omitFacets?: Facet[] }
export interface ReadingComposition {
  schema: typeof COMPOSITION_SCHEMA;
  base: { preset: string; digest: string };
  fragments: FragmentRef[];
  /** Explicit session modifications, kept even when equal to the inherited value (03 §4). */
  set: Settings;
  /** Research locks: part of the composition's identity (O21 A6e); a conflicting lower layer fails resolution. */
  research?: { locks: Settings };
}

/** Presets and fragments with their content digests, so operations are synchronous and deterministic. */
export interface CompositionLibrary {
  presets: Record<string, ReadingPresetDoc>;
  fragments: Record<string, PresetFragmentDoc>;
  digests: Record<string, string>;
}
export async function buildLibrary(presets: Record<string, ReadingPresetDoc>, fragments: Record<string, PresetFragmentDoc> = {}): Promise<CompositionLibrary> {
  const digests: Record<string, string> = {};
  for (const [id, d] of Object.entries(presets)) digests[`preset:${id}`] = await canonicalHash(d);
  for (const [id, d] of Object.entries(fragments)) digests[`fragment:${id}`] = await canonicalHash(d);
  return { presets, fragments, digests };
}

const need = <T>(v: T | undefined, what: string): T => {
  if (v === undefined) throw new ConfigurationError([{ stage: "reference", source: "composition", path: "", message: `unknown ${what}` }]);
  return v;
};
const presetRef = (lib: CompositionLibrary, id: string) => ({ preset: id, digest: need(lib.digests[`preset:${id}`], `preset "${id}"`) });

// ---------- operations (03 §3) ----------

/** applyPreset: everything is replaced except the research block (the person layer is not part of a composition). */
export function applyPreset(lib: CompositionLibrary, c: ReadingComposition | null, preset: string): ReadingComposition {
  const out: ReadingComposition = { schema: COMPOSITION_SCHEMA, base: presetRef(lib, preset), fragments: [], set: {} };
  if (c?.research) out.research = structuredClone(c.research);
  return out;
}
/** Rebasing: a new base; fragments and explicit modifications (equal-value ones included) are re-applied on it. */
export function applyPresetKeepingChanges(lib: CompositionLibrary, c: ReadingComposition, preset: string): ReadingComposition {
  return { ...structuredClone(c), base: presetRef(lib, preset) };
}
/** Facets a fragment touches: those it replaces and those of the paths it sets. */
export function fragmentFacets(registry: SettingsRegistry, f: PresetFragmentDoc): Set<Facet> {
  const out = new Set<Facet>(f.spec.replaces ?? []);
  for (const [p, v] of Object.entries(f.spec.settings)) {
    // A cleared binding (null) may clear an interaction or a progression binding, depending on what it inherits, which
    // the fragment alone does not say: it counts as touching both, so resetFacet never drops it as single-facet (review m4).
    if (v === null && p.startsWith("interaction.bindings.")) {
      out.add("interaction");
      out.add("progression");
      continue;
    }
    const facet = registry.facetOf(p, v);
    if (facet) out.add(facet);
  }
  return out;
}
/**
 * applyFragment: appended after earlier fragments (re-applying one moves it to the end). For every path it defines,
 * and every path in a facet it replaces, earlier `set` entries are removed: the later writer wins (03 §3).
 */
export function applyFragment(registry: SettingsRegistry, lib: CompositionLibrary, c: ReadingComposition, id: string): ReadingComposition {
  const f = need(lib.fragments[id], `fragment "${id}"`);
  const out = structuredClone(c);
  out.fragments = out.fragments.filter((r) => r.id !== id);
  out.fragments.push({ id, digest: lib.digests[`fragment:${id}`]! });
  const replaced = new Set(f.spec.replaces ?? []);
  for (const [p, v] of Object.entries(out.set)) {
    const facet = registry.facetOf(p, v);
    if (p in f.spec.settings || (facet && replaced.has(facet))) delete out.set[p];
  }
  return out;
}
/** set: type-, range- and scope-checked; kept even when equal to the inherited value. Null is not a set (use reset). */
export function setValue(registry: SettingsRegistry, c: ReadingComposition, path: string, value: unknown): ReadingComposition {
  const problems = value === null ? ["a session modification cannot be null; use reset"] : registry.check(path, value, "composition");
  if (problems.length) throw new ConfigurationError(problems.map((m) => ({ stage: "schema", source: "session", path, message: m })));
  const out = structuredClone(c);
  out.set[path] = structuredClone(value);
  return out;
}
/** reset: the fragment or base value applies again. */
export function resetValue(c: ReadingComposition, path: string): ReadingComposition {
  const out = structuredClone(c);
  delete out.set[path];
  return out;
}
/**
 * resetFacet (O21 A6d, O25 §6): removes the session's modifications in the facet. A fragment wholly inside the facet
 * is removed. A fragment that also sets other facets keeps them: only this facet is omitted from it
 * (`omitFacets`), unless `removeWholeFragments` explicitly asks to remove every fragment that touches the facet.
 */
export function resetFacet(registry: SettingsRegistry, lib: CompositionLibrary, c: ReadingComposition, facet: Facet, options: { removeWholeFragments?: boolean } = {}): ReadingComposition {
  const out = structuredClone(c);
  for (const [p, v] of Object.entries(out.set)) if (registry.facetOf(p, v) === facet) delete out.set[p];
  const kept: FragmentRef[] = [];
  for (const r of out.fragments) {
    const f = need(lib.fragments[r.id], `fragment "${r.id}"`);
    const facets = fragmentFacets(registry, f);
    for (const o of r.omitFacets ?? []) facets.delete(o);
    if (!facets.has(facet)) kept.push(r);
    else if (options.removeWholeFragments || facets.size === 1) continue;
    else kept.push({ ...r, omitFacets: [...(r.omitFacets ?? []), facet].sort() });
  }
  out.fragments = kept;
  return out;
}

// ---------- flattening with origins ----------

export type OriginLayer = "default" | "derived" | "interface" | "preset" | "fragment" | "person" | "session" | "research-lock";
export interface Origin { layer: OriginLayer; source: string }

export interface Flattened {
  /** Requested value of every registered concrete path and of every keyed-map entry present. */
  settings: Settings;
  origins: Record<string, Origin>;
}

/**
 * The requested settings of a composition, layer by layer (precedence above). `person` and `interfaceBindings` are
 * optional layers. A research lock that a layer contradicts is a resolution error, never an override.
 */
export function flattenComposition(registry: SettingsRegistry, lib: CompositionLibrary, c: ReadingComposition, person?: PreferenceSetDoc, interfaceBindings?: { id: string; bindings: Record<string, unknown> }): Flattened {
  const settings: Settings = {};
  const origins: Record<string, Origin> = {};
  const put = (p: string, v: unknown, o: Origin) => {
    if (v === null) {
      delete settings[p];
      delete origins[p];
    } else {
      settings[p] = structuredClone(v);
      origins[p] = o;
    }
  };
  if (interfaceBindings) for (const [k, b] of Object.entries(interfaceBindings.bindings)) put(`interaction.bindings.${k}`, b, { layer: "interface", source: interfaceBindings.id });
  const base = flattenPresetSettings(lib.presets, c.base.preset);
  for (const [p, v] of Object.entries(base.settings)) put(p, v, { layer: "preset", source: base.origins[p]! });
  for (const r of c.fragments) {
    const f = need(lib.fragments[r.id], `fragment "${r.id}"`);
    const omit = new Set(r.omitFacets ?? []);
    const replaced = (f.spec.replaces ?? []).filter((x) => !omit.has(x));
    for (const [p, v] of Object.entries(settings)) {
      const facet = registry.facetOf(p, v);
      if (facet && replaced.includes(facet) && origins[p]!.layer !== "interface") put(p, null, { layer: "fragment", source: r.id });
    }
    for (const [p, v] of Object.entries(f.spec.settings)) {
      const facet = registry.facetOf(p, v ?? settings[p]);
      if (!facet || omit.has(facet)) continue;
      put(p, v, { layer: "fragment", source: r.id });
    }
  }
  // Layer 4, device overlays: none are defined (ADR-007 keeps the place).
  if (person) for (const [p, v] of Object.entries(person.spec.settings)) put(p, v, { layer: "person", source: person.metadata.id });
  for (const [p, v] of Object.entries(c.set)) put(p, v, { layer: "session", source: "session" });
  const issues: Array<{ path: string; message: string }> = [];
  for (const [p, v] of Object.entries(c.research?.locks ?? {})) {
    // O27 D: structural equality (canonical JSON), so equal objects with a different property order agree.
    if (p in settings && canonicalJson(settings[p]) !== canonicalJson(v)) issues.push({ path: p, message: `research lock ${JSON.stringify(v)} conflicts with ${origins[p]!.layer} "${origins[p]!.source}" (${JSON.stringify(settings[p])})` });
    else put(p, v, { layer: "research-lock", source: "research" });
  }
  if (issues.length) throw new ConfigurationError(issues.map((i) => ({ stage: "semantic", source: "research", path: i.path, message: i.message })));
  for (const p of registry.concrete()) {
    if (p in settings) continue;
    const def = registry.match(p)!.def;
    if (def.default !== undefined) put(p, def.default, { layer: "default", source: "registry" });
  }
  for (const p of registry.concrete()) {
    const def = registry.match(p)!.def;
    if (!(p in settings) && def.derivedFrom && def.derivedFrom in settings) put(p, settings[def.derivedFrom], { layer: "derived", source: def.derivedFrom });
  }
  return { settings: Object.fromEntries(Object.entries(settings).sort(([a], [b]) => (a < b ? -1 : 1))), origins };
}

// ---------- resolution (stage one) ----------

export type SettingStatus = "executed" | "inactive" | "retained" | "unsupported" | "reserved" | "fallback" | "resolved";
export interface SettingReportEntry {
  path: string;
  requested: unknown;
  /** The value the engine executes, when it differs from the request (an alias or a fallback). */
  effective?: unknown;
  origin: Origin;
  facet: Facet | undefined;
  /** The owning policy for a policy-keyed parameter, else the facet. */
  owner: string;
  status: SettingStatus;
  reason?: string;
  /** Bindings: the resolver predicts reachability from declared inputs; it does not observe the rendered surface. */
  reachability?: "predicted";
  /**
   * Object-valued settings: nested properties the engine changed (an alias, a transition it cannot draw), each with
   * its requested and effective value. `effective` is then the whole executed object, never one property (O27 B).
   */
  adjustments?: Array<{ property: string; requested: unknown; effective: unknown; status: SettingStatus; reason?: string }>;
  /**
   * A parameter of a policy that runs as another policy's declared fallback: the value that actually executes, with
   * where it comes from. The requested value is retained and not applied (status `inactive`) (O27 B).
   */
  executedValue?: unknown;
  executedBy?: string;
}

export interface ReadingResolution {
  /** composition: the stored composition (equal-value overrides included); requested: layers 1–8; effective: after fallbacks. */
  /**
   * 03 §4. `composition`: the stored composition, equal-value overrides included. `requested`: the flattened request of
   * layers 1–7 (research locks excluded). `effective`: the executed configuration after fallbacks (`effective.spec`),
   * independent of the configuration's id and name, so two compositions that execute the same share it (review M2).
   * `recorded`: the stage-one resolver's `effectiveHash`, which also covers the generated id and provenance; it is what
   * journals record until journal/4 (R3.2b).
   */
  identities: { composition: string; requested: string; effective: string; recorded: string };
  composition: ReadingComposition;
  requested: Flattened;
  /** The one executed representation (O27 A): the v0alpha1-shaped documents lowered from the v0alpha2 request. */
  lowered: { modeId: string; mode: unknown; preferences: unknown | null };
  resolution: ConfigResolution;
  report: SettingReportEntry[];
  /** Things the reader or researcher should know that are not statuses (a preset that changed since the composition was made). */
  notes: string[];
}

export interface ResolveReadingInput {
  registry: SettingsRegistry;
  library: CompositionLibrary;
  /**
   * The stored v0alpha1 documents the presets were upgraded from, if any: **provenance only**, never executed (O27 A).
   * When given, each preset in the base chain that records `upgradedFrom` must match its original's digest; a preset
   * that disagrees with its source is refused, so a request and its execution never come from inconsistent sources.
   */
  originals?: Record<string, unknown>;
  composition: ReadingComposition;
  person?: PreferenceSetDoc;
  device: unknown;
  interfaceProfile?: unknown;
  renderer?: RendererProfile;
  policies?: PolicyRegistry;
  actions?: ActionRegistry;
  /** Id and name of the lowered document; by default derived from the composition identity. */
  id?: string;
  name?: string;
}

/**
 * The property below a registry path that a v0alpha1 report path names, or null when it names the path itself:
 * `presentation.emphasis.focus.transition` under `emphasis.focus` is `transition`.
 */
function nestedProperty(v1: string, p: string): string | null {
  const m = /^(?:presentation\.emphasis|interaction\.bindings)\.[^.]+\.(.+)$/.exec(v1);
  return m && (p.startsWith("emphasis.") || p.startsWith("interaction.bindings.")) ? m[1]! : null;
}

/** Map a v0alpha1 report path to the registry path it concerns. */
function v2Path(v1: string, layoutPolicy: string, timingPolicy: string): string | null {
  let m: RegExpExecArray | null;
  if (v1 === "presentation.layout") return "layout.policy";
  if ((m = /^presentation\.layout\.params\.(.+)$/.exec(v1))) return `layout[${layoutPolicy}].${m[1]}`;
  if ((m = /^presentation\.emphasis\.([^.]+)/.exec(v1))) return `emphasis.${m[1]}`;
  if ((m = /^presentation\.regions\.([^.]+)\.(.+)$/.exec(v1))) return `regions.${m[1]}.${m[2]}`;
  if ((m = /^presentation\.typography\.(.+)$/.exec(v1))) return `typography.${m[1]}`;
  if ((m = /^interaction\.bindings\.([^.]+)/.exec(v1))) return `interaction.bindings.${m[1]}`;
  if ((m = /^timing\.params\.(.+)$/.exec(v1))) return `timing[${timingPolicy}].${m[1]}`;
  if (v1 === "timing") return "timing.policy";
  if ((m = /^selection\.(focusUnit|count)$/.exec(v1))) return m[1] === "count" ? "focus.count" : "focus.unit";
  if ((m = /^context\.(layer|before|after|direction|includeFocus)$/.exec(v1))) return `context.${m[1]}`;
  return null;
}

const STATUS_FROM_V1: Partial<Record<ReportEntry["source"], SettingStatus>> = {
  alias: "resolved", "region-rule": "resolved", "capability-fallback": "fallback", "capability-drop": "unsupported", inactive: "inactive", inapplicable: "inactive", reserved: "reserved",
};

/** True when the composition modifies nothing: it then resolves as its base preset's original document. */
export const isUnmodified = (c: ReadingComposition) => c.fragments.length === 0 && Object.keys(c.set).length === 0 && Object.keys(c.research?.locks ?? {}).length === 0;

export async function resolveReading(input: ResolveReadingInput): Promise<ReadingResolution> {
  const { registry, library, composition: c } = input;
  const notes: string[] = [];
  // Every v0alpha2 document involved is checked: envelope by schema, settings by the registry (path, type, scope).
  const docIssues = checkV2("ReadingComposition", c, registry, "composition");
  if (docIssues.length) throw new ConfigurationError(docIssues);
  need(library.presets[c.base.preset], `preset "${c.base.preset}"`);
  for (let p: string | undefined = c.base.preset, n = 0; p !== undefined && n < 5; n++) {
    const doc: ReadingPresetDoc = need(library.presets[p], `preset "${p}"`);
    docIssues.push(...checkV2("ReadingPreset", doc, registry, `preset:${p}`));
    p = doc.spec.extends;
  }
  for (const r of c.fragments) if (library.fragments[r.id]) docIssues.push(...checkV2("PresetFragment", library.fragments[r.id], registry, `fragment:${r.id}`));
  if (input.person) docIssues.push(...checkV2("PreferenceSet", input.person, registry, `preferences:${input.person.metadata.id}`));
  if (docIssues.length) throw new ConfigurationError(docIssues);
  if (library.digests[`preset:${c.base.preset}`] !== c.base.digest) notes.push(`preset "${c.base.preset}" has changed since this composition was made; its current content applies`);
  for (const r of c.fragments) {
    need(library.fragments[r.id], `fragment "${r.id}"`); // a missing fragment is reported, never silently dropped
    if (library.digests[`fragment:${r.id}`] !== r.digest) notes.push(`fragment "${r.id}" has changed since this composition was made; its current content applies`);
  }

  // O27 A: an upgraded preset must agree with the source it records; a stale or edited upgrade is refused, not executed.
  if (input.originals) {
    const stale: ConfigIssue[] = [];
    // P2-8: the upgrade is checked too, not only the original. Re-upgrading the original (deterministic) must give
    // the stored representation; otherwise the document was edited after the upgrade and its provenance claim is false.
    let reupgraded: Record<string, { document: ReadingPresetDoc }> | null = null;
    try {
      reupgraded = await upgradeModes(input.originals, registry);
    } catch {
      reupgraded = null; // reported per preset below
    }
    for (let p: string | undefined = c.base.preset, n = 0; p !== undefined && n < 5; n++) {
      const doc: ReadingPresetDoc = library.presets[p]!;
      const from = doc.metadata.upgradedFrom;
      if (from) {
        const original = input.originals[p];
        if (original === undefined) stale.push({ stage: "reference", source: `preset:${p}`, path: "/metadata/upgradedFrom", message: `preset "${p}" records an original that is not available to check` });
        else if ((await canonicalHash(original)) !== from.digest) stale.push({ stage: "reference", source: `preset:${p}`, path: "/metadata/upgradedFrom/digest", message: `preset "${p}" does not match its stored original: the upgraded representation is stale or the original changed` });
        else if (!reupgraded?.[p] || (await canonicalHash(reupgraded[p]!.document.spec)) !== (await canonicalHash(doc.spec))) stale.push({ stage: "reference", source: `preset:${p}`, path: "/spec", message: `preset "${p}" was edited after its upgrade: it no longer is the upgrade of the original it records` });
      }
      p = doc.spec.extends;
    }
    if (stale.length) throw new ConfigurationError(stale);
  }

  const profile = input.interfaceProfile as InterfaceProfileDoc | undefined;
  const requested = flattenComposition(registry, library, c, input.person, profile ? { id: profile.metadata.id, bindings: profile.spec.bindings } : undefined);
  const compositionIdentity = await canonicalHash(c);
  const layoutPolicy = String(requested.settings["layout.policy"]);
  const timingPolicy = String(requested.settings["timing.policy"]);

  // Lowering: the composition's explicit values (base, fragments, session, locks) form the mode document; the person
  // layer is the preference layer, minus every path the session or a lock sets, so those beat it (03 §3, O20 §7).
  const explicit = flattenComposition(registry, library, c);
  const own: Settings = {};
  for (const [p, v] of Object.entries(explicit.settings)) if (!["default", "derived"].includes(explicit.origins[p]!.layer)) own[p] = v;
  const masked: Settings = {};
  const over = new Set([...Object.keys(c.set), ...Object.keys(c.research?.locks ?? {})]);
  // A legacy timing selection runs as timing.wpm@2 (stage two). Values given for timing.wpm@2 itself therefore execute,
  // and a session value under the legacy name outranks a person's value under the running one (one parameter, two names).
  const runningTimingParams: Record<string, unknown> = {};
  if (LEGACY_TIMING.includes(timingPolicy)) {
    for (const p of [...over]) {
      const k = parsePolicyPath(p);
      if (k?.slot === "timing" && k.policy === timingPolicy) over.add(policyPath("timing", "timing.wpm@2", k.param === "pacing" ? "scheduling" : k.param));
    }
    for (const [p, v] of Object.entries(own)) {
      const k = parsePolicyPath(p);
      if (k?.slot === "timing" && k.policy === "timing.wpm@2" && k.param !== "requires" && k.param !== "fallback") runningTimingParams[k.param] = v;
    }
  }
  for (const [p, v] of Object.entries(input.person?.spec.settings ?? {})) {
    if (over.has(p)) continue;
    // O27 C: v0alpha2 object values are literal replacements. v0alpha1 preferences are merge patches, so an object-valued
    // personal setting is lowered into the mode document (literal), never into the preference layer (patch).
    if (isObjectPath(p)) own[p] = structuredClone(v);
    else masked[p] = v;
  }
  const prefs = input.person ? lowerPreferences(masked, input.person.metadata.id, layoutPolicy, timingPolicy) : undefined;
  // O27 A: one executed representation. Every composition, an unmodified preset included, executes the document lowered
  // from its v0alpha2 settings; stored originals are provenance only.
  const plain = isUnmodified(c);
  const id = plain ? c.base.preset : (input.id ?? `composition-${compositionIdentity.slice(0, 12)}`);
  const mode = lowerMode(own, id, input.name ?? (plain ? (library.presets[c.base.preset]!.metadata.name ?? c.base.preset) : `${c.base.preset} · modified`));
  const resolution = await resolveConfiguration({
    modeId: id,
    library: { [id]: mode },
    device: input.device,
    ...(Object.keys(runningTimingParams).length ? { runningTimingParams } : {}),
    ...(prefs ? { preferences: prefs } : {}),
    ...(input.interfaceProfile !== undefined ? { interfaceProfile: input.interfaceProfile } : {}),
    ...(input.renderer ? { renderer: input.renderer } : {}),
    ...(input.policies ? { policies: input.policies } : {}),
    ...(input.actions ? { actions: input.actions } : {}),
  });

  // The report: ownership, origin and status of every requested path (O25 §7).
  const executed = settingsOfModeSpec(resolution.effective.spec as unknown as ModeSpec);
  // Upgrader stage two (R3.2b): a selected legacy timing policy executes as timing.wpm@2, so the parameters of
  // timing.wpm@2 are the ones that run, and the legacy policy's own parameters are carried into them (O27 B).
  const legacyTiming = LEGACY_TIMING.includes(timingPolicy);
  const runningTiming = legacyTiming ? String(executed["timing.policy"]) : timingPolicy;
  // The v0alpha1 report speaks of the executed spec, whose timing parameters are those of the running policy.
  const fromV1 = new Map<string, ReportEntry[]>();
  for (const e of resolution.report) {
    const p = v2Path(e.path, layoutPolicy, runningTiming);
    if (p) fromV1.set(p, [...(fromV1.get(p) ?? []), e]);
  }
  const report: SettingReportEntry[] = [];
  for (const [p, v] of Object.entries(requested.settings)) {
    const m = registry.match(p)!;
    const facet = registry.facetOf(p, v);
    const k = parsePolicyPath(p);
    const entry: SettingReportEntry = { path: p, requested: v, origin: requested.origins[p]!, facet, owner: m.def.policy ?? facet ?? "unknown", status: "executed" };
    if (m.def.status === "reserved") {
      entry.status = "reserved";
      entry.reason = "named but not implemented: never executed";
    } else if (m.def.status === "retained") {
      entry.status = "retained";
      entry.reason = "accepted and stored; its semantics are implemented in a later increment (R3.2b), so it is not executed now";
    } else if (k && k.slot === "timing" && legacyTiming && k.policy === timingPolicy && k.param !== "requires" && k.param !== "fallback") {
      const target = policyPath("timing", runningTiming, k.param === "pacing" ? "scheduling" : k.param);
      entry.status = "resolved";
      entry.effective = structuredClone(executed[target]);
      entry.reason = `upgrader stage two: ${timingPolicy} executes as ${runningTiming}; this value is carried to ${target}`;
    } else if (k && k.policy !== (k.slot === "layout" ? layoutPolicy : runningTiming)) {
      entry.status = "inactive";
      entry.reason = `policy ${k.slot === "layout" ? layoutPolicy : runningTiming} ${k.slot === "timing" && legacyTiming ? `executes (upgrader stage two, from ${timingPolicy})` : "is selected"}; retained for when ${k.policy} is selected again`;
    } else if (k && k.slot === "timing" && legacyTiming) {
      entry.reason = `executes: the selected ${timingPolicy} runs as ${runningTiming} (upgrader stage two), with this parameter`;
    }
    for (const e of fromV1.get(p) ?? []) {
      const s = STATUS_FROM_V1[e.source];
      const property = nestedProperty(e.path, p);
      if (property !== null && s) {
        // O27 B: a change to one property of an object-valued setting is an adjustment of that property; the entry's
        // effective value stays the whole executed object.
        (entry.adjustments ??= []).push({ property, requested: e.requested, effective: e.effective, status: s, reason: e.reason });
        if (entry.status === "executed") entry.status = s;
        continue;
      }
      if (s && entry.status === "executed") {
        entry.status = s;
        entry.reason = e.reason;
        if (e.effective !== undefined) entry.effective = e.effective;
      } else if (e.source === "reserved") {
        entry.effective = e.effective;
        entry.reason = `${entry.reason ?? ""}${entry.reason ? "; " : ""}${e.reason}`;
      } else if (e.source === "note") entry.reason = e.reason;
    }
    if (k && entry.status === "executed") {
      // A parameter of a selected policy that did not execute (the policy fell back) does not execute either.
      const fell = (fromV1.get(`${k.slot}.policy`) ?? []).find((e) => e.source === "capability-fallback" || e.source === "reserved");
      if (fell) {
        entry.status = "inactive";
        entry.reason = `${k.policy} is not executed here (${fell.effective as string} runs instead)`;
      }
    }
    // O27 B: a retained parameter of the policy that actually runs as a declared fallback. The requested value is not
    // applied (inactive); the value the fallback executes, from its own declaration, is reported beside it.
    const ranPolicy = k ? executed[`${k.slot}.policy`] : undefined;
    if (k && entry.status === "inactive" && k.policy === ranPolicy && p in executed) {
      entry.executedValue = structuredClone(executed[p]);
      entry.executedBy = `${k.policy} runs as the declared fallback of ${k.slot === "layout" ? layoutPolicy : timingPolicy}, with its own parameters`;
      entry.reason = `requested value retained, not applied; ${entry.executedBy}`;
    }
    // P3-11: "executed" means the request ran as asked. A request the engine replaced (upgrader stage two, a policy
    // running as another) is "resolved", with the reason, so no entry says "executed" for a value that did not run.
    if (entry.status === "executed" && entry.requested !== undefined && !("adjustments" in entry) && p in executed && canonicalJson(entry.requested) !== canonicalJson(executed[p])) {
      entry.status = "resolved";
      if (p === "timing.policy" && legacyTiming) entry.reason = `upgrader stage two (O21 A1): ${timingPolicy} executes as ${runningTiming}`;
      else entry.reason = `${entry.reason ? `${entry.reason}; ` : ""}the engine executes a different value than requested`;
    }
    // O27 B: whatever executes is reported from the executed configuration itself, so the report reconciles with it.
    if (["executed", "resolved", "fallback"].includes(entry.status)) {
      if (p in executed) entry.effective = structuredClone(executed[p]);
      else if (entry.status === "executed") {
        entry.status = "unsupported";
        entry.reason = "requested, but absent from the executed configuration";
      }
    }
    if (p.startsWith("interaction.bindings.")) entry.reachability = "predicted";
    report.push(entry);
  }
  return {
    identities: {
      composition: compositionIdentity,
      requested: await canonicalHash(c.research ? flattenComposition(registry, library, { ...c, research: { locks: {} } }, input.person, profile ? { id: profile.metadata.id, bindings: profile.spec.bindings } : undefined).settings : requested.settings),
      effective: await canonicalHash(resolution.effective.spec),
      recorded: resolution.effectiveHash,
    },
    composition: structuredClone(c),
    requested,
    lowered: { modeId: id, mode, preferences: prefs ?? null },
    resolution,
    report,
    notes,
  };
}
