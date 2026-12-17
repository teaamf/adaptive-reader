/**
 * Emphasis engine for *paint* emphasis (ADR-009) via the CSS Custom Highlight
 * API: arbitrary ranges are styled without touching the DOM, and the spec
 * only permits properties that cannot affect layout.
 */
import { type EffectiveConfiguration, emphasisRegions, type Span } from "@reader/core";
import type { RegionSurface } from "./regions.js";

const PREFIX = "rf-";

export function highlightsSupported(): boolean {
  return typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight !== "undefined";
}

/** CSS for every rule of the active configuration, keyed by rule id. Colour tokens map to CSS variables. */
export function emphasisCss(rules: EffectiveConfiguration["spec"]["presentation"]["emphasis"]): string {
  const out: string[] = [];
  for (const [id, r] of Object.entries(rules)) {
    if (r.class !== "paint") continue; // never reaches here once resolved against DOM_RENDERER
    const decl: string[] = [];
    const s = r.style;
    if (typeof s.background === "string") decl.push(`background-color: var(--rf-${s.background})`);
    if (typeof s.color === "string") decl.push(`color: var(--rf-${s.color})`);
    else if (typeof s.opacity === "number") decl.push(`color: color-mix(in srgb, var(--rf-ink) ${Math.round(s.opacity * 100)}%, transparent)`);
    if (s.underline === true) decl.push("text-decoration: underline");
    out.push(`::highlight(${PREFIX}${id}) { ${decl.join("; ")} }`);
  }
  return out.join("\n");
}

export class EmphasisEngine {
  private names: string[] = [];

  /**
   * Each region draws the rules it lists, over the text it renders (V of that region): focus, context and rest never
   * overlap there. `advancement` is an overlay on top of them (r3-spec 05 §1).
   */
  apply(surfaces: readonly RegionSurface[], config: EffectiveConfiguration, focus: Span | null, context: Span[], advancement: () => Span[]): void {
    this.clear();
    if (!highlightsSupported()) return;
    const parts = surfaces.map((s) => ({ ...s, regions: emphasisRegions(s.rendered, focus, context) }));
    for (const [id, r] of Object.entries(config.spec.presentation.emphasis)) {
      // The resolver drops what this renderer cannot draw; anything else here is a resolver bug.
      if (r.class !== "paint") throw new Error(`emphasis rule "${id}" (${r.class}) reached the paint engine`);
      const ranges: Range[] = [];
      for (const s of parts) {
        if (!s.emphasis.includes(id)) continue;
        const spans = r.target === "advancement" ? emphasisRegions(s.rendered, advancement()[0] ?? null, []).focus : s.regions[r.target];
        for (const x of spans) {
          const range = s.rangeFor(x);
          if (range) ranges.push(range);
        }
      }
      const h = new Highlight(...ranges);
      h.priority = r.target === "advancement" ? 3 : r.target === "focus" ? 2 : r.target === "context" ? 1 : 0;
      CSS.highlights.set(PREFIX + id, h);
      this.names.push(PREFIX + id);
    }
  }

  clear(): void {
    if (!highlightsSupported()) return;
    for (const n of this.names) CSS.highlights.delete(n);
    this.names = [];
  }
}
