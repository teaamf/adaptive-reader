/**
 * What this DOM renderer can execute, for configuration resolution. Passing it
 * to `resolveConfiguration` keeps the effective configuration honest: layout
 * policies without an implementation here take their fallback or fail, and
 * emphasis rules outside `emphasisClasses` are dropped and reported.
 */
import type { RendererProfile } from "@reader/core";
import { POINTER_TRIGGERS } from "./input.js";
import { KEY_TRIGGERS } from "./keys.js";
import { LAYOUTS } from "./layouts.js";
import { lowestContrast } from "./theme.js";

export const DOM_RENDERER: RendererProfile = {
  id: "dom",
  version: "0.4.0", // 0.4.0: exact trigger producers and contextual key rules (R3.4); 0.3.0: regions (R3.3)
  layouts: Object.fromEntries(Object.entries(LAYOUTS).map(([k, l]) => [k, l.implementation])),
  regions: "dom-regions-0.1.0",
  // Metric and layout emphasis are not implemented as overlays; only the layout policy may move text.
  emphasisClasses: ["paint"],
  // R3.1b (F-AUD-16): emphasis changes are drawn instantly; an animated transition falls back, reported.
  emphasisTransitions: ["instant"],
  // R3.4 (O29 §9): exactly what the input adapter produces (input.ts, keys.ts), no prefixes. `control.*` triggers are the
  // on-screen controls: the configuration needs one for each required action, and whether a surface actually draws it is
  // checked against the surface (core surfaces.ts), outside the configuration's identity.
  triggers: [...POINTER_TRIGGERS, ...KEY_TRIGGERS, "control.previous", "control.next", "control.playPause", "control.return"],
  textContrast: lowestContrast,
};
