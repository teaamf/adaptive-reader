/**
 * Session records (ADR-010, integrity amendment M5.1). Exported separately:
 *
 *  | Record                  | Purpose                                   | Format                      |
 *  |-------------------------|-------------------------------------------|-----------------------------|
 *  | Action journal          | Reconstruct what happened (replay)        | JSON Lines, header first    |
 *  | Observation log         | Measure the interface (estimates)         | JSON Lines, header first    |
 *  | Session manifest        | Identify, pair and check the other files  | JSON                        |
 *  | Experimental assignment | Identify the experimental condition       | JSON                        |
 *
 * Every export has a `sessionId` and its own `exportId` (two exports of one session are different points in
 * its history). The manifest stores every effective configuration used during the session, keyed by its
 * hash, the entry counts, a SHA-256 of each file and the completion status. Validation checks that the
 * files belong together and are internally consistent. It does not establish authenticity: whoever can
 * rewrite the files and the manifest can recompute the hashes.
 */
import type { CanonicalDocument } from "../content/canonicalize.js";
import { type ConfigResolution, type EffectiveConfiguration, type EngineFingerprint, type ReportEntry, toModeConfig } from "../config/resolve.js";
import { manifestModesV3, type JournalV3 } from "../semantics/v3/index.js";
import { canonicalHash, sha256Hex } from "../hash.js";
import type { LayerKind, SpanLayer } from "../segmentation/layers.js";
import { digest, type Journal, type JournalEntry, type JournalSemantics, type StateDigest } from "../state/session.js";
import type { ModeConfig, ReadingContext } from "../state/types.js";
import type { Observation } from "./observations.js";

export type SessionStatus = "completed" | "in-progress" | "interrupted";

/** Definitions shipped with every export, so a consumer can tell the time bases and quantities apart from the files alone. */
export const DATA_DICTIONARY = {
  schema: "data-dictionary/3",
  timeBases: {
    "journal.t": "Session clock (monotonic ms) when the action was dispatched by its handler; not the input event's own timestamp.",
    "observation.tMono": "Session clock (monotonic ms), the same base as journal.t.",
    "observation.tWall": "Wall-clock ISO time, informational only: it can jump (sleep, clock changes).",
    "source.timeline.scheduledAt": "Session clock when the plan's execution generation was scheduled.",
    "source.timeline.acknowledgedAt": "Session clock when the renderer acknowledged the presentation generation that started the dwell (null under clock scheduling without one).",
    "source.timeline.startedAt": "Session clock when the dwell started: the acknowledgement (presentation scheduling) or the scheduling (clock), moved back on a rate change that kept the elapsed fraction.",
    "source.timeline.dwellMs": "The plan's dwell; the advance fired at journal.t ≥ startedAt + dwellMs.",
  },
  quantities: {
    "intended presentation duration": "The plan's dwell (timing.wpm@2: base words-per-minute time of the advancement interval, plus pauses, at least one word's time for readable text).",
    "requested rate": "Words per minute before pauses, over the words whose start lies in each advancement interval.",
    "estimated presentation start": "A `presented` observation: a rendering opportunity (requestAnimationFrame, before paint). Estimated.",
    "estimated presentation interval": "ui_presentation_ms/4 (observation/4); /3 and /2 for observation/3 and observation/2 history. From presented and state observations, with censoring. Estimated.",
    "selected focal duration": "ui_subject_exposure_ms/2, kind focal, quantity selected: how long this text was the focus while presentations were recorded. It may not have been visible.",
    "intended highlight duration": "Kind highlighted, quantity intended: how long an emphasis rule of a shown region marked this text. The marks may lie outside what the region showed.",
    "planned advancement": "Kind advancement, quantity planned: the interval of the running plan.",
    "page-derived region": "Kind region, quantity page-derived: only in observation/3 logs (R3.2b). The computed page holding the position, from the page map; nobody measured what of it was on screen.",
    "estimated visible exposure": "Kinds region, focal and highlighted, quantity visible: words whose boxes lay wholly inside a region and the reading area, between recorded rendering opportunities. Not recorded while the reader scrolls. An opportunity to see the text; estimated.",
    "physical display duration": "Not measured.",
    "attentive reading time": "Not measured. Text being shown does not establish that it was read.",
    "comprehension": "Not measured by the reader; only by a separate outcome measure.",
  },
  censoring: {
    hidden: "From visibility=hidden until visible: excluded, interval censored.",
    obstructed: "From an obstruction (a sheet or panel over the reading area) until it ends: excluded, interval censored. Automatic progression is inhibited meanwhile (journalled execution inhibit/release with the sheet as source); intent is unchanged. Whether the covered unit itself was hidden is not measured: any open sheet counts.",
    suspended: "freeze/pagehide where the engine reports them: interval censored. Absence of such an event is not evidence of continuous display.",
    "clock-gap": "Flag: wall-clock and monotonic gaps disagree beyond tolerance (possible sleep or suspension without an event). Meaningless when clock is \"fake\" (tests): the session clock then does not follow real time.",
    idle: "Not applied. Inactivity is not absence of reading; an idle threshold may only be a separately labelled heuristic.",
    "open at end": "An interval open when the log ends is censored with the session status (in-progress, interrupted).",
  },
  guarantees: {
    "deterministic replay": "Identical valid inputs reproduce identical logical state transitions.",
    "internal consistency": "Modified, missing, reordered or mismatched records are detected against the expectations recorded here.",
    authenticity: "Not claimed.",
  },
} as const;

