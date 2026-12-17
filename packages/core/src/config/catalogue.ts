/**
 * The preset catalogue (R3.1b, R3-F7): order, reader-facing names and whether the standard interface offers a preset.
 * O25 §2: malformed entries and missing references are reported, never silently hidden, so a bad catalogue (or later
 * a portable user configuration) is visible to whoever loads it.
 */
export interface CatalogueEntry { id: string; readerName: string; offered: boolean; status?: string; why?: string }
export interface CatalogueProblem { index: number | null; id: string | null; message: string }

const ALLOWED = new Set(["id", "readerName", "offered", "status", "why"]);

/** Valid entries, in order, and every problem found. Entries with problems are left out (and reported). */
export function validateCatalogue(doc: unknown, presetIds: readonly string[]): { entries: CatalogueEntry[]; problems: CatalogueProblem[] } {
  const problems: CatalogueProblem[] = [];
  const entries: CatalogueEntry[] = [];
  const d = doc as { kind?: unknown; spec?: { presets?: unknown } } | null;
  if (!d || typeof d !== "object" || d.kind !== "PresetCatalogue" || !Array.isArray(d.spec?.presets)) {
    return { entries, problems: [{ index: null, id: null, message: "not a PresetCatalogue with a list of presets" }] };
  }
  const known = new Set(presetIds);
  const seen = new Set<string>();
  (d.spec!.presets as unknown[]).forEach((raw, index) => {
    const e = raw as Record<string, unknown> | null;
    const id = e && typeof e === "object" && typeof e.id === "string" ? e.id : null;
    const bad = (message: string) => problems.push({ index, id, message });
    if (!e || typeof e !== "object" || Array.isArray(e)) return bad("entry is not an object");
    const before = problems.length;
    if (id === null) bad("entry has no id");
    if (typeof e.readerName !== "string" || !e.readerName.trim()) bad("entry has no reader-facing name");
    if (typeof e.offered !== "boolean") bad("entry does not say whether it is offered");
    for (const k of Object.keys(e)) if (!ALLOWED.has(k)) bad(`unknown field "${k}"`);
    if (id !== null && !known.has(id)) bad(`refers to preset "${id}", which does not exist`);
    if (id !== null && seen.has(id)) bad(`lists preset "${id}" twice`);
    if (id !== null) seen.add(id);
    if (problems.length === before) entries.push(e as unknown as CatalogueEntry);
  });
  for (const id of presetIds) if (!seen.has(id)) problems.push({ index: null, id, message: `preset "${id}" is not in the catalogue, so no interface lists it` });
  return { entries, problems };
}
