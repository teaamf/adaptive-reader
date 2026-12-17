/**
 * Presentation regions (R3.3; r3-spec 05 §2–§3, O20 §8, O21 A5, O28 §9): a **flat** map from id to region. It is not a UI
 * framework: regions do not nest, and the main region is surrounded by others before, after, at its start or at its end.
 *
 * Each field is one registered setting (`regions.<id>.<field>`), so any field of any region changes without restating the
 * others. The layout policy supplies a template (today's layouts, stated as regions); explicit values are laid over it.
 * Placement and order decide layout only. Who is exposed to assistive technology and who owns the keyboard are separate
 * fields, resolved here by rule and reported whenever the result differs from what was asked.
 */
import { TYPOGRAPHY } from "./policies.js";

export const SCOPES = ["focus", "context", "advancement", "page", "document", "fixed"] as const;
export type Scope = (typeof SCOPES)[number];
export const PLACEMENTS = ["main", "before", "after", "start", "end"] as const;
export type Placement = (typeof PLACEMENTS)[number];
export const REGION_SIZES = ["lines", "px", "proportion", "content", "fill"] as const;
export type RegionSize = (typeof REGION_SIZES)[number];
/** A region's presentation to assistive technology. `accessible`: exposed in reading order without being the primary region. */
export const REGION_ACCESSIBILITY = ["primary", "accessible", "announced", "duplicate-hidden"] as const;
export type RegionAccessibility = (typeof REGION_ACCESSIBILITY)[number];

/** What a configuration may say about a region. Absent fields come from the layout's template, then from defaults. */
export interface RegionSpec {
  scope?: Scope;
  placement?: Placement;
  order?: number;
  size?: RegionSize;
  sizeValue?: number;
  flow?: "paginated" | "scroll" | "single-unit";
  overflow?: "clip" | "scroll" | "fit-shrink";
  visibility?: "shown" | "hidden";
  stability?: "locked" | "reflow-allowed";
  accessibility?: RegionAccessibility;
  keyboard?: "owner" | "none";
  /** Ids of the emphasis rules drawn in this region; every rule when absent. */
  emphasis?: string[];
  /** Patch over the configuration's typography, plus `scale` (magnification). */
  typography?: Record<string, string | number>;
}
export type EffectiveRegion = Required<RegionSpec>;

/** Region fields as registry settings: path suffix, type and default shown to a reader of the registry. */
export const REGION_FIELDS: ReadonlyArray<{ field: string; type: { kind: "enum"; values: readonly string[] } | { kind: "integer" | "number"; min: number; max: number } | { kind: "list" } | { kind: "string" }; doc: string }> = [
  { field: "scope", type: { kind: "enum", values: SCOPES }, doc: "Which text the region shows: the focus, the context, the advancement interval, the current page, the whole document, or the stored selection (fixed)" },
  { field: "placement", type: { kind: "enum", values: PLACEMENTS }, doc: "Where the region sits: the main area, or before (above), after (below), at the start or at the end of it" },
  { field: "order", type: { kind: "integer", min: 0, max: 99 }, doc: "Order among regions with the same placement. Layout only: never accessibility or keyboard ownership" },
  { field: "size", type: { kind: "enum", values: REGION_SIZES }, doc: "How the region is sized across the main area: lines of its own text, CSS px, a proportion of the reading area, its content, or (the main region) the space that remains" },
  { field: "sizeValue", type: { kind: "number", min: 0.05, max: 2000 }, doc: "The number for lines, px or proportion" },
  { field: "flow", type: { kind: "enum", values: ["paginated", "scroll", "single-unit"] }, doc: "paginated or scroll for the document; single-unit for every other scope" },
  { field: "overflow", type: { kind: "enum", values: ["clip", "scroll", "fit-shrink"] }, doc: "What a single-unit region does with text that does not fit: cut it at the edge, let it scroll, or shrink it down to the smallest registered size and then scroll" },
  { field: "visibility", type: { kind: "enum", values: ["shown", "hidden"] }, doc: "Whether the region is drawn" },
  { field: "stability", type: { kind: "enum", values: ["locked", "reflow-allowed"] }, doc: "locked: the region never changes size while reading. reflow-allowed: needed for a region sized by its content" },
  { field: "accessibility", type: { kind: "enum", values: REGION_ACCESSIBILITY }, doc: "primary (exactly one), accessible, announced (a polite live region while not playing) or duplicate-hidden. Only text that another accessible region holds can be hidden (O21 A5)" },
  { field: "keyboard", type: { kind: "enum", values: ["owner", "none"] }, doc: "The one region whose links are in the Tab order. Links of distinct content stay reachable whoever owns the keyboard" },
  { field: "emphasis", type: { kind: "list" }, doc: "Ids of the emphasis rules drawn in the region; all rules when not given, none when empty" },
  { field: "typography.scale", type: { kind: "number", min: 0.7, max: 4 }, doc: "Magnification of the region's text" },
  ...Object.entries(TYPOGRAPHY).map(([k, t]) => ({ field: `typography.${k}`, type: t.type === "string" ? ({ kind: "string" } as const) : { kind: t.type, min: t.min, max: t.max }, doc: `${t.doc}, in this region only` })),
];
export const REGION_ID = /^[a-z][a-z0-9-]{0,31}$/;

