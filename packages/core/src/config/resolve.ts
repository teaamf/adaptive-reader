/**
 * ADR-007 configuration resolution pipeline:
 *
 *   configuration files → schema validation → reference resolution (extends)
 *   → preferences (merge patch) → semantic validation → defaults
 *   → capability resolution → accessibility checks
 *   → effective configuration + hash + resolution report
 *
 * Invalid configurations never become valid through fallback: every
 * structural, reference or semantic error is fatal. Fallbacks apply only to
 * *known, valid* features that the device cannot provide, and every
 * requested → effective change is reported.
 */
import { Ajv2020 } from "ajv/dist/2020.js";
import { canonicalHash, canonicalJson } from "../hash.js";
import { ActionRegistry, type ActionScope } from "../state/actions.js";
import { TRIGGER_PATTERN } from "../state/session.js";
import { fnv1a64 } from "../timing/plan.js";
import { type EffectiveRegion, type RegionSpec, resolveRegions, shownRegions } from "./regions.js";
import { appliesIn, type ContextDirection, CONTROL_ACTIONS, type ModeConfig, type PlaybackStatus, statesOverlap } from "../state/types.js";
import {
  COLOR_TOKEN, EMPHASIS_RANGES, EMPHASIS_STYLE_KEYS, KNOWN_LAYERS, type ParamSpec, type PolicyDefinition, PolicyRegistry, TYPOGRAPHY,
} from "./policies.js";
import { API_VERSION, deviceProfileSchema, interfaceProfileSchema, preferenceLayerSchema, readingModeSchema } from "./schema.js";
import { stageTwo } from "./stage-two.js";

// ---------- document types ----------

export interface PolicyRef {
  policy: string;
  version: string;
  params?: Record<string, unknown>;
  requires?: Record<string, string | boolean>;
  fallback?: PolicyRef | "error";
}
export interface EmphasisRule {
  /**
   * Non-overlapping parts: focus, context minus focus, everything else presented (`rest`). `advancement` (R3.3, r3-spec
   * 05 §1) is an overlay on top of them: the interval the next advance traverses, whatever the focus is.
   */
  target: "focus" | "context" | "rest" | "advancement";
  class: "paint" | "metric" | "layout";
  transition?: "instant" | "animated";
  style: Record<string, string | number | boolean>;
}
export interface BindingSpec {
  trigger: string;
  action: string;
  payload?: Record<string, unknown>;
  /** Playback states in which the binding applies (ADR-012); all of them when absent. */
  when?: PlaybackStatus[];
}
export interface ModeSpec {
  extends?: string;
  selection?: { focusUnit?: string; count?: number };
  context?: { layer?: string; before?: number; after?: number; direction?: ContextDirection; includeFocus?: boolean };
  presentation?: { layout?: PolicyRef; typography?: Record<string, string | number>; emphasis?: Record<string, EmphasisRule>; regions?: Record<string, RegionSpec> };
  navigation?: { step?: string };
  interaction?: { bindings?: Record<string, BindingSpec>; playbackStart?: PlaybackStart };
  timing?: PolicyRef;
  /** R3.2b: the automatic-progression mechanism and advancement policy (absent in legacy documents: stage two maps them). */
  progression?: { automatic?: "enabled" | "disabled"; advance?: { unit?: string; count?: number; stopAt?: "none" | "chapter" } };
}
/** r3-spec 02 §6: whether shortcuts, or only on-screen controls, may start playback from `paused`. */
export type PlaybackStart = "controls-only" | "controls-and-shortcuts";
/** The executed advancement policy (r3-spec 04 §2). */
export interface AdvancePolicy { unit: string; count: number; stopAt: "none" | "chapter" }
interface Doc<K extends string, S> { apiVersion: string; kind: K; metadata: { id: string; name?: string; description?: string }; spec: S }
export type ReadingModeDoc = Doc<"ReadingMode", ModeSpec>;
export type PreferenceLayerDoc = Doc<"PreferenceLayer", Pick<ModeSpec, "presentation" | "interaction"> & { context?: { before?: number; after?: number }; timing?: { params?: Record<string, unknown> } }>;
export type DeviceProfileDoc = Doc<"DeviceProfile", { capabilities: Record<string, string | boolean> }>;
/** ADR-012: the inputs shared by every mode, and the on-screen controls (`control.*` triggers). */
export type InterfaceProfileDoc = Doc<"InterfaceProfile", { bindings: Record<string, BindingSpec> }>;

/** A fully explicit, closed configuration: what the engine actually executes. */
export interface EffectiveSpec {
  selection: { focusUnit: string; count: number };
  context: { layer: string; before: number; after: number; direction: ContextDirection; includeFocus: boolean };
  presentation: {
    layout: { policy: string; version: string; params: Record<string, unknown> };
    typography: Record<string, string | number>;
    emphasis: Record<string, Required<EmphasisRule>>;
    /** Every region, hidden ones included (R3.3). The layout policy's own layout is stated here too. */
    regions: Record<string, EffectiveRegion>;
  };
  navigation: { step: string };
  interaction: { bindings: Record<string, BindingSpec>; playbackStart: PlaybackStart };
  timing: { policy: string; version: string; params: Record<string, unknown>; automatic: boolean };
  /** R3.2b: `automatic` is the configured mechanism (the only field for it); `advance` the advancement policy. */
  progression: { automatic: "enabled" | "disabled"; advance: AdvancePolicy };
}
export interface EffectiveConfiguration {
  apiVersion: string;
  kind: "EffectiveReadingMode";
  metadata: { id: string; name: string };
  /** `renderer` is null for an abstract resolution (no renderer consulted: nothing is claimed to be drawable). */
  /** `interface` is the interface profile whose bindings were merged (ADR-012), or null if none was given. */
  resolvedFrom: { modes: string[]; preferences: string | null; interface: string | null; device: string; renderer: string | null; /** Version of the region renderer, or null (R3.3; absent before). */ regions?: string | null };
  spec: EffectiveSpec;
}

export type Stage = "schema" | "reference" | "semantic" | "capability" | "accessibility";
export interface ConfigIssue { stage: Stage; source: string; path: string; message: string }
export class ConfigurationError extends Error {
  constructor(readonly issues: ConfigIssue[]) {
    super(issues.map((i) => `[${i.stage}] ${i.source}${i.path ? ` ${i.path}` : ""}: ${i.message}`).join("\n"));
  }
}

