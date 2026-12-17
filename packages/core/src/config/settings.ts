/**
 * The settings registry (R3.2a; r3-spec 03 §1, O25 §4). One typed entry per setting path, generated from the policy
 * registry and the typography table, so a newly registered policy parameter is a setting without any change to the
 * composition engine. A facet is a label for grouping, partial presets and reset; nothing branches on it.
 *
 * Path grammar:
 *   plain       `focus.unit`, `typography.fontSizePx`
 *   keyed map   `interaction.bindings.<id>`, `emphasis.<id>` (one entry per id; the value is a literal object)
 *   policy-keyed `layout[<policy>@<version>].<param>` and `timing[<policy>@<version>].<param>`, plus the reference's own
 *               `.requires` and `.fallback`. Parameters belong to the policy they were written for; those of a policy
 *               that is not selected are retained in the request and reported inactive (policy-keyed retention).
 *
 * Limits (03 §1): values are literals only (no conditionals, no arithmetic); an unregistered path is an error; a path
 * is registered only with an executing implementation or an honest `reserved` / `retained` status.
 */
import { REGION_FIELDS } from "./regions.js";
import { CONTEXT_DIRECTIONS } from "../state/types.js";
import { KNOWN_LAYERS, type ParamSpec, type PolicyDefinition, PolicyRegistry, TYPOGRAPHY } from "./policies.js";

/** Grouping labels (03 §1). Not composition dimensions. */
export const FACETS = ["focus", "context", "layout", "regions", "typography", "emphasis", "navigation", "interaction", "timing", "progression"] as const;
export type Facet = (typeof FACETS)[number];

/**
 * What the engine does with a registered setting (O25 §7):
 * - `executed`: has an execution meaning in this engine (its effect may still depend on content, device or state);
 * - `retained`: accepted, stored and reported, awaiting the semantic implementation of a later increment; never
 *   claimed to execute;
 * - `reserved`: named but not implemented; never executed (the inline magnifier).
 * Conditional inactivity (a parameter of an unselected policy) and capability fallbacks are decided at resolution.
 */
export type RegistryStatus = "executed" | "retained" | "reserved";

export type SettingType =
  | { kind: "layer" }
  | { kind: "integer"; min: number; max: number }
  | { kind: "number"; min: number; max: number }
  | { kind: "enum"; values: readonly string[] }
  | { kind: "string" }
  | { kind: "boolean" }
  /** A list of ids (the emphasis rules of a region). */
  | { kind: "list" }
  | { kind: "policy"; slot: PolicyDefinition["slot"] }
  /** A literal object validated structurally by the document schema and semantically by the resolver. */
  | { kind: "object"; of: "binding" | "emphasisRule" | "policyRef" | "capabilities" };

export interface SettingDef {
  /** Concrete path, or a pattern ending in `.*` for keyed maps. */
  path: string;
  facet: Facet;
  /** Who may set it: a composition (preset, fragment, session), a person's persistent preferences, or both. */
  scope: "composition" | "person" | "both";
  type: SettingType;
  /** Literal default; absent with `required` when a preset must give it, or with `derivedFrom`. */
  default?: unknown;
  /** A declared derived default: the value of another path (03 §1). */
  derivedFrom?: string;
  required?: boolean;
  /** Paths whose meaning this one depends on (direct; closure computed by `dependsOn`). Used for independence. */
  deps: readonly string[];
  /** Capabilities always needed (beyond the policy's own). */
  requires?: Record<string, string | boolean>;
  status: RegistryStatus;
  /** For policy-keyed entries: the owning policy, `<name>@<version>`. */
  policy?: string;
  /** Whether a fallback of this setting changes an experimental variable (research refusal, R3.5). */
  substantive: boolean;
  doc: string;
}

const typeOf = (p: ParamSpec): SettingType =>
  p.type === "enum" ? { kind: "enum", values: p.values } : { kind: p.type, min: p.min, max: p.max };

/** Policy parameters a person may set (ADR-013: text width; the reading speed). Everything else is composition. */
const PERSON_PARAMS = new Set(["maxLineLengthCh", "wpm", "sentencePauseMs", "paragraphPauseMs", "pacing"]);