export interface StoredConfiguration {
  modeId: string;
  requestedHash: string;
  effectiveHash: string;
  effective: EffectiveConfiguration;
  report: ReportEntry[];
  engine: EngineFingerprint;
}

export interface SessionManifest {
  /** 2: v3 history (frozen semantics). 3: journal/4 and observation/3 (R3.2b). */
  schema: "session-manifest/2" | "session-manifest/3";
  /** session-manifest/3: the semantics the journal was written under (06 §5). */
  semantics?: JournalSemantics;
  /** session-manifest/3: the surface and its context, when the front end gives it (r22). */
  surface?: Record<string, unknown> | null;
  /** session-manifest/3: composition, requested, effective and recorded identities per configuration id, when known (03 §4). */
  identities?: Record<string, Record<string, string>>;
  sessionId: string;
  exportId: string;
  /** Informational wall-clock times; ordering uses the monotonic journal times. */
  startedAt: string | null;
  exportedAt: string | null;
  clock: "monotonic" | "fake";
  status: { state: SessionStatus; reason: string | null; lastCheckpoint: { t: number; at: string | null } | null };
  document: Pick<CanonicalDocument, "docId" | "href" | "revisionHash" | "sourcePackageHash" | "sourceHashBasis" | "canonicalizationVersion">;
  /** Stored layers, identified and verifiable by spansHash. Computed layers (pages) are listed by kind only. */
  layers: Array<{ kind: LayerKind; id: string; origin: SpanLayer["origin"]; spansHash: string; segmenter: { name: string; version: string } }>;
  computedLayers: LayerKind[];
  /** Every effective configuration used during the session, keyed by effective hash. */
  configurations: Record<string, StoredConfiguration>;
  /** Configuration id → effective hash at export. */
  activeConfigurations: Record<string, string>;
  device: { id: string; capabilities: Record<string, string | boolean> };
  files: {
    journal: { schema: Journal["schema"] | "action-journal/3"; entries: number; sha256: string };
    observations: { schema: "observation-log/2" | "observation-log/3" | "observation-log/4"; records: number; sha256: string };
  };
  /** The reading state after the last journal entry: replay must reproduce it (a v3 digest in session-manifest/2). */
  finalDigest: StateDigest;
  dataDictionary: typeof DATA_DICTIONARY;
}

