/**
 * Replay of `advancement-plan/2` (R3.2b, engine 0.7.0, commit c1654ac; O29 §2, ADR-010). An adapter, not a second engine:
 * a /2 plan is a /3 plan over a page map or over nothing measured, without the two facts /3 added (the identity of the page
 * layer and the covered run). Everything else of those journals (reducer, evidence, composition) has the same version.
 *
 * Used by replay only. What pins it is not this file but the exports in fixtures/history-v4-plan2/, captured from that
 * commit: if a later plan revision changes how pages or unmeasured layouts are planned, they stop replaying, and the
 * planner they need must then be kept here instead of being derived.
 */
import type { ReadingContext, ReadingState } from "../state/types.js";
import { type AdvancementPlan, planAdvance, type PlanFacts, planKey, type PlanResult } from "../timing/plan.js";

export const PLAN_SCHEMA_V2 = "advancement-plan/2";

/** The /2 plan of a replayed state. `facts` are a /2 record's: its pages only. */
export function planAdvanceV2(ctx: ReadingContext, state: ReadingState, facts?: Pick<PlanFacts, "pages">): PlanResult {
  const r = planAdvance(ctx, state, { pages: facts?.pages ?? null, pageLayer: null, visible: null });
  if ("unavailable" in r) return r;
  const plan = { ...r.plan, schema: PLAN_SCHEMA_V2, facts: { pages: r.plan.facts.pages } } as unknown as AdvancementPlan;
  return { plan, key: planKey(plan) };
}
