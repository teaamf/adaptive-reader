/**
 * Reader surfaces (ADR-013): how the front end arranges controls around the reading area. A surface is data
 * that the interface reads: its regions (placement, height, visibility and the control groups they hold, in
 * order), the panels it offers, whether research diagnostics show, and which names it uses. A surface adds no
 * reading behaviour: every reading action still goes through the interface profile's inputs (ADR-012).
 */

import { type ControlSurface, loadSurface, type SurfaceBar, type SurfaceControl, surfaceIdentity, type SurfaceIdentity } from "@reader/core";
import { surfaceDocs } from "./load";

export type SurfaceId = "standard" | "immersive" | "lab" | "custom";
export type Panel = "contents" | "settings" | "customise" | "compose" | "sessions" | "report";

export interface SurfaceProfile {
  id: SurfaceId;
  /** Raised whenever what a reader sees or can do on this surface changes; the document's own version (R3.4). */
  version: number;
  /** The control surface document this front end executes (R3.4): bars, groups, appearance, visibility, allocation. */
  doc: ControlSurface;
  panels: readonly Panel[];
  /** Research diagnostics: offsets, focus source, configuration hash, resolution report, load time. */
  diagnostics: boolean;
  /** "reader": display names only; "research": display names with identifiers. */
  names: "reader" | "research";
}
export type { SurfaceBar, SurfaceControl };

/**
 * The surfaces offered. Each document is validated when the page loads: a broken one stops the page with its problems,
 * it is never repaired. The laboratory's layout is its own code; its document says which controls it offers, for
 * reachability, and is checked against what it draws by the browser tests.
 */
const profile = (id: SurfaceId, panels: readonly Panel[], diagnostics: boolean): SurfaceProfile => {
  const doc = loadSurface(surfaceDocs[id]);
  return { id, version: doc.metadata.version, doc, panels, diagnostics, names: doc.spec.names };
};
export const SURFACES: Record<Exclude<SurfaceId, "custom">, SurfaceProfile> = {
  standard: profile("standard", ["contents", "settings", "customise"], false),
  immersive: profile("immersive", ["contents", "settings", "customise"], false),
  lab: profile("lab", ["compose", "sessions", "report"], true),
};
/** The two surfaces a reader can choose between in Reading settings (the laboratory is opened by its address). */
const identities = new Map<ControlSurface, Promise<SurfaceIdentity>>();
const known = new Map<ControlSurface, SurfaceIdentity>();
/** The surface's identity: id, version and the canonical hash of the executed document (R3.4). */
export const surfaceIdentityOf = (s: SurfaceProfile): Promise<SurfaceIdentity> => {
  if (!identities.has(s.doc)) identities.set(s.doc, surfaceIdentity(s.doc).then((i) => (known.set(s.doc, i), i)));
  return identities.get(s.doc)!;
};
/**
 * The identity at once, when it has been computed (O30 §5): a change of surface is then recorded in the same moment as
 * it happens, so no later observation can be attributed to the surface before it. Shipped ones are computed on load.
 */
export const surfaceIdentityNow = (s: SurfaceProfile): SurfaceIdentity | null => known.get(s.doc) ?? null;
/**
 * The controls the standard reader front end can draw (StandardSurface.tsx). A surface that names any other control is
 * still valid, but that control is never counted as reachable here (R3.4, O29 §9).
 */
export const STANDARD_DRAWS: ReadonlySet<string> = new Set(["previous", "next", "playPause", "return", "reveal", "contents", "settings", "title", "progress"]);
export const READER_SURFACES: ReadonlyArray<"standard" | "immersive"> = ["standard", "immersive"];
for (const s of Object.values(SURFACES)) void surfaceIdentityOf(s);
const STORED = "rf-surface";

/** The surface this page opens with: the laboratory with `?ui=lab`, `?ui=immersive`, else the reader's last choice, else standard. */
const CUSTOM = "rf-surface-custom";
/** A document checked in the laboratory's Controls panel, kept on this device for `?ui=custom`. */
export const saveCustomSurface = (text: string) => { try { localStorage.setItem(CUSTOM, text); } catch { /* not kept */ } };
/**
 * `?ui=custom`: the stored document, validated again here. It runs as a reader surface (no diagnostics) under its own
 * identity. An invalid or missing one is refused with its problems, never repaired.
 */
const customSurface = (): SurfaceProfile => {
  const doc = loadSurface(JSON.parse(localStorage.getItem(CUSTOM) ?? "null"));
  // Its own name, never a shipped one: records grouped by id and version must not merge it with a shipped surface (R3.4 P2-5).
  if (doc.metadata.id in surfaceDocs) throw new Error(`/metadata/id: "${doc.metadata.id}" is the id of a shipped surface; give it a name of its own`);
  return { id: "custom", version: doc.metadata.version, doc, panels: ["contents", "settings", "customise"], diagnostics: false, names: doc.spec.names };
};
export const surfaceFromUrl = (search: string): SurfaceProfile => {
  const ui = new URLSearchParams(search).get("ui");
  if (ui === "custom") return customSurface();
  if (ui === "lab" || ui === "immersive" || ui === "standard") return SURFACES[ui];
  const stored = (() => { try { return localStorage.getItem(STORED); } catch { return null; } })();
  return SURFACES[READER_SURFACES.find((s) => s === stored) ?? "standard"];
};
export const rememberSurface = (id: SurfaceId) => { try { localStorage.setItem(STORED, id); } catch { /* private mode: not remembered */ } };

/** Short reader-facing names of the presets: from the preset catalogue (configurations/catalogue.json, R3.1b). */
export { READER_NAMES } from "./load";

/** Plain labels of the four dimensions (ADR-011). */
export const DIMENSION_LABELS = {
  presentation: "Layout and emphasis",
  focus: "Highlight unit",
  navigation: "Step",
  progression: "Pacing",
} as const;

/** Unit names as a reader reads them. */
export const UNIT_NAMES: Record<string, string> = { word: "Word", phrase: "Phrase", sentence: "Sentence", paragraph: "Paragraph", page: "Page" };

/** The text-width preference (ADR-013): characters per line, or null for the reading style's own width. */
export const TEXT_WIDTHS: ReadonlyArray<{ id: string; label: string; ch: number | null }> = [
  { id: "narrow", label: "Narrow", ch: 50 },
  { id: "medium", label: "Medium (the style's own)", ch: null },
  { id: "wide", label: "Wide", ch: 80 },
];

/** Messages for the engine's boundary outcome (AC-7). */
export const BOUNDARY_TEXT = { start: "Start of the book", end: "End of the book" } as const;