export interface ReportEntry {
  path: string;
  requested: unknown;
  effective: unknown;
  /**
   * `interface`: added by the interface profile (ADR-012). `inapplicable`: a binding for playback states this
   * configuration's progression never has (for example pause under manual progression), left out.
   */
  source: ReportSource;
  reason: string;
  /**
   * What happens to the path (R3.1b, r3-spec 03 §5): `executed` as stated; `resolved` to another value by an explicit
   * rule (an alias or a declared fallback); `inactive` present but never acting here (no playback state it applies
   * in, or nothing produces its trigger); `unsupported` dropped because this device or renderer cannot execute it;
   * `reserved` named but not implemented, so never executed.
   */
  status: ReportStatus;
}
export type ReportSource =
  | "default" | "preference" | "interface" | "inapplicable" | "capability-fallback" | "capability-drop"
  /** R3.1b: a value accepted under another name (`panelPosition: center` → `after`). */
  | "alias"
  /** R3.1b: a binding whose trigger nothing produces with this renderer. */
  | "inactive"
  /** R3.1b: a reserved (unimplemented) policy was requested; its declared fallback executes. */
  | "reserved"
  /** R3.1b: an executed setting with a known caveat (interim, report only). */
  | "note"
  /** R3.3: a region field set by a rule of the region model (ownership, unique text kept accessible). */
  | "region-rule"
  /** R3.2b: a legacy value mapped by upgrader stage two (`timing.manual@1` → `timing.wpm@2`, a superseded clock binding). */
  | "upgrade";
export type ReportStatus = "executed" | "resolved" | "inactive" | "unsupported" | "reserved";
const STATUS_OF: Record<ReportSource, ReportStatus> = {
  default: "executed", preference: "executed", interface: "executed", note: "executed",
  alias: "resolved", "capability-fallback": "resolved",
  inapplicable: "inactive", inactive: "inactive",
  "capability-drop": "unsupported",
  reserved: "reserved",
  upgrade: "resolved", "region-rule": "resolved",
};

export interface ConfigResolution {
  effective: EffectiveConfiguration;
  effectiveHash: string;
  /** Hash of everything that was *requested*: the mode chain and preference layer (ITT "assigned" side). */
  requestedHash: string;
  /**
   * What will *execute* the configuration. Deliberately not part of either
   * hash: an identical configuration can behave differently after an engine
   * or policy implementation update, so experiment records store both.
   */
  engine: EngineFingerprint;
  report: ReportEntry[];
}

export interface EngineFingerprint {
  core: string;
  /** "<renderer id>@<version>", or null for an abstract resolution. */
  renderer: string | null;
  schema: string;
  /** "<policy>@<version>" → implementation version, for the policies this configuration selects. */
  policies: Record<string, string>;
}

/** Version of the core engine (reducer, resolver, segmenters). Bump when behaviour changes. */
export const CORE_ENGINE_VERSION = "0.8.0"; // 0.8.0: content scopes, regions and measured coverage (R3.3); 0.7.0: advancement plan, intent and scheduler (R3.2b); 0.6.0: parameter honesty (R3.1b); 0.5.0: headings as one unit (F-R1-3)

function deepFreeze<T>(o: T): T {
  if (o && typeof o === "object" && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

/**
 * What a renderer can actually execute. Resolution against a renderer never
 * lets the effective configuration claim a feature that would be silently
 * ignored: unimplemented layout policies take their declared fallback (or
 * fail), and emphasis rules the renderer cannot draw are dropped and reported.
 */
export interface RendererProfile {
  id: string;
  version: string;
  /** "<policy>@<version>" → implementation version. */
  layouts: Record<string, string>;
  emphasisClasses: ReadonlyArray<"paint" | "metric" | "layout">;
  /** Version of the region renderer (R3.3), which draws any region map and measures visible extents. Absent: layouts only. */
  regions?: string;
  /** Emphasis transitions the renderer draws (R3.1b). Absent: every transition is assumed drawable. */
  emphasisTransitions?: ReadonlyArray<"instant" | "animated">;
  /**
   * Triggers this renderer's input adapter produces (R3.1b trigger producers): exact names, or a prefix ending in
   * ".*". The core pacer produces `clock.unitEnd` in any renderer. Absent: every trigger is assumed produced.
   */
  triggers?: readonly string[];
  /**
   * Lowest text contrast ratio (WCAG 2.x) this style produces across the
   * renderer's themes, with the theme it occurs in; null if the style does not
   * affect text or background colour.
   */
  textContrast?(style: Record<string, string | number | boolean>): { ratio: number; theme: string } | null;
}

/** WCAG 2.2 SC 1.4.3 minimum for body text. A legibility floor, not an optimum. */
export const MIN_TEXT_CONTRAST = 4.5;

export interface ResolveInput {
  modeId: string;
  library: Record<string, unknown>;
  device: unknown;
  preferences?: unknown;
  /**
   * R3.3: explicit parameters of `timing.wpm@2` in a composition whose selected policy is a legacy one. Stage two makes
   * timing.wpm@2 the policy that runs, so they apply after it and before preferences; ignored for any other policy.
   */
  runningTimingParams?: Record<string, unknown>;
  /**
   * The interface profile (ADR-012): gestures, keys and on-screen controls shared by every mode. Without one,
   * only the mode's own bindings exist, and the visible-control rule fails unless the mode has controls.
   */
  interfaceProfile?: unknown;
  policies?: PolicyRegistry;
  actions?: ActionRegistry;
  /** Omit only for abstract resolution (core tests); applications must pass their renderer. */
  renderer?: RendererProfile;
}

// ---------- helpers ----------

const ajv = new Ajv2020({ allErrors: true, strict: true });
const validators = {
  ReadingMode: ajv.compile(readingModeSchema),
  PreferenceLayer: ajv.compile(preferenceLayerSchema),
  DeviceProfile: ajv.compile(deviceProfileSchema),
  InterfaceProfile: ajv.compile(interfaceProfileSchema),
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isRef = (v: PolicyRef | "error" | undefined): v is PolicyRef => typeof v === "object" && v !== null;
const clone = <T>(v: T): T => structuredClone(v);

/** RFC 7396 JSON Merge Patch. */
export function mergePatch(target: unknown, patch: unknown): unknown {
  if (!isObj(patch)) return clone(patch);
  const out: Obj = isObj(target) ? clone(target) : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k];
    else out[k] = mergePatch(out[k], v);
  }
  return out;
}

/**
 * Inheritance merge for `extends`. JSON Merge Patch, except that a policy
 * reference naming a *different* policy or version replaces the inherited
 * reference wholesale: parameters, requirements and fallbacks belong to the
 * policy they were written for and must not leak into another one.
 */
export function mergeModeSpec(base: ModeSpec, child: ModeSpec): ModeSpec {
  const merged = mergePatch(base, { ...child, extends: null }) as ModeSpec;
  const bl = base.presentation?.layout;
  const cl = child.presentation?.layout;
  if (bl && cl && (bl.policy !== cl.policy || bl.version !== cl.version)) merged.presentation!.layout = clone(cl);
  const bt = base.timing;
  const ct = child.timing;
  if (bt && ct && (bt.policy !== ct.policy || bt.version !== ct.version)) merged.timing = clone(ct);
  return merged;
}

function flatten(v: unknown, prefix = "", out: Record<string, unknown> = {}): Record<string, unknown> {
  if (isObj(v) && Object.keys(v).length > 0) for (const [k, x] of Object.entries(v)) flatten(x, prefix ? `${prefix}.${k}` : k, out);
  else out[prefix] = v;
  return out;
}

/** v0alpha1 schema check of a preference layer (R3.2a review M1: the upgrader must not accept what v0alpha1 refused). */
export function checkPreferenceLayer(doc: unknown): ConfigIssue[] {
  return schemaCheck("PreferenceLayer", doc, "preferences");
}

function schemaCheck(kind: keyof typeof validators, doc: unknown, source: string): ConfigIssue[] {
  const validate = validators[kind];
  if (validate(doc)) return [];
  return (validate.errors ?? []).map((e) => ({
    stage: "schema",
    source,
    path: e.instancePath || "/",
    message: e.keyword === "additionalProperties" ? `unknown property "${String((e.params as Obj).additionalProperty)}"` : (e.message ?? "invalid"),
  }));
}

function checkParams(def: PolicyDefinition, params: Obj, source: string, path: string): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  for (const [k, v] of Object.entries(params)) {
    const spec = def.params[k];
    if (!spec) {
      issues.push({ stage: "semantic", source, path: `${path}.${k}`, message: `unknown parameter "${k}" for ${def.name}@${def.version}` });
      continue;
    }
    const bad = paramProblem(spec, v);
    if (bad) issues.push({ stage: "semantic", source, path: `${path}.${k}`, message: bad });
  }
  return issues;
}