export interface ExperimentAssignment {
  schema: "experiment-assignment/1";
  sessionId: string;
  experimentId: string;
  condition: string;
  /** The configuration the condition assigns: the intention-to-treat identity. */
  assigned: { configuration: string; requestedHash: string };
  sequence: string[] | null;
  period: number | null;
  seed: string | null;
}

const storedConfig = (modeId: string, c: ConfigResolution): StoredConfiguration =>
  structuredClone({ modeId, requestedHash: c.requestedHash, effectiveHash: c.effectiveHash, effective: c.effective, report: c.report, engine: c.engine });

export interface ExportInput {
  sessionId: string;
  exportId: string;
  doc: CanonicalDocument;
  layers: Partial<Record<LayerKind, SpanLayer>>;
  /** Every configuration resolution used during the session (duplicates by hash are fine). */
  history: Array<{ modeId: string; resolution: ConfigResolution }>;
  /** Configuration id → resolution at export. */
  active: Record<string, ConfigResolution>;
  device: { id: string; capabilities: Record<string, string | boolean> };
  clock: SessionManifest["clock"];
  startedAt?: string | null;
  exportedAt?: string | null;
  journal: Journal;
  observations: readonly Observation[];
  status: SessionStatus;
  statusReason?: string | null;
  lastCheckpoint?: SessionManifest["status"]["lastCheckpoint"];
  /** r22: surface id, version, hash and context. */
  surface?: Record<string, unknown> | null;
  identities?: Record<string, Record<string, string>>;
}

export interface SessionExport {
  manifest: SessionManifest;
  journalText: string;
  observationsText: string;
  /** Suggested file names: document, session and export identities. */
  names: { journal: string; observations: string; manifest: string };
}

/** Build the three export files and the manifest that pairs and checks them. */
export async function buildExport(x: ExportInput): Promise<SessionExport> {
  // The journal and observation log may still be growing (a live session): everything the manifest says
  // about them is taken here, synchronously with the file texts, before any await (M5.1 browser test 2).
  const journalText = journalToJsonl(x.journal, x.exportId);
  const observationsText = observationsToJsonl(x.observations, { sessionId: x.sessionId, exportId: x.exportId });
  const journalEntries = x.journal.entries.length;
  const observationRecords = x.observations.length;
  const last = x.journal.entries.at(-1);
  const finalDigest = last ? structuredClone(last.after) : digest(x.journal.initialState);
  const configurations: Record<string, StoredConfiguration> = {};
  for (const { modeId, resolution } of x.history) configurations[resolution.effectiveHash] ??= storedConfig(modeId, resolution);
  for (const [id, c] of Object.entries(x.active)) configurations[c.effectiveHash] ??= storedConfig(id, c);
  const all = Object.entries(x.layers) as Array<[LayerKind, SpanLayer]>;
  const { doc } = x;
  const manifest: SessionManifest = {
    schema: "session-manifest/3",
    semantics: structuredClone(x.journal.semantics),
    surface: x.surface ? structuredClone(x.surface) : null,
    ...(x.identities ? { identities: structuredClone(x.identities) } : {}),
    sessionId: x.sessionId,
    exportId: x.exportId,
    startedAt: x.startedAt ?? null,
    exportedAt: x.exportedAt ?? null,
    clock: x.clock,
    status: { state: x.status, reason: x.statusReason ?? null, lastCheckpoint: x.lastCheckpoint ?? null },
    document: { docId: doc.docId, href: doc.href, revisionHash: doc.revisionHash, sourcePackageHash: doc.sourcePackageHash, sourceHashBasis: doc.sourceHashBasis, canonicalizationVersion: doc.canonicalizationVersion },
    layers: all.filter(([, l]) => l.origin !== "computed").map(([kind, l]) => ({ kind, id: l.id, origin: l.origin, spansHash: l.spansHash, segmenter: { name: l.fingerprint.name, version: l.fingerprint.version } })),
    computedLayers: all.filter(([, l]) => l.origin === "computed").map(([k]) => k),
    configurations,
    activeConfigurations: Object.fromEntries(Object.entries(x.active).map(([id, c]) => [id, c.effectiveHash])),
    device: structuredClone(x.device),
    files: {
      journal: { schema: x.journal.schema, entries: journalEntries, sha256: await sha256Hex(journalText) },
      observations: { schema: "observation-log/4", records: observationRecords, sha256: await sha256Hex(observationsText) },
    },
    finalDigest,
    dataDictionary: DATA_DICTIONARY,
  };
  const base = `${doc.docId}.${x.sessionId}.${x.exportId}`;
  return { manifest, journalText, observationsText, names: { journal: `${base}.journal.jsonl`, observations: `${base}.observations.jsonl`, manifest: `${base}.manifest.json` } };
}

