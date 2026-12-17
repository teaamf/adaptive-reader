/**
 * The advancement plan (R3.2b; r3-spec 04 §2–§4, O20 §6, O21 A2): a **pure, versioned** function of the reading state,
 * the active configuration and the recorded computed facts. It decides what one automatic advancement traverses and for
 * how long, independently of the visual focus, the emphasis target and manual navigation.
 *
 *   p₀ = progress; p₁ = start of the unit `count` steps after `unitIndexAt(p₀)` (or the document end), cut at the next
 *   chapter with `stopAt: chapter`, and at the end of the visible page when the layout is paginated (coverage, §4).
 *   I = [p₀, p₁). N(I) = words whose **start** lies in I (start-inclusion: adjacent intervals partition the words).
 *   d(I) = 60 000·N/R + Σ delays at sentence and paragraph ends inside I   (`timing.wpm@2`, rate `base+delays`)
 *   dwell = max(d, minDwell, minDwellMs), minDwell = 60 000/R whenever I holds readable text (positive exposure for
 *   continuation fragments and zero-word units), else 0.
 *
 * The plan key is a content key of these fields: equal inputs give equal keys. It is **not** an execution identity;
 * generations are allocated by the scheduler each time a plan is scheduled (04 §2). The key is a non-cryptographic
 * 64-bit FNV-1a digest of the canonical JSON; replay recomputes the whole plan and compares it, not only the key.
 */
import { indexOf } from "../content/canonicalize.js";
import { canonicalJson } from "../hash.js";
import type { Span } from "../segmentation/layers.js";
import type { ModeConfig, ReadingContext, ReadingState } from "../state/types.js";
import { unitIndexAt } from "../state/units.js";

/**
 * /2 (O28 §6–§7): `presentation` identifies everything of the configuration except its timing, progression, navigation
 * and input settings, and a layout without measured extents is `unassessed`, not "complete".
 * /3 (R3.3, O28 §7): page facts name the page layer they came from, and a plan over regions is assessed against the
 * measured visible extents, recorded as the covered run it relied on.
 */
export const PLAN_SCHEMA = "advancement-plan/3";
export const TIMING_POLICY = "timing.wpm@2";

/** Parameters of `timing.wpm@2` (defaults are the policy registry's). */
export interface WpmV2Params {
  wpm: number;
  sentencePauseMs: number;
  paragraphPauseMs: number;
  minDwellMs: number;
  rate: "base+delays" | "normalised-average";
  scheduling: "presentation" | "clock";
}
export const WPM_V2_DEFAULTS: WpmV2Params = { wpm: 250, sentencePauseMs: 0, paragraphPauseMs: 0, minDwellMs: 0, rate: "base+delays", scheduling: "presentation" };

/** Computed facts a plan depends on (layout-dependent, so recorded for replay). */
export interface PlanFacts {
  /** The page holding p₀ and the following ones the plan needs (`count` + 1 at most), or null when not used. */
  pages: Array<[number, number]> | null;
  /** The computed page layer (`spansHash`) the pages were taken from, or null when no pages were used. */
  pageLayer: string | null;
  /** The continuous text visible from p₀, over all shown regions together (the union rule, 04 §4), or null when not used. */
  visible: [number, number] | null;
}

export interface DurationParts {
  /** 60 000·N/R. */
  base: number;
  delays: Array<{ kind: "sentence" | "paragraph"; at: number; ms: number }>;
  /** The structural minimum (one basis unit) when I holds readable text, else 0. */
  minDwell: number;
  /** Present only when a floor (structural or `minDwellMs`) lengthened the dwell: the floor that applied. */
  dwellFloor?: number;
}

