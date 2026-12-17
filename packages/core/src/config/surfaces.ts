/**
 * Control surfaces (R3.4, r3-spec 05 §5, ADR-013): which controls a front end draws around the reading area, how they
 * are grouped, where, how they look and when they show. A surface is a validated document that the front end executes; it
 * is not reading configuration and never enters a configuration's identity.
 *
 * Kept apart on purpose:
 * - what a control *does*: a reading action goes through the interface profile's bindings (`control.<name>` → action) and
 *   is journalled; an interface action changes only what the interface shows; an application action belongs to the app;
 * - three kinds of reachability (O30 §2): *predicted* from the documents (`waysTo` without `rendered`); *rendered*, when
 *   the front end measured what it actually drew in the window it has (`rendered`, plus `allocationGaps`); and *human*
 *   accessibility, which nothing here establishes (a person, an assistive technology, a device).
 *
 * This is a closed vocabulary of controls and bars, not a general interface builder: a new kind of control needs code, an
 * ADR note and a test.
 */
import { Ajv2020 } from "ajv/dist/2020.js";
import { canonicalHash } from "../hash.js";
import { appliesIn, type Binding, CONTROL_ACTIONS, type PlaybackStatus } from "../state/types.js";

export const SURFACE_KIND = "ControlSurface";
export const SURFACE_API = "reading.local/v0alpha2";

/** ADR-013: `reading` is journalled and replays; `interface` changes only the interface; `application` is the app's own; `information` does nothing. */
export type ControlClass = "reading" | "interface" | "application" | "information";
export interface ControlDefinition {
  class: ControlClass;
  label: string;
  /** The sheet (a panel over the text) it opens. */
  opens?: string;
  /** Reading actions the application sends from here on the reader's behalf (a chapter, another style). */
  sends?: readonly string[];
  /** Leads to the place where another surface can be chosen, so no surface is a dead end. */
  choosesSurface?: true;
}
const reading = (label: string): ControlDefinition => ({ class: "reading", label });
/** Every control a surface may name. Reading controls are exactly the `control.*` triggers of ADR-012. */
export const SURFACE_CONTROLS = {
  previous: reading("Previous"),
  next: reading("Next"),
  playPause: reading("Play or Pause"),
  return: reading("Return to reading"),
  reveal: { class: "interface", label: "Show or hide the controls" },
  contents: { class: "interface", label: "Contents", opens: "contents", sends: ["nav.goto"] },
  settings: { class: "interface", label: "Reading settings", opens: "settings", sends: ["mode.switch"], choosesSurface: true },
  compose: { class: "interface", label: "Compose", opens: "compose", sends: ["mode.switch"] },
  surfaces: { class: "interface", label: "Controls", opens: "surfaces", choosesSurface: true },
  sessions: { class: "interface", label: "Sessions", opens: "sessions" },
  report: { class: "interface", label: "Configuration report", opens: "report" },
  library: { class: "application", label: "Document" },
  chapters: { class: "application", label: "Chapter", sends: ["nav.goto"] },
  quickSettings: { class: "application", label: "Mode, device and text", sends: ["mode.switch"] },
  export: { class: "application", label: "Export session" },
  title: { class: "information", label: "Title" },
  progress: { class: "information", label: "Progress" },
  diagnostics: { class: "information", label: "Diagnostics" },
} as const satisfies Record<string, ControlDefinition>;
export type SurfaceControlName = keyof typeof SURFACE_CONTROLS;
const definition = (name: SurfaceControlName): ControlDefinition => SURFACE_CONTROLS[name];

