/**
 * Playback quantities kept apart (R3.2b; r3-spec 02 §2, §6, O20 §5). Capability, the configured mechanism, retained
 * pacing, intent, inhibitions, availability and the derived interaction state are separate. Everything here is derived
 * from (context, state): nothing is stored except intent (in reading state) and inhibitions (in the session).
 */
import { planAdvance, type PlanResult, type UnavailableCode } from "../timing/plan.js";
import type { Binding, Inhibition, PlaybackStatus, ReadingContext, ReadingState } from "./types.js";

export interface Availability {
  /** The configuration has an executable automatic advancement and duration policy (02 §2). */
  capability: boolean;
  /** `progression.automatic` is enabled (the only field for the mechanism). */
  enabled: boolean;
  /** capability ∧ enabled ∧ a plan is constructible from the origin ∧ the origin is not at the document end. */
  available: boolean;
  /** Why not, when not available. */
  reason: string | null;
  code: UnavailableCode | null;
}

export function availability(ctx: ReadingContext, state: ReadingState): Availability {
  const mode = ctx.modes[state.activeConfiguration];
  const capability = Boolean(mode?.progression) && mode?.timing?.policy === "timing.wpm" && mode?.timing?.version === "2";
  const enabled = mode?.progression?.automatic === "enabled";
  const r: PlanResult = planAdvance(ctx, state);
  if ("unavailable" in r) return { capability, enabled, available: false, reason: r.unavailable, code: r.code };
  return { capability, enabled, available: true, reason: null, code: null };
}

/** The interaction-facing state (02 §6): playing ≡ intent playing; paused ≡ available ∧ idle; manual otherwise. */
export function playbackWhen(ctx: ReadingContext, state: ReadingState): PlaybackStatus {
  if (state.intent === "playing") return "playing";
  return availability(ctx, state).available ? "paused" : "manual";
}

/** True when the binding applies in this derived state (ADR-012). */
export const bindingApplies = (b: Pick<Binding, "when">, status: PlaybackStatus): boolean => !b.when || b.when.includes(status);

/** Inhibitions that prevent Play outright (r5, r6) rather than recording intent and waiting (r1, r14). */
export const REJECTS_PLAY: ReadonlySet<Inhibition["kind"]> = new Set(["hidden", "frozen"]);

/** The reason a system pause gives when availability is lost while playing (02 §4). */
export function lostReason(code: UnavailableCode | null): string {
  switch (code) {
    case "disabled": return "progression-disabled";
    case "end-of-document": return "end-of-document";
    default: return "progression-unavailable";
  }
}
