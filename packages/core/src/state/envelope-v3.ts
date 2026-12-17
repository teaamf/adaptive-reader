/**
 * Structural validation of a recognised `action-journal/3` envelope before frozen replay (O25 §2, O27 §6).
 *
 * A journal that names schema v3 but is malformed (a missing or wrong-typed field the frozen closure reads) is refused
 * with the problems found, instead of reaching the frozen code, which would throw or misread it. This checks **shape
 * only**: it never changes how a well-formed v3 journal is interpreted, and it accepts every journal the live v3 session
 * wrote (the golden fixtures are the positive control). Imported content is untrusted, so nothing here may throw.
 */
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isStr = (v: unknown): v is string => typeof v === "string";

const PLAYBACK = new Set(["manual", "playing", "paused"]);
const OUTCOMES = new Set(["applied", "boundary", "noop", "rejected"]);
const SOURCES = new Set(["input", "direct", "timeline", "system"]);

function anchor(v: unknown, where: string, out: string[], nullable: boolean): void {
  if (v === null && nullable) return;
  if (!isObj(v) || !isNum(v.start)) out.push(`${where}: not an anchor with a numeric start`);
}

function stateDigest(v: unknown, where: string, out: string[]): void {
  if (!isObj(v)) return void out.push(`${where}: not a state digest`);
  if (!isNum(v.progress)) out.push(`${where}.progress: not a number`);
  if (!isStr(v.configuration)) out.push(`${where}.configuration: not a string`);
  if (!isStr(v.playback) || !PLAYBACK.has(v.playback)) out.push(`${where}.playback: not a v3 playback status`);
  if (!Array.isArray(v.excursions)) out.push(`${where}.excursions: not a list`);
  for (const k of ["explicitFocus", "selection"] as const) {
    const r = v[k];
    if (r !== null && !(Array.isArray(r) && r.length === 2 && r.every(isNum))) out.push(`${where}.${k}: not null or a [start, end] pair`);
  }
}

function hashMap(v: unknown, where: string, out: string[]): void {
  if (!isObj(v)) return void out.push(`${where}: not an object`);
  for (const [k, h] of Object.entries(v)) if (h !== null && !isStr(h)) out.push(`${where}.${k}: not a hash or null`);
}

/** Problems with the envelope of a journal that declares `action-journal/3`, or [] when it is well formed. */
export function validateV3Envelope(journal: unknown): string[] {
  const out: string[] = [];
  try {
    if (!isObj(journal)) return ["journal is not an object"];
    if (!isStr(journal.sessionId)) out.push("sessionId: not a string");
    const s = journal.initialState;
    if (!isObj(s)) out.push("initialState: not an object");
    else {
      if (s.schema !== "reading-state/1") out.push(`initialState.schema: expected "reading-state/1"`);
      if (!isStr(s.documentRevision)) out.push("initialState.documentRevision: not a string");
      if (!isStr(s.activeConfiguration)) out.push("initialState.activeConfiguration: not a string");
      if (!isStr(s.playbackStatus) || !PLAYBACK.has(s.playbackStatus)) out.push("initialState.playbackStatus: not a v3 playback status");
      anchor(s.progress, "initialState.progress", out, false);
      anchor(s.explicitFocus, "initialState.explicitFocus", out, true);
      anchor(s.selection, "initialState.selection", out, true);
      if (!Array.isArray(s.excursions)) out.push("initialState.excursions: not a list");
      else s.excursions.forEach((x, i) => {
        if (!isObj(x)) return void out.push(`initialState.excursions[${i}]: not an object`);
        anchor(x.target, `initialState.excursions[${i}].target`, out, false);
        anchor(x.at, `initialState.excursions[${i}].at`, out, false);
      });
    }
    if (journal.initialConfigurations !== undefined) hashMap(journal.initialConfigurations, "initialConfigurations", out);
    // A missing layer history is a replay problem the frozen closure reports itself; a wrong type would be misread.
    if (journal.initialLayers !== undefined) hashMap(journal.initialLayers, "initialLayers", out);
    if (!Array.isArray(journal.entries)) {
      out.push("entries: not a list");
      return out;
    }
    journal.entries.forEach((e, i) => {
      const w = `entries[${i}]`;
      if (!isObj(e)) return void out.push(`${w}: not an object`);
      if (!isNum(e.seq)) out.push(`${w}.seq: not a number`);
      if (e.kind === "context") {
        hashMap(e.layers, `${w}.layers`, out);
        hashMap(e.configurations, `${w}.configurations`, out);
        stateDigest(e.after, `${w}.after`, out);
        return;
      }
      if (e.kind !== "action") return; // an unknown kind is reported by the frozen replay as a problem, not misread
      const a = e.action;
      if (!isObj(a) || !isStr(a.type)) out.push(`${w}.action: not an action with a type`);
      else if (a.payload !== undefined && !isObj(a.payload)) out.push(`${w}.action.payload: not an object`);
      const src = e.source;
      if (!isObj(src) || !isStr(src.kind) || !SOURCES.has(src.kind)) out.push(`${w}.source: not a v3 journal source`);
      else if (src.kind === "input" && !isStr(src.trigger)) out.push(`${w}.source.trigger: not a string`);
      else if (src.kind === "timeline" && (!isObj(src.unit) || !isNum(src.unit.start) || !isNum(src.unit.end) || !isNum(src.durationMs))) out.push(`${w}.source: timeline source without a unit and a duration`);
      if (!isObj(e.outcome) || !isStr(e.outcome.status) || !OUTCOMES.has(e.outcome.status)) out.push(`${w}.outcome: not a v3 outcome`);
      if (e.resolution !== undefined && (!isObj(e.resolution) || !isStr(e.resolution.layer) || !isStr(e.resolution.origin))) out.push(`${w}.resolution: not a step resolution`);
      stateDigest(e.after, `${w}.after`, out);
    });
  } catch {
    out.push("journal could not be inspected (an accessor threw)");
  }
  return out;
}
