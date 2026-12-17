/**
 * JSON Schema (draft 2020-12) for the v0alpha2 documents (R3.2a): the envelope only. Setting paths and values are
 * checked by the settings registry (`SettingsRegistry.check`), which knows every registered path, type and scope.
 */
import { Ajv2020 } from "ajv/dist/2020.js";
import { type ConfigIssue } from "./resolve.js";
import { FACETS, type SettingsRegistry } from "./settings.js";

export const API_VERSION_V2 = "reading.local/v0alpha2";
/** Schema id of a stored composition (03 §3). */
export const COMPOSITION_SCHEMA = "reading.local/v0alpha2/composition";

const id = { type: "string", pattern: "^[a-z][a-z0-9-]{0,63}$" };
const digest = { type: "string", pattern: "^[0-9a-f]{64}$" };
const settings = { type: "object", propertyNames: { type: "string", minLength: 1, maxLength: 200 } };
const meta = (extra: Record<string, unknown> = {}) => ({
  type: "object", additionalProperties: false, required: ["id"],
  properties: {
    id, name: { type: "string" }, description: { type: "string" },
    upgradedFrom: { type: "object", additionalProperties: false, required: ["apiVersion", "kind", "digest"], properties: { apiVersion: { type: "string" }, kind: { type: "string" }, digest } },
    ...extra,
  },
});
const envelope = (kind: string, spec: Record<string, unknown>) => ({
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object", additionalProperties: false, required: ["apiVersion", "kind", "metadata", "spec"],
  properties: { apiVersion: { const: API_VERSION_V2 }, kind: { const: kind }, metadata: meta(), spec },
});

export const readingPresetSchema = envelope("ReadingPreset", { type: "object", additionalProperties: false, required: ["settings"], properties: { extends: id, settings } });
export const presetFragmentSchema = envelope("PresetFragment", { type: "object", additionalProperties: false, required: ["settings"], properties: { replaces: { type: "array", uniqueItems: true, items: { enum: [...FACETS] } }, settings } });
export const preferenceSetSchema = envelope("PreferenceSet", { type: "object", additionalProperties: false, required: ["settings"], properties: { settings } });
export const readingCompositionSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object", additionalProperties: false, required: ["schema", "base", "fragments", "set"],
  properties: {
    schema: { const: COMPOSITION_SCHEMA },
    base: { type: "object", additionalProperties: false, required: ["preset", "digest"], properties: { preset: id, digest } },
    fragments: { type: "array", items: { type: "object", additionalProperties: false, required: ["id", "digest"], properties: { id: { type: "string", minLength: 1 }, digest, omitFacets: { type: "array", uniqueItems: true, items: { enum: [...FACETS] } } } } },
    set: settings,
    research: { type: "object", additionalProperties: false, required: ["locks"], properties: { locks: settings } },
  },
};

const ajv = new Ajv2020({ allErrors: true, strict: true });
const V = {
  ReadingPreset: ajv.compile(readingPresetSchema),
  PresetFragment: ajv.compile(presetFragmentSchema),
  PreferenceSet: ajv.compile(preferenceSetSchema),
  ReadingComposition: ajv.compile(readingCompositionSchema),
};
export type V2Kind = keyof typeof V;

/**
 * Envelope and setting problems of a v0alpha2 document, or []. Settings are checked against the registry for the
 * scope of the document: a preset, fragment or composition is `composition` scope, a preference set `person`.
 */
export function checkV2(kind: V2Kind, doc: unknown, registry: SettingsRegistry, source: string): ConfigIssue[] {
  const validate = V[kind];
  if (!validate(doc)) {
    return (validate.errors ?? []).map((e) => ({
      stage: "schema", source, path: e.instancePath || "/",
      message: e.keyword === "additionalProperties" ? `unknown property "${String((e.params as Record<string, unknown>).additionalProperty)}"` : (e.message ?? "invalid"),
    }));
  }
  const scope = kind === "PreferenceSet" ? "person" : "composition";
  const maps: Array<[string, Record<string, unknown>]> = kind === "ReadingComposition"
    ? [["/set", (doc as { set: Record<string, unknown> }).set], ["/research/locks", (doc as { research?: { locks: Record<string, unknown> } }).research?.locks ?? {}]]
    : [["/spec/settings", (doc as { spec: { settings: Record<string, unknown> } }).spec.settings]];
  const issues: ConfigIssue[] = [];
  for (const [where, s] of maps) {
    for (const [p, v] of Object.entries(s)) {
      // A null clears a lower layer in presets and fragments; a session modification or a lock is never null.
      const nullable = kind === "ReadingPreset" || kind === "PresetFragment";
      if (v === null && !nullable) issues.push({ stage: "schema", source, path: `${where}/${p}`, message: "must not be null" });
      for (const m of registry.check(p, v, scope)) issues.push({ stage: "schema", source, path: `${where}/${p}`, message: m });
    }
  }
  return issues;
}