function paramProblem(spec: ParamSpec, v: unknown): string | null {
  if (spec.type === "enum") return spec.values.includes(v as string) ? null : `must be one of ${spec.values.join(", ")}`;
  if (typeof v !== "number" || (spec.type === "integer" && !Number.isInteger(v))) return `must be ${spec.type === "integer" ? "an integer" : "a number"}`;
  return v < spec.min || v > spec.max ? `must be within [${spec.min}, ${spec.max}] (got ${v})` : null;
}

function withDefaults(def: PolicyDefinition, params: Obj = {}): Obj {
  const out: Obj = {};
  for (const [k, spec] of Object.entries(def.params)) out[k] = k in params ? params[k] : spec.default;
  return out;
}

const MAX_EXTENDS_DEPTH = 4;
const MAX_FALLBACK_DEPTH = 4;

/** The capabilities of which a trigger needs at least one; empty when it needs no input device. */
function triggerCapabilities(trigger: string): string[] {
  if (trigger.startsWith("key.")) return ["input.keyboard"];
  if (trigger.startsWith("switch.")) return ["input.switch"];
  if (/^(tap\.|swipe\.|long_press|double_tap|dwell\.)/.test(trigger)) return ["input.pointer"];
  if (trigger.startsWith("control.")) return ["input.pointer", "input.keyboard"]; // a focusable on-screen button (ADR-012)
  return []; // clock.* / audio.* need no input device
}

const isControl = (b: BindingSpec) => b.trigger.startsWith("control.");

function unmet(requires: Record<string, string | boolean>, caps: Record<string, string | boolean>): string[] {
  return Object.entries(requires).filter(([k, v]) => caps[k] !== v).map(([k, v]) => `${k} must be ${String(v)} (device: ${String(caps[k])})`);
}

// ---------- pipeline ----------