export interface SurfaceControl {
  control: SurfaceControlName;
  /** How it looks. Its accessible name is always there, whatever this says. */
  show: "icon" | "text" | "both";
  prominent: boolean;
  /** Playback states in which it is drawn; every state when empty. It never says whether automatic progression exists. */
  states: readonly PlaybackStatus[];
}
export interface SurfaceBar {
  edge: "top" | "bottom";
  /** From the edge inwards. */
  order: number;
  sizePx: number;
  /**
   * Who gives the space:
   * - `reserved`: kept free whether or not the bar shows, so the reading area never changes size;
   * - `overlay`: the bar covers text. That is an obstruction: automatic progression waits and nothing counts as shown;
   * - `resizes`: the reading area gives the space only while the bar shows. A declared new layout, not an accident.
   */
  allocation: "reserved" | "overlay" | "resizes";
  /** `revealed`: shown after the `reveal` control (one step). `hidden`: never drawn, and never counted. */
  visibility: "shown" | "revealed" | "hidden";
  groups: ReadonlyArray<readonly SurfaceControl[]>;
}
export interface SurfaceSpec {
  bars: Readonly<Record<string, SurfaceBar>>;
  /**
   * What hides revealed bars besides the `reveal` control: nothing, or the next reading input from the text (a reading key,
   * or a tap). Play pressed on a revealed bar always hides them, so the text it plays is not covered.
   */
  hideRevealedOn: "request" | "reading";
  /** Display names only, or names with identifiers (the laboratory). */
  names: "reader" | "research";
}
export interface ControlSurface {
  apiVersion: typeof SURFACE_API;
  kind: typeof SURFACE_KIND;
  metadata: { id: string; version: number; name: string; description?: string };
  spec: SurfaceSpec;
}
/** Recorded with sessions and with everything the surface covers (r22). Never part of a configuration. */
export interface SurfaceIdentity { id: string; version: number; hash: string }

export const BAR_SIZE_PX = { min: 24, max: 160 } as const; // 24 is WCAG 2.2 SC 2.5.8's target size; 160 is a convention

const id = { type: "string", pattern: "^[a-z][a-z0-9-]{0,63}$" };
const controlName = { enum: Object.keys(SURFACE_CONTROLS) };
export const controlSurfaceSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object", additionalProperties: false, required: ["apiVersion", "kind", "metadata", "spec"],
  properties: {
    apiVersion: { const: SURFACE_API }, kind: { const: SURFACE_KIND },
    metadata: {
      type: "object", additionalProperties: false, required: ["id", "version", "name"],
      properties: { id, version: { type: "integer", minimum: 1 }, name: { type: "string", minLength: 1, maxLength: 60 }, description: { type: "string" } },
    },
    spec: {
      type: "object", additionalProperties: false, required: ["bars"],
      properties: {
        names: { enum: ["reader", "research"] },
        hideRevealedOn: { enum: ["request", "reading"] },
        bars: {
          type: "object", minProperties: 1, maxProperties: 8, propertyNames: id,
          additionalProperties: {
            type: "object", additionalProperties: false, required: ["edge", "sizePx", "groups"],
            properties: {
              edge: { enum: ["top", "bottom"] },
              order: { type: "integer", minimum: 0, maximum: 16 },
              sizePx: { type: "number", minimum: BAR_SIZE_PX.min, maximum: BAR_SIZE_PX.max },
              allocation: { enum: ["reserved", "overlay", "resizes"] },
              visibility: { enum: ["shown", "revealed", "hidden"] },
              groups: {
                type: "array", maxItems: 8,
                items: {
                  type: "array", minItems: 1, maxItems: 16,
                  items: {
                    anyOf: [
                      controlName,
                      {
                        type: "object", additionalProperties: false, required: ["control"],
                        properties: { control: controlName, show: { enum: ["icon", "text", "both"] }, prominent: { type: "boolean" }, states: { type: "array", uniqueItems: true, items: { enum: ["manual", "playing", "paused"] } } }, // empty: every state (what loading states)
                      },
                    ],
                  },
                },
              },
            },
          },
        },
      },
    },
  },
};
const validate = new Ajv2020({ allErrors: true, strict: true, allowUnionTypes: true }).compile(controlSurfaceSchema);

export interface SurfaceProblem { path: string; message: string }
export class SurfaceError extends Error {
  constructor(readonly problems: readonly SurfaceProblem[]) {
    super(problems.map((p) => `${p.path}: ${p.message}`).join("\n"));
  }
}