/**
 * Effective hash → mode configuration, for replay with configuration history. A `session-manifest/2` export
 * holds v3 history: its effective configurations are converted by the frozen v1 `toModeConfig` (R3.1a, O22 §2),
 * never by the live conversion, so a change to live configuration semantics cannot reinterpret old sessions.
 */
export function manifestModes(manifest: SessionManifest): Record<string, ModeConfig> {
  if (manifest.schema === "session-manifest/2") return manifestModesV3(manifest.configurations) as unknown as Record<string, ModeConfig>;
  // session-manifest/3: the current conversion. For an R3.2b export it must still give what that engine gave (its plans name
  // the presentation key this computes); the exports in fixtures/history-v4-plan2/ pin that (O29 §2).
  if (manifest.schema === "session-manifest/3") return Object.fromEntries(Object.entries(manifest.configurations).map(([h, c]) => [h, { ...toModeConfig(c.effective), effectiveHash: h }]));
  throw new Error(`manifestModes: unsupported manifest schema "${String((manifest as { schema?: unknown }).schema)}": no configuration semantics are known for it`);
}

/**
 * Rebuild the replay context from a manifest plus the stored inputs, verifying each input against the hash
 * the manifest recorded. Modes are those active at export; `replayJournal` with `manifestModes` replays
 * each step under the configuration in force at the time.
 */
export function replayContext(manifest: SessionManifest, doc: CanonicalDocument, layers: Partial<Record<LayerKind, SpanLayer>>): ReadingContext {
  if (doc.revisionHash !== manifest.document.revisionHash) throw new Error("replayContext: document revision differs from the manifest");
  const used: Partial<Record<LayerKind, SpanLayer>> = {};
  for (const l of manifest.layers) {
    const given = layers[l.kind];
    if (!given || given.spansHash !== l.spansHash) throw new Error(`replayContext: layer "${l.kind}" missing or differs from the manifest`);
    used[l.kind] = given;
  }
  const byHash = manifestModes(manifest);
  return { doc, layers: used, modes: Object.fromEntries(Object.entries(manifest.activeConfigurations).map(([id, h]) => [id, { ...byHash[h]!, id }])) };
}

export interface ValidatedExport {
  /** Empty when the files belong together and are internally consistent. */
  problems: string[];
  /** v4, or v3 history: replay dispatches by schema. */
  journal: Journal | JournalV3 | null;
  observations: Observation[];
}

/**
 * Check that a journal file, an observation file and a manifest belong together and are internally
 * consistent: schemas, session and export identities in every file, counts, file hashes and the stored
 * configurations' hashes (recomputed, M5-18). Replay (`replayJournal` with `expect`) then checks the content.
 */
