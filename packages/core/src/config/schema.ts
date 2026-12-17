/**
 * JSON Schema (draft 2020-12) for configuration documents: structure only.
 * Registry lookups, parameter ranges, references and capabilities are
 * checked by TypeScript code after this passes (ADR-007).
 */
export const API_VERSION = "reading.local/v0alpha1";

const id = { type: "string", pattern: "^[a-z][a-z0-9-]{0,63}$" };
const layerKind = { type: "string", pattern: "^[a-z][a-z0-9-]*$" };
import { REGION_FIELDS } from "./regions.js";

const policyName = { type: "string", pattern: "^[a-z]+(\\.[a-z][a-z0-9-]*)+$" };
const metadata = {
  type: "object",
  additionalProperties: false,
  required: ["id"],
  properties: { id, name: { type: "string" }, description: { type: "string" } },
};

const defs = {
  policyRef: {
    type: "object",
    additionalProperties: false,
    required: ["policy", "version"],
    properties: {
      policy: policyName,
      version: { type: "string", pattern: "^[0-9]+$" },
      params: { type: "object" },
      requires: { type: "object", additionalProperties: { anyOf: [{ type: "string" }, { type: "boolean" }] } },
      fallback: { oneOf: [{ $ref: "#/$defs/policyRef" }, { const: "error" }] },
    },
  },
  typography: {
    type: "object",
    additionalProperties: false,
    properties: {
      fontFamily: { type: "string", minLength: 1 },
      fontSizePx: { type: "number" },
      lineHeight: { type: "number" },
      letterSpacingEm: { type: "number" },
      wordSpacingEm: { type: "number" },
    },
  },
  emphasisRule: {
    type: "object",
    additionalProperties: false,
    required: ["target", "class", "style"],
    properties: {
      target: { enum: ["focus", "context", "rest", "advancement"] },
      class: { enum: ["paint", "metric", "layout"] },
      transition: { enum: ["instant", "animated"] },
      style: {
        type: "object",
        additionalProperties: false,
        properties: {
          background: { type: "string" },
          color: { type: "string" },
          opacity: { type: "number" },
          underline: { type: "boolean" },
          weight: { type: "integer" },
          scale: { type: "number" },
        },
      },
    },
  },
  binding: {
    type: "object",
    additionalProperties: false,
    required: ["trigger", "action"],
    properties: {
      trigger: { type: "string" },
      action: { type: "string" },
      payload: { type: "object" },
      // Playback states in which the binding applies (ADR-012); all of them when absent.
      when: { type: "array", minItems: 1, uniqueItems: true, items: { enum: ["manual", "playing", "paused"] } },
    },
  },
  bindings: { type: "object", additionalProperties: { $ref: "#/$defs/binding" } },
  context: {
    type: "object",
    additionalProperties: false,
    properties: { layer: layerKind, before: { type: "integer", minimum: 0 }, after: { type: "integer", minimum: 0 }, direction: { enum: ["around", "previous", "upcoming"] }, includeFocus: { type: "boolean" } },
  },
};

/** One region: the registry's field definitions (regions.ts) as JSON Schema, so both checks have one source. */
const fieldSchema = (t: (typeof REGION_FIELDS)[number]["type"]): Record<string, unknown> =>
  t.kind === "enum" ? { enum: [...t.values] } : t.kind === "list" ? { type: "array", uniqueItems: true, items: { type: "string" } } : t.kind === "string" ? { type: "string", minLength: 1 } : { type: t.kind, minimum: t.min, maximum: t.max };
const regionSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    ...Object.fromEntries(REGION_FIELDS.filter((f) => !f.field.startsWith("typography.")).map((f) => [f.field, fieldSchema(f.type)])),
    typography: { type: "object", additionalProperties: false, properties: Object.fromEntries(REGION_FIELDS.filter((f) => f.field.startsWith("typography.")).map((f) => [f.field.slice("typography.".length), fieldSchema(f.type)])) },
  },
};