type RawControl = string | { control: string; show?: string; prominent?: boolean; states?: readonly PlaybackStatus[] };
/** A checked document with every default stated, or a `SurfaceError`. The input is never changed. */
export function loadSurface(doc: unknown): ControlSurface {
  if (!validate(doc)) {
    throw new SurfaceError((validate.errors ?? []).filter((e) => e.keyword !== "anyOf").map((e) => ({
      path: e.instancePath || "/",
      message: e.keyword === "additionalProperties" ? `unknown property "${String((e.params as Record<string, unknown>).additionalProperty)}"`
        : e.keyword === "enum" ? `must be one of ${((e.params as { allowedValues: unknown[] }).allowedValues).join(", ")}` : (e.message ?? "invalid"),
    })));
  }
  const d = structuredClone(doc) as { metadata: ControlSurface["metadata"]; spec: { names?: SurfaceSpec["names"]; hideRevealedOn?: SurfaceSpec["hideRevealedOn"]; bars: Record<string, Omit<Partial<SurfaceBar>, "groups"> & { edge: "top" | "bottom"; sizePx: number; groups: RawControl[][] }> } };
  const control = (c: RawControl): SurfaceControl => {
    const x = typeof c === "string" ? { control: c } : c;
    return { control: x.control as SurfaceControlName, show: (x.show ?? "both") as SurfaceControl["show"], prominent: x.prominent ?? false, states: x.states ?? [] };
  };
  const surface: ControlSurface = {
    apiVersion: SURFACE_API, kind: SURFACE_KIND, metadata: d.metadata,
    spec: {
      names: d.spec.names ?? "reader", hideRevealedOn: d.spec.hideRevealedOn ?? "request",
      bars: Object.fromEntries(Object.entries(d.spec.bars).map(([k, b], i) => [k, {
        edge: b.edge, order: b.order ?? i, sizePx: b.sizePx, allocation: b.allocation ?? "reserved", visibility: b.visibility ?? "shown", groups: b.groups.map((g) => g.map(control)),
      }])),
    },
  };
  const problems = structure(surface.spec);
  if (problems.length) throw new SurfaceError(problems);
  return surface;
}

/** What a schema cannot say: combinations that cannot be drawn as declared. */
function structure(spec: SurfaceSpec): SurfaceProblem[] {
  const out: SurfaceProblem[] = [];
  for (const [bid, b] of Object.entries(spec.bars)) {
    const at = `/spec/bars/${bid}`;
    if (b.visibility === "shown" && b.allocation === "overlay") out.push({ path: at, message: "a bar that always shows cannot be an overlay: it would cover the text, and hold automatic progression, all the time" });
    if (b.visibility === "shown" && b.allocation === "resizes") out.push({ path: at, message: "a bar that always shows reserves its space; \"resizes\" is for revealed bars" });
    const all = b.groups.flat();
    all.forEach((c, i) => {
      if (all.findIndex((x) => x.control === c.control && (!x.states.length || !c.states.length || x.states.some((s) => c.states.includes(s)))) !== i) out.push({ path: `${at}/groups`, message: `"${c.control}" appears twice in the same bar and state` });
      if (c.control === "reveal" && b.visibility === "revealed") out.push({ path: `${at}/groups`, message: "the reveal control cannot be inside a bar it reveals" });
      if (c.states.length && !(c.control in CONTROL_ACTIONS)) out.push({ path: `${at}/groups`, message: `"${c.control}" does not depend on playback, so it takes no states` });
    });
  }
  const revealed = Object.values(spec.bars).some((b) => b.visibility === "revealed");
  const reveal = Object.values(spec.bars).some((b) => b.visibility === "shown" && b.groups.flat().some((c) => c.control === "reveal"));
  if (revealed && !reveal) out.push({ path: "/spec/bars", message: "some bars must be revealed, but no bar that always shows has the reveal control" });
  if (!revealed && reveal) out.push({ path: "/spec/bars", message: "there is a reveal control and nothing to reveal" });
  return out;
}

/** Names the document as executed: defaults stated, display name and description left out (they change nothing a reader can do). */
export const surfaceIdentity = async (s: ControlSurface): Promise<SurfaceIdentity> => ({ id: s.metadata.id, version: s.metadata.version, hash: await canonicalHash({ id: s.metadata.id, version: s.metadata.version, spec: s.spec }) });