export async function validateExport(files: { manifest: SessionManifest; journalText: string; observationsText: string }): Promise<ValidatedExport> {
  const { manifest: m } = files;
  const problems: string[] = [];
  if (m.schema !== "session-manifest/2" && m.schema !== "session-manifest/3") problems.push(`unsupported manifest schema "${String(m.schema)}"`);
  if ((await sha256Hex(files.journalText)) !== m.files?.journal?.sha256) problems.push("journal file hash differs from the manifest");
  if ((await sha256Hex(files.observationsText)) !== m.files?.observations?.sha256) problems.push("observation file hash differs from the manifest");
  for (const [h, c] of Object.entries(m.configurations ?? {})) {
    const actual = await canonicalHash(c.effective);
    if (actual !== h || c.effectiveHash !== h) problems.push(`stored configuration "${c.modeId}" does not hash to ${h.slice(0, 12)}…`);
  }
  for (const [id, h] of Object.entries(m.activeConfigurations ?? {})) if (!m.configurations?.[h]) problems.push(`active configuration "${id}" is not among the stored configurations`);
  let journal: Journal | JournalV3 | null = null;
  try {
    const j = journalFromJsonlWithHeader(files.journalText);
    journal = j.journal;
    if (j.exportId !== m.exportId) problems.push(`journal belongs to export "${j.exportId}", the manifest to "${m.exportId}"`);
    if (journal.sessionId !== m.sessionId) problems.push(`journal belongs to session "${journal.sessionId}", the manifest to "${m.sessionId}"`);
    if (journal.entries.length !== m.files?.journal?.entries) problems.push(`journal has ${journal.entries.length} entries, the manifest recorded ${m.files?.journal?.entries}`);
    const pairs = m.schema === "session-manifest/3" ? "action-journal/4" : "action-journal/3";
    if (journal.schema !== pairs || journal.schema !== m.files?.journal?.schema) problems.push(`journal schema "${journal.schema}" does not pair with ${m.schema} (expected ${pairs}, the manifest recorded "${String(m.files?.journal?.schema)}")`);
    if (m.schema === "session-manifest/3" && JSON.stringify((journal as Journal).semantics) !== JSON.stringify(m.semantics)) problems.push("the journal's semantics header differs from the manifest's");
  } catch (e) {
    problems.push(`journal: ${e instanceof Error ? e.message : String(e)}`);
  }
  let observations: Observation[] = [];
  try {
    const o = observationsFromJsonlWithHeader(files.observationsText);
    observations = o.observations;
    if (o.exportId !== m.exportId) problems.push(`observation log belongs to export "${o.exportId}", the manifest to "${m.exportId}"`);
    if (o.sessionId !== m.sessionId) problems.push(`observation log belongs to session "${o.sessionId}", the manifest to "${m.sessionId}"`);
    const foreign = observations.filter((x) => x.sessionId !== m.sessionId).length;
    if (foreign) problems.push(`${foreign} observation(s) belong to another session`);
    if (observations.length !== m.files?.observations?.records) problems.push(`observation log has ${observations.length} records, the manifest recorded ${m.files?.observations?.records}`);
    if (observations.some((x, i) => x.id !== i)) problems.push("observation ids are not consecutive (records missing, duplicated or reordered)");
  } catch (e) {
    problems.push(`observations: ${e instanceof Error ? e.message : String(e)}`);
  }
  // Every configuration the records refer to must be stored, and observations may refer only to journal
  // entries that exist (F2).
  const stored = (h: unknown) => typeof h !== "string" || Boolean(m.configurations?.[h]);
  if (journal) {
    const refs = [journal.initialConfigurations, ...(journal.entries as Array<{ kind: string; configurations?: Record<string, string | null> }>).map((e) => (e.kind === "context" ? e.configurations ?? {} : {}))];
    if (refs.some((r) => Object.values(r ?? {}).some((h) => !stored(h)))) problems.push("the journal refers to a configuration the manifest does not store");
  }
  const entries = journal?.entries.length ?? 0;
  for (const x of observations) {
    const p = (x.payload ?? {}) as Record<string, unknown>;
    if (!stored(p.effectiveHash)) {
      problems.push(`observation ${x.id} refers to configuration ${String(p.effectiveHash).slice(0, 12)}…, which the manifest does not store`);
      break;
    }
    const refsSeq = [x.seq, p.stateSeq, p.causeSeq].filter((v): v is number => typeof v === "number");
    if (refsSeq.some((v) => v < 0 || v >= entries)) {
      problems.push(`observation ${x.id} refers to journal entry ${refsSeq.join("/")}, which the journal does not have`);
      break;
    }
  }
  return { problems, journal, observations };
}

