/**
 * Portable configuration documents (R3.5; r3-spec 03 §3 `export`/`import`, O20 §7, O30 §7). Not a new ontology
 * component: a `PortableConfiguration` is an envelope around the stored composition of ADR-011/R3.2a together with the
 * **content** of everything it refers to (its base preset chain, its fragments, and the v0alpha1 originals an upgraded
 * preset records), so it reconstructs the requested configuration with no preset file available locally.
 *
 * Reconstruction uses only what the document embeds. Local documents with the same id are compared and the difference
 * reported, never substituted. A dependency that is missing, or whose content does not match the digest the composition
 * records, refuses the import: nothing is repaired or guessed.
 *
 * The document also records what the exporting engine computed (the configuration's own flattened request, its
 * identities and the context they were computed in), so an importer can say whether the request reconstructs
 * identically here and why the effective configuration may differ (another device, renderer or engine).
 *
 * Personal preferences (the person layer) and the control surface are not part of a configuration: neither is
 * embedded, and neither enters the configuration's identities (r3-spec 03 §4, ADR-013). A surface travels as its own
 * `ControlSurface` document with its own identity.
 *
 * A **presentation document** is an ordinary `PresetFragment` that sets only presentation facets (layout, regions,
 * typography, emphasis) and replaces them whole, so applying one gives exactly that presentation and changes nothing
 * about focus, context, movement, timing or interaction.
 */
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import { canonicalHash } from "../hash.js";
import { type ActionRegistry } from "../state/actions.js";
import { applyFragment, buildLibrary, type CompositionLibrary, flattenComposition, fragmentFacets, type ReadingComposition, type ReadingResolution, resolveReading, setValue } from "./composition.js";
import { MAX_PRESET_CHAIN, type PreferenceSetDoc, type PresetFragmentDoc, type ReadingPresetDoc, type Settings, upgradeModes } from "./documents.js";
import { type PolicyRegistry } from "./policies.js";
import { type ConfigIssue, ConfigurationError, CORE_ENGINE_VERSION, type RendererProfile } from "./resolve.js";
import { API_VERSION, readingModeSchema } from "./schema.js";
import { API_VERSION_V2, checkV2, readingCompositionSchema } from "./schema-v2.js";
import { type Facet, type SettingsRegistry } from "./settings.js";

export const PORTABLE_KIND = "PortableConfiguration";
/** Facets a presentation document may set (ADR-014: what is shown where and how). Content selection is not among them. */
export const PRESENTATION_FACETS: readonly Facet[] = ["layout", "regions", "typography", "emphasis"];
/** The portable format versions this engine reads. Anything else is refused with this list. */
export const PORTABLE_VERSIONS: readonly string[] = [API_VERSION_V2];

export interface PortableContext {
  interface: { id: string; digest: string } | null;
  device: string | null;
  renderer: { id: string; version: string } | null;
}
export interface PortableConfiguration {
  apiVersion: typeof API_VERSION_V2;
  kind: typeof PORTABLE_KIND;
  metadata: { id: string; name?: string; description?: string };
  spec: {
    composition: ReadingComposition;
    /** The base preset and every preset it extends. v0alpha2 `ReadingPreset`, or a v0alpha1 `ReadingMode` (migrated on import). */
    presets: Record<string, unknown>;
    /** Every fragment the composition applies. */
    fragments: Record<string, PresetFragmentDoc>;
    /** The stored v0alpha1 documents upgraded presets record (provenance; checked, never executed). */
    originals?: Record<string, unknown>;
    /** The configuration's own request, flattened: no person layer, no interface profile. Optional in hand-written documents. */
    requested?: Settings;
    /** What the exporting engine computed. Optional in hand-written documents. */
    recorded?: {
      engine: string;
      registry: string;
      identities: { composition: string; ownRequest: string; requested: string; effective: string };
      /**
       * The digest of every embedded preset and fragment (v0alpha2 form), by `preset:<id>` / `fragment:<id>`. The
       * composition itself records only its base preset's digest; this covers the presets that base extends too.
       */
      digests: Record<string, string>;
      context: PortableContext;
    };
  };
}

