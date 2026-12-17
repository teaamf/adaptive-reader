/**
 * Configuration documents in the laboratory (R3.5, O30 §7). The lab's own session composition is the legacy format
 * (a preset, four parts and session settings). Anything that format cannot hold, an imported portable configuration or
 * a presentation document applied as a fragment, runs as a **document-based** composition: the portable document is
 * kept on this device and the session refers to it by id, with the lab's session settings laid on top. Both kinds
 * export as portable documents, so whatever runs can be carried to another device and reconstructed there.
 *
 * Personal preferences (text size, speed, width) stay the person's: they apply here as the person layer and are never
 * written into an exported configuration. The control surface is not part of it either; it has its own documents.
 */
import {
  applyPresentation, canonicalHash, type Composition, type ConfigResolution, ConfigurationError, exportPortable, isPlainPreset, normalizeComposition,
  compositionName, type PortableConfiguration, type PortableReport, presentationDocument, type PresetFragmentDoc, type ReadingComposition,
  type ReadingPresetDoc, type ReadingResolution, resolvePortable, SettingsRegistry, upgradeLegacyComposition, upgradeModes, upgradePreferences,
  checkPreferenceLayer, buildLibrary, type CompositionLibrary, readPortable, setValue,
} from "@reader/core";
import { DOM_RENDERER } from "@reader/dom";
import { devices, INTERFACE, interfaces, library } from "./load";

export const REGISTRY = new SettingsRegistry();
/** A document's name is a label of at most 200 characters (the portable schema); a long composition name is shortened. */
const label = (name: string) => (name.length > 200 ? `${name.slice(0, 199)}…` : name);

/** A lab composition that may refer to a stored portable document. */
export type LabComposition = Composition & { document?: string };
export const isDocumentBased = (c: Composition): c is LabComposition & { document: string } => typeof (c as LabComposition).document === "string";
/** True when the composition is a shipped preset with nothing changed. */
export const isPlain = (c: Composition) => !isDocumentBased(c) && isPlainPreset(c);

// ----- storage (O31 §3) -----
// `rf.documents` holds a map from document id to portable document; `rf.documents.accepted` lists the ids whose
// differences from their record the person accepted when adopting them. Storage is data from earlier sessions (or other
// code): its shape is checked, never assumed. A malformed collection or record is reported and left as it is: it is
// never used, never repaired and never erased by writing the rest back.
const STORE = "rf.documents";
const ACCEPTED = "rf.documents.accepted";
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const looksLikeDocument = (v: unknown): v is PortableConfiguration =>
  isObj(v) && v.kind === "PortableConfiguration" && typeof v.apiVersion === "string" && isObj(v.metadata) && isObj(v.spec);
type Raw = { ok: true; map: Record<string, unknown> } | { ok: false; reason: string };
const raw = (): Raw => {
  let text: string | null;
  try {
    text = localStorage.getItem(STORE);
  } catch {
    return { ok: false, reason: "storage cannot be read here" };
  }
  if (text === null) return { ok: true, map: {} };
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return { ok: false, reason: "the stored configuration documents are not JSON" };
  }
  return isObj(v) ? { ok: true, map: v } : { ok: false, reason: `the stored configuration documents are ${v === null ? "null" : Array.isArray(v) ? "a list" : `a ${typeof v}`}, not a collection` };
};
/** The usable stored documents, by id; malformed records are left out (and reported by `storageProblems`). */
const read = (): Record<string, PortableConfiguration> => {
  const r = raw();
  const out: Record<string, PortableConfiguration> = {};
  if (r.ok) for (const [id, v] of Object.entries(r.map)) if (looksLikeDocument(v)) out[id] = v;
  return out;
};
export const storedDocuments = read;
/** What is wrong with the stored documents, for the person to see; empty when nothing is. */
export function storageProblems(): string[] {
  const r = raw();
  const acceptance = acceptedRaw().ok ? [] : ["The stored list of accepted configuration differences could not be read; configurations that needed acceptance are not adopted until accepted again. It is left as it is."];
  if (!r.ok) return [`Stored configuration documents could not be used: ${r.reason}. They are left as they are.`, ...acceptance];
  return [...Object.entries(r.map).filter(([, v]) => !looksLikeDocument(v)).map(([id]) => `The stored configuration document "${id}" is malformed and is not used; it is left as it is.`), ...acceptance];
}
/** Why a stored document cannot be used, or null when it can. */
export function documentProblem(id: string): string | null {
  const r = raw();
  if (!r.ok) return r.reason;
  if (!Object.hasOwn(r.map, id)) return `the configuration document it runs from (${id}) is no longer kept on this device`;
  return looksLikeDocument(r.map[id]) ? null : `the configuration document it runs from (${id}) is kept but malformed`;
}
const write = (key: string, value: unknown, what: string) => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Nothing was written: what was kept before is unchanged.
    throw new Error(`${what} could not be kept on this device (storage full or unavailable); what was kept before is unchanged`);
  }
};
const acceptedRaw = (): { ok: boolean; ids: string[] } => {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(ACCEPTED) ?? "[]");
    return Array.isArray(v) && v.every((x) => typeof x === "string") ? { ok: true, ids: v as string[] } : { ok: false, ids: [] };
  } catch {
    return { ok: false, ids: [] };
  }
};
const accepted = (): string[] => acceptedRaw().ids;
const keep = async (doc: PortableConfiguration, acceptDifferences = false): Promise<string> => {
  const id = `doc-${(await canonicalHash(doc)).slice(0, 16)}`;
  const r = raw();
  if (!r.ok) throw new Error(`the configuration could not be kept: ${r.reason}, and they are not overwritten`);
  if (acceptDifferences && !acceptedRaw().ok) throw new Error("the acceptance of its differences could not be kept: the stored list of accepted differences is malformed, and it is not overwritten");
  const map = r.ok ? { ...r.map } : {};
  map[id] = doc; // every other record, malformed ones included, is written back as it was
  write(STORE, map, "the configuration");
  if (acceptDifferences && !accepted().includes(id)) {
    write(ACCEPTED, [...accepted(), id], "the acceptance of its differences");
  }
  return id;
};
const stored = (id: string): PortableConfiguration | undefined => {
  const all = read();
  return Object.hasOwn(all, id) ? all[id] : undefined;
};
/**
 * Forget a document kept for an apply that did not happen (F6), unless it was kept before: ids are
 * content-derived, so a document already kept (and perhaps used by a saved preset) may be the same one.
 */
