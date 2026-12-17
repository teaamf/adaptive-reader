/**
 * Policy registry (ADR-006/007): every policy a configuration may name, with
 * its parameter specs (ranges and documented defaults) and intrinsic
 * capability requirements. Implementations (layout engines, pacers) attach in
 * M4/M5; configuration only ever references these names.
 */
export interface NumberParam {
  type: "number" | "integer";
  min: number;
  max: number;
  default: number;
  doc: string;
}
export interface EnumParam {
  type: "enum";
  values: readonly string[];
  default: string;
  doc: string;
}
export type ParamSpec = NumberParam | EnumParam;

export interface PolicyDefinition {
  slot: "layout" | "timing";
  name: string;
  version: string;
  params: Record<string, ParamSpec>;
  /** Capabilities the policy always needs, in addition to any the configuration declares. */
  requires: Record<string, string | boolean>;
  /**
   * For timing policies: whether the policy can drive automatic progression. From R3.2b (r3-spec 02 §2) this is the
   * duration side of the automatic-progression *capability*; whether progression is enabled is `progression.automatic`.
   */
  automatic?: boolean;
  /** ADR-009 emphasis class of the layout itself. */
  emphasisClass?: "paint" | "metric" | "layout";
  /** Version of the code that executes this policy; "unbound" until a renderer/pacer registers one. */
  implementation?: string;
  /** `reserved`: named so configurations can refer to it, but not implemented; never executed (R3.1b). */
  status?: "reserved";
}

const P: PolicyDefinition[] = [
  {
    slot: "layout", name: "layout.paginated", version: "1", emphasisClass: "paint", requires: {},
    params: {
      maxLineLengthCh: { type: "integer", min: 20, max: 120, default: 66, doc: "Maximum line length in characters" },
      marginsEm: { type: "number", min: 0, max: 6, default: 2, doc: "Page margins in em" },
    },
  },
  {
    slot: "layout", name: "layout.focus-panel", version: "1", emphasisClass: "layout", requires: {},
    params: {
      panelScale: { type: "number", min: 1, max: 4, default: 2, doc: "Magnification of the focal pane relative to body text" },
      panelPosition: { type: "enum", values: ["top", "after", "center"], default: "top", doc: "Where the focal pane sits: above the text, or after it (\"center\" is an alias of \"after\")" },
      maxLineLengthCh: { type: "integer", min: 20, max: 120, default: 66, doc: "Line length of the stable context text" },
    },
  },
  {
    slot: "layout", name: "layout.inline-magnify", version: "1", emphasisClass: "layout", status: "reserved", // F-AUD-6: not implemented
    requires: { "display.refresh": "fast" },
    params: {
      scale: { type: "number", min: 1, max: 3, default: 1.6, doc: "Inline enlargement of the focal unit (reflows text)" },
      maxLineLengthCh: { type: "integer", min: 20, max: 120, default: 66, doc: "Maximum line length in characters" },
    },
  },
  { slot: "timing", name: "timing.manual", version: "1", automatic: false, requires: {}, params: {}, implementation: "core-pacer-0.1.0" },
  {
    slot: "timing", name: "timing.wpm", version: "1", automatic: true, requires: {}, implementation: "core-pacer-0.1.0",
    params: {
      // 30–1200 spans far more than the 10× adjustment range the project requires (ADR-008).
      wpm: { type: "integer", min: 30, max: 1200, default: 250, doc: "Words per minute" },
      sentencePauseMs: { type: "integer", min: 0, max: 3000, default: 0, doc: "Extra pause at sentence ends (calibratable; no evidence-based default)" },
      pacing: { type: "enum", values: ["presentation", "clock"], default: "presentation", doc: "presentation: a unit's time starts when the renderer has presented it, so a slow renderer slows reading and nothing is skipped; clock: keep the target timeline even if units are replaced before being presented" },
    },
  },
  {
    // R3.2b (r3-spec 04 §3, O20 §6, r11): the duration of an advancement plan's traversed interval, whatever the focus.
    // Defaults are conventions, not evidence-based values (O21 A1): 250 wpm is v1's default; pauses and floors are 0.
    slot: "timing", name: "timing.wpm", version: "2", automatic: true, requires: {}, implementation: "core-scheduler-0.2.0",
    params: {
      wpm: { type: "integer", min: 30, max: 1200, default: 250, doc: "Words per minute before pauses: the base duration of an advancement interval is 60 000 × N(words starting in it) / wpm" },
      sentencePauseMs: { type: "integer", min: 0, max: 3000, default: 0, doc: "Delay added when an interval ends a sentence (calibratable; no evidence-based default)" },
      paragraphPauseMs: { type: "integer", min: 0, max: 5000, default: 0, doc: "Delay added when an interval ends a paragraph (calibratable; no evidence-based default)" },
      minDwellMs: { type: "integer", min: 0, max: 10000, default: 0, doc: "Configurable floor on every interval's dwell, on top of the structural one-word minimum; a floor that lengthens a plan is recorded" },
      rate: { type: "enum", values: ["base+delays", "normalised-average"], default: "base+delays", doc: "base+delays (default): words per minute before pauses. normalised-average (experimental): identity weights only, so it is the base rate without delays; no other weights exist" },
      scheduling: { type: "enum", values: ["presentation", "clock"], default: "presentation", doc: "presentation (default): an interval's dwell starts at the acknowledgement of its presentation generation; clock (experimental): it starts when the plan is scheduled, and superseded or late presentations are recorded" },
    },
  },
];

export const TYPOGRAPHY: Record<string, NumberParam | { type: "string"; default: string; doc: string }> = {
  fontFamily: { type: "string", default: "system-ui", doc: "CSS font family" },
  // Ranges deliberately reach beyond the WCAG 1.4.12 levels (line 1.5, letter 0.12em, word 0.16em).
  fontSizePx: { type: "number", min: 12, max: 64, default: 18, doc: "Body font size in CSS px" },
  lineHeight: { type: "number", min: 1, max: 3, default: 1.5, doc: "Unitless line height" },
  letterSpacingEm: { type: "number", min: 0, max: 0.5, default: 0, doc: "Letter spacing in em" },
  wordSpacingEm: { type: "number", min: 0, max: 1, default: 0, doc: "Word spacing in em" },
};

/** Style keys each emphasis class may use (ADR-009). */
export const EMPHASIS_STYLE_KEYS: Record<"paint" | "metric" | "layout", readonly string[]> = {
  paint: ["background", "color", "opacity", "underline"],
  metric: ["background", "color", "opacity", "underline", "weight", "scale"],
  layout: ["background", "color", "opacity", "underline", "weight", "scale"],
};
export const EMPHASIS_RANGES: Record<string, [number, number]> = { opacity: [0.1, 1], weight: [100, 900], scale: [1, 4] };
export const COLOR_TOKEN = /^(accent|accent-2|muted|ink|paper|highlight)$/;

/** Layer kinds a configuration may name. "page" is computed by layout (M4), never persisted. */
export const KNOWN_LAYERS = ["word", "phrase", "sentence", "paragraph", "chapter", "page"] as const;

export class PolicyRegistry {
  private readonly byKey = new Map<string, PolicyDefinition>();
  constructor(defs: readonly PolicyDefinition[] = P) {
    for (const d of defs) this.byKey.set(`${d.name}@${d.version}`, d);
  }
  get(name: string, version: string): PolicyDefinition | undefined {
    return this.byKey.get(`${name}@${version}`);
  }
  all(): PolicyDefinition[] {
    return [...this.byKey.values()];
  }
}
