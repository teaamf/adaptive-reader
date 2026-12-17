/**
 * Observation log (ADR-010): facts about what was presented and when, for
 * analysis. It is not the action journal and is never used for replay.
 *
 * Only interface-level facts are recorded. Names say what was measured
 * (`presented`, `ui_presentation_ms`), never what it might mean. The quantities are kept apart (ADR-010
 * integrity amendment):
 *   intended presentation duration  → the pacing configuration and the journalled schedule
 *   estimated presentation start    → a `presented` record (rendering opportunity, before paint)
 *   estimated presentation interval → `presentationDurations`, with censoring
 *   selected, intended, planned and visible durations → `subjectExposures`, by `quantity` (O29 §5)
 *   physical display duration, attentive reading time, comprehension → not measured here.
 * Showing text for 500 ms does not establish that it was read.
 */
import type { Span } from "../segmentation/layers.js";

export type ObservationType =
  /**
   * Payload: `configuration`, `visible` (the initial visibility), and optionally `context`: experimental context
   * that is not reading configuration, such as `{ surface: { id, version } }` (O17).
   */
  | "session.start"
  /** Payload: `reason`. */
  | "session.end"
  /**
   * The renderer reached a rendering opportunity. An *estimate* of presentation (`estimated: true`): in a
   * browser it is taken in a requestAnimationFrame callback, which runs before paint (`basis`). Payload:
   * `focus`, `configuration`, `effectiveHash`, `playback`, `stateSeq` (the last journal entry applied, i.e.
   * the state shown), `causeSeq` (the action whose result this is, only when that action requested this
   * presentation and nothing superseded it; else null) and `cause` (what requested it).
   * observation/3 (R3.2b, r3-spec 06 §4) adds `presentationGeneration`, the `executionGeneration` and `planKey` whose
   * dwell this acknowledgement started (else null), `layoutGeneration`, `requestedAtSeq` and `subjects`.
   * observation/4 (R3.3, O29 §5): every subject names its `quantity`, and what was visible of the focus and of each mark is
   * a subject of its own, measured in the regions. In /3 a focal or highlighted subject said only what was selected.
   */
  | "presented"
  /**
   * Recorded synchronously for every journal entry (action or context change), at the moment the state
   * changed. Payload: `seq`, `entry` ("action" | "context"), `focus`, `configuration`, `effectiveHash`,
   * `playback`. It lets an interval close at the transition itself, not at the next frame.
   */
  | "state"
  /** The document became hidden or visible. Payload: `visible`. */
  | "visibility"
  /**
   * Part of the interface covers the reading area, or stops covering it (O17): a sheet or panel opened over
   * the text. Payload: `obstructed`, `by` (what covers it, or null; recorded again when one sheet replaces another). Presentation while obstructed is not
   * counted: an open interval closes, censored, and none opens until the obstruction ends.
   */
  | "obstruction"
  /**
   * R3.4 (O29 §9): the interface changed without a reading action. Payload `event`:
   * - `surface`: another control surface now applies; `surface` is `{ id, version, hash }`, recorded beside, never inside,
   *   the configuration. A surface change is not a reading transition and replays as nothing;
   * - `reveal`: bars that show on request were shown or hidden (`shown`), with the surface's `id`.
   * Purely descriptive: presentation intervals are not split by it (an overlay that covers text is an `obstruction`).
   */
  | "interface"
  /** A requested layout could not be measured, so playback paused (O28 §6). Payload: `reason`, `message`. */
  | "layout-failed"
  /** Page lifecycle events where the engine provides them. Payload: `event` ("freeze" | "resume" | "pageshow" | "pagehide"), `persisted`. */
  | "lifecycle"
  /**
   * What a layout did about keyboard focus (R3.1b, F-AUD-1). Payload: `event` ("redirected": focus landed off the
   * visible page and was moved to the reading area; "restored": a page turn hid the focused element; "scroll-offset":
   * a residual scroll offset was found and removed), with `reason`, `link` or the offset. Never changes reading
   * state and does not enter presentation intervals.
   */
  | "focus";

/**
 * What a subject's time is the time *of* (observation/4, O29 §5):
 * - `selected`: this was the focus. It says nothing about whether any region showed it.
 * - `intended`: an emphasis rule of a shown region marked this. It may lie outside what that region shows.
 * - `planned`: the interval of the running advancement plan.
 * - `visible`: the words whose boxes lay inside a region and the reading area (for `highlighted`, a region that draws the
 *   rule). An estimated opportunity to see them: not the physical display, not attention, not reading.
 * - `page-derived`: the computed page holding the position, taken from the page map, not measured on screen. Only
 *   observation/3 (R3.2b) region subjects are this; no later record is.
 */