export function forgetDocument(id: string, keptBefore: ReadonlySet<string>): void {
  if (keptBefore.has(id)) return;
  const r = raw();
  if (!r.ok || !Object.hasOwn(r.map, id)) return;
  const map = { ...r.map };
  delete map[id];
  try {
    write(STORE, map, "the change");
  } catch {
    /* nothing kept to undo */
  }
}

let upgraded: Promise<Record<string, ReadingPresetDoc>> | null = null;
/** The shipped presets as v0alpha2 documents (deterministic upgrade of configurations/modes). */
export const shippedPresets = () => (upgraded ??= upgradeModes(library, REGISTRY).then((u) => Object.fromEntries(Object.entries(u).map(([k, x]) => [k, x.document]))));

/** The v0alpha2 form of a lab composition: a library holding everything it refers to, and the composition. */
export async function toV2(c: Composition): Promise<{ library: CompositionLibrary; composition: ReadingComposition; originals: Record<string, unknown> }> {
  if (!isDocumentBased(c)) {
    const up = await upgradeLegacyComposition(library, normalizeComposition(c), REGISTRY, await shippedPresets());
    return { ...up, originals: library };
  }
  const doc = stored(c.document);
  if (!doc) throw new ConfigurationError([{ stage: "reference", source: "laboratory", path: "", message: `the configuration document "${c.document}" is no longer kept on this device` }]);
  const r = await readPortable(doc, REGISTRY);
  if (!r.library || !r.composition) throw new ConfigurationError(r.report.problems);
  let composition = r.composition;
  for (const [p, v] of Object.entries(c.settings ?? {})) composition = setValue(REGISTRY, composition, p, v);
  return { library: r.library, composition, originals: r.originals ?? {} };
}

/** The legacy preference layer of the lab, as the person layer. */
async function person(layer: unknown) {
  if (layer === undefined) return undefined;
  const bad = checkPreferenceLayer(layer);
  if (bad.length) throw new ConfigurationError(bad);
  return (await upgradePreferences(layer, REGISTRY)).document;
}

export interface DocumentResolution { id: string; composition: Composition; resolution: ConfigResolution; reading: ReadingResolution; report: PortableReport }

/** The name a document-based composition runs under: the document's name, and the session settings on top. */
export function labName(c: Composition, docName?: string): string {
  if (!isDocumentBased(c)) return compositionName(c);
  const doc = stored(c.document);
  const base = docName ?? doc?.metadata.name ?? doc?.metadata.id ?? c.document;
  const changed = Object.entries(c.settings ?? {}).map(([p, v]) => `${p}: ${typeof v === "string" ? v : JSON.stringify(v)}`);
  return `${base} (document)${changed.length ? ` · modified (${changed.join(", ")})` : ""}`;
}
const labId = async (c: LabComposition) => `document-${(await canonicalHash({ document: c.document, settings: Object.fromEntries(Object.entries(c.settings ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))) })).slice(0, 12)}`;

