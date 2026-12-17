import {
  allocationGaps, buildExport, loadSurface, type PlaybackStatus, surfaceGaps, surfaceIdentity, waysTo, type Composition, type ConfigResolution, type Dimension, FakeClock, resetDimension, canonicalHash, readPortable, type SettingLiteral, journalFromJsonl, manifestModes, observationsFromJsonl,
  presentationDurations, replayContext, replayJournal, type RestoredPosition, restorePosition, savePosition, subjectExposures, coveredRun, type SessionExport, type SessionManifest, type SessionStatus, unitIndexAt, validateExport,
} from "@reader/core";
import { Reader, totalCodePoints } from "@reader/dom";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { decodeSetting, encodeSetting, SETTING_ROWS, type SettingRow, withSetting, withSettings } from "./composition-settings";
import { ConfigurationPanel } from "./ConfigurationPanel";
import { adoptConfiguration, checkConfiguration, documentProblem, exportConfiguration, isDocumentBased, isPlain, labName, storageProblems } from "./documents";
import { FIXTURE_ID, importFile, type OpenDocument, openDocument, removeLocal, type ShelfEntry, shelf } from "./library";
import { CATALOGUE, devices, isTimedByInheritance, MODES, PRESET_NAMES, resolveModes, resolveOne } from "./load";
import { listSessions, putSession, recoverInterrupted, removeSession, type StoredSession } from "./sessions";
import { type Measured, readerName, StandardSurface } from "./StandardSurface";
import { SurfacesPanel } from "./SurfacesPanel";
import { BOUNDARY_TEXT, rememberSurface, STANDARD_DRAWS, type SurfaceId, surfaceFromUrl, SURFACES, surfaceIdentityNow, surfaceIdentityOf, type SurfaceProfile, TEXT_WIDTHS } from "./surfaces";
import { type CustomPreset, customPresetsProblem, loadCustomPresets, loadLastDocument, loadPosition, loadPrefs, storeCustomPresets, storeLastDocument, storePosition, storePrefs } from "./store";

/** Core functions exposed for browser tests (validation and replay inside a real engine). */
const core = { canonicalHash, readPortable, journalFromJsonl, observationsFromJsonl, replayJournal, replayContext, manifestModes, presentationDurations, subjectExposures, coveredRun, validateExport, loadSurface, surfaceIdentity, surfaceGaps, allocationGaps, waysTo };

/** How often a running session is checkpointed to this device (M5-8). */
const CHECKPOINT_MS = 10_000;
type Checkpoint = NonNullable<SessionManifest["status"]["lastCheckpoint"]>;

const newId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

type Snapshot = ReturnType<Reader["describe"]>;

declare global {
  interface Window {
    __lab?: {
      reader: Reader;
      document: OpenDocument;
      setDevice(d: string): void;
      setLargeText(v: boolean): void;
      setWpm(v: number | null): void;
      /** Present when the lab was opened with ?clock=fake (deterministic browser tests). */
      clock: FakeClock | null;
      /** Export the running session (status in-progress): files as text, manifest as JSON text. */
      exports(): Promise<{ journal: string; observations: string; manifest: string; names: SessionExport["names"] }>;
      /** Write a checkpoint of the running session now (tests). */
      checkpoint(): Promise<void>;
      /** Make a composition the session's (tests); false if refused. */
      compose(c: Composition): Promise<boolean>;
      /** The running configuration as a portable document, as text (R3.5). */
      configuration(): Promise<string>;
      /** Check a portable document and, if it can run, make it the session's (tests): the problems, or [] when applied. */
      importConfiguration(text: string): Promise<string[]>;
      /** Run recovery as if at time `now` (tests), never touching this page's own session. */
      recover(now: number): Promise<number>;
      sessions(): Promise<StoredSession[]>;
      core: typeof core;
      /** `current`: the surface drawn; `requested`: the one the reader chose (they differ during a fallback, O30 §2). */
      surfaces: { current(): string; requested(): string; doc(): import("@reader/core").ControlSurface; draws: string[] };
    };
  }
}

/** What each control shows, from the action it sends (never from its name alone). */
const CONTROL_LABELS: Record<string, { text: string; label: string; primary: boolean }> = {
  "nav.previous": { text: "‹", label: "Previous", primary: false },
  "nav.next": { text: "›", label: "Next", primary: false },
  "playback.pause": { text: "Pause", label: "Pause", primary: false },
  "playback.resume": { text: "Play", label: "Play", primary: true },
  "nav.return": { text: "Return to reading", label: "Return to reading", primary: true },
};
const FONT_SIZES = [14, 16, 18, 20, 22, 24, 28, 32];
const LAYERS = ["word", "phrase", "sentence", "paragraph", "page"] as const;
const isPreset = (id: unknown): id is string => typeof id === "string" && (MODES as readonly string[]).includes(id);
/** Why a stored composition cannot be used (a preset it names, or the document it runs from, is gone), or null. */
const unusable = (c: Composition | undefined): string | null => {
  if (!c || typeof c !== "object") return null;
  if (isDocumentBased(c)) return documentProblem(c.document);
  for (const id of [c.base, c.presentation, c.progression]) if (id !== undefined && !isPreset(id)) return `it names the preset "${String(id)}", which does not exist`;
  return null;
};
/** A stored composition is used only if every preset it names still exists, or the document it runs from is kept. */
const validComposition = (c: Composition | undefined): c is Composition =>
  Boolean(c && isDocumentBased(c) && unusable(c) === null && (c.settings === undefined || (typeof c.settings === "object" && c.settings !== null && !Array.isArray(c.settings)))) || Boolean(c && !isDocumentBased(c) && isPreset(c.base) && (c.settings === undefined || (typeof c.settings === "object" && c.settings !== null && !Array.isArray(c.settings))) && (c.presentation === undefined || isPreset(c.presentation)) && (c.progression === undefined || isPreset(c.progression)));
/** The preset to run while a composition cannot run here: its base, if that is a shipped preset. */
const fallbackPreset = (c: Composition) => (isPreset(c.base) ? c.base : "conventional");
const clockParam = () => new URLSearchParams(location.search).get("clock") === "fake";