export type SubjectQuantity = "selected" | "intended" | "planned" | "visible" | "page-derived";

/**
 * A subject of a presentation (06 §4), each kept apart: what a region shows, the focal unit, the text an emphasis rule
 * marks and the advancement interval of a running plan.
 * `extent` says how the spans are known: `measured` (layout-computed), `estimated` (from state) or `notMeasured`.
 */
export interface PresentationSubject {
  kind: "region" | "focal" | "highlighted" | "advancement";
  /** Always present in observation/4. An observation/3 subject has none; `subjectExposures` gives it the one its kind had. */
  quantity?: SubjectQuantity;
  regionId?: string;
  /** The content scope a region shows (R3.3). */
  scope?: string;
  /** The emphasis rule of a highlighted subject (R3.3): two rules are two subjects. */
  rule?: string;
  spans: Array<[number, number]>;
  extent: "measured" | "estimated" | "notMeasured";
}

export interface Observation {
  /** observation/4 from R3.3. /3 (R3.2b) and /2 logs are history: read, never recomputed as a later version. */
  schema: "observation/2" | "observation/3" | "observation/4";
  id: number;
  sessionId: string;
  /** Monotonic ms, same time base as the action journal. */
  tMono: number;
  /** Wall-clock time, informational only (it can jump during a session). */
  tWall: string | null;
  type: ObservationType;
  /** The journal entry this observation refers to, if any (for `presented`: the state shown, `stateSeq`). */
  seq: number | null;
  payload: Record<string, unknown>;
}

export class ObservationLog {
  readonly entries: Observation[] = [];

  constructor(
    readonly sessionId: string,
    private readonly now: () => number,
    private readonly wall: () => string | null = () => new Date().toISOString(),
  ) {}

  record(type: ObservationType, payload: Record<string, unknown> = {}, seq: number | null = null): Observation {
    const o: Observation = { schema: "observation/4", id: this.entries.length, sessionId: this.sessionId, tMono: this.now(), tWall: this.wall(), type, seq, payload: structuredClone(payload) };
    this.entries.push(o);
    return o;
  }
}

/** Why an interval ended. Only "unit-change" and "transition" are uncensored. */
export type IntervalEnd = "unit-change" | "subject-change" | "transition" | "hidden" | "obstructed" | "suspended" | "session-end" | "in-progress" | "interrupted";

/** One estimated interval during which a focus unit was on screen under one configuration and playback status. */
export interface PresentationInterval {
  /** The version of the records it was computed from. /3 and /4 also split when a subject changes; /4 has more subjects. */
  metric: "ui_presentation_ms/2" | "ui_presentation_ms/3" | "ui_presentation_ms/4";
  /** observation/3 and /4: the subjects presented during the interval (a change of any of them closes it). */
  subjects?: PresentationSubject[];
  /** Always true: derived from rendering opportunities, not from the physical display. */
  estimated: true;
  unit: Span | null;
  configuration: string | null;
  effectiveHash: string | null;
  playback: string | null;
  /** The `presented` observation that opened the interval. */
  fromObservation: number;
  stateSeq: number | null;
  causeSeq: number | null;
  ui_presentation_ms: number;
  /** True when the interval did not end because the unit or state changed (hidden, suspended, ended, open). */
  censored: boolean;
  closedBy: IntervalEnd;
  /**
   * "clock-gap": the wall-clock and monotonic gaps across the interval disagree by more than the tolerance,
   * so the device may have slept or the page been suspended without an event.
   */
  flags: string[];
}

export interface DurationOptions {
  /** How the log ends when it has no `session.end`: an export of a running session, or a recovered interrupted one. */
  status?: "in-progress" | "interrupted";
  /** Tolerance in ms for the wall-clock vs monotonic comparison (default 2000). */
  clockGapToleranceMs?: number;
}

