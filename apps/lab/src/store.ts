/**
 * What the lab remembers on this device: one saved position per document, the
 * last open document and the reader's preferences. localStorage only; every
 * access tolerates storage being unavailable.
 */
import type { Composition, SavedPosition } from "@reader/core";

const get = <T>(key: string): T | null => {
  try {
    const v = localStorage.getItem(key);
    return v ? (JSON.parse(v) as T) : null;
  } catch {
    return null;
  }
};
const set = (key: string, value: unknown) => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // storage full or unavailable: the session still works, it just will not be remembered
  }
};

export const loadPosition = (docId: string) => get<SavedPosition>(`rf.position.${docId}`);
export const storePosition = (p: SavedPosition) => set(`rf.position.${p.docId}`, p);

export const loadLastDocument = () => get<string>("rf.lastDocument");
export const storeLastDocument = (id: string) => set("rf.lastDocument", id);

export interface Prefs {
  mode: string;
  device: string;
  fontSizePx: number | null;
  wpm: number | null;
  largeText: boolean;
  lineLengthCh?: number | null;
  /** The session composition (ADR-011): base preset and dimension overrides. */
  composition?: Composition;
}
export const loadPrefs = (): Partial<Prefs> => get<Partial<Prefs>>("rf.prefs") ?? {};
export const storePrefs = (p: Prefs) => set("rf.prefs", p);

/** A named composition saved by the reader (ADR-011), with the effective hash it had when saved. */
export interface CustomPreset {
  id: string;
  name: string;
  composition: Composition;
  savedHash: string;
  savedDevice: string;
  savedAt: string;
}
// O31 §3 (closure P3-15): stored presets are data from earlier sessions. A stored value that is not a list, or
// an entry that is not a preset, never stops the lab; it is reported and kept as it was. Entries that are not presets
// are written back after the others; a value that is not a list is not overwritten until the person saves a preset.
let presetsUnreadable = false;
let presetsExtra: unknown[] = [];
const isPresetEntry = (p: unknown): p is CustomPreset =>
  typeof p === "object" && p !== null && typeof (p as CustomPreset).id === "string" && typeof (p as CustomPreset).name === "string" && typeof (p as CustomPreset).composition === "object" && (p as CustomPreset).composition !== null;
export const loadCustomPresets = (): CustomPreset[] => {
  let text: string | null = null;
  try {
    text = localStorage.getItem("rf.customPresets");
  } catch {
    return [];
  }
  if (text === null) return [];
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    v = undefined;
  }
  if (!Array.isArray(v)) {
    presetsUnreadable = true;
    return [];
  }
  presetsUnreadable = false;
  presetsExtra = v.filter((p) => !isPresetEntry(p));
  return v.filter(isPresetEntry);
};
export const customPresetsProblem = (): string | null =>
  presetsUnreadable ? "Your saved presets could not be read; they are left as they are until you save a new preset." : presetsExtra.length ? `${presetsExtra.length} saved preset entr${presetsExtra.length === 1 ? "y is" : "ies are"} malformed and not used; left as they are.` : null;
export const storeCustomPresets = (list: CustomPreset[]) => {
  if (presetsUnreadable && list.length === 0) return;
  presetsUnreadable = false;
  set("rf.customPresets", [...list, ...presetsExtra]);
};