/** A layout policy stated as regions (05 §2). The focus panel's text region shows the **document**, not the context. */
export function templateRegions(policy: string, params: Record<string, unknown>): Record<string, RegionSpec> {
  const text: RegionSpec = { scope: "document", placement: "main", order: 1, flow: "scroll", accessibility: "primary", keyboard: "owner" };
  if (policy === "layout.paginated") return { text: { ...text, flow: "paginated" } };
  if (policy !== "layout.focus-panel") return { text };
  return {
    pane: {
      scope: "focus", placement: params.panelPosition === "after" || params.panelPosition === "center" ? "after" : "before", order: 0, size: "lines", sizeValue: 3, overflow: "clip",
      accessibility: "duplicate-hidden", keyboard: "none", emphasis: [], typography: { scale: Number(params.panelScale ?? 2) },
    },
    text,
  };
}

const DEFAULT_SIZE_VALUE: Record<RegionSize, number> = { lines: 3, px: 200, proportion: 0.33, content: 1, fill: 1 };

const MIN_PX = 24;

/** Whether everything region `a` shows is also in region `b`, whatever the reading position. Conservative: unsure is no. */
export function covers(b: Scope, a: Scope, contextIncludesFocus: boolean): boolean {
  if (b === "document" || (a === b && a !== "fixed")) return true;
  return b === "context" && a === "focus" && contextIncludesFocus;
}

export interface RegionProblem { path: string; message: string }
export interface RegionNote { path: string; requested: unknown; effective: unknown; source: "default" | "region-rule" | "inactive"; reason: string }

/**
 * Template + explicit values → the effective regions, with every derived or adjusted field reported. Pure.
 * Refused (problems): no scope, nothing shown, two main or two primary or two keyboard regions asked for explicitly, and
 * combinations no renderer could honour. Adjusted and reported: ownership whose region is hidden, and hiding unique text.
 */