type Key = { unit: Span | null; configuration: string | null; effectiveHash: string | null; playback: string | null };
const keyOf = (p: Record<string, unknown>): Key => ({
  unit: (p.focus as Span | null | undefined) ?? null,
  configuration: (p.configuration as string | undefined) ?? null,
  effectiveHash: (p.effectiveHash as string | undefined) ?? null,
  playback: (p.playback as string | undefined) ?? null,
});
// O20 §10, 06 §4: an interval also splits when a subject's spans change (a moving highlight or advancement interval under
// an unchanged focus, region, configuration and playback status). `state` records carry no subjects: they never split.
const hasSubjects = (o: Observation): boolean => (o.schema === "observation/3" || o.schema === "observation/4") && Array.isArray(o.payload.subjects);
const subjectsOf = (o: Observation): string | null => (hasSubjects(o) ? JSON.stringify(o.payload.subjects) : null);
const sameKey = (a: Key, b: Key) => JSON.stringify(a) === JSON.stringify(b);
const sameUnit = (a: Key, b: Key) => JSON.stringify(a.unit) === JSON.stringify(b.unit);

/**
 * Estimated browser presentation intervals. An interval belongs to one unit, configuration, effective hash
 * and playback status; it opens at a `presented` record and is closed by any transition (a `state` record
 * whose key differs, a pause, a configuration change, navigation), by hiding, suspension or the end of the
 * session, or, if still open when the log ends, as censored with the given status. It says nothing about
 * whether, how fast or how well the text was read.
 */
export function presentationDurations(observations: readonly Observation[], opts: DurationOptions = {}): PresentationInterval[] {
  const tolerance = opts.clockGapToleranceMs ?? 2000;
  const out: PresentationInterval[] = [];
  let open: { o: Observation; key: Key; subjects: string | null } | null = null;
  const close = (end: Observation, closedBy: IntervalEnd) => {
    if (!open) return;
    const flags: string[] = [];
    const mono = end.tMono - open.o.tMono;
    if (open.o.tWall && end.tWall) {
      const wall = Date.parse(end.tWall) - Date.parse(open.o.tWall);
      if (Number.isFinite(wall) && Math.abs(wall - mono) > tolerance) flags.push("clock-gap");
    }
    out.push({
      metric: open.o.schema === "observation/4" ? "ui_presentation_ms/4" : open.o.schema === "observation/3" ? "ui_presentation_ms/3" : "ui_presentation_ms/2", estimated: true, ...open.key,
      ...(open.subjects !== null ? { subjects: JSON.parse(open.subjects) as PresentationSubject[] } : {}), fromObservation: open.o.id,
      stateSeq: (open.o.payload.stateSeq as number | null | undefined) ?? open.o.seq, causeSeq: (open.o.payload.causeSeq as number | null | undefined) ?? null,
      ui_presentation_ms: Math.max(0, mono), censored: closedBy !== "unit-change" && closedBy !== "transition" && closedBy !== "subject-change", closedBy, flags,
    });
    open = null;
  };
  let hidden = false;
  let obstructed = false;
  for (const o of observations) {
    switch (o.type) {
      case "session.start":
        hidden = o.payload.visible === false; // a session may start on a hidden page (F7)
        break;
      case "visibility":
        hidden = o.payload.visible === false;
        if (hidden) close(o, "hidden");
        break;
      case "obstruction":
        obstructed = o.payload.obstructed === true;
        if (obstructed) close(o, "obstructed");
        break;
      case "lifecycle":
        if (o.payload.event === "freeze" || o.payload.event === "pagehide") close(o, "suspended");
        break;
      case "state": {
        if (open && !sameKey(open.key, keyOf(o.payload))) close(o, sameUnit(open.key, keyOf(o.payload)) ? "transition" : "unit-change");
        break;
      }
      case "presented": {
        if (hidden || obstructed) break;
        const key = keyOf(o.payload);
        const subjects = subjectsOf(o);
        if (open && sameKey(open.key, key) && open.subjects === subjects) break; // the same thing repainted (relayout): the interval continues
        if (open) close(o, sameUnit(open.key, key) && open.subjects === subjects ? "transition" : sameUnit(open.key, key) ? "subject-change" : "unit-change");
        open = { o, key, subjects };
        break;
      }
      case "session.end":
        close(o, "session-end");
        break;
      default:
        break;
    }
  }
  const last = observations.at(-1);
  if (open && last) close(last, opts.status ?? "in-progress");
  return out;
}

/** Why one subject's exposure ended. */
export type ExposureEnd = "spans-change" | "presentation-change" | "no-longer-shown" | Exclude<IntervalEnd, "unit-change" | "subject-change" | "transition">;

/**
 * An estimated interval during which one subject (a region, the focus, one rule's marks, the advancement) stayed the same
 * text. Read it with its `quantity`: only `visible` is about text on screen; the others are durations of a selection, an
 * intention or a plan.
 */