// ---------- JSON Lines ----------

export const toJsonl = (records: readonly unknown[]): string => records.map((r) => JSON.stringify(r)).join("\n") + (records.length ? "\n" : "");
const fromJsonl = (text: string): unknown[] => text.split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as unknown);

/** Journal as JSON Lines: a header line (schema, semantics, session, export, initial state and configurations), then one line per entry. */
export function journalToJsonl(j: Journal | JournalV3, exportId: string | null = null): string {
  const semantics = "semantics" in j ? { semantics: j.semantics } : {};
  return toJsonl([{ schema: j.schema, ...semantics, sessionId: j.sessionId, exportId, initialState: j.initialState, initialConfigurations: j.initialConfigurations, initialLayers: j.initialLayers }, ...j.entries]);
}

function journalFromJsonlWithHeader(text: string): { journal: Journal | JournalV3; exportId: string | null } {
  const [head, ...entries] = fromJsonl(text) as [Record<string, unknown> & { exportId?: string | null }, ...JournalEntry[]];
  if (head?.schema !== "action-journal/3" && head?.schema !== "action-journal/4") throw new Error(`not an action-journal/3 or /4 export (schema "${String(head?.schema)}")`);
  const common = { sessionId: head.sessionId, initialState: head.initialState, initialConfigurations: head.initialConfigurations, initialLayers: head.initialLayers, entries };
  const journal = (head.schema === "action-journal/4" ? { schema: head.schema, semantics: head.semantics, ...common } : { schema: head.schema, ...common }) as unknown as Journal | JournalV3;
  return { journal, exportId: head.exportId ?? null };
}

/** A journal from JSON Lines: v4, or v3 history (replay dispatches by schema). */
export function journalFromJsonl(text: string): Journal | JournalV3 {
  return journalFromJsonlWithHeader(text).journal;
}

export function observationsToJsonl(obs: readonly Observation[], header: { sessionId: string; exportId: string | null } | null = null): string {
  const log = (obs[0]?.schema ?? "observation/4").replace("observation/", "observation-log/");
  return toJsonl(header ? [{ schema: log, sessionId: header.sessionId, exportId: header.exportId }, ...obs] : obs);
}

function observationsFromJsonlWithHeader(text: string): { observations: Observation[]; sessionId: string | null; exportId: string | null } {
  const all = fromJsonl(text) as Array<{ schema?: unknown; sessionId: string; exportId?: string | null }>;
  const headSchema = all[0]?.schema;
  const head = typeof headSchema === "string" && /^observation-log\/[234]$/.test(headSchema) ? all.shift()! : null;
  // One log holds one record schema: observation/4 (R3.3), or /3 (R3.2b) or /2, history that is never recomputed as a later one.
  const record = head ? (headSchema as string).replace("observation-log/", "observation/") : all[0]?.schema;
  if ((all.length && !(typeof record === "string" && /^observation\/[234]$/.test(record))) || all.some((o) => o.schema !== record)) throw new Error("not an observation/2, /3 or /4 log");
  return { observations: all as unknown as Observation[], sessionId: head?.sessionId ?? null, exportId: head?.exportId ?? null };
}

/** Observations from JSON Lines, with or without the export header. */
export const observationsFromJsonl = (text: string): Observation[] => observationsFromJsonlWithHeader(text).observations;