export interface AdvancementPlan {
  schema: typeof PLAN_SCHEMA;
  timing: typeof TIMING_POLICY;
  configuration: string;
  /** The effective configuration the plan was made under, when known. */
  effectiveHash: string | null;
  /** What the configuration presents (`ModeConfig.presentationKey`), or null when unknown. Two plans may share elapsed dwell only when it is known and equal. */
  presentation: string | null;
  origin: number;
  policy: { unit: string; count: number; stopAt: "none" | "chapter" };
  /** Destination, or null at the document end (`edge: "end"`) and while coverage is unestablished. */
  to: number | null;
  edge: "end" | null;
  /** I = [p₀, p₁), code points, half-open. */
  interval: [number, number];
  basis: { kind: "words"; countRule: "start"; quantity: number };
  /** Whether I holds readable (non-white-space) text. */
  readable: boolean;
  /** All readable content of I (no declared skips exist). */
  requiredExposure: Array<[number, number]>;
  rate: WpmV2Params["rate"];
  wpm: number;
  durationParts: DurationParts;
  /** The dwell: how long I stays presented, uninhibited, before the plan fires. */
  dwellMs: number;
  scheduling: WpmV2Params["scheduling"];
  coverage: {
    /**
     * complete: the interval lies on the computed page. subdivided: cut at the end of that page. unestablished: the page
     * map is not available yet (inhibits). unassessed: this layout has no measured extent, so nothing is claimed about
     * whether the interval is fully visible (a renderer without regions). uncovered: the regions were measured and none
     * shows the text at p₀, so an advance would pass over unseen text; playback pauses instead.
     */
    status: "complete" | "subdivided" | "unestablished" | "unassessed" | "uncovered";
    at?: number;
    /** What the coverage was assessed against, or null when it was not assessed. */
    assessedBy: "page-map" | "visible-extents" | null;
  };
  facts: PlanFacts;
}

export type PlanResult = { plan: AdvancementPlan; key: string } | { unavailable: string; code: UnavailableCode };
export type UnavailableCode = "unknown-configuration" | "no-capability" | "disabled" | "no-duration-policy" | "layer-unavailable" | "end-of-document";

/** The `timing.wpm@2` parameters of a mode, or null when its timing policy is not `timing.wpm@2`. */
export function wpmV2(mode: ModeConfig | undefined): WpmV2Params | null {
  const t = mode?.timing;
  if (!t || t.policy !== "timing.wpm" || t.version !== "2") return null;
  return { ...WPM_V2_DEFAULTS, ...(t.params as Partial<WpmV2Params>) };
}

const textOf = (ctx: ReadingContext, a: number, b: number): string => {
  const idx = indexOf(ctx.doc);
  return idx.text.slice(idx.toU16(Math.max(0, Math.min(a, idx.cpLength))), idx.toU16(Math.max(0, Math.min(b, idx.cpLength))));
};

/** Words whose start lies in [a, b) (start-inclusion). */
export function wordsStartingIn(words: readonly Span[], a: number, b: number): number {
  let n = 0;
  for (let i = Math.max(0, unitIndexAt(words, a)); i < words.length && words[i]!.start < b; i++) if (words[i]!.start >= a) n++;
  return n;
}

/** `timing.wpm@2` duration of an interval (04 §3). Pure; used by the planner and by replay. */
export function intervalDuration(ctx: ReadingContext, interval: [number, number], p: WpmV2Params): { parts: DurationParts; dwellMs: number; quantity: number; readable: boolean } {
  const [a, b] = interval;
  const words = ctx.layers.word?.spans ?? [];
  const quantity = wordsStartingIn(words, a, b);
  const readable = b > a && /\S/u.test(textOf(ctx, a, b));
  const base = (60_000 * quantity) / p.wpm;
  const delays: DurationParts["delays"] = [];
  if (p.rate === "base+delays") {
    // A boundary is inside I when its end e satisfies a < e ≤ b.
    const ends = (kind: "sentence" | "paragraph", ms: number) => {
      const spans = ctx.layers[kind]?.spans;
      if (!spans || ms <= 0) return;
      for (let i = Math.max(0, unitIndexAt(spans, a)); i < spans.length && spans[i]!.start < b; i++) {
        const e = spans[i]!.end;
        if (e > a && e <= b) delays.push({ kind, at: e, ms });
      }
    };
    ends("sentence", p.sentencePauseMs);
    ends("paragraph", p.paragraphPauseMs);
  }
  const d = base + delays.reduce((s, x) => s + x.ms, 0);
  const minDwell = readable ? 60_000 / p.wpm : 0;
  const floor = Math.max(minDwell, p.minDwellMs);
  const dwellMs = Math.max(d, floor);
  const parts: DurationParts = { base, delays, minDwell };
  if (dwellMs > d) parts.dwellFloor = floor;
  return { parts, dwellMs, quantity, readable };
}

/** 64-bit FNV-1a of a string, as 16 hex digits (a content key, not a security hash). */
export function fnv1a64(s: string): string {
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < s.length; i++) {
    h ^= BigInt(s.charCodeAt(i));
    h = (h * prime) & mask;
  }
  return h.toString(16).padStart(16, "0");
}

export const planKey = (plan: AdvancementPlan): string => `plan:${fnv1a64(canonicalJson(plan))}`;