export async function resolveConfiguration(input: ResolveInput): Promise<ConfigResolution> {
  const policies = input.policies ?? new PolicyRegistry();
  const renderer = input.renderer;
  const actions = input.actions ?? new ActionRegistry();
  const issues: ConfigIssue[] = [];
  const fail = () => {
    if (issues.length) throw new ConfigurationError(issues);
  };

  // 1. Schema validation of every document involved.
  const library: Record<string, ReadingModeDoc> = {};
  for (const [key, doc] of Object.entries(input.library)) {
    const src = `mode:${key}`;
    const found = schemaCheck("ReadingMode", doc, src);
    issues.push(...found);
    if (!found.length) {
      const d = doc as ReadingModeDoc;
      if (d.metadata.id !== key) issues.push({ stage: "schema", source: src, path: "/metadata/id", message: `id "${d.metadata.id}" does not match library key "${key}"` });
      library[key] = d;
    }
  }
  issues.push(...schemaCheck("DeviceProfile", input.device, "device"));
  if (input.preferences !== undefined) issues.push(...schemaCheck("PreferenceLayer", input.preferences, "preferences"));
  if (input.interfaceProfile !== undefined) issues.push(...schemaCheck("InterfaceProfile", input.interfaceProfile, "interface"));
  fail();
  const device = input.device as DeviceProfileDoc;
  const prefs = input.preferences as PreferenceLayerDoc | undefined;
  const profile = input.interfaceProfile as InterfaceProfileDoc | undefined;
  const caps = device.spec.capabilities;

  // 2. Reference resolution: follow `extends`, detecting missing and circular references.
  const chain: ReadingModeDoc[] = [];
  const seen: string[] = [];
  for (let id: string | undefined = input.modeId; id !== undefined; ) {
    if (seen.includes(id)) {
      issues.push({ stage: "reference", source: `mode:${seen[0]}`, path: "/spec/extends", message: `circular reference: ${[...seen, id].join(" → ")}` });
      break;
    }
    const doc: ReadingModeDoc | undefined = library[id];
    if (!doc) {
      issues.push({ stage: "reference", source: seen.length ? `mode:${seen.at(-1)}` : "input", path: seen.length ? "/spec/extends" : "", message: `unknown configuration "${id}"` });
      break;
    }
    seen.push(id);
    if (seen.length > MAX_EXTENDS_DEPTH) {
      issues.push({ stage: "reference", source: `mode:${seen[0]}`, path: "/spec/extends", message: `extends chain deeper than ${MAX_EXTENDS_DEPTH}` });
      break;
    }
    chain.unshift(doc);
    id = doc.spec.extends;
  }
  fail();
  let spec: ModeSpec = {};
  for (const doc of chain) spec = mergeModeSpec(spec, doc.spec);
  const leaf = chain.at(-1)!;
  const report: Array<Omit<ReportEntry, "status">> = [];

  // 3a. Upgrader stage two (R3.2b, O21 A1): legacy timing policies are mapped to timing.wpm@2 and a progression policy.
  // Applied to the composed modes *before* preferences, so a person's speed applies to the policy that executes (a
  // speed chosen while reading a manual preset is the speed Play uses), and the only representation that executes is
  // the stage-two one, whether the request arrived as v0alpha1 or lowered from v0alpha2 (O27 A).
  {
    const knownLayersEarly = new Set<string>(KNOWN_LAYERS);
    const two = stageTwo(spec, (k) => knownLayersEarly.has(k));
    spec = two.spec;
    if (input.runningTimingParams && two.notes.length && spec.timing) spec = { ...spec, timing: { ...spec.timing, params: { ...(spec.timing.params ?? {}), ...clone(input.runningTimingParams) } } };
    for (const n of two.notes) report.push({ ...n, source: "upgrade" });
    for (const i of two.issues) issues.push({ stage: "semantic", source: `mode:${chain.at(-1)!.metadata.id}`, path: i.path, message: i.message });
  }

  // 3. Preferences (merge patch), each change reported. Validated again below like any other input. A v0alpha1
  // preference for the legacy `pacing` parameter names timing.wpm@2's `scheduling` (the same values).
  const beforePrefs = clone(spec);
  if (prefs) {
    const p = clone(prefs.spec) as PreferenceLayerDoc["spec"];
    const tp = p.timing?.params;
    if (tp && "pacing" in tp && spec.timing?.policy === "timing.wpm" && spec.timing.version === "2") {
      if (!("scheduling" in tp)) tp.scheduling = tp.pacing;
      delete tp.pacing;
      report.push({ path: "timing.params.pacing", requested: prefs.spec.timing!.params!.pacing, effective: undefined, source: "upgrade", reason: "upgrader stage two: the legacy pacing preference is timing.wpm@2's scheduling" });
    }
    spec = mergePatch(spec, p) as ModeSpec;
    const a = flatten(beforePrefs);
    const b = flatten(spec);
    for (const path of Object.keys(b)) {
      if (canonicalJson(a[path] ?? null) !== canonicalJson(b[path])) {
        report.push({ path, requested: a[path], effective: b[path], source: "preference", reason: `preference layer "${prefs.metadata.id}"` });
      }
    }
  }

  // 3b. Interface profile (ADR-012): its bindings join the mode's. An id defined by both is an error, never an override.
  const src = `mode:${leaf.metadata.id}`;
  const fromProfile = new Set<string>();
  if (profile) {
    const own = spec.interaction?.bindings ?? {};
    const merged: Record<string, BindingSpec> = { ...own };
    for (const [bid, b] of Object.entries(profile.spec.bindings)) {
      if (bid in own) issues.push({ stage: "semantic", source: prefs?.spec.interaction?.bindings?.[bid] ? `preferences:${prefs.metadata.id}` : src, path: `/spec/interaction/bindings/${bid}`, message: `binding id "${bid}" is also defined by interface profile "${profile.metadata.id}"` });
      else {
        merged[bid] = clone(b);
        fromProfile.add(bid);
        report.push({ path: `interaction.bindings.${bid}`, requested: undefined, effective: clone(b), source: "interface", reason: `interface profile "${profile.metadata.id}"` });
      }
    }
    spec = { ...spec, interaction: { ...(spec.interaction ?? {}), bindings: merged } };
  }
  // Who wrote a binding: the profile, the preference layer (which patches the mode's bindings) or the mode.
  const sourceOf = (bid: string) => (fromProfile.has(bid) ? `interface:${profile!.metadata.id}` : prefs?.spec.interaction?.bindings?.[bid] ? `preferences:${prefs.metadata.id}` : src);

  // 4. Semantic validation (registry, ranges, references to layers, actions and triggers).
  const knownLayers = new Set<string>(KNOWN_LAYERS);
  const scope: ActionScope = { hasLayer: (k) => knownLayers.has(k), hasMode: (id) => id in library };
  const need = (cond: unknown, path: string, message: string) => {
    if (!cond) issues.push({ stage: "semantic", source: src, path, message });
  };
  need(spec.selection?.focusUnit, "/spec/selection/focusUnit", "focus unit is required");
  need(spec.navigation?.step, "/spec/navigation/step", "navigation step is required");
  need(spec.presentation?.layout, "/spec/presentation/layout", "layout policy is required");
  need(spec.timing, "/spec/timing", "timing policy is required");
  need(spec.interaction?.bindings && Object.keys(spec.interaction.bindings).length, "/spec/interaction/bindings", "at least one binding is required");
  for (const [path, layer] of [["/spec/selection/focusUnit", spec.selection?.focusUnit], ["/spec/navigation/step", spec.navigation?.step], ["/spec/context/layer", spec.context?.layer]] as const) {
    if (layer !== undefined) need(knownLayers.has(layer), path, `unknown layer kind "${layer}"`);
  }
  // R3.3 (r13): a focus of several consecutive units executes. Whole numbers within the implementation bound only.
  const requestedCount = spec.selection?.count;
  if (requestedCount !== undefined && !(Number.isInteger(requestedCount) && requestedCount >= 1 && requestedCount <= 64)) {
    issues.push({ stage: "semantic", source: (prefs?.spec as { selection?: { count?: unknown } } | undefined)?.selection?.count !== undefined ? `preferences:${prefs!.metadata.id}` : src, path: "/spec/selection/count", message: `focus.count ${String(requestedCount)} is outside 1 to 64 (implementation bound)` });
  }
  fail();

  const checkRef = (ref: PolicyRef, slot: PolicyDefinition["slot"], path: string, depth = 0): void => {
    const def = policies.get(ref.policy, ref.version);
    if (!def || def.slot !== slot) {
      issues.push({ stage: "semantic", source: src, path, message: `unknown ${slot} policy "${ref.policy}@${ref.version}"` });
      return;
    }
    issues.push(...checkParams(def, ref.params ?? {}, src, `${path}/params`));
    for (const k of Object.keys(ref.requires ?? {})) need(Object.prototype.hasOwnProperty.call(caps, k), `${path}/requires/${k}`, `unknown capability "${k}"`);
    if (isRef(ref.fallback)) {
      if (depth + 1 >= MAX_FALLBACK_DEPTH) issues.push({ stage: "semantic", source: src, path, message: `fallback chain deeper than ${MAX_FALLBACK_DEPTH}` });
      else checkRef(ref.fallback, slot, `${path}/fallback`, depth + 1);
    }
  };
  checkRef(spec.presentation!.layout!, "layout", "/spec/presentation/layout");
  checkRef(spec.timing!, "timing", "/spec/timing");
  // R3.2b (r3-spec 04 §7): plan constructibility replaces "some clock.unitEnd binding exists". The advancement unit must
  // be a known layer (whether the document has it is decided at run time: availability, 02 §2).
  const advUnit = spec.progression?.advance?.unit;
  if (advUnit !== undefined) need(knownLayers.has(advUnit), "/spec/progression/advance/unit", `unknown layer kind "${advUnit}"`);
  const timingDefEarly = policies.get(spec.timing!.policy, spec.timing!.version);
  if (timingDefEarly && !timingDefEarly.automatic && spec.progression?.automatic === "enabled") need(false, "/spec/progression/automatic", `automatic progression is enabled but ${timingDefEarly.name}@${timingDefEarly.version} cannot time it`);

  for (const [k, v] of Object.entries(spec.presentation?.typography ?? {})) {
    const t = TYPOGRAPHY[k]!;
    if (t.type !== "string") {
      const bad = paramProblem(t, v);
      if (bad) issues.push({ stage: "semantic", source: prefs && report.some((r) => r.path === `presentation.typography.${k}`) ? `preferences:${prefs.metadata.id}` : src, path: `/spec/presentation/typography/${k}`, message: bad });
    }
  }
  for (const [rid, rule] of Object.entries(spec.presentation?.emphasis ?? {})) {
    const p = `/spec/presentation/emphasis/${rid}`;
    for (const [k, v] of Object.entries(rule.style)) {
      need(EMPHASIS_STYLE_KEYS[rule.class].includes(k), `${p}/style/${k}`, `"${k}" changes geometry and is not allowed in ${rule.class} emphasis (ADR-009)`);
      const range = EMPHASIS_RANGES[k];
      if (range && typeof v === "number") need(v >= range[0] && v <= range[1], `${p}/style/${k}`, `must be within [${range[0]}, ${range[1]}]`);
      if (k === "background" || k === "color") need(COLOR_TOKEN.test(String(v)), `${p}/style/${k}`, `"${String(v)}" is not a colour token`);
    }
    // R3.1b: opacity dims the text colour; with an explicit colour it would be silently ignored, so it is an error.
    need(!("opacity" in rule.style && "color" in rule.style), `${p}/style/opacity`, `"opacity" and "color" cannot both be set: opacity dims the text colour and would be ignored; give one of them`);
  }

  const timingDef = policies.get(spec.timing!.policy, spec.timing!.version);
  // R3.2b (r3-spec 02 §6): with automatic progression capable and enabled, all three derived states occur (`manual` when
  // no plan is constructible, for example at the end); otherwise only `manual`.
  const auto = Boolean(timingDef?.automatic) && spec.progression?.automatic !== "disabled";
  const statesOf = (automatic: boolean): PlaybackStatus[] => (automatic ? ["manual", "playing", "paused"] : ["manual"]);
  // A binding for states this progression never has can never apply: leave it out, reported (ADR-012).
  const states = statesOf(auto);
  const bindings: Record<string, BindingSpec> = {};
  for (const [bid, b] of Object.entries(spec.interaction!.bindings!)) {
    if (states.some((st) => appliesIn(b, st))) bindings[bid] = b;
    else report.push({ path: `interaction.bindings.${bid}`, requested: clone(b), effective: undefined, source: "inapplicable", reason: `applies only while ${b.when!.join(" or ")}; automatic progression is ${timingDef?.automatic ? "disabled" : "not available"} in this configuration` });
  }
  const bound: Array<[string, BindingSpec]> = [];
  for (const [bid, b] of Object.entries(bindings)) {
    const p = `/spec/interaction/bindings/${bid}`;
    if (!TRIGGER_PATTERN.test(b.trigger)) issues.push({ stage: "semantic", source: sourceOf(bid), path: `${p}/trigger`, message: `unknown trigger "${b.trigger}"` });
    // One trigger may be bound again only for disjoint playback states (ADR-012).
    const clash = bound.find(([, x]) => x.trigger === b.trigger && statesOverlap(x, b));
    // Blame the side that is not the profile: the profile is the shared default a mode or preference collides with.
    if (clash) issues.push({ stage: "semantic", source: fromProfile.has(bid) ? sourceOf(clash[0]) : sourceOf(bid), path: `${p}/trigger`, message: `trigger "${b.trigger}" already bound by "${clash[0]}"${b.when || clash[1].when ? " in an overlapping playback state" : ""}` });
    bound.push([bid, b]);
    const problem = actions.check(b.payload ? { type: b.action, payload: b.payload } : { type: b.action }, scope);
    if (problem) issues.push({ stage: "semantic", source: sourceOf(bid), path: `${p}/action`, message: problem });
    // A control's name is what the reader sees ("Next"): it may only send the action it names.
    const control = b.trigger.startsWith("control.") ? CONTROL_ACTIONS[b.trigger.slice("control.".length)] : undefined;
    if (control && !control.includes(b.action)) issues.push({ stage: "semantic", source: sourceOf(bid), path: `${p}/action`, message: `control "${b.trigger}" can only send ${control.join(" or ")}, not ${b.action}` });
  }
  // Reachability per playback state (ADR-012, O12). Progression decides which states exist.
  const RETURN = "nav.return";
  const reaches = (bs: Record<string, BindingSpec>, action: string, state: PlaybackStatus, only: (b: BindingSpec) => boolean = () => true) =>
    Object.values(bs).some((b) => b.action === action && !b.trigger.startsWith("clock.") && appliesIn(b, state) && only(b));
  const requirements = (automatic: boolean): Array<[string, PlaybackStatus, string]> => [
    ...statesOf(automatic).map((s) => ["nav.previous", s, "a backward step"] as [string, PlaybackStatus, string]),
    ...(automatic ? [["playback.pause", "playing", "pause"], ["playback.resume", "paused", "resume"]] as Array<[string, PlaybackStatus, string]> : []),
    ["nav.next", "manual", "a forward step"] as [string, PlaybackStatus, string],
    // An excursion (a followed note or link) pauses playback; inside it, steps move within the excursion,
    // so only nav.return leads back to the reading position (review of ADR-012, finding 1).
    [RETURN, automatic ? "paused" : "manual", "a way back from an excursion"] as [string, PlaybackStatus, string],
  ];
  const backEverywhere = (bs: Record<string, BindingSpec>) => statesOf(auto).every((s) => reaches(bs, "nav.previous", s));
  if (!backEverywhere(bindings)) {
    const removedByPrefs = beforePrefs.interaction?.bindings && backEverywhere(beforePrefs.interaction.bindings);
    issues.push({ stage: "accessibility", source: removedByPrefs ? `preferences:${prefs!.metadata.id}` : src, path: "/spec/interaction/bindings", message: removedByPrefs ? "preferences would remove the only backward path" : "no binding reaches nav.previous (backward path required)" });
  }
  if (auto && !reaches(bindings, "playback.pause", "playing")) {
    issues.push({ stage: "accessibility", source: src, path: "/spec/interaction/bindings", message: "automatic progression requires a binding to playback.pause" });
  }
  // R3.2b (r3-spec 04 §7, O20 §6): no clock-to-input binding in the new path. The scheduler dispatches the plan's own
  // transition; a clock.unitEnd binding is kept only inside the frozen v3 replay. (Legacy documents lose theirs in stage two.)
  for (const [bid, b] of Object.entries(bindings)) {
    if (b.trigger === "clock.unitEnd") issues.push({ stage: "semantic", source: sourceOf(bid), path: `/spec/interaction/bindings/${bid}/trigger`, message: `clock.unitEnd is not used with ${spec.timing!.policy}@${spec.timing!.version}: the scheduler dispatches the advancement plan's own transition (r3-spec 04 §7)` });
  }
  fail();

  // 5. Documented defaults, each reported.
  const defaulted = (path: string, value: unknown, why: string) => report.push({ path, requested: undefined, effective: value, source: "default", reason: why });
  const typography: Record<string, string | number> = {};
  for (const [k, t] of Object.entries(TYPOGRAPHY)) {
    const given = spec.presentation?.typography?.[k];
    typography[k] = given ?? t.default;
    if (given === undefined) defaulted(`presentation.typography.${k}`, t.default, t.doc);
  }
  const focusUnit = spec.selection!.focusUnit!;
  const count = spec.selection?.count ?? 1;
  if (spec.selection?.count === undefined) defaulted("selection.count", 1, "one focal unit");
  const context = { layer: spec.context?.layer ?? focusUnit, before: spec.context?.before ?? 0, after: spec.context?.after ?? 0, direction: spec.context?.direction ?? ("around" as const), includeFocus: spec.context?.includeFocus ?? true };
  const contextWhy = { layer: "context layer defaults to the focus unit", before: "no neighbouring units", after: "no neighbouring units", direction: "both sides of the focus", includeFocus: "the context contains the focus" };
  for (const k of ["layer", "before", "after", "direction", "includeFocus"] as const) if (spec.context?.[k] === undefined) defaulted(`context.${k}`, context[k], contextWhy[k]);
  const emphasis: Record<string, Required<EmphasisRule>> = {};
  for (const [rid, r] of Object.entries(spec.presentation?.emphasis ?? {})) {
    emphasis[rid] = { ...r, transition: r.transition ?? "instant" };
    if (r.transition === undefined) defaulted(`presentation.emphasis.${rid}.transition`, "instant", "emphasis changes are instant unless animation is requested");
  }

  // 6. Capability resolution: known features the device cannot provide use declared fallbacks, or fail explicitly.
  const choose = (ref: PolicyRef, slot: string, reportPath: string): { def: PolicyDefinition; ref: PolicyRef } | null => {
    let cur: PolicyRef | "error" | undefined = ref;
    const tried: string[] = [];
    while (isRef(cur)) {
      const def = policies.get(cur.policy, cur.version)!;
      // A reserved policy is never executed, whatever the device and renderer (R3.1b).
      const missing = def.status === "reserved" ? ["reserved: not implemented"] : unmet({ ...def.requires, ...(cur.requires ?? {}) }, caps);
      if (def.status !== "reserved" && slot === "layout" && renderer && !(`${cur.policy}@${cur.version}` in renderer.layouts)) missing.push(`no implementation in renderer "${renderer.id}@${renderer.version}"`);
      if (!missing.length) {
        const first = policies.get(ref.policy, ref.version);
        if (tried.length) report.push({ path: reportPath, requested: `${ref.policy}@${ref.version}`, effective: `${cur.policy}@${cur.version}`, source: first?.status === "reserved" ? "reserved" : "capability-fallback", reason: tried.join("; ") });
        return { def, ref: cur };
      }
      tried.push(`${cur.policy}@${cur.version} unavailable on "${device.metadata.id}"${renderer ? ` with renderer "${renderer.id}"` : ""}: ${missing.join(", ")}`);
      cur = cur.fallback;
    }
    issues.push({ stage: "capability", source: src, path: reportPath, message: `${tried.join("; ")}; no usable fallback declared` });
    return null;
  };
  const layout = choose(spec.presentation!.layout!, "layout", "presentation.layout");
  const timing = choose(spec.timing!, "timing", "timing");
  for (const [rid, r] of Object.entries(emphasis)) {
    if (r.transition === "animated" && caps.animation !== true) {
      report.push({ path: `presentation.emphasis.${rid}.transition`, requested: "animated", effective: "instant", source: "capability-fallback", reason: `device "${device.metadata.id}" cannot animate (registry fallback for emphasis transitions)` });
      r.transition = "instant";
    }
  }
  if (renderer?.emphasisTransitions) {
    for (const [rid, r] of Object.entries(emphasis)) {
      if (!renderer.emphasisTransitions.includes(r.transition)) {
        report.push({ path: `presentation.emphasis.${rid}.transition`, requested: r.transition, effective: "instant", source: "capability-fallback", reason: `renderer "${renderer.id}" draws only ${renderer.emphasisTransitions.join(", ")} transitions` });
        r.transition = "instant";
      }
    }
  }
  if (renderer) {
    for (const [rid, r] of Object.entries(emphasis)) {
      if (!renderer.emphasisClasses.includes(r.class)) {
        report.push({ path: `presentation.emphasis.${rid}`, requested: clone(r), effective: undefined, source: "capability-drop", reason: `renderer "${renderer.id}" cannot draw ${r.class} emphasis` });
        delete emphasis[rid];
      }
    }
  }
  const usableBindings: Record<string, BindingSpec> = {};
  const produced = (trigger: string) => trigger === "clock.unitEnd" || !renderer?.triggers || renderer.triggers.some((t) => (t.endsWith(".*") ? trigger.startsWith(t.slice(0, -1)) : trigger === t));
  for (const [bid, b] of Object.entries(bindings)) {
    const wanted = triggerCapabilities(b.trigger);
    // A trigger nothing produces can never fire: inactive, and never counted as a way to reach an action (05 §5).
    if (!produced(b.trigger)) report.push({ path: `interaction.bindings.${bid}`, requested: b, effective: undefined, source: "inactive", reason: `no producer: renderer "${renderer!.id}" produces no "${b.trigger}" trigger` });
    else if (wanted.length && !wanted.some((c) => caps[c] === true)) report.push({ path: `interaction.bindings.${bid}`, requested: b, effective: undefined, source: "capability-drop", reason: `trigger "${b.trigger}" needs ${wanted.join(" or ")}, which device "${device.metadata.id}" lacks` });
    else usableBindings[bid] = clone(b);
  }
  fail();

  // 7. Accessibility on the actual device: every required action is reachable in every state of the
  // progression (O12), and also by a visible control, so no key, switch or tap zone is the only way (O9).
  const dev = device.metadata.id;
  // r3-spec 02 §6: under controls-only, a shortcut (not an on-screen control) never starts playback; it is left out, reported.
  const playbackStart = spec.interaction?.playbackStart ?? "controls-only";
  if (spec.interaction?.playbackStart === undefined) defaulted("interaction.playbackStart", playbackStart, "only the on-screen control starts playback unless shortcuts are allowed (r3-spec 02 §6)");
  if (playbackStart === "controls-only") {
    for (const [bid, b] of Object.entries(usableBindings)) {
      if (b.action !== "playback.resume" || isControl(b)) continue;
      report.push({ path: `interaction.bindings.${bid}`, requested: clone(b), effective: undefined, source: "inactive", reason: `interaction.playbackStart is controls-only: ${b.trigger} does not start playback; the on-screen control does` });
      delete usableBindings[bid];
    }
  }
  if (!statesOf(auto).every((s) => reaches(usableBindings, "nav.previous", s))) issues.push({ stage: "accessibility", source: src, path: "/spec/interaction/bindings", message: `no backward path is reachable with the inputs of device "${dev}"` });
  for (const [rid, r] of Object.entries(emphasis)) {
    const c = renderer?.textContrast?.(r.style);
    if (c && c.ratio < MIN_TEXT_CONTRAST) {
      issues.push({ stage: "accessibility", source: src, path: `/spec/presentation/emphasis/${rid}/style`, message: `text contrast ${c.ratio.toFixed(2)}:1 in theme "${c.theme}" is below ${MIN_TEXT_CONTRAST}:1 (WCAG 1.4.3); ${r.target} text must stay legible` });
    }
  }
  if (auto && !reaches(usableBindings, "playback.pause", "playing")) issues.push({ stage: "accessibility", source: src, path: "/spec/interaction/bindings", message: `pause is not reachable with the inputs of device "${dev}"` });
  if (auto && !reaches(usableBindings, "playback.resume", "paused")) issues.push({ stage: "accessibility", source: src, path: "/spec/interaction/bindings", message: `resume is not reachable with the inputs of device "${dev}"` });
  if (!reaches(usableBindings, "nav.return", auto ? "paused" : "manual")) issues.push({ stage: "accessibility", source: src, path: "/spec/interaction/bindings", message: `no way back from an excursion (nav.return) is reachable with the inputs of device "${dev}"` });
  if (!reaches(usableBindings, "nav.next", "manual")) issues.push({ stage: "accessibility", source: src, path: "/spec/interaction/bindings", message: `no forward step is reachable with the inputs of device "${dev}"` });
  for (const [action, state, what] of requirements(auto)) {
    if (!reaches(usableBindings, action, state, isControl)) issues.push({ stage: "accessibility", source: src, path: "/spec/interaction/bindings", message: `${what} (${action}, ${state}) has no on-screen control on device "${dev}": keys, switches and tap zones may not be the only way (ADR-012)` });
  }
  fail();

  // 8. Effective configuration, hashes and report.
  if (layout!.ref !== spec.presentation!.layout) {
    for (const [k, v] of Object.entries(withDefaults(layout!.def, layout!.ref.params))) if (!(layout!.ref.params && k in layout!.ref.params)) defaulted(`presentation.layout.params.${k}`, v, layout!.def.params[k]!.doc);
  } else {
    for (const [k, s] of Object.entries(layout!.def.params)) if (!(layout!.ref.params && k in layout!.ref.params)) defaulted(`presentation.layout.params.${k}`, s.default, s.doc);
  }
  for (const [k, s] of Object.entries(timing!.def.params)) if (!(timing!.ref.params && k in timing!.ref.params)) defaulted(`timing.params.${k}`, s.default, s.doc);
  const layoutParams = withDefaults(layout!.def, layout!.ref.params);
  // R3.1b (F-AUD-16, r15): "center" never centred the pane, it drew it after the text; it is accepted as an alias.
  if (layout!.def.name === "layout.focus-panel" && layoutParams.panelPosition === "center") {
    layoutParams.panelPosition = "after";
    report.push({ path: "presentation.layout.params.panelPosition", requested: "center", effective: "after", source: "alias", reason: "\"center\" draws the focal pane after the text, so it is the alias of \"after\" (placement in R3.3)" });
  }
  // R3.2b (r3-spec 04 §2): the advancement policy, independent of the focus and of manual navigation. Its unit defaults
  // to the navigation step (a derived default, reported), which keeps what legacy automatic presets traversed.
  const adv = spec.progression?.advance ?? {};
  const advance: AdvancePolicy = { unit: adv.unit ?? spec.navigation!.step!, count: adv.count ?? 1, stopAt: adv.stopAt ?? "none" };
  if (adv.unit === undefined) defaulted("progression.advance.unit", advance.unit, "derived default: the navigation step");
  if (adv.count === undefined) defaulted("progression.advance.count", 1, "one unit per plan");
  if (adv.stopAt === undefined) defaulted("progression.advance.stopAt", "none", "continue across chapters (r18)");
  const automatic = spec.progression?.automatic ?? "enabled";
  if (spec.progression?.automatic === undefined) defaulted("progression.automatic", automatic, "absence never means disabled (O21 A1)");

  // R3.3: the regions. The layout policy that executes supplies the template; explicit fields are laid over it.
  const askedRegions = spec.presentation?.regions ?? {};
  const regionsUsable = !renderer || renderer.regions !== undefined;
  if (!regionsUsable) for (const [rid, r] of Object.entries(askedRegions)) for (const [k, v] of Object.entries(r)) report.push({ path: `presentation.regions.${rid}.${k}`, requested: clone(v), effective: undefined, source: "capability-drop", reason: `renderer "${renderer!.id}" draws its layouts only, not configured regions` });
  const resolvedRegions = resolveRegions({ policy: layout!.def.name, params: layoutParams, askedParams: layout!.ref.params ?? {}, requested: regionsUsable ? askedRegions : {}, emphasis: Object.keys(emphasis).sort(), contextIncludesFocus: context.includeFocus });
  for (const x of resolvedRegions.problems) issues.push({ stage: "semantic", source: src, path: `/spec/${x.path.replace(/\./g, "/")}`, message: x.message });
  report.push(...resolvedRegions.notes);
  fail();

  const effective: EffectiveConfiguration = {
    apiVersion: API_VERSION,
    kind: "EffectiveReadingMode",
    metadata: { id: leaf.metadata.id, name: leaf.metadata.name ?? leaf.metadata.id },
    resolvedFrom: { modes: chain.map((d) => d.metadata.id), preferences: prefs?.metadata.id ?? null, interface: profile?.metadata.id ?? null, device: device.metadata.id, renderer: renderer?.id ?? null, regions: renderer?.regions ?? null },
    spec: {
      selection: { focusUnit, count },
      context,
      presentation: {
        layout: { policy: layout!.def.name, version: layout!.def.version, params: layoutParams },
        typography,
        emphasis,
        regions: resolvedRegions.regions,
      },
      navigation: { step: spec.navigation!.step! },
      interaction: { bindings: usableBindings, playbackStart },
      timing: { policy: timing!.def.name, version: timing!.def.version, params: withDefaults(timing!.def, timing!.ref.params), automatic: Boolean(timing!.def.automatic) },
      progression: { automatic, advance },
    },
  };
  report.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  // Hash, then freeze: the effective configuration can no longer drift from its hash.
  const effectiveHash = await canonicalHash(effective);
  return deepFreeze({
    effective,
    effectiveHash,
    requestedHash: await canonicalHash({ modes: chain, preferences: prefs ?? null, interface: profile ?? null }),
    engine: {
      core: CORE_ENGINE_VERSION,
      schema: API_VERSION,
      renderer: renderer ? `${renderer.id}@${renderer.version}` : null,
      policies: Object.fromEntries([layout!.def, timing!.def].map((d) => {
        const key = `${d.name}@${d.version}`;
        return [key, (d.slot === "layout" && renderer ? renderer.layouts[key] : d.implementation) ?? "unbound"];
      })),
    },
    report: report.map((r) => ({ ...r, status: STATUS_OF[r.source] })),
  });
}

