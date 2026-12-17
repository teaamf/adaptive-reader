// FROZEN v3 semantics closure (R3.1a, r3-spec 06 §1A; O20 r19, O21 U7): everything needed to replay
// `action-journal/3` under its original interpretation, isolated from the live engine that R3 will change.
// Imports outside this folder are limited to modules R3 does not change in behaviour (anchors, segmentation,
// content and hash types/functions) and type-only imports. Do not edit: pinned in FROZEN.sha256.
export { replayJournal as replayJournalV3, digest as digestV3, actionEntries as actionEntriesV3, type Journal as JournalV3, type ReplayOptions as ReplayOptionsV3, type ReplayResult as ReplayResultV3, type StateDigest as StateDigestV3 } from "./state/session.js";
export { reduce as reduceV3 } from "./state/reducer.js";
export { deriveFocus as deriveFocusV3 } from "./state/selectors.js";
export { unitDurationMs as unitDurationMsV3 } from "./timing/pacer.js";
export { ActionRegistry as ActionRegistryV3 } from "./state/actions.js";
export { toModeConfig as toModeConfigV1, compositionId as compositionIdV1 } from "./config/v1.js";
import type { ModeConfig } from "./state/types.js";
import { toModeConfig } from "./config/v1.js";
import type { EffectiveConfiguration } from "../../config/resolve.js";

/** Effective hash → v1 mode configuration, for replaying a v3 journal with its manifest's configurations. */
export const manifestModesV3 = (configurations: Record<string, { effective: EffectiveConfiguration }>): Record<string, ModeConfig> =>
  Object.fromEntries(Object.entries(configurations).map(([h, c]) => [h, { ...toModeConfig(c.effective), effectiveHash: h }]));