/**
 * Whether `b` may keep the dwell already elapsed under `a` (04 §5, O28 §6): the same presentation of the same interval,
 * differing only in rate (speed, pauses, floor, rate policy). An equal interval is not enough: a font, emphasis or layout
 * change leaves the interval equal but shows something new, and an unknown presentation proves nothing, so both supersede.
 */
export function rateOnlyChange(a: AdvancementPlan, b: AdvancementPlan): boolean {
  if (a.presentation === null || a.presentation !== b.presentation) return false;
  const strip = (p: AdvancementPlan) => canonicalJson({ ...p, wpm: 0, rate: "", durationParts: null, dwellMs: 0, effectiveHash: null });
  return strip(a) === strip(b);
}

/** The part of a dwell completed at `at`. One definition for the scheduler and replay, so they agree exactly. */
export const completedFraction = (startedAt: number, dwellMs: number, at: number): number => Math.max(0, Math.min(1, (at - startedAt) / Math.max(dwellMs, 1e-9)));

/** Where a continued dwell of `dwellMs` would have started, when `fraction` of it was complete at `at`. */
export const continuedStart = (at: number, fraction: number, dwellMs: number): number => at - fraction * dwellMs;

/**
 * The continuous run of visible text from `p0`: the union of `visible` (any region may supply the next part), extended
 * over text in which no word starts. Words are the unit of required exposure, so the run ends at a word start, inside a
 * word that is cut, or at the end of the document. With `pages`, it is not extended over the start of a page: a page may
 * hold only a separator or the rest of a word (O15). `[p0, p0]` when nothing at p₀ is visible.
 */
export function coveredRun(ctx: ReadingContext, visible: ReadonlyArray<readonly [number, number]>, p0: number, pages: readonly Span[] = []): [number, number] {
  const words = ctx.layers.word?.spans ?? [];
  const end = indexOf(ctx.doc).cpLength;
  const nextWord = (p: number): number => {
    let lo = 0;
    let hi = words.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (words[m]!.start >= p) hi = m;
      else lo = m + 1;
    }
    // Inside a word, also at p₀ itself (O29 §3): the rest of that word must be shown before the next one can continue the run.
    if (lo > 0 && words[lo - 1]!.end > p) return p;
    const next = lo < words.length ? words[lo]!.start : end;
    const page = pages.find((q) => (p === p0 ? q.start > p : q.start >= p));
    return page ? Math.min(next, page.start) : next;
  };
  let at = p0;
  for (const [a, b] of [...visible].sort((x, y) => x[0] - y[0])) {
    if (b <= at) continue;
    if (a > at && a > nextWord(at)) break;
    at = b;
  }
  return [p0, at === p0 ? p0 : nextWord(at)];
}

/**
 * The plan from the current state (04 §2). `facts` replaces the context's page map (replay passes the recorded facts);
 * live callers omit it. The excursion stack is ignored: automatic progression never runs inside an excursion.
 */