const paginated = (e: EffectiveConfiguration): boolean =>
  e.spec.presentation.regions ? shownRegions(e.spec.presentation.regions).some(([, r]) => r.flow === "paginated") : e.spec.presentation.layout.policy === "layout.paginated";

/** The engine-facing view of an effective configuration (M2's ModeConfig). */
export function toModeConfig(e: EffectiveConfiguration): ModeConfig {
  const { timing: _timing, progression: _progression, navigation: _navigation, interaction: _interaction, ...presented } = e.spec;
  return {
    id: e.metadata.id,
    presentationKey: `presentation:${fnv1a64(canonicalJson(presented))}`,
    focus: { layer: e.spec.selection.focusUnit, count: e.spec.selection.count },
    context: { ...e.spec.context },
    navigation: { step: e.spec.navigation.step },
    bindings: clone(e.spec.interaction.bindings),
    timing: { policy: e.spec.timing.policy, version: e.spec.timing.version, params: clone(e.spec.timing.params) },
    // R3.2b: absent when the timing policy cannot drive automatic progression (no capability, r3-spec 02 §2).
    ...(e.spec.timing.automatic ? { progression: { automatic: e.spec.progression.automatic, advance: { ...e.spec.progression.advance } } } : {}),
    // r3-spec 04 §4: a paginated layout's required exposure is assessed against the computed page map.
    // R3.3: without a paginated region, against the visible extents the region renderer measures. A configuration from
    // before R3.3 names no regions; a renderer that measures nothing leaves coverage unassessed.
    // A region renderer measures its pages too: what a page holds is not proof that the page is on screen.
    ...(e.resolvedFrom.regions ? { coverage: "extents" as const, ...(paginated(e) ? { paginated: true as const } : {}) } : paginated(e) ? { coverage: "pages" as const } : {}),
  };
}

/** Portable export: RFC 8785 canonical JSON, so re-import is byte-identical and order-independent. */
export function exportDocument(doc: unknown): string {
  return canonicalJson(doc);
}