/** Resolve a document-based composition for a device, with the person layer. Throws ConfigurationError if refused. */
export async function resolveDocument(device: string, layer: unknown, c: LabComposition & { document: string }): Promise<DocumentResolution> {
  const doc = stored(c.document);
  if (!doc) throw new ConfigurationError([{ stage: "reference", source: "laboratory", path: "", message: `the configuration document "${c.document}" is no longer kept on this device` }]);
  const p = await person(layer);
  const id = await labId(c);
  const r = await resolvePortable({
    registry: REGISTRY, doc, device: devices[device], interfaceProfile: interfaces[INTERFACE], renderer: DOM_RENDERER, set: c.settings ?? {}, id, name: labName(c),
    local: { presets: await shippedPresets(), fragments: {} }, ...(p ? { person: p } : {}),
    adopt: { acceptDifferences: accepted().includes(c.document) },
  });
  const out: Composition = { base: c.base, document: c.document, ...(Object.keys(c.settings ?? {}).length ? { settings: structuredClone(c.settings) } : {}) } as LabComposition;
  return { id, composition: out, resolution: r.reading.resolution, reading: r.reading, report: r.report };
}

/** The portable document of a lab composition (no person layer, no surface). */
export async function exportConfiguration(c: Composition, device: string, name: string): Promise<PortableConfiguration> {
  const v2 = await toV2(c);
  return exportPortable({ registry: REGISTRY, library: v2.library, composition: v2.composition, originals: v2.originals, device: devices[device], interfaceProfile: interfaces[INTERFACE], renderer: DOM_RENDERER, metadata: { id: "configuration", name: label(name) } });
}

/**
 * Check a portable document as text: parse, read and resolve it here. Returns the report and, when it can run, the
 * lab composition that refers to it once kept. Nothing is kept by checking.
 */
export async function checkConfiguration(text: string, device: string): Promise<{ report: PortableReport | null; problems: string[]; doc?: PortableConfiguration }> {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    return { report: null, problems: [`not JSON: ${(e as Error).message}`] };
  }
  try {
    const r = await resolvePortable({ registry: REGISTRY, doc, device: devices[device], interfaceProfile: interfaces[INTERFACE], renderer: DOM_RENDERER, local: { presets: await shippedPresets(), fragments: {} } });
    return { report: r.report, problems: [], doc: doc as PortableConfiguration };
  } catch (e) {
    const report = (e as { report?: PortableReport }).report ?? null;
    return { report, problems: e instanceof ConfigurationError ? e.issues.map((i) => `${i.path ? `${i.path}: ` : ""}${i.message}`) : [String(e)] };
  }
}
/**
 * Keep a checked document on this device; the lab composition that runs it. A document whose reconstruction differs
 * from its record is kept only with `acceptDifferences` (O31 §2), and its acceptance is kept beside it.
 */
export async function adoptConfiguration(doc: PortableConfiguration, acceptDifferences = false): Promise<LabComposition & { document: string }> {
  return { base: doc.spec.composition.base.preset, document: await keep(doc, acceptDifferences) };
}

/** The presentation of a lab composition as a presentation document. */
export async function presentationOf(c: Composition, id = "presentation"): Promise<PresetFragmentDoc> {
  const v2 = await toV2(c);
  // F2: an id the configuration already holds would be refused on Apply; the next free one is offered instead.
  let free = id;
  for (let n = 2; Object.hasOwn(v2.library.fragments, free); n++) free = `${id}-${n}`;
  return presentationDocument(REGISTRY, v2.library, v2.composition, { id: free, name: "Presentation" });
}

/**
 * A lab composition with a presentation document applied: the current composition in v0alpha2 form, the document as
 * its newest fragment, exported and kept as a document-based composition. Throws ConfigurationError if refused.
 */
export async function withPresentation(c: Composition, doc: unknown, device: string, name: string): Promise<LabComposition & { document: string }> {
  const v2 = await toV2(c);
  const applied = await applyPresentation(REGISTRY, v2.library, v2.composition, doc);
  const lib = await buildLibrary(applied.library.presets, applied.library.fragments);
  const portable = await exportPortable({ registry: REGISTRY, library: lib, composition: applied.composition, originals: v2.originals, device: devices[device], interfaceProfile: interfaces[INTERFACE], renderer: DOM_RENDERER, metadata: { id: "configuration", name: label(name) } });
  return { base: applied.composition.base.preset, document: await keep(portable) };
}
