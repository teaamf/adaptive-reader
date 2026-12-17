/**
 * Upgrader stage two (R3.2b; O21 A1, O25 §5, r3-spec 02 §2, 04 §7): the legacy v0alpha1 timing policies are mapped to
 * the R3.2b representation, once, by this one pure function, applied by the resolver to the composed modes before
 * preferences. Upgraded v0alpha2 presets keep the stored legacy policy (their faithful upgrade, for provenance) and are
 * lowered into the same resolver, so a legacy document, its upgrade and a native timing.wpm@2 preset reach execution
 * through one path (O27 A). The original documents are never changed: replay of v3 history uses the frozen closure.
 *
 * - `timing.manual@1` is **manual reading**, not disabled progression: automatic progression is enabled with intent idle,
 *   the pacing defaults of `timing.wpm@2` are retained, and only the on-screen control starts playback
 *   (`interaction.playbackStart: controls-only`). Missing pacing parameters never imply disablement.
 * - `timing.wpm@1` keeps its speed, sentence pause and pacing (as `scheduling`); shortcuts keep starting playback
 *   (`controls-and-shortcuts`, U13). Its `clock.unitEnd` binding is superseded by the advancement plan: the binding's
 *   granularity, when given, becomes the advancement unit; otherwise the unit follows the navigation step, as before.
 *   A clock binding that could never have advanced (bound to another action, at an unresolvable granularity, or never
 *   while playing) is refused, as R3.1b refused it (R3-F5).
 */
import type { BindingSpec, ModeSpec } from "./resolve.js";

export const LEGACY_TIMING: readonly string[] = ["timing.manual@1", "timing.wpm@1"];

export interface StageTwoNote { path: string; requested: unknown; effective: unknown; reason: string }
export interface StageTwoIssue { binding: string; path: string; message: string }

const clone = <T>(v: T): T => structuredClone(v);

/** Pure. `knownLayer` decides whether a clock binding's granularity can be resolved. */
export function stageTwo(spec: ModeSpec, knownLayer: (k: string) => boolean): { spec: ModeSpec; notes: StageTwoNote[]; issues: StageTwoIssue[] } {
  const t = spec.timing;
  if (!t || !LEGACY_TIMING.includes(`${t.policy}@${t.version}`)) return { spec, notes: [], issues: [] };
  const out = clone(spec);
  const notes: StageTwoNote[] = [];
  const issues: StageTwoIssue[] = [];
  const legacy = `${t.policy}@${t.version}`;
  const interaction = { ...(out.interaction ?? {}) };
  const progression = { ...(out.progression ?? {}) };
  if (progression.automatic === undefined) {
    progression.automatic = "enabled"; // O21 A1: absence never means disabled
    notes.push({ path: "progression.automatic", requested: undefined, effective: "enabled", reason: "upgrader stage two (O21 A1): a legacy document that does not say otherwise has automatic progression enabled; absence never means disabled" });
  }
  if (legacy === "timing.manual@1") {
    out.timing = { policy: "timing.wpm", version: "2", ...(t.requires ? { requires: clone(t.requires) } : {}) };
    if (interaction.playbackStart === undefined) {
      interaction.playbackStart = "controls-only";
      notes.push({ path: "interaction.playbackStart", requested: undefined, effective: "controls-only", reason: "upgrader stage two (U13): in a legacy manual preset only the on-screen control starts playback, so no shortcut the reader used for stepping starts it" });
    }
    notes.push({ path: "timing", requested: legacy, effective: "timing.wpm@2", reason: "upgrader stage two (O21 A1): manual reading is idle intent with automatic progression enabled; the pacing defaults of timing.wpm@2 are retained (conventions, not evidence-based values) and only the on-screen control starts playback" });
  } else {
    const params: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(t.params ?? {})) params[k === "pacing" ? "scheduling" : k] = clone(v);
    out.timing = { policy: "timing.wpm", version: "2", ...(Object.keys(params).length ? { params } : {}), ...(t.requires ? { requires: clone(t.requires) } : {}) };
    if (interaction.playbackStart === undefined) {
      interaction.playbackStart = "controls-and-shortcuts";
      notes.push({ path: "interaction.playbackStart", requested: undefined, effective: "controls-and-shortcuts", reason: "upgrader stage two (U13): a legacy paced preset keeps starting playback from its shortcuts as before" });
    }
    const bindings: Record<string, BindingSpec> = { ...(interaction.bindings ?? {}) };
    const units = new Set<string>();
    for (const [bid, b] of Object.entries(bindings)) {
      if (b.trigger !== "clock.unitEnd") continue;
      const p = `/spec/interaction/bindings/${bid}`;
      if (b.action !== "nav.next") issues.push({ binding: bid, path: `${p}/action`, message: `clock.unitEnd must be bound to nav.next, not ${b.action}: the timeline can only advance` });
      const g = (b.payload as { granularity?: unknown } | undefined)?.granularity;
      if (g !== undefined && !(typeof g === "string" && knownLayer(g))) issues.push({ binding: bid, path: `${p}/action/payload/granularity`, message: `the clock's step granularity "${String(g)}" cannot be resolved` });
      else if (typeof g === "string") units.add(g);
      if (b.when && !b.when.includes("playing")) issues.push({ binding: bid, path: `${p}/when`, message: "clock.unitEnd is bound only outside playing, so the legacy timeline could never advance" });
      delete bindings[bid];
      notes.push({ path: `interaction.bindings.${bid}`, requested: clone(b), effective: undefined, reason: "upgrader stage two (r3-spec 04 §7): the clock binding is superseded by the advancement plan, whose transition the scheduler dispatches; the binding is kept only in v3 replay" });
    }
    if (units.size > 1) issues.push({ binding: "", path: "/spec/interaction/bindings", message: `clock.unitEnd bindings advance by different units (${[...units].sort().join(", ")})` });
    const unit = [...units][0];
    if (unit !== undefined && progression.advance?.unit === undefined) progression.advance = { ...(progression.advance ?? {}), unit };
    interaction.bindings = bindings;
    const kept = [legacy === "timing.wpm@1" && t.params && "pacing" in t.params ? "pacing → scheduling" : null].filter(Boolean);
    notes.push({ path: "timing", requested: legacy, effective: "timing.wpm@2", reason: `upgrader stage two: the speed now times the advancement interval (words starting in it), not the focus unit (r3-spec 04 §1)${kept.length ? `; ${kept.join(", ")}` : ""}` });
  }
  out.interaction = interaction;
  out.progression = progression;
  return { spec: out, notes, issues };
}