export const readingModeSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://reading.local/schema/v0alpha1/reading-mode.json",
  type: "object",
  additionalProperties: false,
  required: ["apiVersion", "kind", "metadata", "spec"],
  $defs: defs,
  properties: {
    apiVersion: { const: API_VERSION },
    kind: { const: "ReadingMode" },
    metadata,
    spec: {
      type: "object",
      additionalProperties: false,
      properties: {
        extends: id,
        selection: {
          type: "object",
          additionalProperties: false,
          properties: { focusUnit: layerKind, count: { type: "integer", minimum: 1 } },
        },
        context: { $ref: "#/$defs/context" },
        presentation: {
          type: "object",
          additionalProperties: false,
          properties: {
            layout: { $ref: "#/$defs/policyRef" },
            typography: { $ref: "#/$defs/typography" },
            emphasis: { type: "object", additionalProperties: { $ref: "#/$defs/emphasisRule" } },
            // R3.3: written by lowering a composition. Field values are checked by the settings registry's own definitions.
            regions: { type: "object", propertyNames: { pattern: "^[a-z][a-z0-9-]{0,31}$" }, additionalProperties: regionSchema },
          },
        },
        navigation: { type: "object", additionalProperties: false, properties: { step: layerKind } },
        interaction: {
          type: "object",
          additionalProperties: false,
          // R3.2b (r3-spec 02 §6): whether shortcuts (not only on-screen controls) may start playback from `paused`.
          properties: { bindings: { $ref: "#/$defs/bindings" }, playbackStart: { enum: ["controls-only", "controls-and-shortcuts"] } },
        },
        timing: { $ref: "#/$defs/policyRef" },
        // R3.2b (r3-spec 02 §2, 04 §2): the automatic-progression mechanism and the advancement policy. Written by
        // lowering a v0alpha2 composition; absent in legacy documents, whose timing policy is mapped (stage two).
        progression: {
          type: "object",
          additionalProperties: false,
          properties: {
            automatic: { enum: ["enabled", "disabled"] },
            advance: {
              type: "object",
              additionalProperties: false,
              properties: { unit: layerKind, count: { type: "integer", minimum: 1, maximum: 16 }, stopAt: { enum: ["none", "chapter"] } },
            },
          },
        },
      },
    },
  },
} as const;

/** Preferences may change only these parts of a mode (and are re-validated after merging). */
export const preferenceLayerSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://reading.local/schema/v0alpha1/preference-layer.json",
  type: "object",
  additionalProperties: false,
  required: ["apiVersion", "kind", "metadata", "spec"],
  $defs: defs,
  properties: {
    apiVersion: { const: API_VERSION },
    kind: { const: "PreferenceLayer" },
    metadata,
    spec: {
      type: "object",
      additionalProperties: false,
      properties: {
        context: { type: "object", additionalProperties: false, properties: { before: { type: "integer", minimum: 0 }, after: { type: "integer", minimum: 0 } } },
        presentation: {
          type: "object",
          additionalProperties: false,
          properties: {
            typography: { $ref: "#/$defs/typography" },
            // ADR-013: a reader may set the text width, and no other layout parameter, never the layout policy.
            // The merged result is checked against the policy's declared range like any mode's.
            layout: { type: "object", additionalProperties: false, properties: { params: { type: "object", additionalProperties: false, properties: { maxLineLengthCh: { type: "integer" } } } } },
          },
        },
        interaction: { type: "object", additionalProperties: false, properties: { bindings: { $ref: "#/$defs/bindings" } } },
        timing: { type: "object", additionalProperties: false, properties: { params: { type: "object" } } },
      },
    },
  },
} as const;

/** ADR-012: the inputs shared by every mode (gestures, keys, on-screen controls), mapped to registered actions. */
export const interfaceProfileSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://reading.local/schema/v0alpha1/interface-profile.json",
  type: "object",
  additionalProperties: false,
  required: ["apiVersion", "kind", "metadata", "spec"],
  $defs: defs,
  properties: {
    apiVersion: { const: API_VERSION },
    kind: { const: "InterfaceProfile" },
    metadata,
    spec: {
      type: "object",
      additionalProperties: false,
      required: ["bindings"],
      properties: { bindings: { $ref: "#/$defs/bindings" } },
    },
  },
} as const;

export const CAPABILITY_KEYS = ["display.refresh", "animation", "input.pointer", "input.keyboard", "input.switch", "audio.tts"] as const;

export const deviceProfileSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://reading.local/schema/v0alpha1/device-profile.json",
  type: "object",
  additionalProperties: false,
  required: ["apiVersion", "kind", "metadata", "spec"],
  properties: {
    apiVersion: { const: API_VERSION },
    kind: { const: "DeviceProfile" },
    metadata,
    spec: {
      type: "object",
      additionalProperties: false,
      required: ["capabilities"],
      properties: {
        capabilities: {
          type: "object",
          additionalProperties: false,
          required: [...CAPABILITY_KEYS],
          properties: {
            "display.refresh": { enum: ["fast", "slow"] },
            animation: { type: "boolean" },
            "input.pointer": { type: "boolean" },
            "input.keyboard": { type: "boolean" },
            "input.switch": { type: "boolean" },
            "audio.tts": { type: "boolean" },
          },
        },
      },
    },
  },
} as const;
