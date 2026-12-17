/**
 * ADR-003: segmentations are stored, versioned span layers. The spans are
 * persisted; the fingerprint identifies how they were made, but is never a
 * promise that another engine would regenerate them identically.
 */
import { type CanonicalDocument, indexOf } from "../content/canonicalize.js";
import { graphemeBoundaries } from "../anchors/anchor.js";
import { canonicalHash, canonicalJson } from "../hash.js";

export type LayerKind = "paragraph" | "sentence" | "phrase" | "word" | (string & {});

export interface Span {
  start: number;
  end: number;
}

export interface SegmenterFingerprint {
  name: string;
  version: string;
  locale: string | null;
  granularity: string | null;
  params: Record<string, unknown>;
  /** Engine/runtime identity, e.g. node-24.16.0 icu-77.1 unicode-16.0. */
  runtime: string;
}

export interface SpanLayer {
  schema: "span-layer/1";
  id: string;
  revisionHash: string;
  layerKind: LayerKind;
  /** "computed": derived from the current layout (pages); never persisted, regenerated on layout change. */
  origin: "authored" | "rule" | "statistical" | "llm" | "computed";
  /** True when spans tile the whole text without gaps. */
  partition: boolean;
  nestedIn: LayerKind | null;
  fingerprint: SegmenterFingerprint;
  /** SHA-256 of the RFC 8785 serialisation of `spans`; detects corrupted or edited layers. */
  spansHash: string;
  spans: Span[];
}

export function runtimeInfo(): string {
  const p = (globalThis as { process?: { versions?: Record<string, string> } }).process;
  if (p?.versions?.node) {
    const v = p.versions;
    return `node-${v.node} icu-${v.icu ?? "?"} unicode-${v.unicode ?? "?"}`;
  }
  const nav = (globalThis as { navigator?: { userAgent?: string } }).navigator;
  return nav?.userAgent ? `browser ${nav.userAgent}` : "unknown";
}

export async function makeLayer(
  doc: CanonicalDocument,
  fields: Omit<SpanLayer, "schema" | "id" | "revisionHash" | "spansHash">,
): Promise<SpanLayer> {
  const id = await canonicalHash({ revisionHash: doc.revisionHash, layerKind: fields.layerKind, fingerprint: fields.fingerprint });
  const spansHash = await canonicalHash(fields.spans);
  const layer: SpanLayer = { schema: "span-layer/1", id, revisionHash: doc.revisionHash, spansHash, ...fields };
  validateLayer(layer, doc);
  return layer;
}

export class LayerError extends Error {}

export function validateLayer(layer: SpanLayer, doc: CanonicalDocument): void {
  if (layer.schema !== "span-layer/1") throw new LayerError(`unsupported layer schema ${String(layer.schema)}`);
  if (layer.revisionHash !== doc.revisionHash) throw new LayerError("layer belongs to a different revision");
  const len = indexOf(doc).cpLength;
  const b = graphemeBoundaries(doc);
  let prevEnd = 0;
  layer.spans.forEach((s, i) => {
    if (!(Number.isInteger(s.start) && Number.isInteger(s.end) && s.start < s.end && s.end <= len)) {
      throw new LayerError(`span ${i} [${s.start}, ${s.end}) is invalid`);
    }
    if (s.start < prevEnd) throw new LayerError(`span ${i} overlaps or is out of order`);
    if (!b.has(s.start) || !b.has(s.end)) throw new LayerError(`span ${i} splits a grapheme cluster`);
    if (layer.partition && s.start !== prevEnd) throw new LayerError(`partition layer has a gap before span ${i}`);
    prevEnd = s.end;
  });
  if (layer.partition && prevEnd !== len) throw new LayerError("partition layer does not reach the end of the text");
}

/** Stable serialisation (RFC 8785) for storage. */
export function serializeLayer(layer: SpanLayer): string {
  return canonicalJson(layer);
}

/** Load a stored layer; validates it against the revision it claims to belong to. */
export async function loadLayer(json: string, doc: CanonicalDocument): Promise<SpanLayer> {
  const layer = JSON.parse(json) as SpanLayer;
  validateLayer(layer, doc);
  const expectedId = await canonicalHash({ revisionHash: layer.revisionHash, layerKind: layer.layerKind, fingerprint: layer.fingerprint });
  if (expectedId !== layer.id) throw new LayerError("layer id does not match its fingerprint");
  if ((await canonicalHash(layer.spans)) !== layer.spansHash) throw new LayerError("layer spans do not match spansHash (corrupted or edited)");
  return layer;
}

export function spanText(doc: CanonicalDocument, s: Span): string {
  return indexOf(doc).slice(s.start, s.end);
}
