/**
 * ADR-005 action registry: a closed core namespace, controlled extensions.
 * Every action declares the position it targets, its side-effect class and a
 * payload validator. Unknown actions and invalid payloads are rejected.
 */
import type { Action, ReadingContext } from "./types.js";

/** What payload validation may ask about: decoupled from a loaded document so configurations can be validated on their own. */
export interface ActionScope {
  hasLayer(kind: string): boolean;
  hasMode(id: string): boolean;
}

export const scopeOf = (ctx: ReadingContext): ActionScope => ({
  hasLayer: (k) => Boolean(ctx.layers[k]),
  hasMode: (id) => Boolean(ctx.modes[id]),
});

export type TargetPosition = "progress" | "excursion" | "focus" | "selection" | "configuration" | "playback";
export type SideEffect = "navigation" | "presentation" | "annotation" | "timing";

export interface ActionDefinition {
  id: string;
  version: number;
  targetPosition: TargetPosition;
  sideEffect: SideEffect;
  a11yLabel: string;
  /**
   * A key held down repeats this action (R3.4 closure, O30 §3). The policy belongs to the action a key is bound to, never to
   * the key: a held key steps on for a movement, but a switch (pause, resume, another configuration) or a return from an
   * excursion happens once per press, whichever key the interface profile binds to it. Absent means once per press.
   */
  repeats?: boolean;
  /** Returns an error message, or null when the payload is valid. */
  validate(payload: Record<string, unknown>, scope: ActionScope): string | null;
}

type FieldSpec = "int" | "layer" | "mode" | "excursionKind" | "string" | "optional-int" | "optional-layer" | "optional-string";

function checkFields(payload: Record<string, unknown>, spec: Record<string, FieldSpec>, scope: ActionScope): string | null {
  for (const key of Object.keys(payload)) if (!(key in spec)) return `unexpected field "${key}"`;
  for (const [key, kind] of Object.entries(spec)) {
    const v = payload[key];
    const optional = kind.startsWith("optional-");
    if (v === undefined) {
      if (optional) continue;
      return `missing field "${key}"`;
    }
    const base = optional ? kind.slice("optional-".length) : kind;
    if (base === "int" && !(Number.isInteger(v) && (v as number) >= 0)) return `"${key}" must be a non-negative integer`;
    if (base === "string" && !(typeof v === "string" && v.length > 0 && v.length <= 128)) return `"${key}" must be a short string`;
    if (base === "layer" && !(typeof v === "string" && scope.hasLayer(v))) return `"${key}" must name an available layer`;
    if (base === "mode" && !(typeof v === "string" && scope.hasMode(v))) return `"${key}" must name a known configuration`;
    if (base === "excursionKind" && !["footnote", "reference", "link", "search"].includes(v as string)) return `"${key}" must be an excursion kind`;
  }
  if ("end" in payload && "start" in payload && (payload.end as number) < (payload.start as number)) return `"end" must not precede "start"`;
  return null;
}

const def = (
  id: string, targetPosition: TargetPosition, sideEffect: SideEffect, a11yLabel: string, spec: Record<string, FieldSpec>, repeats = false,
): ActionDefinition => ({ id, version: 1, targetPosition, sideEffect, a11yLabel, ...(repeats ? { repeats } : {}), validate: (p, scope) => checkFields(p, spec, scope) });

const CORE: ActionDefinition[] = [
  // A step's result (destination or edge) is not part of the request: the journal records it separately
  // (ADR-010 integrity amendment), so a request can never smuggle in a destination (M5-2).
  // R3.2b (r3-spec 04 §7): the scheduler's advance names the plan and its execution generation; the reducer checks the plan.
  def("nav.next", "progress", "navigation", "Next unit", { granularity: "optional-layer", plan: "optional-string", execution: "optional-int" }, true),
  def("nav.previous", "progress", "navigation", "Previous unit", { granularity: "optional-layer" }, true),
  def("nav.goto", "progress", "navigation", "Go to location", { start: "int" }),
  def("nav.excursion", "excursion", "navigation", "Open linked location", { kind: "excursionKind", start: "int", end: "int" }),
  def("nav.return", "excursion", "navigation", "Return to reading position", {}),
  def("nav.adopt", "progress", "navigation", "Continue reading from here", {}),
  def("focus.set", "focus", "presentation", "Focus this text", { start: "int", end: "int" }),
  def("focus.clear", "focus", "presentation", "Release focus", {}),
  def("selection.set", "selection", "annotation", "Select text", { start: "int", end: "int" }),
  def("selection.clear", "selection", "annotation", "Clear selection", {}),
  def("mode.switch", "configuration", "presentation", "Switch reading mode", { configuration: "mode" }),
  def("playback.pause", "playback", "timing", "Pause", {}),
  def("playback.resume", "playback", "timing", "Resume", {}),
];

export class ActionRegistry {
  private readonly defs = new Map<string, ActionDefinition>();

  constructor(definitions: readonly ActionDefinition[] = CORE) {
    for (const d of definitions) this.defs.set(d.id, d);
  }

  /** Controlled extension: only the x.<owner>.<name> namespace, never core ids. */
  register(d: ActionDefinition): void {
    if (!/^x\.[a-z][a-z0-9-]*\.[a-z][a-zA-Z0-9-]*$/.test(d.id)) throw new Error(`extension actions must be named x.<owner>.<name>, got "${d.id}"`);
    if (this.defs.has(d.id)) throw new Error(`action "${d.id}" is already registered`);
    this.defs.set(d.id, d);
  }

  get(id: string): ActionDefinition | undefined {
    return this.defs.get(id);
  }

  ids(): string[] {
    return [...this.defs.keys()];
  }

  /** null when the action is registered and its payload is valid. */
  check(action: Action, scope: ActionScope | ReadingContext): string | null {
    const sc: ActionScope = "hasLayer" in scope ? scope : scopeOf(scope);
    const d = this.defs.get(action.type);
    if (!d) return `unknown action "${action.type}"`;
    const payload = action.payload ?? {};
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return "payload must be an object";
    return d.validate(payload, sc);
  }
}

export const coreRegistry = (): ActionRegistry => new ActionRegistry();