export function planAdvance(ctx: ReadingContext, state: ReadingState, facts?: PlanFacts): PlanResult {
  const mode = ctx.modes[state.activeConfiguration];
  if (!mode) return { unavailable: `configuration "${state.activeConfiguration}" is unknown`, code: "unknown-configuration" };
  if (!mode.progression) return { unavailable: "the active configuration has no automatic progression capability", code: "no-capability" };
  if (mode.progression.automatic === "disabled") return { unavailable: "automatic progression is disabled in the active configuration", code: "disabled" };
  const params = wpmV2(mode);
  if (!params) return { unavailable: `the timing policy ${mode.timing?.policy ?? "(none)"}@${mode.timing?.version ?? "?"} cannot time automatic progression`, code: "no-duration-policy" };
  const { unit, count, stopAt } = mode.progression.advance;
  const end = indexOf(ctx.doc).cpLength;
  const p0 = state.progress.start;
  if (!/\S/u.test(textOf(ctx, p0, end))) return { unavailable: "the reading position is at the end of the document", code: "end-of-document" };
  const paginated = mode.coverage === "pages" || mode.paginated === true;
  const pageSource = facts ? facts.pages?.map(([s, e]) => ({ start: s, end: e })) ?? null : ctx.layers.page?.spans ?? null;
  const needsPages = paginated || unit === "page";
  const pageLayer = needsPages ? (facts ? facts.pageLayer : ctx.layers.page?.spansHash ?? null) : null;
  // Extents measured for another position or presentation say nothing about this one.
  const measured = ctx.extents && ctx.extents.origin === p0 && ctx.extents.presentation === (mode.presentationKey ?? null) ? ctx.extents : null;
  const visible = mode.coverage !== "extents" ? null : facts ? facts.visible : measured ? coveredRun(ctx, measured.visible, p0, mode.paginated ? ctx.layers.page?.spans : undefined) : null;
  const base = {
    schema: PLAN_SCHEMA, timing: TIMING_POLICY, configuration: state.activeConfiguration, effectiveHash: mode.effectiveHash ?? null, presentation: mode.presentationKey ?? null,
    origin: p0, policy: { unit, count, stopAt }, rate: params.rate, wpm: params.wpm, scheduling: params.scheduling,
  } as const;
  /** A plan that cannot advance: nothing traversed, no dwell. */
  const held = (coverage: AdvancementPlan["coverage"]): PlanResult => {
    const plan: AdvancementPlan = {
      ...base, policy: { ...base.policy }, to: null, edge: null, interval: [p0, p0], basis: { kind: "words", countRule: "start", quantity: 0 }, readable: false,
      requiredExposure: [], durationParts: { base: 0, delays: [], minDwell: 0 }, dwellMs: 0, coverage, facts: { pages: null, pageLayer: null, visible },
    };
    return { plan, key: planKey(plan) };
  };
  if (mode.coverage === "extents" && !visible) return held({ status: "unestablished", assessedBy: "visible-extents" });
  if (visible && visible[1] <= p0) return held({ status: "uncovered", assessedBy: "visible-extents" });
  if (needsPages && !pageSource) {
    // The page map is not computed yet (first layout, or a switch to a paginated layout): the plan cannot be assessed.
    // Not part of availability (02 §2): Play records intent and waits; the scheduler raises exposure-unestablished.
    if (!paginated) return { unavailable: `layer "${unit}" is not available`, code: "layer-unavailable" };
    return held({ status: "unestablished", assessedBy: "page-map" });
  }
  // The page window the plan uses (recorded as a computed fact): the page holding p₀ and the next `count` pages.
  let window: Span[] | null = null;
  if (needsPages && pageSource) {
    const i = unitIndexAt(pageSource, p0);
    window = i < 0 ? [] : pageSource.slice(i, i + count + 1);
  }
  const units = unit === "page" ? window : ctx.layers[unit as keyof typeof ctx.layers]?.spans;
  if (!units || units.length === 0) return { unavailable: `layer "${unit}" is not available`, code: "layer-unavailable" };
  const i = unitIndexAt(units, p0);
  let to: number | null = i + count < units.length ? units[i + count]!.start : null;
  let edge: "end" | null = to === null ? "end" : null;
  let p1 = to ?? end;
  if (stopAt === "chapter") {
    const chapters = ctx.layers.chapter?.spans ?? [];
    const next = chapters.find((c) => c.start > p0 && c.start < p1);
    if (next) {
      p1 = to = next.start;
      edge = null;
    }
  }
  let coverage: AdvancementPlan["coverage"] = { status: "unassessed", assessedBy: null };
  if (mode.coverage === "pages" && window) {
    const page = window[0];
    // P3-12: an origin on no page of the map was not assessed; it is unestablished, never "complete".
    coverage = page ? { status: "complete", assessedBy: "page-map" } : { status: "unestablished", assessedBy: "page-map" };
    if (page && p1 > page.end && page.end > p0) {
      // 04 §4 default `subdivide`: the plan ends at the end of the visible page; the remainder is the next plan's origin.
      p1 = to = page.end;
      edge = null;
      coverage = { status: "subdivided", at: page.end, assessedBy: "page-map" };
    }
  }
  if (visible) {
    coverage = { status: "complete", assessedBy: "visible-extents" };
    if (p1 > visible[1]) {
      // The same default, `subdivide`, for what the regions together show.
      p1 = to = visible[1];
      edge = null;
      coverage = { status: "subdivided", at: visible[1], assessedBy: "visible-extents" };
    }
  }
  const { parts, dwellMs, quantity, readable } = intervalDuration(ctx, [p0, p1], params);
  const plan: AdvancementPlan = {
    ...base, policy: { ...base.policy }, to, edge, interval: [p0, p1], basis: { kind: "words", countRule: "start", quantity }, readable,
    requiredExposure: readable ? [[p0, p1]] : [], durationParts: parts, dwellMs, coverage,
    facts: { pages: window ? window.map((s) => [s.start, s.end] as [number, number]) : null, pageLayer: window ? pageLayer : null, visible },
  };
  return { plan, key: planKey(plan) };
}