const id = { type: "string", pattern: "^[a-z][a-z0-9-]{0,63}$" };
const digest = { type: "string", pattern: "^[0-9a-f]{64}$" };
const { $schema: _compositionSchemaId, ...compositionSchema } = readingCompositionSchema;
const docMap = { type: "object", propertyNames: id, additionalProperties: { type: "object" } };
export const portableConfigurationSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object", additionalProperties: false, required: ["apiVersion", "kind", "metadata", "spec"],
  properties: {
    apiVersion: { const: API_VERSION_V2 },
    kind: { const: PORTABLE_KIND },
    metadata: { type: "object", additionalProperties: false, required: ["id"], properties: { id, name: { type: "string", maxLength: 200 }, description: { type: "string", maxLength: 2000 } } },
    spec: {
      type: "object", additionalProperties: false, required: ["composition", "presets", "fragments"],
      properties: {
        composition: compositionSchema,
        presets: docMap,
        fragments: docMap,
        originals: docMap,
        requested: { type: "object" },
        recorded: {
          type: "object", additionalProperties: false, required: ["engine", "registry", "identities", "digests", "context"],
          properties: {
            engine: { type: "string" },
            registry: digest,
            identities: { type: "object", additionalProperties: false, required: ["composition", "ownRequest", "requested", "effective"], properties: { composition: digest, ownRequest: digest, requested: digest, effective: digest } },
            digests: { type: "object", propertyNames: { type: "string", pattern: "^(preset|fragment):[a-z][a-z0-9-]{0,63}$" }, additionalProperties: digest },
            context: {
              type: "object", additionalProperties: false, required: ["interface", "device", "renderer"],
              properties: {
                interface: { anyOf: [{ type: "null" }, { type: "object", additionalProperties: false, required: ["id", "digest"], properties: { id: { type: "string" }, digest } }] },
                device: { anyOf: [{ type: "null" }, { type: "string" }] },
                renderer: { anyOf: [{ type: "null" }, { type: "object", additionalProperties: false, required: ["id", "version"], properties: { id: { type: "string" }, version: { type: "string" } } }] },
              },
            },
          },
        },
      },
    },
  },
};
// Compiled on first use, not on import: every page that imports the core would otherwise pay for it at load.
let validators: { portable: ValidateFunction; modeV1: ValidateFunction } | null = null;
const compiled = () => {
  if (!validators) {
    const ajv = new Ajv2020({ allErrors: true, strict: true });
    validators = { portable: ajv.compile(portableConfigurationSchema), modeV1: ajv.compile(readingModeSchema) };
  }
  return validators;
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const schemaIssues = (errors: ValidateFunction["errors"], source: string, prefix = ""): ConfigIssue[] =>
  (errors ?? []).map((e) => ({
    stage: "schema", source, path: `${prefix}${e.instancePath}` || "/",
    message: e.keyword === "additionalProperties" ? `unknown property "${String((e.params as Record<string, unknown>).additionalProperty)}"` : e.keyword === "const" ? `${e.message ?? "invalid"} (${JSON.stringify((e.params as Record<string, unknown>).allowedValue)})` : (e.message ?? "invalid"),
  }));

/**
 * A digest of the registry's **declarations**: for every setting its path, facet, scope, type, default, derived default,
 * required flag, dependencies, required capabilities, status, owning policy and whether a fallback is substantive (O31 §2).
 * Prose (`doc`) is left out. Scope: equal digests mean two engines declare their settings alike. They do not show that the
 * policies behind those settings behave alike (layout, timing and other policy implementations are code, not
 * declarations), so an equal digest alone never establishes semantic equivalence; the engine version is reported beside it.
 */
export const registryDigest = (registry: SettingsRegistry): Promise<string> =>
  canonicalHash(registry.all().map((d) => ({
    path: d.path, facet: d.facet, scope: d.scope, type: d.type, default: d.default ?? null, derivedFrom: d.derivedFrom ?? null,
    required: d.required ?? false, deps: [...d.deps].sort(), requires: d.requires ?? null, status: d.status, policy: d.policy ?? null,
    substantive: d.substantive,
  })).sort((a, b) => (a.path < b.path ? -1 : 1)));

/** The base preset and every preset it extends, nearest first. */
function presetChain(presets: Record<string, unknown>, base: string): { chain: string[]; missing: string | null; loop: boolean } {
  const chain: string[] = [];
  for (let cur: string | undefined = base; cur !== undefined; ) {
    if (chain.includes(cur) || chain.length >= MAX_PRESET_CHAIN) return { chain, missing: null, loop: true };
    const doc = (Object.hasOwn(presets, cur) ? presets[cur] : undefined) as { spec?: { extends?: string } } | undefined;
    if (!isObj(doc)) return { chain, missing: cur, loop: false };
    chain.push(cur);
    cur = doc.spec?.extends;
  }
  return { chain, missing: null, loop: false };
}

// ---------- export ----------

export interface ExportPortableInput {
  registry: SettingsRegistry;
  library: CompositionLibrary;
  composition: ReadingComposition;
  /** v0alpha1 originals of upgraded presets, by id. Required for every preset in the chain that records `upgradedFrom`. */
  originals?: Record<string, unknown>;
  interfaceProfile?: unknown;
  device: unknown;
  renderer?: RendererProfile;
  policies?: PolicyRegistry;
  actions?: ActionRegistry;
  metadata: PortableConfiguration["metadata"];
}

/**
 * A portable document of a composition, with the content of every dependency. Refuses (ConfigurationError) a
 * composition whose recorded digests do not match the content it would embed, or an upgraded preset without its original.
 */
export async function exportPortable(x: ExportPortableInput): Promise<PortableConfiguration> {
  const { registry, library, composition: c } = x;
  const issues: ConfigIssue[] = [];
  const presets: Record<string, unknown> = {};
  const originals: Record<string, unknown> = {};
  const { chain, missing, loop } = presetChain(library.presets as Record<string, unknown>, c.base.preset);
  if (missing) issues.push({ stage: "reference", source: "export", path: "/spec/presets", message: `preset "${missing}" is not available to embed` });
  if (loop) issues.push({ stage: "reference", source: "export", path: "/spec/presets", message: "circular or too deep preset chain" });
  for (const p of chain) {
    const doc = library.presets[p]!;
    presets[p] = structuredClone(doc);
    if (doc.metadata.upgradedFrom) {
      if (x.originals?.[p] === undefined) issues.push({ stage: "reference", source: "export", path: `/spec/originals/${p}`, message: `preset "${p}" was upgraded from an original that is not available to embed` });
      else originals[p] = structuredClone(x.originals[p]);
    }
  }
  if (library.digests[`preset:${c.base.preset}`] !== c.base.digest) issues.push({ stage: "reference", source: "export", path: "/spec/composition/base/digest", message: `preset "${c.base.preset}" has changed since the composition was made: rebase it before exporting` });
  const fragments: Record<string, PresetFragmentDoc> = {};
  for (const r of c.fragments) {
    const f = library.fragments[r.id];
    if (!f) issues.push({ stage: "reference", source: "export", path: `/spec/fragments/${r.id}`, message: `fragment "${r.id}" is not available to embed` });
    else if (library.digests[`fragment:${r.id}`] !== r.digest) issues.push({ stage: "reference", source: "export", path: `/spec/composition/fragments`, message: `fragment "${r.id}" has changed since it was applied: apply it again before exporting` });
    else fragments[r.id] = structuredClone(f);
  }
  if (issues.length) throw new ConfigurationError(issues);
  const reading = await resolveReading({
    registry, library, composition: c, device: x.device,
    ...(Object.keys(originals).length ? { originals } : {}),
    ...(x.interfaceProfile !== undefined ? { interfaceProfile: x.interfaceProfile } : {}),
    ...(x.renderer ? { renderer: x.renderer } : {}),
    ...(x.policies ? { policies: x.policies } : {}),
    ...(x.actions ? { actions: x.actions } : {}),
  });
  const own = flattenComposition(registry, library, c).settings;
  const profile = x.interfaceProfile as { metadata?: { id?: string } } | undefined;
  const doc: PortableConfiguration = {
    apiVersion: API_VERSION_V2, kind: PORTABLE_KIND, metadata: structuredClone(x.metadata),
    spec: {
      composition: structuredClone(c), presets, fragments,
      ...(Object.keys(originals).length ? { originals } : {}),
      requested: own,
      recorded: {
        engine: CORE_ENGINE_VERSION,
        registry: await registryDigest(registry),
        identities: { composition: reading.identities.composition, ownRequest: await canonicalHash(own), requested: reading.identities.requested, effective: reading.identities.effective },
        digests: Object.fromEntries([...chain.map((p) => `preset:${p}`), ...c.fragments.map((r) => `fragment:${r.id}`)].sort().map((k) => [k, library.digests[k]!])),
        context: {
          interface: profile?.metadata?.id ? { id: profile.metadata.id, digest: await canonicalHash(x.interfaceProfile) } : null,
          device: (x.device as { metadata?: { id?: string } } | undefined)?.metadata?.id ?? null,
          renderer: x.renderer ? { id: x.renderer.id, version: x.renderer.version } : null,
        },
      },
    },
  };
  return doc;
}

// ---------- import ----------

export type DependencyStatus = "embedded" | "missing" | "digest-mismatch" | "unused";
export interface PortableReport {
  /** The format as read: supported, or the reason it is not. */
  format: { apiVersion: unknown; kind: unknown; supported: boolean; reason?: string };
  /** Documents converted on the way in: kept originals and what they became. */
  migrations: Array<{ document: string; from: string; to: string; note: string }>;
  dependencies: Array<{ ref: string; status: DependencyStatus; local: "same" | "differs" | "absent" | "not-compared" | "available" }>;
  engine: { exported: string | null; here: string; same: boolean | null };
  registry: { same: boolean | null };
  /** Whether the configuration's own request reconstructs here exactly as the exporter recorded it. */
  reconstruction: { status: "identical" | "differs" | "not-recorded"; differences: Array<{ path: string; recorded: unknown; here: unknown }> };
  /**
   * What importing this document amounts to (O31 §2). `verified`: a record of the export exists, every dependency matches
   * the digest recorded for it, and the request reconstructs to the recorded identity: a verified historical restoration.
   * `differs`: valid, but the reconstructed request is not the recorded one; adopting it needs explicit acceptance.
   * `new-configuration`: no record of an export (a hand-written document): valid as a new configuration, not a restoration.
   * Digests show the document is internally consistent; they do not show who made it (no authenticity), and the same
   * request may still run differently with another interface profile, person, device or surface.
   */
  restoration: { status: "verified" | "differs" | "new-configuration"; reason: string };
  /** Filled by `resolvePortable`: identities here against the recorded ones, with the context that explains a difference. */
  identities?: {
    composition: { recorded: string | null; here: string; same: boolean | null };
    requested: { recorded: string | null; here: string; same: boolean | null };
    effective: { recorded: string | null; here: string; same: boolean | null };
    contextDiffers: string[];
  };
  notes: string[];
  problems: ConfigIssue[];
}

export interface ReadPortableResult {
  report: PortableReport;
  /** Present only when there are no problems. */
  library?: CompositionLibrary;
  composition?: ReadingComposition;
  originals?: Record<string, unknown>;
}

/**
 * Read a portable document: check its envelope, migrate embedded v0alpha1 presets, rebuild the library from the
 * embedded content alone, check every dependency against the digests the composition records, compare with local
 * documents of the same id, and compare the reconstructed request with the recorded one. Pure apart from hashing.
 */
export async function readPortable(doc: unknown, registry: SettingsRegistry, local?: { presets?: Record<string, ReadingPresetDoc>; fragments?: Record<string, PresetFragmentDoc> }): Promise<ReadPortableResult> {
  const d = doc as Partial<PortableConfiguration> | null;
  const report: PortableReport = {
    format: { apiVersion: isObj(d) ? d.apiVersion : undefined, kind: isObj(d) ? d.kind : undefined, supported: true },
    migrations: [], dependencies: [], engine: { exported: null, here: CORE_ENGINE_VERSION, same: null }, registry: { same: null },
    reconstruction: { status: "not-recorded", differences: [] },
    restoration: { status: "new-configuration", reason: "not read yet" }, notes: [], problems: [],
  };
  const refuse = (issues: ConfigIssue[]): ReadPortableResult => {
    report.problems.push(...issues);
    return { report };
  };
  if (!isObj(d)) {
    report.format.supported = false;
    report.format.reason = "not a JSON object";
    return refuse([{ stage: "schema", source: "portable", path: "/", message: "not a portable configuration document" }]);
  }
  if (d.kind !== PORTABLE_KIND || typeof d.apiVersion !== "string" || !PORTABLE_VERSIONS.includes(d.apiVersion)) {
    report.format.supported = false;
    report.format.reason = d.kind !== PORTABLE_KIND
      ? `kind ${JSON.stringify(d.kind)} is not ${PORTABLE_KIND}`
      : `version ${JSON.stringify(d.apiVersion)} is not one this engine reads (${PORTABLE_VERSIONS.join(", ")}); no migration from it is defined`;
    return refuse([{ stage: "schema", source: "portable", path: d.kind !== PORTABLE_KIND ? "/kind" : "/apiVersion", message: report.format.reason }]);
  }
  const { portable: validatePortable, modeV1: validateModeV1 } = compiled();
  if (!validatePortable(d)) return refuse(schemaIssues(validatePortable.errors, "portable"));
  const spec = d.spec!;

  // Migration: embedded v0alpha1 presets are upgraded (deterministic; the original is kept as provenance).
  const issues: ConfigIssue[] = [];
  const v1: Record<string, unknown> = {};
  const v2: Record<string, ReadingPresetDoc> = {};
  for (const [pid, p] of Object.entries(spec.presets)) {
    const meta = (p as { metadata?: { id?: unknown } }).metadata;
    if (meta?.id !== pid) issues.push({ stage: "schema", source: `preset:${pid}`, path: `/spec/presets/${pid}/metadata/id`, message: `the document under "${pid}" names itself ${JSON.stringify(meta?.id)}` });
    const api = (p as { apiVersion?: unknown }).apiVersion;
    if (api === API_VERSION) {
      if (!validateModeV1(p)) issues.push(...schemaIssues(validateModeV1.errors, `preset:${pid}`, `/spec/presets/${pid}`));
      else v1[pid] = p;
    } else if (api === API_VERSION_V2) {
      const bad = checkV2("ReadingPreset", p, registry, `preset:${pid}`);
      if (bad.length) issues.push(...bad.map((i) => ({ ...i, path: `/spec/presets/${pid}${i.path === "/" ? "" : i.path}` })));
      else v2[pid] = structuredClone(p) as ReadingPresetDoc;
    } else issues.push({ stage: "schema", source: `preset:${pid}`, path: `/spec/presets/${pid}/apiVersion`, message: `version ${JSON.stringify(api)} is not one this engine reads (${API_VERSION}, ${API_VERSION_V2})` });
  }
  for (const [fid, f] of Object.entries(spec.fragments)) {
    const bad = checkV2("PresetFragment", f, registry, `fragment:${fid}`);
    if (bad.length) issues.push(...bad.map((i) => ({ ...i, path: `/spec/fragments/${fid}${i.path === "/" ? "" : i.path}` })));
    else if (f.metadata.id !== fid) issues.push({ stage: "schema", source: `fragment:${fid}`, path: `/spec/fragments/${fid}/metadata/id`, message: `the document under "${fid}" names itself "${f.metadata.id}"` });
  }
  const settingIssues = checkV2("ReadingComposition", spec.composition, registry, "composition");
  issues.push(...settingIssues.map((i) => ({ ...i, path: `/spec/composition${i.path}` })));
  if (issues.length) return refuse(issues);

  const originals: Record<string, unknown> = structuredClone(spec.originals ?? {});
  if (Object.keys(v1).length) {
    let up: Awaited<ReturnType<typeof upgradeModes>>;
    try {
      up = await upgradeModes({ ...v1, ...v2 }, registry);
    } catch (e) {
      return refuse([{ stage: "reference", source: "portable", path: "/spec/presets", message: `the embedded presets could not be upgraded: ${(e as Error).message}` }]);
    }
    for (const pid of Object.keys(v1).sort()) {
      v2[pid] = up[pid]!.document;
      if (originals[pid] !== undefined && (await canonicalHash(originals[pid])) !== (await canonicalHash(v1[pid]))) return refuse([{ stage: "reference", source: `preset:${pid}`, path: `/spec/originals/${pid}`, message: `preset "${pid}" is embedded as v0alpha1 and differs from the original recorded beside it` }]);
      originals[pid] = structuredClone(v1[pid]);
      report.migrations.push({ document: `preset:${pid}`, from: `${API_VERSION} ReadingMode`, to: `${API_VERSION_V2} ReadingPreset`, note: [`upgraded by the R3.2a upgrader; the original is kept (digest ${up[pid]!.document.metadata.upgradedFrom!.digest.slice(0, 12)})`, ...up[pid]!.notes].join("; ") });
    }
  }

  // Dependencies, from the embedded content only.
  const library = await buildLibrary(v2, structuredClone(spec.fragments));
  const c = structuredClone(spec.composition);
  const { chain, missing, loop } = presetChain(v2 as Record<string, unknown>, c.base.preset);
  const compare = async (kind: "preset" | "fragment", rid: string): Promise<PortableReport["dependencies"][number]["local"]> => {
    const mine = kind === "preset" ? local?.presets : local?.fragments;
    if (!mine) return "not-compared";
    if (!Object.hasOwn(mine, rid)) return "absent";
    // A missing dependency has nothing embedded to compare with: a local copy exists, and is not used.
    if (library.digests[`${kind}:${rid}`] === undefined) return "available";
    return (await canonicalHash(mine[rid])) === library.digests[`${kind}:${rid}`] ? "same" : "differs";
  };
  if (missing) {
    report.dependencies.push({ ref: `preset:${missing}`, status: "missing", local: await compare("preset", missing) });
    issues.push({ stage: "reference", source: "portable", path: `/spec/presets/${missing}`, message: `preset "${missing}" is needed${missing === c.base.preset ? " as the base" : " by the base preset's chain"} and is not embedded; a local copy is never used in its place` });
  }
  if (loop) issues.push({ stage: "reference", source: "portable", path: "/spec/presets", message: "circular or too deep preset chain" });
  for (const pid of chain) {
    const ok = pid !== c.base.preset || library.digests[`preset:${pid}`] === c.base.digest;
    report.dependencies.push({ ref: `preset:${pid}`, status: ok ? "embedded" : "digest-mismatch", local: await compare("preset", pid) });
    if (!ok) issues.push({ stage: "reference", source: "portable", path: "/spec/composition/base/digest", message: `the embedded preset "${pid}" does not match the digest the composition records (embedded content ${library.digests[`preset:${pid}`]}): changed after export, or a different preset` });
  }
  for (const r of c.fragments) {
    if (!Object.hasOwn(library.fragments, r.id)) {
      report.dependencies.push({ ref: `fragment:${r.id}`, status: "missing", local: await compare("fragment", r.id) });
      issues.push({ stage: "reference", source: "portable", path: `/spec/fragments/${r.id}`, message: `fragment "${r.id}" is applied by the composition and is not embedded; a local copy is never used in its place` });
    } else if (library.digests[`fragment:${r.id}`] !== r.digest) {
      report.dependencies.push({ ref: `fragment:${r.id}`, status: "digest-mismatch", local: await compare("fragment", r.id) });
      issues.push({ stage: "reference", source: "portable", path: "/spec/composition/fragments", message: `the embedded fragment "${r.id}" does not match the digest the composition records (embedded content ${library.digests[`fragment:${r.id}`]})` });
    } else report.dependencies.push({ ref: `fragment:${r.id}`, status: "embedded", local: await compare("fragment", r.id) });
  }
  // Every dependency is checked against the digest recorded at export, the presets the base extends included: the
  // composition's own digest covers only its base preset. A document without records has nothing to check against.
  if (spec.recorded) {
    for (const ref of [...chain.map((p) => `preset:${p}`), ...c.fragments.filter((r) => Object.hasOwn(library.fragments, r.id)).map((r) => `fragment:${r.id}`)]) {
      const want = spec.recorded.digests[ref];
      if (want === library.digests[ref]) continue;
      const dep = report.dependencies.find((x) => x.ref === ref);
      if (dep) dep.status = "digest-mismatch";
      issues.push({ stage: "reference", source: "portable", path: `/spec/recorded/digests/${ref}`, message: want === undefined ? `${ref} is embedded but the record of the export has no digest for it` : `the embedded ${ref} does not match the digest recorded at export (embedded content ${library.digests[ref]}): changed after export` });
    }
  } else report.notes.push("no record of the export: the presets the base extends are not covered by a digest");
  const used = new Set([...chain.map((p) => `preset:${p}`), ...c.fragments.map((r) => `fragment:${r.id}`)]);
  for (const pid of Object.keys(v2)) if (!used.has(`preset:${pid}`)) report.dependencies.push({ ref: `preset:${pid}`, status: "unused", local: await compare("preset", pid) });
  for (const fid of Object.keys(library.fragments)) if (!used.has(`fragment:${fid}`)) report.dependencies.push({ ref: `fragment:${fid}`, status: "unused", local: await compare("fragment", fid) });
  for (const dep of report.dependencies) if (dep.local === "differs") report.notes.push(`${dep.ref} differs from the local document of the same id; the embedded content is used`);
  for (const dep of report.dependencies) if (dep.status === "unused") report.notes.push(`${dep.ref} is embedded but not used by the composition; ignored`);
  if (issues.length) return refuse(issues);

  if (spec.recorded) {
    report.engine = { exported: spec.recorded.engine, here: CORE_ENGINE_VERSION, same: spec.recorded.engine === CORE_ENGINE_VERSION };
    report.registry = { same: spec.recorded.registry === (await registryDigest(registry)) };
    if (!report.engine.same) report.notes.push(`exported by engine ${spec.recorded.engine}, read by ${CORE_ENGINE_VERSION}`);
    if (!report.registry.same) report.notes.push("the settings registry differs from the exporting engine's: defaults, ranges or statuses may have changed");
  }
  let own: Settings;
  try {
    own = flattenComposition(registry, library, c).settings;
  } catch (e) {
    return refuse(e instanceof ConfigurationError ? e.issues : [{ stage: "reference", source: "portable", path: "/spec/composition", message: (e as Error).message }]);
  }
  if (spec.requested) {
    const differences: PortableReport["reconstruction"]["differences"] = [];
    for (const p of [...new Set([...Object.keys(spec.requested), ...Object.keys(own)])].sort()) {
      if ((await canonicalHash(spec.requested[p] ?? null)) !== (await canonicalHash(own[p] ?? null))) differences.push({ path: p, recorded: spec.requested[p], here: own[p] });
    }
    report.reconstruction = { status: differences.length ? "differs" : "identical", differences };
  }
  // The record of the export holds the identity of the request: compared whenever there is one, with or without the
  // request itself, so a request edited to agree with a changed preset is still caught.
  if (spec.recorded && (await canonicalHash(own)) !== spec.recorded.identities.ownRequest) {
    if (report.reconstruction.status === "identical") report.notes.push("the recorded request agrees with the reconstruction, but the identity recorded at export does not: the request or the record was edited");
    report.reconstruction = { status: "differs", differences: report.reconstruction.differences };
    if (!spec.requested) report.notes.push("the reconstruction's identity differs from the one recorded at export; the document records no request to show which settings differ");
  } else if (spec.recorded && !spec.requested) report.reconstruction = { status: "identical", differences: [] };
  // Only the originals of presets in the chain take part; any other is unused and ignored (an unused original that is
  // malformed would otherwise refuse presets it has nothing to do with).
  const chainOriginals: Record<string, unknown> = {};
  for (const oid of Object.keys(originals).sort()) {
    const upgradedFrom = Object.hasOwn(v2, oid) ? (v2[oid] as ReadingPresetDoc).metadata.upgradedFrom : undefined;
    if (chain.includes(oid) && upgradedFrom) chainOriginals[oid] = originals[oid];
    else report.notes.push(`the original of preset:${oid} is embedded but no preset in the chain was upgraded from it; ignored`);
  }
  // P2-3: the composition itself is compared with its recorded identity too. A change that leaves the
  // flattened request as it was (for example a research lock set to the value it would have anyway) still changes
  // what the person may override, so it is not a verified restoration.
  const compositionAsRecorded = !spec.recorded || (await canonicalHash(c)) === spec.recorded.identities.composition;
  if (!compositionAsRecorded) report.notes.push("the composition differs from the one recorded at export (its identity does not match)");
  report.restoration = !spec.recorded
    ? { status: "new-configuration", reason: "the document has no record of an export: it is accepted as a new configuration, not as a verified restoration" }
    : !compositionAsRecorded
      ? { status: "differs", reason: "the composition differs from the one recorded at export: adopting it needs explicit acceptance" }
    : report.reconstruction.status === "identical"
      ? { status: "verified", reason: "every dependency matches the digest recorded at export and the request reconstructs to the recorded identity" }
      : { status: "differs", reason: "the request reconstructed here differs from the one recorded at export: adopting it needs explicit acceptance" };
  return { report, library, composition: c, originals: chainOriginals };
}

export interface ResolvePortableInput {
  registry: SettingsRegistry;
  doc: unknown;
  device: unknown;
  interfaceProfile?: unknown;
  renderer?: RendererProfile;
  policies?: PolicyRegistry;
  actions?: ActionRegistry;
  person?: PreferenceSetDoc;
  /** Session modifications made here on top of the imported composition (they change its composition identity). */
  set?: Settings;
  local?: { presets?: Record<string, ReadingPresetDoc>; fragments?: Record<string, PresetFragmentDoc> };
  id?: string;
  name?: string;
  /**
   * Given when the configuration is being adopted (not only checked). A document whose reconstruction differs from its
   * record is then refused unless `acceptDifferences` is true: the person has seen the differences and accepted them.
   */
  adopt?: { acceptDifferences: boolean };
}

/**
 * Read and resolve a portable document. Throws `ConfigurationError` (with `report` attached) when it is refused.
 * The identities compared with the recorded ones are those of the imported composition itself, computed without the
 * person layer, as they were recorded; `reading` is the resolution with the person layer and any session changes.
 */
export async function resolvePortable(x: ResolvePortableInput): Promise<{ reading: ReadingResolution; report: PortableReport; composition: ReadingComposition; library: CompositionLibrary }> {
  const read = await readPortable(x.doc, x.registry, x.local);
  const fail = (issues: ConfigIssue[]): never => {
    const e = new ConfigurationError(issues) as ConfigurationError & { report?: PortableReport };
    e.report = read.report;
    throw e;
  };
  if (!read.library || !read.composition) return fail(read.report.problems);
  if (x.adopt && read.report.restoration.status === "differs" && !x.adopt.acceptDifferences) {
    return fail([{ stage: "reference", source: "portable", path: "/spec/recorded", message: "the request reconstructed here differs from the one recorded at export; it is adopted only with explicit acceptance of the differences" }]);
  }
  const common = {
    registry: x.registry, library: read.library, device: x.device,
    // Always given, even empty: a preset that records an original must have it here, or it is refused (O27 A).
    originals: read.originals ?? {},
    ...(x.interfaceProfile !== undefined ? { interfaceProfile: x.interfaceProfile } : {}),
    ...(x.renderer ? { renderer: x.renderer } : {}),
    ...(x.policies ? { policies: x.policies } : {}),
    ...(x.actions ? { actions: x.actions } : {}),
  };
  let composition = read.composition;
  try {
    for (const [p, v] of Object.entries(x.set ?? {})) composition = setValue(x.registry, composition, p, v);
  } catch (e) {
    if (e instanceof ConfigurationError) fail(e.issues);
    throw e;
  }
  let plain: ReadingResolution;
  let reading: ReadingResolution;
  try {
    plain = await resolveReading({ ...common, composition: read.composition });
    reading = await resolveReading({ ...common, composition, ...(x.person ? { person: x.person } : {}), ...(x.id ? { id: x.id } : {}), ...(x.name ? { name: x.name } : {}) });
  } catch (e) {
    if (e instanceof ConfigurationError) fail(e.issues);
    throw e;
  }
  const rec = (x.doc as PortableConfiguration).spec.recorded;
  const same = (a: string | null, b: string) => (a === null ? null : a === b);
  const contextDiffers: string[] = [];
  if (rec) {
    const iface = x.interfaceProfile as { metadata?: { id?: string } } | undefined;
    const here = iface?.metadata?.id ? `${iface.metadata.id} ${(await canonicalHash(x.interfaceProfile)).slice(0, 12)}` : "none";
    const there = rec.context.interface ? `${rec.context.interface.id} ${rec.context.interface.digest.slice(0, 12)}` : "none";
    if (here !== there) contextDiffers.push(`interface profile: exported with ${there}, here ${here} (its bindings are part of the requested configuration)`);
    const device = (x.device as { metadata?: { id?: string } } | undefined)?.metadata?.id ?? null;
    if (device !== rec.context.device) contextDiffers.push(`device: exported on ${rec.context.device ?? "none"}, here ${device ?? "none"}`);
    const renderer = x.renderer ? `${x.renderer.id} ${x.renderer.version}` : "none";
    const was = rec.context.renderer ? `${rec.context.renderer.id} ${rec.context.renderer.version}` : "none";
    if (renderer !== was) contextDiffers.push(`renderer: exported with ${was}, here ${renderer}`);
    if (rec.engine !== CORE_ENGINE_VERSION) contextDiffers.push(`engine: exported by ${rec.engine}, here ${CORE_ENGINE_VERSION}`);
  }
  read.report.identities = {
    composition: { recorded: rec?.identities.composition ?? null, here: plain.identities.composition, same: same(rec?.identities.composition ?? null, plain.identities.composition) },
    requested: { recorded: rec?.identities.requested ?? null, here: plain.identities.requested, same: same(rec?.identities.requested ?? null, plain.identities.requested) },
    effective: { recorded: rec?.identities.effective ?? null, here: plain.identities.effective, same: same(rec?.identities.effective ?? null, plain.identities.effective) },
    contextDiffers,
  };
  if (rec && read.report.identities.composition.same === false) read.report.notes.push("the composition's identity differs from the recorded one: the record was edited or the composition changed after export");
  const ids = read.report.identities;
  // The composition identity names the base preset by its digest only: the presets the base extends are not part of it.
  if (ids.composition.same === true && ids.requested.same === false) read.report.notes.push("the composition identity is as recorded but the requested configuration is not: a preset the base extends, or the registry, is not what it was at export");
  if (Object.keys(x.set ?? {}).length) read.report.notes.push(`${Object.keys(x.set!).length} session change(s) made here on top of the imported composition`);
  return { reading, report: read.report, composition, library: read.library };
}

// ---------- presentation documents ----------

/**
 * The presentation of a composition as a presentation document: every requested value of the presentation facets that
 * a preset, fragment or session gave (registry defaults are left to the registry), replacing those facets whole.
 */
export function presentationDocument(registry: SettingsRegistry, library: CompositionLibrary, c: ReadingComposition, metadata: PresetFragmentDoc["metadata"]): PresetFragmentDoc {
  const flat = flattenComposition(registry, library, c);
  const settings: Settings = {};
  for (const [p, v] of Object.entries(flat.settings)) {
    const layer = flat.origins[p]!.layer;
    if (layer === "default" || layer === "derived" || layer === "interface") continue;
    const facet = registry.facetOf(p, v);
    if (facet && PRESENTATION_FACETS.includes(facet)) settings[p] = structuredClone(v);
  }
  return { apiVersion: API_VERSION_V2, kind: "PresetFragment", metadata: structuredClone(metadata), spec: { replaces: [...PRESENTATION_FACETS], settings } };
}

/** Problems that keep a document from being a presentation document, or []. */
export function checkPresentationDocument(registry: SettingsRegistry, doc: unknown): ConfigIssue[] {
  const bad = checkV2("PresetFragment", doc, registry, "presentation");
  if (bad.length) return bad;
  const f = doc as PresetFragmentDoc;
  const out: ConfigIssue[] = [];
  for (const facet of f.spec.replaces ?? []) if (!PRESENTATION_FACETS.includes(facet)) out.push({ stage: "semantic", source: "presentation", path: "/spec/replaces", message: `a presentation document replaces only ${PRESENTATION_FACETS.join(", ")}; not ${facet}` });
  for (const [p, v] of Object.entries(f.spec.settings)) {
    const facet = registry.facetOf(p, v);
    if (!facet || !PRESENTATION_FACETS.includes(facet)) out.push({ stage: "semantic", source: "presentation", path: `/spec/settings/${p}`, message: `"${p}" is ${facet ? `a ${facet} setting` : "not a setting"}: a presentation document sets only ${PRESENTATION_FACETS.join(", ")}` });
  }
  if (!fragmentFacets(registry, f).size) out.push({ stage: "semantic", source: "presentation", path: "/spec", message: "the document sets and replaces nothing" });
  return out;
}

/**
 * Apply a presentation document to a composition: it becomes a fragment of it (the later writer wins, 03 §3). A
 * different fragment with the same id is refused, never overwritten.
 */
export async function applyPresentation(registry: SettingsRegistry, library: CompositionLibrary, c: ReadingComposition, doc: unknown): Promise<{ library: CompositionLibrary; composition: ReadingComposition }> {
  const issues = checkPresentationDocument(registry, doc);
  if (issues.length) throw new ConfigurationError(issues);
  const f = structuredClone(doc) as PresetFragmentDoc;
  const fid = f.metadata.id;
  if (library.fragments[fid] && (await canonicalHash(library.fragments[fid])) !== (await canonicalHash(f))) {
    throw new ConfigurationError([{ stage: "reference", source: "presentation", path: "/metadata/id", message: `a different fragment "${fid}" is already part of this configuration: give the document an id of its own` }]);
  }
  const lib = await buildLibrary(library.presets, { ...library.fragments, [fid]: f });
  return { library: lib, composition: applyFragment(registry, lib, c, fid) };
}