// ---------- reachability ----------

/** One way for a reader to perform an action. `steps`: what must be done first (0, or 1 to reveal a bar or open a sheet). */
export interface Way {
  by: "control" | "key" | "gesture" | "sheet" | "text-link";
  /** The trigger (`key.ArrowRight`), or the surface control. */
  name: string;
  bar?: string;
  steps: number;
  /** A way that exists only in some places: a link in the text is there only where the text being read has one. */
  only?: string;
}
export interface ActionReach {
  action: string;
  state: PlaybackStatus;
  ways: Way[];
  /**
   * Some control of the surface performs it: on a bar now (steps 0) or one step away (a bar shown on request, a sheet).
   * Not "visible now": see each way's `steps`.
   */
  onSurface: boolean;
  /** `predicted` from the documents, or `rendered`: counted only from controls the front end measured as drawn (O30 §2). */
  basis: "predicted" | "rendered";
}

export interface ReachInput {
  /** The *effective* bindings: those of absent inputs and triggers that nothing produces are already gone (ADR-007, 05 §5). */
  bindings: Readonly<Record<string, Pick<Binding, "trigger" | "action" | "when">>>;
  surface: SurfaceSpec;
  /** Controls the front end can actually draw. A surface may name others; they are never counted. */
  drawable: ReadonlySet<string>;
  /**
   * What the front end measured (O30 §2): whether this control, in this bar and playback state, was drawn whole, inside its
   * bar and the window, at least 24 by 24 px. Absent: a prediction from the documents only. A control the document names
   * but the window clips is then never counted.
   */
  rendered?: (bar: string, control: string, state: PlaybackStatus) => boolean;
}

/** Where a control is drawn in this state, and how many steps away. Hidden bars and controls nobody draws give nothing. */
export function controlPlaces(name: string, state: PlaybackStatus, surface: SurfaceSpec, drawable: ReadonlySet<string>, rendered?: ReachInput["rendered"]): Array<{ bar: string; steps: number }> {
  if (!drawable.has(name)) return [];
  const named = (bar: string, b: SurfaceBar, n: string) => b.groups.some((g) => g.some((c) => c.control === n && (!c.states.length || c.states.includes(state)))) && (!rendered || rendered(bar, n, state));
  // Bars shown on request count only while the control that shows them is itself there.
  const revealable = drawable.has("reveal") && Object.entries(surface.bars).some(([bar, b]) => b.visibility === "shown" && named(bar, b, "reveal"));
  const out: Array<{ bar: string; steps: number }> = [];
  for (const [bar, b] of Object.entries(surface.bars)) {
    if (b.visibility === "hidden" || (b.visibility === "revealed" && !revealable)) continue;
    if (named(bar, b, name)) out.push({ bar, steps: b.visibility === "revealed" ? 1 : 0 });
  }
  return out;
}

/** Every way to perform an action in a playback state: predicted from the documents, never observed. */
export function waysTo(action: string, state: PlaybackStatus, x: ReachInput): ActionReach {
  const ways: Way[] = [];
  for (const b of Object.values(x.bindings)) {
    if (b.action !== action || !appliesIn(b, state)) continue;
    if (b.trigger.startsWith("control.")) for (const p of controlPlaces(b.trigger.slice("control.".length), state, x.surface, x.drawable, x.rendered)) ways.push({ by: "control", name: b.trigger, ...p });
    else if (!b.trigger.startsWith("clock.")) ways.push({ by: b.trigger.startsWith("key.") ? "key" : "gesture", name: b.trigger, steps: 0 });
  }
  for (const name of Object.keys(SURFACE_CONTROLS) as SurfaceControlName[]) {
    if (definition(name).sends?.includes(action)) for (const p of controlPlaces(name, state, x.surface, x.drawable, x.rendered)) ways.push({ by: definition(name).opens ? "sheet" : "control", name, bar: p.bar, steps: p.steps + (definition(name).opens ? 1 : 0) });
  }
  if (action === "nav.excursion") ways.push({ by: "text-link", name: "a link in the text", steps: 0, only: "where the text being read has a link" });
  return { action, state, ways, onSurface: ways.some((w) => w.by === "control" || w.by === "sheet"), basis: x.rendered ? "rendered" : "predicted" };
}