export interface SubjectExposure {
  metric: "ui_subject_exposure_ms/2";
  estimated: true;
  kind: PresentationSubject["kind"];
  quantity: SubjectQuantity;
  regionId?: string;
  scope?: string;
  rule?: string;
  spans: Array<[number, number]>;
  extent: PresentationSubject["extent"];
  presentation: string | null;
  fromObservation: number;
  ui_subject_exposure_ms: number;
  censored: boolean;
  closedBy: ExposureEnd;
}

/** What an observation/3 subject's time was the time of: its record version knew no other quantity of that kind. */
/** What an observation/3 subject meant (it names no quantity). Its region was the page from the page map (O29 review). */
const QUANTITY_OF: Record<PresentationSubject["kind"], SubjectQuantity> = { region: "page-derived", focal: "selected", highlighted: "intended", advancement: "planned" };
const quantityOf = (s: PresentationSubject): SubjectQuantity => s.quantity ?? QUANTITY_OF[s.kind];

/**
 * Exposure of each subject on its own (R3.3; 06 §4, O28 §7, O29 §5). `presentationDurations` closes one interval when *anything*
 * presented changes; that split does not mean every subject stopped being visible. Here each subject has its own
 * intervals: a sentence that stays focal while a highlight moves over it has one focal interval and one per highlight.
 *
 * An interval runs from the rendering opportunity that first showed the subject with these spans to the first one that no
 * longer did (other text, another presentation, or not shown). Speed and playback changes alone do not end it. Like every
 * duration here it estimates rendering opportunities: not physical display, not attention, not reading. The intervals of
 * different subjects overlap in time, so they must not be added up.
 */
export function subjectExposures(observations: readonly Observation[], opts: Pick<DurationOptions, "status"> = {}): SubjectExposure[] {
  const out: SubjectExposure[] = [];
  const open = new Map<string, { o: Observation; s: PresentationSubject; spans: string; presentation: string | null }>();
  const close = (key: string, end: Observation, closedBy: ExposureEnd) => {
    const x = open.get(key);
    if (!x) return;
    open.delete(key);
    out.push({
      metric: "ui_subject_exposure_ms/2", estimated: true, kind: x.s.kind, quantity: quantityOf(x.s),
      ...(x.s.regionId !== undefined ? { regionId: x.s.regionId } : {}), ...(x.s.scope !== undefined ? { scope: x.s.scope } : {}), ...(x.s.rule !== undefined ? { rule: x.s.rule } : {}),
      spans: x.s.spans, extent: x.s.extent, presentation: x.presentation, fromObservation: x.o.id, ui_subject_exposure_ms: Math.max(0, end.tMono - x.o.tMono),
      censored: closedBy !== "spans-change" && closedBy !== "presentation-change" && closedBy !== "no-longer-shown", closedBy,
    });
  };
  const closeAll = (end: Observation, closedBy: ExposureEnd) => {
    for (const k of [...open.keys()]) close(k, end, closedBy);
  };
  let hidden = false;
  let obstructed = false;
  for (const o of observations) {
    if (o.type === "session.start") hidden = o.payload.visible === false;
    else if (o.type === "visibility") {
      hidden = o.payload.visible === false;
      if (hidden) closeAll(o, "hidden");
    } else if (o.type === "obstruction") {
      obstructed = o.payload.obstructed === true;
      if (obstructed) closeAll(o, "obstructed");
    } else if (o.type === "lifecycle" && (o.payload.event === "freeze" || o.payload.event === "pagehide")) closeAll(o, "suspended");
    else if (o.type === "session.end") closeAll(o, "session-end");
    else if (o.type === "presented" && !hidden && !obstructed && hasSubjects(o)) {
      const presentation = (o.payload.presentation as string | null | undefined) ?? null;
      const now = new Map((o.payload.subjects as PresentationSubject[]).map((s) => [`${s.kind}|${quantityOf(s)}|${s.regionId ?? ""}|${s.rule ?? ""}`, s]));
      for (const [k, x] of [...open]) {
        const s = now.get(k);
        if (!s) close(k, o, "no-longer-shown");
        else if (JSON.stringify(s.spans) !== x.spans) close(k, o, "spans-change");
        else if (presentation !== x.presentation) close(k, o, "presentation-change");
      }
      for (const [k, s] of now) if (!open.has(k)) open.set(k, { o, s, spans: JSON.stringify(s.spans), presentation });
    }
  }
  const last = observations.at(-1);
  if (last) closeAll(last, opts.status ?? "in-progress");
  return out.sort((a, b) => a.fromObservation - b.fromObservation);
}