function build(policies: PolicyRegistry): SettingDef[] {
  const out: SettingDef[] = [
    { path: "focus.unit", facet: "focus", scope: "composition", type: { kind: "layer" }, required: true, deps: [], status: "executed", substantive: true, doc: "Layer kind of the focal unit" },
    { path: "focus.count", facet: "focus", scope: "composition", type: { kind: "integer", min: 1, max: 64 }, default: 1, deps: ["focus.unit"], status: "executed", substantive: true, doc: "Number of consecutive focal units, from the one at the reading position (implementation bound). Movement is unchanged: see navigation.step and progression.advance" },
    { path: "context.layer", facet: "context", scope: "composition", type: { kind: "layer" }, derivedFrom: "focus.unit", deps: ["focus.unit"], status: "executed", substantive: true, doc: "Layer kind of the context; defaults to the focus unit" },
    { path: "context.before", facet: "context", scope: "both", type: { kind: "integer", min: 0, max: 64 }, default: 0, deps: ["context.layer"], status: "executed", substantive: true, doc: "Context units before the focus (implementation bound)" },
    { path: "context.after", facet: "context", scope: "both", type: { kind: "integer", min: 0, max: 64 }, default: 0, deps: ["context.layer"], status: "executed", substantive: true, doc: "Context units after the focus (implementation bound)" },
    { path: "context.direction", facet: "context", scope: "composition", type: { kind: "enum", values: CONTEXT_DIRECTIONS }, default: "around", deps: ["context.layer", "focus.unit"], status: "executed", substantive: true, doc: "Which side of the focus the context covers: both, only previous text, or only upcoming text" },
    { path: "context.includeFocus", facet: "context", scope: "composition", type: { kind: "boolean" }, default: true, deps: ["focus.unit"], status: "executed", substantive: true, doc: "Whether the context scope contains the focus itself" },
    { path: "layout.policy", facet: "layout", scope: "composition", type: { kind: "policy", slot: "layout" }, required: true, deps: [], status: "executed", substantive: true, doc: "Layout policy, <name>@<version>" },
    { path: "emphasis.*", facet: "emphasis", scope: "composition", type: { kind: "object", of: "emphasisRule" }, deps: ["layout.policy"], status: "executed", substantive: true, doc: "Emphasis rules by id (ADR-009); the renderer may drop a class it cannot draw or resolve a transition" },
    // R3.2b: manual navigation only. Automatic advancement has its own unit (progression.advance.unit), derived from it.
    { path: "navigation.step", facet: "navigation", scope: "composition", type: { kind: "layer" }, required: true, deps: [], status: "executed", substantive: true, doc: "Step of manual navigation (Next, Previous). The default of the automatic advancement unit" },
    { path: "interaction.bindings.*", facet: "interaction", scope: "both", type: { kind: "object", of: "binding" }, deps: ["timing.policy", "navigation.step", "interaction.playbackStart"], status: "executed", substantive: false, doc: "Input bindings by id. Playback bindings belong to the progression facet. Reachability is predicted by the resolver, not observed" },
    { path: "interaction.playbackStart", facet: "interaction", scope: "composition", type: { kind: "enum", values: ["controls-only", "controls-and-shortcuts"] }, default: "controls-only", deps: [], status: "executed", substantive: false, doc: "Whether shortcuts may start playback, or only the on-screen control (U13). Stage two gives legacy manual presets controls-only and legacy paced presets controls-and-shortcuts" },
    { path: "timing.policy", facet: "timing", scope: "composition", type: { kind: "policy", slot: "timing" }, required: true, deps: [], status: "executed", substantive: true, doc: "Duration policy, <name>@<version>. Legacy timing.manual@1 and timing.wpm@1 execute as timing.wpm@2 (upgrader stage two)" },
    // O21 A1: the one field for the configured mechanism. Executed from R3.2b.
    { path: "progression.automatic", facet: "progression", scope: "composition", type: { kind: "enum", values: ["enabled", "disabled"] }, default: "enabled", deps: ["timing.policy"], status: "executed", substantive: true, doc: "Whether automatic progression is available (Play). Disabled is an explicit choice; absence never means disabled (O21 A1). Retained pacing is kept either way" },
    { path: "progression.advance.unit", facet: "progression", scope: "composition", type: { kind: "layer" }, derivedFrom: "navigation.step", deps: ["navigation.step", "timing.policy"], status: "executed", substantive: true, doc: "Layer kind of one automatic advance; defaults to the navigation step. Independent of the focus unit and of the manual step (r3-spec 04 §2)" },
    { path: "progression.advance.count", facet: "progression", scope: "composition", type: { kind: "integer", min: 1, max: 16 }, default: 1, deps: ["progression.advance.unit"], status: "executed", substantive: true, doc: "Units of progression.advance.unit per automatic advance" },
    { path: "progression.advance.stopAt", facet: "progression", scope: "composition", type: { kind: "enum", values: ["none", "chapter"] }, default: "none", deps: ["progression.advance.unit"], status: "executed", substantive: true, doc: "Where automatic progression pauses by itself, besides the document end" },
  ];
  for (const [k, t] of Object.entries(TYPOGRAPHY)) {
    out.push({ path: `typography.${k}`, facet: "typography", scope: "both", type: t.type === "string" ? { kind: "string" } : typeOf(t as ParamSpec), default: t.default, deps: ["layout.policy"], status: "executed", substantive: true, doc: t.doc });
  }
  // R3.3: each field of each region is its own setting; `*` is the region id.
  for (const f of REGION_FIELDS) {
    out.push({ path: `regions.*.${f.field}`, facet: "regions", scope: "composition", type: f.type, deps: ["layout.policy"], status: "executed", substantive: true, doc: f.doc });
  }
  for (const def of policies.all()) {
    const slot = def.slot;
    const key = `${def.name}@${def.version}`;
    const status: RegistryStatus = def.status === "reserved" ? "reserved" : "executed";
    for (const [k, p] of Object.entries(def.params)) {
      if (k === "requires" || k === "fallback") throw new Error(`parameter name "${k}" of ${key} collides with a policy-reference field`);
      out.push({ path: `${slot}[${key}].${k}`, facet: slot, scope: PERSON_PARAMS.has(k) ? "both" : "composition", type: typeOf(p), default: p.default, deps: [`${slot}.policy`], status, policy: key, substantive: true, doc: p.doc });
    }
    out.push({ path: `${slot}[${key}].requires`, facet: slot, scope: "composition", type: { kind: "object", of: "capabilities" }, deps: [`${slot}.policy`], status, policy: key, substantive: false, doc: "Capabilities this reference requires in addition to the policy's own" });
    out.push({ path: `${slot}[${key}].fallback`, facet: slot, scope: "composition", type: { kind: "object", of: "policyRef" }, deps: [`${slot}.policy`], status, policy: key, substantive: true, doc: "Declared fallback when the policy cannot execute here (a policy reference, or \"error\")" });
  }
  return out;
}