export function App() {
  /**
   * The surface (ADR-013, R3.4): the laboratory with ?ui=lab; otherwise the reader's choice, which changes at once and
   * keeps the session (the change is an `interface` observation, never a reading action or a new configuration).
   */
  // A stored laboratory surface that no longer validates is refused with its problems, and the standard surface opens.
  const [surfaceProblem, setSurfaceProblem] = useState<string | null>(() => { try { surfaceFromUrl(location.search); return null; } catch (e) { return `The surface from the laboratory was refused: ${(e as Error).message}`; } });
  const [surface, setSurfaceState] = useState(() => { try { return surfaceFromUrl(location.search); } catch { return SURFACES.standard; } });
  const surfaceRef = useRef(surface);
  surfaceRef.current = surface;
  const setSurface = (id: SurfaceId) => {
    if (surface.diagnostics || id === surface.id || id === "custom" || id === "lab") return;
    rememberSurface(id);
    setSurfaceState(SURFACES[id]);
  };
  /** Revealed bars of the surface that cover the text (overlay allocation, R3.4). */
  const [covered, setCovered] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  // Names in messages: the standard surface never shows engine identifiers (AC-3); the laboratory keeps them.
  const presetLabel = (id: string) => (surface.names === "reader" ? readerName(id) : id);
  const comboLabel = (c: Composition) => (surface.names === "reader" ? (isDocumentBased(c) ? "a style from a configuration file" : isPlain(c) ? readerName(c.base) : `based on ${readerName(c.base)}`) : labName(c));
  const deviceLabel = (id: string) => (surface.names === "reader" ? ((devices[id] as { metadata?: { name?: string } } | undefined)?.metadata?.name ?? id) : id);
  const reader = useRef<Reader | null>(null);
  const saved = loadPrefs();
  const [entries, setEntries] = useState<ShelfEntry[]>([]);
  const [docId, setDocId] = useState<string | null>(null);
  const [opened, setOpened] = useState<OpenDocument | null>(null);
  // The session composition (ADR-011): a preset, or a preset with some dimensions taken from elsewhere.
  const savedComposition: Composition = validComposition(saved.composition) ? saved.composition : { base: isPreset(saved.mode) ? saved.mode : "conventional" };
  const [composition, setComposition] = useState<Composition>(savedComposition);
  const startComposition = useRef(composition);
  const [customPresets, setCustomPresets] = useState<CustomPreset[]>(() => loadCustomPresets().filter((p) => validComposition(p.composition)));
  // O31 §3 (closure P1-1, P2-1): what could not be used is kept in storage as it was. Unusable presets are
  // written back beside the usable ones, and the stored session composition stays the request until the person
  // chooses another one (ADR-011: a fallback never overwrites the request).
  const [heldPresetList] = useState(() => loadCustomPresets().filter((p) => !validComposition(p.composition)));
  const heldPresets = useRef(heldPresetList);
  const heldComposition = useRef<Composition | null>(saved.composition && !validComposition(saved.composition) ? saved.composition : null);
  /** Stored compositions that could not be used, with why (r3-spec 09: reported, never silently dropped). */
  const [restored] = useState(() => {
    const lastLost = Boolean(saved.composition && !validComposition(saved.composition));
    const lostPresets = loadCustomPresets().filter((p) => !validComposition(p.composition));
    const presetsProblem = customPresetsProblem();
    const storage = [...storageProblems(), ...(presetsProblem ? [presetsProblem] : [])]; // O31 §3: a malformed store is reported, never fatal, never erased
    return {
      problems: [
        ...(lastLost ? [`Your last combination was not restored: ${unusable(saved.composition) ?? "it is not a valid composition"}.`] : []),
        ...lostPresets.map((p) => `Your preset "${p.name}" is kept but cannot be used: ${unusable(p.composition) ?? "it is not a valid composition"}.`),
        ...storage,
      ],
      // F5: the standard surface says it in reader words, without engine identifiers (AC-3), where it is seen.
      reader: [
        ...(lastLost ? ["Your last reading setup could not be restored on this device, so a standard style is used."] : []),
        ...(lostPresets.length ? ["Some of your saved presets cannot be used on this device."] : []),
        ...(storage.length && !lastLost ? ["Some saved settings could not be read; they were left as they were."] : []),
      ].join(" ") || null,
    };
  });
  const [restoreProblems, setRestoreProblems] = useState<string[]>(restored.problems);
  const [restoreNotice, setRestoreNotice] = useState<string | null>(restored.reader);
  const restoreNoticeRaised = useRef(false);
  const [showCompose, setShowCompose] = useState(false);
  const [composeNote, setComposeNote] = useState<string | null>(() => (!restored.problems.length ? null : surface.names === "reader" ? restored.reader : restored.problems.join(" ")));
  const [presetName, setPresetName] = useState("");
  /** Compositions used on this page: they stay resolvable, so the journal can always refer to them. */
  const used = useRef<Composition[]>([savedComposition]);
  const compositionRef = useRef(composition);
  compositionRef.current = composition;
  /**
   * The latest composition asked for, set at once (F-R26-1): a second change made before the first has resolved
   * and rendered builds on the first, instead of on the stale composition of the last render.
   */
  const requestedComposition = useRef<Composition>(savedComposition);
  const customRef = useRef(customPresets);
  customRef.current = customPresets;
  const applyCompositionRef = useRef<(c: Composition) => Promise<boolean>>(async () => false);
  const allCompositions = () => [...used.current, ...customRef.current.map((p) => p.composition)];
  const [device, setDevice] = useState(saved.device && saved.device in devices ? saved.device : "desktop");
  const [largeText, setLargeText] = useState(saved.largeText ?? false);
  const [fontSizePx, setFontSizePx] = useState<number | null>(saved.fontSizePx ?? null);
  const [wpm, setWpm] = useState<number | null>(saved.wpm ?? null);
  const [lineLengthCh, setLineLengthCh] = useState<number | null>(saved.lineLengthCh ?? null);
  /**
   * The one polite live region (AC-4): chapter changes, document boundaries, playback started or paused, and
   * messages. Page turns and offsets are not announced. `n` makes a repeated message announce again.
   */
  const [announcement, setAnnouncement] = useState({ text: "", n: 0 });
  const announce = (text: string) => setAnnouncement((a) => ({ text, n: a.n + 1 }));
  /** The visible message at a document boundary (AC-7); cleared after a few seconds or at the next move. */
  const [boundary, setBoundary] = useState<"start" | "end" | null>(null);
  const boundaryTimer = useRef(0);
  const configs = useRef<Record<string, ConfigResolution>>({});
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [showReport, setShowReport] = useState(false);
  /** The laboratory's Controls panel (R3.4). */
  const [showSurfaces, setShowSurfaces] = useState(false);
  const [notice, setNotice] = useState<{ text: string; suggestion: number | null; label: string } | null>(null);
  /**
   * The notice buttons' link to the current reader: `answer` marks its pending question answered, `saveNow`
   * saves its place. Both are swapped per reader and disconnected when it closes (V2), so a button can never
   * act on another reader's question. The pending flag itself is local to each reader (W2).
   */
  const answerNotice = useRef<() => void>(() => {});
  const saveNow = useRef<() => void>(() => {});
  const fileInput = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sessions, setSessions] = useState<StoredSession[] | null>(null);
  /** The standard surface's open sheet, if any (reported by the surface). */
  const [sheet, setSheet] = useState<string | null>(null);
  /** Orders configuration requests: a resolution that finishes after a newer request is discarded (M5-12). */
  const configRequest = useRef(0);
  const prefs = { largeText, fontSizePx, wpm, lineLengthCh };
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const deviceRef = useRef(device);
  deviceRef.current = device;

  useEffect(() => {
    if (heldComposition.current && composition !== startComposition.current) heldComposition.current = null; // the person chose another
    const request = heldComposition.current ?? composition;
    storePrefs({ mode: request.base, device, fontSizePx, wpm, largeText, lineLengthCh, composition: request });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [composition, device, fontSizePx, wpm, largeText, lineLengthCh]);
  useEffect(() => storeCustomPresets([...customPresets, ...heldPresets.current]), [customPresets]);

  // Sessions whose page was lost before they ended are marked interrupted, never completed (M5-8).
  // Sessions started on this page wait for it, so this recovery never sees them. Sessions live in other tabs
  // are protected only by their recent checkpoints (STALE_MS), not by this ordering.
  const recovery = useRef<Promise<unknown> | null>(null);
  recovery.current ??= recoverInterrupted().catch(() => {});

  // The shelf, and the document to start with: ?doc=…, else the last one read, else the fixture.
  useEffect(() => {
    shelf().then((list) => {
      setEntries(list);
      const wanted = new URLSearchParams(location.search).get("doc") ?? loadLastDocument() ?? FIXTURE_ID;
      setDocId(list.some((e) => e.id === wanted) ? wanted : FIXTURE_ID);
    }, (e) => setError(String(e)));
  }, []);

  // Open (ingest and segment) the selected document.
  useEffect(() => {
    const entry = entries.find((e) => e.id === docId);
    if (!entry) return;
    let cancelled = false;
    setBusy(true);
    openDocument(entry).then((o) => {
      if (!cancelled) {
        setOpened(o);
        setError(null);
      }
    }, (e) => setError(`Could not open ${entry.title}: ${String(e)}`)).finally(() => !cancelled && setBusy(false));
    return () => {
      cancelled = true;
    };
  }, [docId, entries]);

  // One reader per open document, starting at its saved position.
  useEffect(() => {
    if (!opened || !host.current) return;
    let cancelled = false;
    let r: Reader | null = null;
    let saveTimer = 0;
    let lastSaveAt = 0;
    /** True while this reader's saved place awaits the reader's answer: nothing may overwrite it until they answer or move. */
    let pending = false;
    // Never overwrite a saved place that is still waiting for the reader's confirmation (F1).
    const save = () => {
      clearTimeout(saveTimer);
      saveTimer = 0;
      if (r && !pending) {
        storePosition(savePosition(opened.doc, r.session.state));
        lastSaveAt = performance.now();
      }
    };
    let exportSession: (status: SessionStatus, exportId: string, lastCheckpoint?: Checkpoint | null) => Promise<SessionExport> = () => Promise.reject(new Error("no session yet"));
    // The last checkpoint whose write committed: what other exports report (F6). A checkpoint
    // record names itself, since it exists only if its own write committed.
    let persisted: Checkpoint | null = null;
    let checkpoints = 0;
    let checkpointTimer = 0;
    let ended = false;
    const meta = (status: StoredSession["status"]) => ({ title: opened.entry.title, startedAt: startedAtIso, status });
    let startedAtIso: string | null = null;
    // Every write of this session goes through one queue, after recovery: a checkpoint still being hashed
    // can never land after the final write and turn a completed session back into an open one.
    let writes: Promise<void> = (recovery.current ?? Promise.resolve()).then(() => {});
    const enqueue = (job: () => Promise<void>, what: string) => {
      writes = writes.then(job).catch((e: unknown) => console.warn(`session ${what} failed`, e));
      return writes;
    };
    // Checkpoint the whole session to this device; a failed write leaves the previous checkpoint (M5-8).
    const checkpoint = () =>
      enqueue(async () => {
        if (!r || ended) return;
        const self: Checkpoint = { t: r.clock.now(), at: new Date().toISOString() };
        const x = await exportSession("in-progress", `checkpoint-${++checkpoints}`, self);
        if (ended) return;
        await putSession(x, meta("active"));
        persisted = self;
      }, "checkpoint");
    // The session ended: write it as completed. If this write does not finish (page unloading), the last
    // checkpoint stays "active" and is recovered as interrupted: never wrongly complete.
    const finish = (reason: string) => {
      if (!r || ended) return;
      ended = true;
      clearInterval(checkpointTimer);
      r.destroy(reason);
      void enqueue(async () => putSession(await exportSession("completed", `final-${reason}`), meta("completed")), "final write");
    };
    const onHide = (e: PageTransitionEvent) => {
      save();
      if (!e.persisted) finish("pagehide"); // a page kept in the back/forward cache may come back: keep its session open
      else void checkpoint();
    };
    // Mobile browsers may kill a backgrounded tab without pagehide: also save and checkpoint when the page is hidden (V7, M5-8).
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        save();
        void checkpoint();
      }
    };
    const wanted = resolveOne(deviceRef.current, prefsRef.current, compositionRef.current).then((x) => x.id, () => null);
    Promise.all([resolveModes(deviceRef.current, prefsRef.current, allCompositions()), wanted, surfaceIdentityOf(surfaceRef.current)]).then(([configurations, composedId, surfaceAtStart]) => {
      if (cancelled || !host.current) return;
      configs.current = configurations;
      // A saved composition that does not resolve here (for example on this device) runs as its preset, but
      // stays the session's request (ADR-011: device fallbacks never overwrite the request).
      const initialMode = composedId && configurations[composedId] ? composedId : fallbackPreset(compositionRef.current);
      if (initialMode !== composedId) {
        setComposeNote(`Your combination (${comboLabel(compositionRef.current)}) is not available here; ${presetLabel(initialMode)} is used meanwhile.`);
        // P2-4: the standard surface says so too, once, in reader words (F5).
        if (!restoreNoticeRaised.current) {
          restoreNoticeRaised.current = true;
          setRestoreNotice((n) => n ?? `Your reading setup cannot be used on this device just now, so ${readerName(initialMode)} is used meanwhile.`);
        }
      }
      const savedPos = loadPosition(opened.doc.docId);
      let restored: RestoredPosition | null = null;
      try {
        restored = savedPos ? restorePosition(savedPos, opened.doc) : null;
      } catch (e) {
        // Defence in depth (W1): a stored record must never stop the reader opening.
        console.warn("saved position could not be read", e);
      }
      pending = restored?.status === "needs-confirmation";
      setNotice(restored?.status === "needs-confirmation"
        ? {
          text: "This document has changed since you last read it, and your place could not be found with confidence. Your saved place is kept until you choose.",
          suggestion: restored.suggestion,
          label: restored.basis === "proportion" ? "Go to about the same point in the book" : restored.candidates > 1 ? `Go to the most likely place (of ${restored.candidates} matches)` : "Go to the likely place",
        }
        : null);
      const startedAt = new Date().toISOString();
      startedAtIso = startedAt;
      const clock = clockParam() ? new FakeClock() : null;
      const sessionId = newId("session");
      let lastSaved = restored?.at ?? -1;
      // What onChange has already looked at: journal entries (for boundary outcomes) and the playback status.
      let seenEntries = 0;
      let lastPlayback: string | null = null;
      host.current.replaceChildren();
      r = new Reader({
        host: host.current, doc: opened.doc, layers: opened.layers, configurations, initialMode, at: restored?.at ?? 0, sessionId,
        context: { surface: surfaceAtStart }, // R3.4: id, version and the hash of the executed document
        ...(clock ? { clock } : {}),
        onChange: (x) => {
          if (cancelled) return; // a closed reader never touches the current one's state (W2, W3)
          setSnap(x.describe());
          const at = x.session.state.progress.start;
          if (at !== lastSaved) setBoundary(null); // the next move clears the boundary message
          // Feedback only: the engine's boundary outcome is journalled as before (AC-7).
          const entries = x.session.journal.entries;
          for (let i = seenEntries; i < entries.length; i++) {
            const e = entries[i]!;
            if (e.kind === "action" && e.outcome.status === "boundary") {
              const edge = e.outcome.edge;
              setBoundary(edge);
              announce(BOUNDARY_TEXT[edge]);
              clearTimeout(boundaryTimer.current);
              boundaryTimer.current = window.setTimeout(() => setBoundary(null), 4000);
            }
          }
          seenEntries = entries.length;
          const playback = x.playback;
          if (lastPlayback !== null && playback !== lastPlayback && playback !== "manual" && lastPlayback !== "manual") announce(playback === "playing" ? "Playing" : "Paused");
          lastPlayback = playback;
          if (at !== lastSaved) {
            lastSaved = at;
            // A deliberate move answers the question: from now on the current place is the reader's place.
            if (pending) {
              pending = false;
              setNotice(null);
            }
            // Throttle, not debounce: during automatic progression a debounce would never fire (F6).
            if (performance.now() - lastSaveAt > 2000) save();
            else if (!saveTimer) saveTimer = window.setTimeout(save, 2000);
          }
        },
      });
      reader.current = r;
      // The surface may have changed while this reader was being prepared (R3.4 P2-4): record the one in use now.
      // A surface changed while this reader was being prepared is recorded by the layout effect that follows (O30 §5).
      if (obstructedRef.current) r.setObstructed(true, obstructedRef.current);
      saveNow.current = save;
      answerNotice.current = () => {
        pending = false;
      };
      storeLastDocument(opened.doc.docId);
      const reader_ = r;
      const deviceAtStart = deviceRef.current;
      exportSession = (status, exportId, lastCheckpoint = persisted) => {
        const device = devices[deviceRef.current] ? deviceRef.current : deviceAtStart;
        return buildExport({
          sessionId, exportId, doc: opened.doc, layers: reader_.session.ctx.layers,
          history: [...reader_.configurationHistory.values()], active: configs.current,
          device: { id: device, capabilities: (devices[device] as { spec: { capabilities: Record<string, string | boolean> } }).spec.capabilities },
          clock: clock ? "fake" : "monotonic", startedAt, exportedAt: new Date().toISOString(),
          journal: reader_.session.journal, observations: reader_.observations.entries, status,
          lastCheckpoint, surface: { ...surfaceAtStart }, // r22: recorded beside, never inside, the configuration. R3.4: the surface the session began with; changes are `interface` observations
        });
      };
      window.__lab = {
        surfaces: { current: () => effectiveRef.current.id, requested: () => surfaceRef.current.id, doc: () => effectiveRef.current.doc, draws: [...STANDARD_DRAWS] },
        reader: reader_, document: opened, setDevice, setLargeText, setWpm, clock, core,
        exports: async () => {
          const x = await exportSession(reader_.closed ? "completed" : "in-progress", newId("export"));
          return { journal: x.journalText, observations: x.observationsText, manifest: JSON.stringify(x.manifest, null, 2), names: x.names };
        },
        checkpoint,
        compose: (c: Composition) => applyCompositionRef.current(c),
        configuration: async () => JSON.stringify(await exportConfiguration(compositionRef.current, deviceRef.current, labName(compositionRef.current)), null, 2),
        importConfiguration: async (text: string) => {
          const c = await checkConfiguration(text, deviceRef.current);
          if (!c.doc) return c.problems.length ? c.problems : ["refused"];
          // Tests adopt through here: a document that differs from its record is refused, as without acceptance in the panel.
          if (c.report?.restoration.status === "differs") return ["differs from its record: adopting it needs explicit acceptance"];
          let next: Awaited<ReturnType<typeof adoptConfiguration>>;
          try {
            next = await adoptConfiguration(c.doc);
          } catch (e) {
            return [(e as Error).message]; // not kept (storage refused, or unreadable and not overwritten)
          }
          return (await applyCompositionRef.current(next)) ? [] : ["not applied"];
        },
        recover: (now) => recoverInterrupted(now, new Set([sessionId])),
        sessions: listSessions,
      };
      seenEntries = r.session.journal.entries.length;
      lastPlayback = r.playback;
      addEventListener("pagehide", onHide);
      document.addEventListener("visibilitychange", onVisibility);
      checkpointTimer = window.setInterval(() => void checkpoint(), CHECKPOINT_MS);
      void checkpoint();
    }, (e) => setError(String(e)));
    return () => {
      cancelled = true;
      save();
      // The notice and its buttons belong to this reader: never let them act on a closed one (V2).
      saveNow.current = () => {};
      answerNotice.current = () => {};
      setNotice(null);
      // The next book starts with no snapshot or boundary message from this one (P2-2): otherwise its
      // first chapter is announced as a change, and an old "End of the book" lingers.
      setSnap(null);
      setBoundary(null);
      clearTimeout(boundaryTimer.current);
      removeEventListener("pagehide", onHide);
      document.removeEventListener("visibilitychange", onVisibility);
      clearInterval(checkpointTimer);
      finish("document-closed");
      if (reader.current === r) reader.current = null;
    };
  }, [opened]);

  // Device or preference change (font, speed): re-resolve every configuration; reading state is untouched.
  useEffect(() => {
    const r = reader.current;
    if (!r) return;
    const request = ++configRequest.current;
    resolveModes(device, prefs, allCompositions()).then((c) => {
      // Only the newest request, and only for a reader that is still open (M5-12).
      if (request !== configRequest.current || r.closed) return;
      // The combination in force may not resolve on the new device: run its preset meanwhile, keep the request.
      const active = r.session.state.activeConfiguration;
      const base = fallbackPreset(compositionRef.current);
      if (!c[active] && c[base]) {
        r.switchMode(base);
        setComposeNote(`Your combination (${comboLabel(compositionRef.current)}) is not available on this device; ${presetLabel(base)} is used meanwhile.`);
      }
      configs.current = c;
      r.reconfigure(c);
    }, (e) => setError(String(e)));
  }, [device, largeText, fontSizePx, wpm, lineLengthCh]);

  const download = (name: string, text: string, type: string) => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000); // revoked later: a revoke right after click() can cancel the download (F11)
  };
  const exportAll = async () => {
    const x = await window.__lab?.exports();
    if (!x) return;
    download(x.names.journal, x.journal, "application/jsonl");
    download(x.names.observations, x.observations, "application/jsonl");
    download(x.names.manifest, x.manifest, "application/json");
  };
  const exportStored = (s: StoredSession) => {
    download(s.names.journal, s.journalText, "application/jsonl");
    download(s.names.observations, s.observationsText, "application/jsonl");
    download(s.names.manifest, JSON.stringify(s.manifest, null, 2), "application/json");
  };
  const toggleSessions = async () => setSessions(sessions ? null : await listSessions());
  const deleteStored = async (id: string) => {
    if (!confirm("Delete this reading session from this device? This cannot be undone.")) return;
    await removeSession(id);
    setSessions(await listSessions());
  };

  const onImport = async (files: FileList | null) => {
    const file = files?.[0];
    if (fileInput.current) fileInput.current.value = ""; // choosing the same file again must work
    if (!file) return;
    try {
      const entry = await importFile(file);
      setError(null);
      setEntries(await shelf());
      setDocId(entry.id);
    } catch (e) {
      setError(`Import failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const onRemove = async () => {
    const entry = entries.find((e) => e.id === docId);
    if (!entry || entry.origin !== "local") return;
    if (!confirm(`Remove "${entry.title}" from this device? Its saved place is kept.`)) return;
    await removeLocal(entry.id);
    setEntries(await shelf());
    setDocId(FIXTURE_ID);
  };

  /**
   * Make a composition the session's (ADR-011): resolve it, add it to the reader's configurations, switch to it.
   * Position is kept (ADR-004); playback is never started by a configuration change (the reducer's rule).
   * A refused combination leaves the current configuration in force and says why.
   */
  const applyComposition = async (next: Composition, note: string | null = null): Promise<boolean> => {
    const r = reader.current;
    if (!r) return false;
    requestedComposition.current = next;
    if (isPlain(next) && configs.current[next.base]) {
      // Presets are always resolved already: switch at once, as before compositions existed. A composition
      // still being resolved must not land after this choice (review finding 5).
      ++configRequest.current;
      r.switchMode(next.base);
      compositionRef.current = { base: next.base }; // in force now, not at the next render (the export hook reads it)
      setComposition({ base: next.base });
      setComposeNote(note);
      if (surface.id === "lab") host.current?.focus(); // the standard surface keeps focus in its sheet (AC-10)
      return true;
    }
    const request = ++configRequest.current;
    try {
      const one = await resolveOne(device, prefs, next);
      if (!used.current.some((c) => JSON.stringify(c) === JSON.stringify(one.composition))) used.current.push(one.composition);
      const all = await resolveModes(device, prefs, allCompositions());
      if (request !== configRequest.current || r.closed) return false;
      all[one.id] = one.resolution;
      configs.current = all;
      r.reconfigure(all);
      r.switchMode(one.id);
      compositionRef.current = one.composition; // in force now, not at the next render (the export hook reads it)
      setComposition(one.composition);
      setComposeNote(note);
      return true;
    } catch (e) {
      if (request === configRequest.current) requestedComposition.current = compositionRef.current; // refused: the one in force stands
      setComposeNote(request === configRequest.current ? `Not applied: ${e instanceof Error ? e.message : String(e)}` : "Not applied: a newer change replaced it.");
      return false;
    } finally {
      if (surface.id === "lab") host.current?.focus(); // the standard surface keeps focus in its sheet (AC-10)
    }
  };
  applyCompositionRef.current = applyComposition;
  /** Apply preset: replaces the session's composition; personal preferences still apply. */
  const switchMode = (value: string) => {
    const custom = customPresets.find((p) => `custom:${p.id}` === value);
    // Applying a preset replaces the combination: say so before losing changes (reader-design §1).
    if (!isPlain(composition) && !customPresets.some((p) => JSON.stringify(p.composition) === JSON.stringify(composition))
      && !confirm(`Switch to ${custom ? `"${custom.name}"` : presetLabel(value)}? Your changes (${comboLabel(composition)}) are not saved as a preset and will be replaced.`)) return;
    if (!custom) return void applyComposition({ base: value });
    void applyComposition(custom.composition).then(async (ok) => {
      if (!ok) return;
      const now = (await resolveOne(device, prefs, custom.composition)).resolution.effectiveHash;
      if (now !== custom.savedHash) setComposeNote(`"${custom.name}" resolves differently from when it was saved on ${deviceLabel(custom.savedDevice)}: the presets, your preferences (text size, speed) or the device differ.`);
    });
  };
  /** Modify (or, with null, reset) one dimension; the others are kept. */
  const modify = (d: Dimension, value: string | null) => {
    const base = requestedComposition.current;
    // A configuration from a document has no parts taken from presets: its settings, or its documents, change it.
    if (isDocumentBased(base)) return setComposeNote(surface.names === "reader"
      ? "This style came from a configuration file: its parts cannot be changed one at a time. Choose a style, or Reset all, to start again."
      : "This configuration runs from a document: change it with the settings or documents in the laboratory, or choose a style first.");
    void applyComposition(value === null || value === "" ? resetDimension(base, d) : { ...base, [d]: value });
  };
  /** Set (or, with null, reset) one registered setting; everything else is kept (R3.3). */
  const modifySetting = (path: string, value: SettingLiteral | null) => void applyComposition(withSetting(requestedComposition.current, path, value));
  /** Several settings at once, as one change (removing a region). */
  const modifySettings = (changes: Record<string, SettingLiteral | null>) => void applyComposition(withSettings(requestedComposition.current, changes));
  const settingRow = ({ path, label, options }: SettingRow) => (
      <tr key={path}>
        <td><label htmlFor={`set-${path}`}>{label}</label></td>
        <td>
          <select id={`set-${path}`} value={encodeSetting(composition.settings?.[path])} onChange={(e) => modifySetting(path, decodeSetting(e.target.value))} data-testid={`set-${path}`}>
            <option value="">as in the parts above</option>
            {options.map(([v, l]) => <option key={encodeSetting(v)} value={encodeSetting(v)}>{l}</option>)}
          </select>
        </td>
        <td>{composition.settings?.[path] !== undefined && <button type="button" className="link" onClick={() => modifySetting(path, null)} aria-label={`Reset ${label}`} data-testid={`unset-${path}`}>reset</button>}</td>
      </tr>
  );
  const savePreset = async () => {
    const name = presetName.trim();
    if (!name) return;
    // Re-P3-1: a preset kept but unusable counts too; replacing it removes it from what is kept.
    if ([...customPresets, ...heldPresets.current].some((x) => x.name === name) && !confirm(`Replace your preset "${name}"?`)) return;
    try {
      const r = await resolveOne(device, prefs, composition);
      const p: CustomPreset = { id: newId("preset"), name, composition: r.composition, savedHash: r.resolution.effectiveHash, savedDevice: device, savedAt: new Date().toISOString() };
      heldPresets.current = heldPresets.current.filter((x) => x.name !== name);
      setCustomPresets([...customPresets.filter((x) => x.name !== name), p]);
      setPresetName("");
      setComposeNote(`Saved "${name}". Opening it never starts playback.`);
    } catch (e) {
      setComposeNote(`Not saved: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  const deletePreset = (p: CustomPreset) => {
    if (!confirm(`Delete the preset "${p.name}"? This cannot be undone.`)) return;
    setCustomPresets(customPresets.filter((x) => x.id !== p.id));
  };
  const modeValue = customPresets.find((p) => JSON.stringify(p.composition) === JSON.stringify(composition))
    ? `custom:${customPresets.find((p) => JSON.stringify(p.composition) === JSON.stringify(composition))!.id}`
    : isPlain(composition) ? composition.base : "composed";

  const st = snap?.state;
  const inExcursion = (st?.excursions.length ?? 0) > 0;
  const layout = snap?.layout as { page?: number } | null | undefined;
  // The profile's bindings (ADR-012) are reported too, but they are not changes to what the reader asked for.
  const changed = snap?.report.filter((e) => e.source !== "default" && e.source !== "interface" && e.source !== "inapplicable") ?? [];
  /**
   * A panel floats over the reading area, before its toggle in the page: when it opens, focus moves into it, and
   * Escape closes it and returns focus to its toggle (review of ADR-012, finding 4).
   */
  const panel = (toggle: string, close: () => void) => ({
    tabIndex: -1,
    ref: (el: HTMLElement | null) => {
      if (el && !el.dataset.opened) {
        el.dataset.opened = "1";
        el.focus();
      }
    },
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation(); // not the reader's Escape (return from an excursion)
      close();
      document.querySelector<HTMLElement>(`[data-testid="${toggle}"]`)?.focus();
    },
  });
  /** On-screen controls of the interface profile that apply now (ADR-012): name → action. */
  const controls = snap?.controls ?? {};
  /**
   * Press an on-screen control. After a pointer press, focus returns to the text so reading keys (arrows,
   * Space) keep working; after a keyboard press it stays on the control (review of ADR-012, finding 7).
   */
  const press = (name: string, byPointer: boolean) => {
    reader.current?.input(`control.${name}`);
    if (byPointer) host.current?.focus();
  };
  const chapterList = opened?.chapters ?? [];
  const chapterIndex = st && chapterList.length ? Math.max(0, unitIndexAt(chapterList, st.progress.start)) : -1;
  const dispatch = (type: string, payload?: Record<string, unknown>) => reader.current?.dispatch(payload ? { type, payload } : { type });
  // Announce a chapter change while reading (not the chapter a document opens at).
  // Keyed to the reader, not the document: the first render after a switch still holds the old reader's snapshot.
  const lastChapter = useRef<{ reader: Reader | null; index: number }>({ reader: null, index: -1 });
  useEffect(() => {
    const prev = lastChapter.current;
    lastChapter.current = { reader: reader.current, index: chapterIndex };
    if (reader.current && prev.reader === reader.current && prev.index >= 0 && chapterIndex >= 0 && chapterIndex !== prev.index) announce(chapterList[chapterIndex]!.title);
  }, [opened, chapterIndex, snap]);
  // Messages are announced by the one live region; their visible copies are not live regions themselves.
  useEffect(() => void (composeNote && announce(composeNote)), [composeNote]);
  useEffect(() => void (notice && announce(notice.text)), [notice]);
  useEffect(() => () => clearTimeout(boundaryTimer.current), []);

  /**
   * The surface drawn (O30 §2). A requested surface other than the standard one is checked against what runs and against
   * this window, every time either changes: the reading style (it may lack Pause where playing can now start, R3.4 review
   * P2-1), the playback state, and what the front end measured it can draw here (a control clipped off a narrow bar, bars
   * that leave too little room for the text). While it falls short the standard surface is drawn instead; the request is
   * kept, the fallback and its reasons are reported and recorded, and the requested surface comes back once it fits.
   */
  const [measured, setMeasured] = useState<Measured | null>(null);
  const automaticNow = Boolean(snap?.progression.capability);
  const probeStates: PlaybackStatus[] = automaticNow ? ["paused", "playing"] : ["manual"];
  const bindingsNow = reader.current?.config.effective.spec.interaction.bindings ?? null;
  const controlsIn = (s: PlaybackStatus): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const b of Object.values(bindingsNow ?? {})) if (b.trigger.startsWith("control.") && (!b.when || b.when.includes(s))) out[b.trigger.slice("control.".length)] = b.action;
    return out;
  };
  // A measurement counts only for the surface, playback states and bound controls it was taken with (re-P2-a).
  const probeKey = `${surface.id}:${surface.doc.metadata.version}:${probeStates.join(",")}:${JSON.stringify(probeStates.map(controlsIn))}`;
  const measuredNow = measured?.key === probeKey ? measured : null;
  // A request not yet measured in this window keeps the surface drawn now; its measurement follows in the next
  // synchronous render, so no surface is drawn or recorded on a prediction alone (review of O30).
  const unmeasured = !surface.diagnostics && surface.id !== "standard" && Boolean(snap && bindingsNow) && !measuredNow;
  const fallback = ((): string[] | null => {
    if (surface.diagnostics || surface.id === "standard" || !snap || !bindingsNow) return null;
    const m = measuredNow;
    const x = {
      bindings: bindingsNow, surface: surface.doc.spec, drawable: STANDARD_DRAWS,
      ...(m ? { rendered: (bar: string, c: string, s: PlaybackStatus) => m.fits[s]?.includes(`${bar}/${c}`) ?? false } : {}),
    };
    const gaps = [...surfaceGaps({ ...x, automatic: automaticNow, playing: snap.playback === "playing" }), ...(m ? allocationGaps(surface.doc.spec, m.height) : [])];
    return gaps.length ? gaps.map((g) => g.message) : null;
  })();
  const drawn = useRef<SurfaceProfile | null>(null);
  const effective: SurfaceProfile = unmeasured && drawn.current ? drawn.current : fallback ? SURFACES.standard : surface;
  const effectiveRef = useRef(effective);
  const fallbackKey = fallback?.join("|") ?? "";
  // Recorded in the same commit as the change, before any later observation of this render (O30 §5); bars of another
  // size are a declared layout, not a resize.
  useLayoutEffect(() => {
    // Declared only when the space the bars take changes, so a surface of the same size leaves no declaration open.
    const taken = (s: SurfaceProfile) => Object.values(s.doc.spec.bars).filter((b) => b.visibility !== "hidden" && b.allocation === "reserved").map((b) => `${b.edge}:${b.sizePx}`).sort().join();
    if (drawn.current && drawn.current !== effective && taken(drawn.current) !== taken(effective)) reader.current?.declareLayout("surface");
    drawn.current = effective;
    effectiveRef.current = effective;
    const r = reader.current;
    if (!r || unmeasured) return;
    const record = (e: Awaited<ReturnType<typeof surfaceIdentityOf>>, q: typeof e) => r.setSurface(e, fallback ? { requested: q, reasons: fallback } : undefined);
    const e = surfaceIdentityNow(effective);
    const q = surfaceIdentityNow(surface);
    if (e && q) return void record(e, q);
    let gone = false;
    void Promise.all([surfaceIdentityOf(effective), surfaceIdentityOf(surface)]).then(([e2, q2]) => { if (!gone) record(e2, q2); });
    return () => { gone = true; };
  }, [effective, surface, fallbackKey, unmeasured, reader.current]);
  const onReadingInput = useCallback((f: (trigger: string) => void) => reader.current?.onReadingInput(f) ?? (() => {}), [reader.current]);
  const fallbackText = fallback && `"${surface.doc.metadata.name}" does not fit here: ${fallback.join("; ")}. The standard controls are shown until it does.`;
  /**
   * What covers the reading area now (O17): a sheet of the standard surface, or a laboratory panel. Any open
   * one counts, whatever it actually hides. Paced playback is held meanwhile and resumes when it closes.
   */
  const obstructedBy = surface.diagnostics ? (showCompose ? "panel:compose" : sessions ? "panel:sessions" : showReport ? "panel:report" : showSurfaces ? "panel:surfaces" : null) : sheet ? `sheet:${sheet}` : covered ? "controls:revealed" : null;
  const obstructedRef = useRef(obstructedBy);
  obstructedRef.current = obstructedBy;
  useEffect(() => reader.current?.setObstructed(obstructedBy !== null, obstructedBy), [obstructedBy]);

  /** Shared by both surfaces: the announcer, and the boundary message (inside the stage's top overlay). */
  const announcer = <div className="visually-hidden" aria-live="polite" aria-atomic="true" data-testid="announcer">{announcement.text}{announcement.n % 2 ? "\u00a0" : ""}</div>;
  const boundaryMessage = boundary && <p className="boundary" data-testid="boundary">{BOUNDARY_TEXT[boundary]}</p>;

  if (!surface.diagnostics) {
    return (
      <StandardSurface
        surface={effective} requested={surface} probeStates={probeStates} probeKey={probeKey} controlsIn={controlsIn} onMeasured={setMeasured}
        coverNow={() => reader.current?.setObstructed(true, "controls:revealed")} uncover={() => reader.current?.setObstructed(false, "controls:revealed")} onReadingInput={onReadingInput}
        setSurface={setSurface} onCovered={setCovered} onReveal={(shown) => reader.current?.noteReveal(shown)} onDeclareLayout={(cause) => reader.current?.declareLayout(cause)} host={host} onPanel={setSheet} announcer={announcer} boundaryMessage={boundaryMessage}
        error={error ?? surfaceProblem ?? fallbackText} notice={notice} onNoticeGo={() => { answerNotice.current(); dispatch("nav.goto", { start: notice!.suggestion }); setNotice(null); saveNow.current(); }}
        onNoticeStart={() => { answerNotice.current(); setNotice(null); saveNow.current(); }}
        entries={entries} docId={docId} setDocId={setDocId} busy={busy} fileInput={fileInput} onImport={onImport} onRemove={onRemove}
        title={opened?.entry.title ?? ""} chapters={chapterList} chapterIndex={chapterIndex} goto={(start) => dispatch("nav.goto", { start })}
        snap={snap} totalLength={opened ? totalCodePoints(opened.doc) : 0} controls={controls} inExcursion={inExcursion} press={press}
        composition={composition} modeValue={modeValue} customPresets={customPresets} switchMode={switchMode} modify={modify} modifySetting={modifySetting}
        resetAll={() => void applyComposition({ base: fallbackPreset(composition) })}
        presetName={presetName} setPresetName={setPresetName} savePreset={savePreset} deletePreset={deletePreset} composeNote={composeNote} restoreNotice={restoreNotice} dismissRestoreNotice={() => setRestoreNotice(null)}
        device={device} setDevice={setDevice} fontSizePx={fontSizePx} setFontSizePx={setFontSizePx} largeText={largeText} setLargeText={setLargeText}
        wpm={wpm} setWpm={setWpm} lineLengthCh={lineLengthCh} setLineLengthCh={setLineLengthCh}
      />
    );
  }

  return (
    <div className="lab">
      <header className="toolbar shelf-bar" role="toolbar" aria-label="Document">
        <label>
          Document
          <select value={docId ?? ""} onChange={(e) => setDocId(e.target.value)} data-testid="document" data-control="library" disabled={busy}>
            {entries.map((e) => <option key={e.id} value={e.id}>{e.title}{e.origin === "local" ? " (imported)" : ""}</option>)}
          </select>
        </label>
        <label className="file">
          Import…
          <input ref={fileInput} type="file" accept=".html,.htm,.xhtml,.txt,text/html,text/plain" onChange={(e) => void onImport(e.target.files)} data-testid="import" />
        </label>
        {entries.find((e) => e.id === docId)?.origin === "local" && (
          <button type="button" onClick={() => void onRemove()} data-testid="remove">Remove</button>
        )}
        {chapterList.length > 1 && (
          <>
            {/* Both chapter controls use nav.goto, which pauses automatic progression like any jump (F7). */}
            <button type="button" disabled={chapterIndex <= 0} onClick={() => chapterIndex > 0 && dispatch("nav.goto", { start: chapterList[chapterIndex - 1]!.start })} aria-label="Previous chapter" data-testid="chapter-prev">«</button>
            <label>
              Chapter
              <select value={chapterIndex} onChange={(e) => dispatch("nav.goto", { start: chapterList[Number(e.target.value)]!.start })} data-testid="chapter" data-control="chapters">
                {chapterList.map((c, i) => <option key={c.start} value={i}>{c.title.length > 60 ? `${c.title.slice(0, 57)}…` : c.title}</option>)}
              </select>
            </label>
            <button type="button" disabled={chapterIndex >= chapterList.length - 1} onClick={() => chapterIndex < chapterList.length - 1 && dispatch("nav.goto", { start: chapterList[chapterIndex + 1]!.start })} aria-label="Next chapter" data-testid="chapter-next">»</button>
          </>
        )}
        {busy && <span>Opening…</span>}
      </header>
      <header className="toolbar reading">
        {/* The interface profile's on-screen controls (ADR-012), in their own group that never scrolls away: each
            is the input control.<name>, journalled like a tap or key, and labelled by the action it sends now. */}
        <div className="controls" role="toolbar" aria-label="Reading controls">
          {(["previous", "next", "playPause", "return"] as const).filter((name) => controls[name] && (name !== "return" || inExcursion)).map((name) => {
            const action = controls[name]!;
            const { text, label, primary } = CONTROL_LABELS[action] ?? { text: action, label: action, primary: false };
            return (
              <button
                key={name}
                type="button"
                className={primary ? "primary" : ""}
                aria-label={label}
                onClick={(e) => press(name, e.detail > 0)}
                data-control={name}
                data-testid={name === "playPause" ? "playpause" : name === "return" ? "return" : `control-${name}`}
              >
                {text}
              </button>
            );
          })}
        </div>
        <div className="settings" data-control="quickSettings">
          <label>
            Mode
            <select value={modeValue} onChange={(e) => switchMode(e.target.value)} data-testid="mode">
              {MODES.map((m) => <option key={m} value={m}>{PRESET_NAMES[m]} ({m}){CATALOGUE.find((c) => c.id === m)?.status ? ` [${CATALOGUE.find((c) => c.id === m)!.status}]` : ""}</option>)}
              {customPresets.map((p) => <option key={p.id} value={`custom:${p.id}`}>{p.name}</option>)}
              {modeValue === "composed" && <option value="composed" disabled>{labName(composition)}</option>}
            </select>
          </label>
          <label>
            Device
            <select value={device} onChange={(e) => setDevice(e.target.value)} data-testid="device">
              {Object.keys(devices).map((d) => <option key={d} value={d}>{(devices[d] as { metadata: { name?: string } }).metadata.name ?? d} ({d})</option>)}
            </select>
          </label>
          <label>
            Text
            <select value={fontSizePx ?? ""} onChange={(e) => setFontSizePx(e.target.value ? Number(e.target.value) : null)} data-testid="font-size">
              <option value="">mode default</option>
              {FONT_SIZES.map((v) => <option key={v} value={v}>{v} px</option>)}
            </select>
          </label>
          <label className="check">
            <input type="checkbox" checked={largeText} onChange={(e) => setLargeText(e.target.checked)} data-testid="large-text" />
            Large text
          </label>
          <label>
            Width
            <select value={TEXT_WIDTHS.find((w) => w.ch === lineLengthCh)?.id ?? "medium"} onChange={(e) => setLineLengthCh(TEXT_WIDTHS.find((w) => w.id === e.target.value)?.ch ?? null)} data-testid="text-width">
              {TEXT_WIDTHS.map((w) => <option key={w.id} value={w.id}>{w.label}{w.ch ? ` (${w.ch} ch)` : ""}</option>)}
            </select>
          </label>
          {snap?.progression.capability && (
          <label>
            Speed
            <select value={wpm ?? ""} onChange={(e) => setWpm(e.target.value ? Number(e.target.value) : null)} data-testid="wpm">
              <option value="">default</option>
              {[120, 180, 240, 300, 400, 600].map((v) => <option key={v} value={v}>{v} wpm</option>)}
            </select>
          </label>
          )}
        </div>
      </header>
      {/* The reading area keeps its size whatever controls show (ADR-012, F-R1-5): messages and panels are
          overlays inside this stage, never rows that push the reader. */}
      <div className="stage">
        <main ref={host} className="reader" aria-label="Reading area" data-testid="reader" />
        <div className="overlay top">
          {error && <p role="alert" className="error">{error}</p>}
          {restoreProblems.length > 0 && (
            <p className="notice" data-testid="restore-problems">{restoreProblems.join(" ")} <button type="button" className="link" onClick={() => setRestoreProblems([])}>dismiss</button></p>
          )}
          {boundaryMessage}
          {notice && (
            <p className="notice" data-testid="position-notice">
              {notice.text}{" "}
              {notice.suggestion !== null && (
                <button type="button" onClick={() => { answerNotice.current(); dispatch("nav.goto", { start: notice.suggestion }); setNotice(null); saveNow.current(); }} data-testid="position-go">{notice.label}</button>
              )}{" "}
              <button type="button" onClick={() => { answerNotice.current(); setNotice(null); saveNow.current(); }} data-testid="position-start">Start from the beginning</button>
            </p>
          )}
        </div>
        <div className="overlay bottom">
          {showCompose && (
            <section className="report compose" aria-label="Compose a reading mode" data-testid="compose-panel" {...panel("compose", () => setShowCompose(false))}>
              <p>
                Change one part of how you read; the others stay as they are. Based on <strong>{PRESET_NAMES[composition.base] ?? composition.base}</strong>.
                Changing a part never starts automatic progression.
              </p>
              <table>
                <tbody>
                  {([
                    ["presentation", "Presentation (layout and emphasis)", MODES.map((m) => [m, `as in ${PRESET_NAMES[m]}`] as const)],
                    ["focus", "Focus unit", LAYERS.map((l) => [l, l] as const)],
                    ["navigation", "Step size", LAYERS.map((l) => [l, l] as const)],
                    ["progression", "Progression", MODES.map((m) => [m, `${isTimedByInheritance(m) ? "automatic" : "manual"}, as in ${PRESET_NAMES[m]}`] as const)],
                  ] as Array<[Dimension, string, ReadonlyArray<readonly [string, string]>]>).map(([d, label, options]) => (
                    <tr key={d}>
                      <td><label htmlFor={`compose-${d}`}>{label}</label></td>
                      <td>
                        <select id={`compose-${d}`} value={composition[d] ?? ""} onChange={(e) => modify(d, e.target.value)} disabled={isDocumentBased(composition)} data-testid={`compose-${d}`}>
                          <option value="">as in {PRESET_NAMES[composition.base] ?? composition.base}</option>
                          {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                        </select>
                      </td>
                      <td>{composition[d] !== undefined && <button type="button" className="link" onClick={() => modify(d, null)} aria-label={`Reset ${label}`} data-testid={`reset-${d}`}>reset</button>}</td>
                    </tr>
                  ))}
                  {SETTING_ROWS.map(settingRow)}
                </tbody>
              </table>
              <ConfigurationPanel composition={composition} device={device} prefs={prefs} apply={applyComposition} modifySettings={modifySettings} download={download} />
              <p>
                <label>Save as <input value={presetName} onChange={(e) => setPresetName(e.target.value)} maxLength={60} data-testid="preset-name" /></label>{" "}
                <button type="button" disabled={!presetName.trim()} onClick={() => void savePreset()} data-testid="preset-save">Save preset</button>
              </p>
              {customPresets.length > 0 && (
                <ul>
                  {customPresets.map((p) => (
                    <li key={p.id}>{p.name} <button type="button" className="link" onClick={() => deletePreset(p)} aria-label={`Delete preset ${p.name}`} data-testid="preset-delete">delete</button></li>
                  ))}
                </ul>
              )}
              {composeNote && <p data-testid="compose-note">{composeNote}</p>}
            </section>
          )}
          {sessions && (
            <section className="report" aria-label="Reading sessions on this device" data-testid="sessions-panel" {...panel("sessions", () => setSessions(null))}>
              <p>Reading sessions kept on this device (personal data; exported only when you choose). An <em>interrupted</em> session ended without being closed; its files end at the last checkpoint.</p>
              <table>
                <thead><tr><th>Document</th><th>Started</th><th>Status</th><th>Entries</th><th /></tr></thead>
                <tbody>
                  {sessions.map((s) => (
                    <tr key={s.sessionId} data-status={s.status}>
                      <td>{s.title}</td><td>{s.startedAt?.slice(0, 16).replace("T", " ") ?? "—"}</td><td>{s.status === "active" ? "open" : s.status}</td><td>{s.entries}</td>
                      <td>
                        <button type="button" className="link" onClick={() => exportStored(s)}>export</button>{" "}
                        <button type="button" className="link" onClick={() => void deleteStored(s.sessionId)}>delete</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}
          {showSurfaces && (
            <SurfacesPanel bindings={reader.current?.config.effective.spec.interaction.bindings ?? null} automatic={Boolean(snap?.progression.capability)} panelProps={panel("surfaces", () => setShowSurfaces(false))} />
          )}
          {showReport && snap && (
            <section className="report" aria-label="Resolution report" data-testid="report-panel" {...panel("report", () => setShowReport(false))}>
              <table>
                <thead><tr><th>Property</th><th>Requested</th><th>Effective</th><th>Why</th></tr></thead>
                <tbody>
                  {changed.map((e) => (
                    <tr key={e.path}><td>{e.path}</td><td>{JSON.stringify(e.requested) ?? "—"}</td><td>{JSON.stringify(e.effective) ?? "dropped"}</td><td>{e.reason}</td></tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}
        </div>
      </div>
      {/* Diagnostics, not reading feedback: not a live region (AC-4); announcements come from the announcer. */}
      <footer className="status">
        <span data-testid="status-progress">at {st?.progress.start ?? "–"}</span>
        {snap && snap.pages > 0 && <span>page {(layout?.page ?? 0) + 1}/{snap.pages}</span>}
        {chapterIndex >= 0 && <span data-testid="status-chapter">{chapterList[chapterIndex]!.title.slice(0, 40)}</span>}
        <span className="focus" title={snap?.focusText ?? ""} data-control="diagnostics">{snap?.focusSource ?? ""}</span>
        {snap && snap.playback !== "manual" && <span data-testid="status-playback">{snap.playback}{snap.playback === "playing" && snap.inhibitions.length ? " (held)" : ""}</span>}
        <button type="button" className="link" onClick={() => void exportAll()} data-testid="export" data-control="export">export session</button>
        <button type="button" className="link" onClick={() => setShowCompose((v) => !v)} aria-expanded={showCompose} data-testid="compose" data-control="compose">compose</button>
        <button type="button" className="link" onClick={() => setShowSurfaces((v) => !v)} aria-expanded={showSurfaces} data-testid="surfaces" data-control="surfaces">controls</button>
        <button type="button" className="link" onClick={() => void toggleSessions()} aria-expanded={sessions !== null} data-testid="sessions" data-control="sessions">sessions</button>
        <button type="button" className="link" onClick={() => setShowReport((v) => !v)} aria-expanded={showReport} data-testid="report" data-control="report">
          config {snap?.effectiveHash.slice(0, 8)} · {changed.length} change{changed.length === 1 ? "" : "s"}
        </button>
        {opened && <span title="ingest and segmentation time">{Math.round(opened.loadMs)} ms</span>}
      </footer>
      {announcer}
    </div>
  );
}