export function resolveRegions(input: {
  policy: string; params: Record<string, unknown>; /** The layout parameters somebody asked for; `params` also has the defaults. */
  askedParams?: Record<string, unknown>;
  requested: Record<string, RegionSpec>; emphasis: readonly string[]; contextIncludesFocus: boolean;
}): { regions: Record<string, EffectiveRegion>; notes: RegionNote[]; problems: RegionProblem[] } {
  const { requested } = input;
  const template = templateRegions(input.policy, input.params);
  const notes: RegionNote[] = [];
  const problems: RegionProblem[] = [];
  const out: Record<string, EffectiveRegion> = {};
  const p = (id: string, field?: string) => `presentation.regions.${id}${field ? `.${field}` : ""}`;
  const bad = (id: string, field: string, message: string) => problems.push({ path: p(id, field), message });
  const rule = (id: string, field: keyof RegionSpec, effective: unknown, reason: string) => {
    if (out[id]![field] === effective) return;
    notes.push({ path: p(id, field), requested: requested[id]?.[field], effective, source: "region-rule", reason });
    (out[id] as unknown as Record<string, unknown>)[field] = effective;
  };

  for (const id of [...new Set([...Object.keys(template), ...Object.keys(requested)])].sort()) {
    const asked = requested[id] ?? {};
    const r: RegionSpec = { ...template[id], ...asked, typography: { scale: 1, ...template[id]?.typography, ...asked.typography } };
    if (!REGION_ID.test(id)) bad(id, "scope", `"${id}" is not a region id`);
    if (!r.scope) {
      bad(id, "scope", `region "${id}" is not part of this layout, so it needs a scope: what text it shows`);
      continue;
    }
    const placement = r.placement ?? "before";
    // A template's size is for the template's place: beside the main region, lines mean nothing, and a number belongs to
    // its unit. So changing only the placement or only the unit gives that unit's default instead of an impossible region.
    const beside = placement === "start" || placement === "end";
    const from = template[id];
    const size = placement === "main" ? "fill" : (asked.size ?? (beside ? "proportion" : (from?.size ?? "lines")));
    const value = (placement === "main" ? undefined : asked.sizeValue) ?? (from?.size === size ? from.sizeValue : undefined) ?? DEFAULT_SIZE_VALUE[size];
    out[id] = {
      scope: r.scope, placement, order: r.order ?? 1, size, sizeValue: value,
      // Likewise the template's flow is for the text it was written for.
      flow: asked.flow ?? (r.scope === "document" ? (from?.flow ?? "scroll") : "single-unit"),
      overflow: r.overflow ?? "scroll", visibility: r.visibility ?? "shown", stability: r.stability ?? "locked",
      accessibility: r.accessibility ?? "accessible", keyboard: r.keyboard ?? "none",
      emphasis: [...(r.emphasis ?? input.emphasis)], typography: r.typography!,
    };
    for (const [k, v] of Object.entries(out[id]!.typography)) if (asked.typography?.[k] === undefined) notes.push({ path: p(id, `typography.${k}`), requested: undefined, effective: v, source: "default", reason: template[id]?.typography?.[k] !== undefined ? `from ${input.policy}` : "region default" });
  }
  /** Every field nobody asked for and no rule set is reported as what it came from. */
  const defaults = () => {
    const said = new Set(notes.map((n) => n.path));
    for (const [id, r] of Object.entries(out)) for (const [k, v] of Object.entries(r)) {
      if (k === "typography" || requested[id]?.[k as keyof RegionSpec] !== undefined || said.has(p(id, k))) continue;
      notes.push({ path: p(id, k), requested: undefined, effective: v, source: "default", reason: template[id]?.[k as keyof RegionSpec] !== undefined ? `from ${input.policy}` : "region default" });
    }
  };
  if (problems.length) return { regions: out, notes, problems };

  const all = Object.entries(out);
  const shown = all.filter(([, r]) => r.visibility === "shown").sort(([a, x], [b, y]) => x.order - y.order || (a < b ? -1 : 1));
  if (!shown.length) return { regions: out, notes, problems: [{ path: "presentation.regions", message: "every region is hidden: at least one must be shown" }] };

  // The main area. It exists whenever anything is shown: hiding the main region gives its place to the next one.
  const mains = shown.filter(([, r]) => r.placement === "main");
  if (mains.length > 1) bad(mains[1]![0], "placement", `two regions are in the main area (${mains.map(([i]) => i).join(", ")}): place one of them before, after, at the start or at the end`);
  if (!mains.length) {
    const [id] = shown[0]!;
    rule(id, "placement", "main", "no shown region is in the main area, so the first one takes it");
    rule(id, "size", "fill", "the main region fills the space the others leave");
  }

  for (const [id, r] of shown) {
    const asked = requested[id] ?? {};
    if (r.placement === "main") {
      for (const k of ["size", "sizeValue"] as const) if (asked[k] !== undefined && asked[k] !== r[k]) notes.push({ path: p(id, k), requested: asked[k], effective: undefined, source: "inactive", reason: "the main region fills the space the others leave; its size applies when it is placed beside another" });
    } else if (r.size === "fill") bad(id, "size", "only the main region fills the remaining space");
    if (r.size === "proportion" && r.sizeValue > 0.9) bad(id, "sizeValue", `a proportion of the reading area must be at most 0.9 (got ${r.sizeValue})`);
    if ((r.placement === "start" || r.placement === "end") && r.size === "lines") bad(id, "size", "a region beside the main one is sized across, in px, as a proportion or by its content, not in lines");
    if (r.size === "px" && r.sizeValue < MIN_PX) bad(id, "sizeValue", `a region of ${r.sizeValue} px cannot hold a character: at least ${MIN_PX} px (implementation bound)`);
    if (r.size === "content" && r.stability !== "reflow-allowed") bad(id, "size", "a region sized by its content changes size while reading: this needs stability reflow-allowed");
    if ((r.flow === "single-unit") === (r.scope === "document")) bad(id, "flow", `scope ${r.scope} cannot be shown as ${r.flow}: the document is paginated or scrolled, every other scope is a single unit`);
    if (r.scope === "document" && asked.overflow !== undefined) notes.push({ path: p(id, "overflow"), requested: asked.overflow, effective: undefined, source: "inactive", reason: `a ${r.flow} document has its own overflow: pages or scrolling` });
    for (const e of r.emphasis) if (!input.emphasis.includes(e)) {
      if (asked.emphasis) bad(id, "emphasis", `no emphasis rule "${e}" in this configuration`);
    }
  }
  for (const id of Object.keys(out)) out[id]!.emphasis = out[id]!.emphasis.filter((e) => input.emphasis.includes(e));
  const paged = shown.filter(([, r]) => r.flow === "paginated");
  if (paged.length > 1) bad(paged[1]![0], "flow", "only one region can be paginated: the page map is one layer of the document");
  if (!paged.length) for (const [id, r] of shown) if (r.scope === "page") bad(id, "scope", "the page scope needs a paginated region: without one there are no pages");
  // Settings that cannot have an effect in this presentation are said to have none.
  const idle = (path: string, value: unknown, reason: string) => notes.push({ path, requested: value, effective: undefined, source: "inactive", reason });
  const param = (k: string, unused: string | null) => {
    const v = input.askedParams?.[k];
    if (v !== undefined && unused) idle(`presentation.layout.params.${k}`, v, unused);
  };
  const gone = out.pane?.visibility === "hidden" ? "the pane is hidden" : null;
  param("marginsEm", paged.length ? null : "page margins belong to pages, and no shown region is paginated");
  param("panelScale", gone ?? (requested.pane?.typography?.scale !== undefined ? "regions.pane.typography.scale is set and decides the size" : null));
  param("panelPosition", gone ?? (requested.pane?.placement !== undefined ? "regions.pane.placement is set and decides the place" : null));
  for (const [id, r] of all) if (r.visibility === "hidden") for (const [k, v] of Object.entries(requested[id] ?? {})) {
    if (k === "typography") for (const [t, x] of Object.entries(v as object)) idle(p(id, `typography.${t}`), x, "the region is hidden");
    else if (k !== "visibility") idle(p(id, k), v, "the region is hidden");
  }
  if (paged.length) for (const [id, r] of shown) if (r.size === "content") bad(id, "size", "a region sized by its content would repaginate the document at every step");

  // Exactly one primary region (05 §2). An explicit choice wins over the template's; a hidden region cannot be it.
  const pick = (field: "accessibility" | "keyboard", value: string, what: string): string | null => {
    const explicit = shown.filter(([id]) => requested[id]?.[field] === value);
    if (explicit.length > 1) bad(explicit[1]![0], field, `two regions are ${what} (${explicit.map(([i]) => i).join(", ")}): exactly one can be`);
    return (explicit[0] ?? shown.find(([id, r]) => r[field] === value && requested[id]?.[field] === undefined))?.[0] ?? null;
  };
  const mainId = shown.find(([, r]) => r.placement === "main")?.[0] ?? shown[0]![0];
  const primary = pick("accessibility", "primary", "primary") ?? mainId;
  rule(primary, "accessibility", "primary", "no shown region was the primary one, so the main region is");
  for (const [id, r] of shown) if (id !== primary && r.accessibility === "primary") rule(id, "accessibility", "accessible", `region "${primary}" is the primary one`);
  // O21 A5: duplicate suppression applies only to duplicated content, whatever asked for it.
  const exposed = () => shown.filter(([, r]) => r.accessibility !== "duplicate-hidden");
  for (const [id, r] of shown) {
    if (id === primary) continue;
    const holder = exposed().find(([other, o]) => other !== id && covers(o.scope, r.scope, input.contextIncludesFocus));
    if (r.accessibility === "duplicate-hidden" && !holder) rule(id, "accessibility", "accessible", "no other shown accessible region holds this text, so hiding it from assistive technology would remove it (O21 A5)");
    else if (requested[id]?.accessibility === undefined && template[id]?.accessibility !== "duplicate-hidden" && holder && r.accessibility === "accessible") rule(id, "accessibility", "duplicate-hidden", `its text is also in region "${holder[0]}", which stays accessible`);
  }
  const owner = pick("keyboard", "owner", "the keyboard owner") ?? primary;
  if (out[owner]!.accessibility === "duplicate-hidden") {
    if (requested[owner]?.keyboard === "owner") bad(owner, "keyboard", "a region hidden from assistive technology cannot own the keyboard");
  }
  const effectiveOwner = out[owner]!.accessibility === "duplicate-hidden" ? primary : owner;
  rule(effectiveOwner, "keyboard", "owner", "no other shown region owns the keyboard, so the primary region does");
  for (const [id, r] of shown) if (id !== effectiveOwner && r.keyboard === "owner") rule(id, "keyboard", "none", `region "${effectiveOwner}" owns the keyboard`);
  defaults();
  return { regions: out, notes, problems };
}

/** The shown regions in drawing order. */
export const shownRegions = (regions: Readonly<Record<string, EffectiveRegion>> | undefined): Array<[string, EffectiveRegion]> =>
  Object.entries(regions ?? {}).filter(([, r]) => r.visibility === "shown").sort(([a, x], [b, y]) => x.order - y.order || (a < b ? -1 : 1));