const KEY = /^[A-Za-z0-9_-]{1,64}$/;

/** A parsed path: the registry entry it matches and, for keyed maps, the key. */
export interface PathMatch { def: SettingDef; key?: string }

export class SettingsRegistry {
  readonly policies: PolicyRegistry;
  private readonly exact = new Map<string, SettingDef>();
  private readonly maps: SettingDef[] = [];
  /** Per-region settings by field: `regions.<id>.<field>`. */
  private readonly regions = new Map<string, SettingDef>();
  constructor(policies: PolicyRegistry = new PolicyRegistry()) {
    this.policies = policies;
    for (const d of build(policies)) {
      if (d.path.startsWith("regions.*.")) this.regions.set(d.path.slice("regions.*.".length), d);
      else if (d.path.endsWith(".*")) this.maps.push(d);
      else this.exact.set(d.path, d);
    }
  }
  /** Every entry, patterns included. */
  all(): SettingDef[] {
    return [...this.exact.values(), ...this.maps, ...this.regions.values()];
  }
  /** Every concrete (non-pattern) path. */
  concrete(): string[] {
    return [...this.exact.keys()];
  }
  match(path: string): PathMatch | undefined {
    const d = this.exact.get(path);
    if (d) return { def: d };
    const region = parseRegionPath(path);
    if (region) {
      const def = this.regions.get(region.field);
      return def ? { def, key: region.id } : undefined;
    }
    for (const m of this.maps) {
      const prefix = m.path.slice(0, -1);
      if (path.startsWith(prefix) && KEY.test(path.slice(prefix.length))) return { def: m, key: path.slice(prefix.length) };
    }
    return undefined;
  }
  /**
   * Facet of a path. Bindings are the one value-dependent case: a clock-driven or playback binding belongs to
   * progression (as in ADR-011), any other to interaction.
   */
  facetOf(path: string, value?: unknown): Facet | undefined {
    const m = this.match(path);
    if (!m) return undefined;
    if (m.def.path === "interaction.bindings.*" && value && typeof value === "object") {
      const b = value as { trigger?: string; action?: string };
      if (b.trigger?.startsWith("clock.") || b.action?.startsWith("playback.")) return "progression";
    }
    return m.def.facet;
  }
  /** Transitive dependency closure of a path's declared dependencies (direct, transitive and derived). */
  dependsOn(path: string): Set<string> {
    const out = new Set<string>();
    const walk = (p: string) => {
      const m = this.match(p);
      for (const d of [...(m?.def.deps ?? []), ...(m?.def.derivedFrom ? [m.def.derivedFrom] : [])]) {
        if (out.has(d)) continue;
        out.add(d);
        walk(d);
      }
    };
    walk(path);
    return out;
  }
  /**
   * **Declared resolution independence** (O27 E): distinct paths, neither in the other's declared dependency closure.
   * It says that setting one does not change how the other is stored or resolved. It does **not** establish storage
   * independence (two paths may share a stored object) or **execution** independence (two settings may interact in
   * behaviour without a declared dependency); those are established by execution tests, not by this predicate.
   * Dependencies are declared conservatively where settings intentionally interact (03 §3, O25 §6).
   */
  independent(a: string, b: string): boolean {
    return a !== b && !this.dependsOn(a).has(b) && !this.dependsOn(b).has(a);
  }
  /** Problems with a value for a path, or [] (null is always allowed: it removes the value, back to the layer below). */
  check(path: string, value: unknown, scope: "composition" | "person"): string[] {
    const m = this.match(path);
    if (!m) return [`unregistered setting "${path}"`];
    if (value === null) return [];
    const def = m.def;
    if (def.scope !== "both" && def.scope !== scope) return [`"${path}" cannot be set by ${scope === "person" ? "personal preferences" : "a composition"}`];
    const t = def.type;
    switch (t.kind) {
      case "layer": return typeof value === "string" && /^[a-z][a-z0-9-]*$/.test(value) ? [] : ["must be a layer kind"];
      case "integer":
      case "number":
        if (typeof value !== "number" || !Number.isFinite(value) || (t.kind === "integer" && !Number.isInteger(value))) return [`must be ${t.kind === "integer" ? "an integer" : "a number"}`];
        return value < t.min || value > t.max ? [`must be within [${t.min}, ${t.max}] (got ${value})`] : [];
      case "enum": return t.values.includes(value as string) ? [] : [`must be one of ${t.values.join(", ")}`];
      case "list": return Array.isArray(value) && value.length <= 32 && value.every((v) => typeof v === "string" && KEY.test(v)) && new Set(value).size === value.length ? [] : ["must be a list of distinct ids"];
      case "boolean": return typeof value === "boolean" ? [] : ["must be true or false"];
      case "string": return typeof value === "string" && value.length > 0 ? [] : ["must be a non-empty string"];
      case "policy": {
        const [name, version] = String(value).split("@");
        const p = typeof value === "string" && name && version ? this.policies.get(name, version) : undefined;
        return p && p.slot === t.slot ? [] : [`unknown ${t.slot} policy "${String(value)}"`];
      }
      case "object":
        if (t.of === "policyRef" && value === "error") return [];
        return typeof value === "object" && !Array.isArray(value) ? [] : ["must be an object"];
    }
  }
}

/** `layout.paginated@1` → { name, version }. */
export const splitPolicy = (v: string): { name: string; version: string } => {
  const i = v.lastIndexOf("@");
  return { name: v.slice(0, i), version: v.slice(i + 1) };
};
/** The policy-keyed path of a parameter: `layout[layout.paginated@1].maxLineLengthCh`. */
export const policyPath = (slot: string, policy: string, param: string) => `${slot}[${policy}].${param}`;
/** Parse a policy-keyed path, or null. */
export const parsePolicyPath = (path: string): { slot: string; policy: string; param: string } | null => {
  const m = /^(layout|timing)\[([^\]]+)\]\.(.+)$/.exec(path);
  return m ? { slot: m[1]!, policy: m[2]!, param: m[3]! } : null;
};
/** Parse `regions.<id>.<field>`, or null. */
export const parseRegionPath = (path: string): { id: string; field: string } | null => {
  const m = /^regions\.([a-z][a-z0-9-]{0,31})\.(.+)$/.exec(path);
  return m ? { id: m[1]!, field: m[2]! } : null;
};
export const LAYERS: readonly string[] = KNOWN_LAYERS;
