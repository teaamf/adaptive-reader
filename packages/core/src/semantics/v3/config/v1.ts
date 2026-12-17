// FROZEN v3 semantics (R3.1a, r3-spec 06 §1A). Copies of the v1 configuration functions that historical replay
// and old exports depend on, taken verbatim from packages/core/src/config/resolve.ts (toModeConfig, clone) and
// config/compose.ts (DIMENSIONS, isPlainPreset, normalizeComposition, compositionId) at f9b988c.
// Historical note: v1 toModeConfig drops `timing.version` (finding in r3-spec 09 §3); that is preserved here on purpose.
// Do not edit: pinned in FROZEN.sha256.
import { canonicalHash } from "../../../hash.js";
import type { EffectiveConfiguration } from "../../../config/resolve.js";
import type { ModeConfig } from "../state/types.js";

const clone = <T>(v: T): T => structuredClone(v);

export function toModeConfig(e: EffectiveConfiguration): ModeConfig {
  return {
    id: e.metadata.id,
    focus: { layer: e.spec.selection.focusUnit },
    context: { ...e.spec.context },
    navigation: { step: e.spec.navigation.step },
    playback: e.spec.timing.automatic ? "timed" : "manual",
    bindings: clone(e.spec.interaction.bindings),
    timing: { policy: e.spec.timing.policy, params: clone(e.spec.timing.params) },
  };
}

export const DIMENSIONS = ["presentation", "focus", "navigation", "progression"] as const;
export interface Composition { base: string; presentation?: string; focus?: string; navigation?: string; progression?: string }
export const isPlainPreset = (c: Composition): boolean => DIMENSIONS.every((d) => c[d] === undefined);
export function normalizeComposition(c: Composition): Composition {
  const out: Composition = { base: c.base };
  for (const d of DIMENSIONS) if (typeof c[d] === "string" && c[d] !== "") out[d] = c[d];
  return out;
}
export async function compositionId(c: Composition): Promise<string> {
  const n = normalizeComposition(c);
  return isPlainPreset(n) ? n.base : `composed-${(await canonicalHash(n)).slice(0, 12)}`;
}