/**
 * What a reader needs on this surface that it does not give (ADR-012 O9 and O12, for the controls actually drawn). An
 * empty list means the surface can be used with this configuration.
 *
 * Three things stay distinct: whether automatic progression is *available* (configuration), whether the reader wants it to
 * run (*intent*), and whether a Play control is *visible* (surface). Leaving Play out of a surface is allowed, and turns
 * nothing off. But wherever playing can start, or is already running, Pause must be on screen or one step away.
 */
export function surfaceGaps(x: ReachInput & { automatic: boolean; playing?: boolean }): SurfaceProblem[] {
  const out: SurfaceProblem[] = [];
  const canRun = x.automatic && (x.playing === true || waysTo("playback.resume", "paused", x).ways.length > 0);
  const states: PlaybackStatus[] = x.automatic ? (canRun ? ["paused", "playing"] : ["paused"]) : ["manual"];
  const need = (action: string, state: PlaybackStatus, what: string) => {
    if (!waysTo(action, state, x).onSurface) out.push({ path: `${action} (${state})`, message: `${what} has no control on this surface` });
  };
  for (const s of states) need("nav.previous", s, "a step back");
  for (const s of states.filter((s) => s !== "playing")) {
    need("nav.next", s, "a step forward");
    need("nav.return", s, "the way back from a link");
  }
  if (canRun) need("playback.pause", "playing", "Pause");
  const rest = states[0]!;
  if (!(Object.keys(SURFACE_CONTROLS) as SurfaceControlName[]).some((n) => definition(n).choosesSurface && controlPlaces(n, rest, x.surface, x.drawable, x.rendered).length)) out.push({ path: "/spec/bars", message: "no control leads to the choice of another surface" });
  return out;
}

/**
 * Space for the text (O30 §2), in a window of this height: bars with space of their own always take it, bars given space
 * while shown take it when shown, and bars over the text must not cover one another. Deterministic from the document and
 * the window; the front end calls it again whenever the window changes.
 */
export const MIN_READING_AREA_PX = 120; // a convention, not evidence: two lines of 32 px text with their spacing, and a margin
export function allocationGaps(spec: SurfaceSpec, windowHeightPx: number): SurfaceProblem[] {
  const bars = Object.values(spec.bars).filter((b) => b.visibility !== "hidden");
  const sum = (list: SurfaceBar[]) => list.reduce((n, b) => n + b.sizePx, 0);
  const area = windowHeightPx - sum(bars.filter((b) => b.allocation === "reserved" || b.allocation === "resizes"));
  const out: SurfaceProblem[] = [];
  if (area < MIN_READING_AREA_PX) out.push({ path: "/spec/bars", message: `the bars leave ${Math.max(0, Math.floor(area))} px of a ${Math.floor(windowHeightPx)} px window for the text, less than ${MIN_READING_AREA_PX} px` });
  else if (sum(bars.filter((b) => b.allocation === "overlay")) > area) out.push({ path: "/spec/bars", message: `the bars shown over the text would cover one another in a ${Math.floor(windowHeightPx)} px window` });
  return out;
}

/** r22: what can be said about an action on this device and surface. Programmatic ones are kept, and named honestly. */
export type ActionStatus = "accessible" | "implemented";
export interface ActionClass { action: string; status: ActionStatus; reach: ActionReach[] }
/** `accessible`: some produced input or drawn control performs it. `implemented`: the engine has it, but nothing here does. */
export function classifyActions(actions: readonly string[], x: ReachInput & { automatic: boolean }): ActionClass[] {
  const states: PlaybackStatus[] = x.automatic ? ["paused", "playing"] : ["manual"];
  return actions.map((action) => {
    const reach = states.map((s) => waysTo(action, s, x)).filter((r) => r.ways.length > 0);
    return { action, status: reach.length ? "accessible" : "implemented", reach };
  });
}
