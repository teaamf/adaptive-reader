/**
 * Settings the composition panels offer beyond the legacy four choices (R3.3, O28 §2 and §9). Each row is one path of the
 * settings registry with the values offered for it: no row is a composition dimension and nothing branches on one. The
 * standard reader shows only rows marked `standard`; the laboratory shows all. Whether a control is *visible* is a
 * matter of the surface (R3.4), not of these settings.
 */
import type { Composition, SettingLiteral } from "@reader/core";

export interface SettingRow {
  path: string;
  label: string;
  /** Said in the standard reader instead of `label`, where it differs. */
  standard?: string;
  options: ReadonlyArray<readonly [SettingLiteral, string]>;
}

export const SETTING_ROWS: readonly SettingRow[] = [
  { path: "progression.automatic", label: "Automatic progression", standard: "Automatic progression", options: [["enabled", "On: Play is available"], ["disabled", "Off: no Play; speed is kept"]] },
  { path: "focus.count", label: "Focus units", options: [1, 2, 3, 4, 5].map((n) => [n, String(n)] as const) },
  { path: "context.before", label: "Context before", options: [0, 1, 2, 3].map((n) => [n, String(n)] as const) },
  { path: "context.after", label: "Context after", options: [0, 1, 2, 3].map((n) => [n, String(n)] as const) },
  { path: "context.direction", label: "Context side", options: [["around", "both sides"], ["previous", "previous text only"], ["upcoming", "upcoming text only"]] },
  { path: "context.includeFocus", label: "Context contains the focus", options: [[true, "yes"], [false, "no"]] },
];
/**
 * Presentation regions (laboratory). The rows are generated from region fields, the same for every region, whatever its
 * id (R3.5, F-R33-3): the regions listed are those of the running configuration, those the session names, and any the
 * researcher adds by name. No region id is written in this code.
 */
const REGION_OPTIONS: ReadonlyArray<readonly [string, string, SettingRow["options"]]> = [
  ["scope", "shows", [["focus", "the focus"], ["context", "the context"], ["advancement", "the next advance"], ["page", "the page"], ["document", "the whole text"], ["fixed", "the stored selection"]]],
  ["visibility", "visible", [["shown", "shown"], ["hidden", "hidden"]]],
  ["placement", "place", [["main", "main area"], ["before", "above"], ["after", "below"], ["start", "beside, at the start"], ["end", "beside, at the end"]]],
  ["order", "order", [0, 1, 2, 3].map((n) => [n, String(n)] as const)],
  ["size", "sized by", [["lines", "lines of text"], ["proportion", "part of the area"], ["px", "pixels"], ["content", "its content"]]],
  ["sizeValue", "size", [0.2, 0.33, 0.5, 1, 2, 3, 5, 8, 120, 240].map((n) => [n, String(n)] as const)],
  ["stability", "stability", [["locked", "never changes size"], ["reflow-allowed", "may change size"]]],
  ["typography.scale", "text size", [0.8, 1, 1.25, 1.5, 2, 2.5, 3].map((n) => [n, `${n}×`] as const)],
  ["typography.lineHeight", "line height", [1.2, 1.5, 1.8, 2].map((n) => [n, String(n)] as const)],
  ["flow", "flow", [["paginated", "pages"], ["scroll", "scrolling"], ["single-unit", "one unit"]]],
  ["overflow", "too much text", [["clip", "cut at the edge"], ["scroll", "scroll"], ["fit-shrink", "shrink to fit"]]],
  ["emphasis", "emphasis", [[[], "none"], [["focus"], "focus only"]]],
  ["accessibility", "screen readers", [["primary", "primary text"], ["accessible", "readable"], ["announced", "announced"], ["duplicate-hidden", "hidden duplicate"]]],
  ["keyboard", "links by Tab", [["owner", "yes"], ["none", "no"]]],
];
export const regionRows = (id: string): readonly SettingRow[] =>
  REGION_OPTIONS.map(([field, label, options]) => ({ path: `regions.${id}.${field}`, label: `${id}: ${label}`, options }));
/** The session's settings with several paths given or (null) reset at once. */
export function withSettings(c: Composition, changes: Readonly<Record<string, SettingLiteral | null>>): Composition {
  let out = c;
  for (const [p, v] of Object.entries(changes)) out = withSetting(out, p, v);
  return out;
}
/** Select values are strings; the literal is kept exactly (a number stays a number). */
export const encodeSetting = (v: SettingLiteral | undefined): string => (v === undefined ? "" : JSON.stringify(v));
export const decodeSetting = (s: string): SettingLiteral | null => (s === "" ? null : (JSON.parse(s) as SettingLiteral));

/** The composition with one setting given, or (null) back to what the style gives. */
export function withSetting(c: Composition, path: string, value: SettingLiteral | null): Composition {
  const settings = { ...(c.settings ?? {}) };
  if (value === null) delete settings[path];
  else settings[path] = value;
  const { settings: _old, ...rest } = c;
  return Object.keys(settings).length ? { ...rest, settings } : rest;
}
