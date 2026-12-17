/**
 * The DOM reader: wires the shared core (session, reducer, selectors) to a
 * projection, a layout chosen by policy name, and the paint-emphasis engine.
 *
 *   document + spans + reading state + effective configuration
 *     → layout engine → renderer;  computed page map → navigation (via context)
 *
 * The renderer represents reading state; it never owns it. Layout results are
 * generation-stamped, so a stale measurement (rapid resize or mode switching)
 * is discarded instead of applied.
 */
import {
  type Action, advancementScope, type CanonicalDocument, classifyLink, type Clock, type LinkDecision, monotonicClock, ObservationLog, Scheduler, schedulerPort, type ConfigResolution, coveredRun, deriveContext, deriveFocus, deriveScope, indexOf, initialState, makeLayer,
  intersectSpans, type MeasuredExtents, type ModeConfig, type Outcome, positionOf, availability, type PresentationSubject, type ReadingContext, ReadingSession, runtimeInfo, type SpanLayer, toModeConfig,
} from "@reader/core";
import { EmphasisEngine, emphasisCss } from "./emphasis.js";
import { attachInput } from "./input.js";
import { Projection } from "./projection.js";
import { RegionLayout, type RegionReport } from "./regions.js";

export interface ReaderLayers {
  word: SpanLayer;
  sentence: SpanLayer;
  paragraph: SpanLayer;
  phrase: SpanLayer;
  /** Authored chapters (headings), for chapter navigation. */
  chapter?: SpanLayer;
}

export interface ReaderOptions {
  host: HTMLElement;
  doc: CanonicalDocument;
  layers: ReaderLayers;
  configurations: Record<string, ConfigResolution>;
  initialMode: string;
  at?: number;
  onChange?: (r: Reader) => void;
  /** Time source for the scheduler, journal and observations. Defaults to `performance.now()`; tests pass a FakeClock. */
  clock?: Clock;
  sessionId?: string;
  /**
   * Experimental context recorded in the `session.start` observation, for example the interface surface and its
   * version (O17). It is not reading configuration: it enters no configuration hash and no replay.
   */
  context?: Record<string, unknown>;
}

export interface LayoutStamp {
  generation: number;
  width: number;
  height: number;
  effectiveHash: string;
  /** What the measured configuration presented: a later configuration with the same key needs no new measurement. */
  presentation: string | null;
  reason: string;
}

/** Raised while the geometry the page map was measured for is no longer the one on screen (O28 §6). */
const LAYOUT_PENDING = { kind: "exposure-unestablished", source: "layout" } as const;

/** Raised while the reader has scrolled the text of the pending advance out of view (R3.3). */
const SCROLLED_AWAY = { kind: "exposure-unestablished", source: "scroll" } as const;

const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));

export class Reader {
  readonly session: ReadingSession;
  readonly projection: Projection;
  private configs: Record<string, ConfigResolution>;
  private layout: RegionLayout | null = null;
  /** What each region showed when it was last drawn (selected, rendered and visible text). */
  private regionReports: RegionReport[] = [];
  private scrollFrame = 0;
  private scrollSettled: ReturnType<typeof setTimeout> | null = null;
  private layoutKey = "";
  private readonly emphasis = new EmphasisEngine();
  private readonly style: HTMLStyleElement;
  private generation = 0;
  private destroyed = false;
  /** The layout measurement currently on screen. */
  applied: LayoutStamp | null = null;
  /** How the most recent link activation was classified (markup or heuristic), for inspection. */
  lastLink: LinkDecision | null = null;
  private readonly detach: () => void;
  private readonly observer: ResizeObserver;
  readonly clock: Clock;
  /**
   * The advancement scheduler (R3.2b). It only dispatches the plan's own transition; this reader renders whatever state
   * results and acknowledges the presentation generations it actually rendered.
   */
  readonly scheduler: Scheduler;
  /** What was presented and when (ADR-010). Not used for replay. */
  readonly observations: ObservationLog;
  private readonly unsubscribe: () => void;
  private readonly onVisibility: () => void;
  private readonly onLifecycle: (e: Event) => void;
  private presentFrame = 0;
  /** The action whose result the pending frame will present (latest wins), and the other causes of the request. */
  private pendingCause: { seq: number | null; reasons: Set<string> } = { seq: null, reasons: new Set() };
  /** The presentation generation the pending frame will render (the scheduler's allocator; 04 §6). */
  private pendingGeneration = 0;
  /** Every configuration resolution used in this session, by effective hash (the manifest's configuration history). */
  readonly configurationHistory = new Map<string, { modeId: string; resolution: ConfigResolution }>();

  constructor(private readonly opts: ReaderOptions) {
    const { host, doc, layers } = opts;
    this.configs = opts.configurations;
    this.remember(opts.configurations);
    host.classList.add("rf-host");
    host.tabIndex = 0;
    this.style = host.ownerDocument.createElement("style");
    host.ownerDocument.head.appendChild(this.style);
    this.projection = new Projection(doc, layers.paragraph, host.ownerDocument, layers.chapter);
    const ctx: ReadingContext = { doc, layers: { ...layers }, modes: this.modeConfigs() };
    this.clock = opts.clock ?? monotonicClock();
    const now = () => this.clock.now();
    const sessionId = opts.sessionId ?? "session";
    this.session = new ReadingSession(ctx, initialState(ctx, opts.initialMode, opts.at ?? 0), undefined, { now, sessionId });
    this.observations = new ObservationLog(sessionId, now);
    const doc_ = host.ownerDocument;
    this.observations.record("session.start", { configuration: opts.initialMode, visible: doc_.visibilityState === "visible", ...(opts.context ? { context: opts.context } : {}) });
    this.applyPresentation();
    // Every state change, whoever caused it (input, lab controls, the scheduler), is rendered from here.
    this.unsubscribe = this.session.subscribe((e) => {
      if (e.kind === "execution") {
        // An inhibition ended: present again, so a new interval and (when playing) a fresh acknowledgement can follow.
        if (e.entry.op === "release") this.present(null, `released:${e.entry.inhibition.kind}`);
        return;
      }
      const seq = e.kind === "action" ? e.entry.seq : e.change.seq;
      this.recordState(seq, e.kind); // synchronously: an interval closes at the transition itself
      this.guardLayout(); // Play pressed while a layout is pending waits for it
      if (e.kind !== "action") return; // context changes come from relayout/reconfigure, which render themselves
      if (e.entry.action.type === "mode.switch" && e.entry.outcome.status === "applied") {
        this.applyPresentation();
        void this.relayout("mode.switch");
      }
      // Only an applied action changes what is shown, so only it can be the cause of a presentation: a rejected
      // or no-op input in the same frame must not take over the attribution (F5).
      const applied = e.entry.outcome.status === "applied";
      this.afterChange(applied ? e.entry.seq : null, applied ? null : "unchanged");
    });
    this.scheduler = new Scheduler(schedulerPort(this.session), this.clock, () => {
      // A size change no observer has reported yet also invalidates what the plan's coverage was assessed against.
      if (!this.pending && !this.current) void this.relayout("geometry");
      // Nor need a scroll have been reported: scroll events arrive with the next frame, a timer may fire before it (O29 §4).
      else this.lookAgain();
    });
    if (doc_.visibilityState !== "visible") this.session.setHidden(true);
    this.onVisibility = () => {
      const visible = doc_.visibilityState === "visible";
      this.observations.record("visibility", { visible });
      this.session.setHidden(!visible); // hidden → system pause + hidden inhibition; showing never resumes (r5)
      if (visible) this.present(null, "visibility");
    };
    doc_.addEventListener("visibilitychange", this.onVisibility);
    // Page lifecycle, where the engine reports it: freezing and leaving the page are treated like hiding (no unseen
    // progression). Each has its own source, so a resume before pageshow does not end the pagehide suspension; coming
    // back releases the suspension only: intent was cleared and is never restored (O28 §5).
    this.onLifecycle = (e: Event) => {
      const persisted = (e as PageTransitionEvent).persisted ?? null;
      this.observations.record("lifecycle", { event: e.type, persisted });
      if (e.type === "freeze") this.session.setFrozen(true);
      if (e.type === "resume") this.session.setFrozen(false);
      if (e.type === "pagehide") this.session.setFrozen(true, "pagehide");
      if (e.type === "pageshow") this.session.setFrozen(false, "pagehide");
      // Back on screen without a visibility event (resume, back/forward cache): present again, so the time
      // shown from here opens a new interval instead of being lost (F7).
      if ((e.type === "resume" || e.type === "pageshow") && doc_.visibilityState === "visible") this.present(null, e.type);
    };
    for (const t of ["freeze", "resume", "pageshow", "pagehide"]) doc_.defaultView?.addEventListener(t, this.onLifecycle);
    if (doc_.defaultView) for (const t of ["freeze", "resume"]) doc_.addEventListener(t, this.onLifecycle);
    this.detach = attachInput(host, {
      trigger: (t, repeat = false) => {
        const binding = this.session.binding(t);
        if (repeat) {
          // A held key repeats only the action its press performed, and only if that action repeats (O30 §3): a press
          // that resumed playing never goes on to step through the binding that applies once playing. An absorbed repeat
          // is still the reader's key; a press that performed nothing leaves its repeats to the browser.
          const first = this.held.get(t);
          if (!first) return false;
          if (!binding || binding.action !== first || !this.session.registry.get(first)?.repeats) return true;
        }
        if (!binding) { this.held.delete(t); return false; }
        const out = this.session.input(t);
        if (!repeat) { if (out !== null) this.held.set(t, binding.action); else this.held.delete(t); }
        if (out !== null) for (const f of this.inputListeners) f(t);
        return out !== null;
      },
      link: (i) => this.followLink(i),
    });
    this.observer = new ResizeObserver(() => {
      // Observers can fire late for a size that is already laid out; re-measuring it is wasted work.
      if (!this.pending && this.current) return;
      // A size the interface announced (another surface, a bar given space) is not an unintended resize (R3.4, O29 §9).
      const declared = this.declared && performance.now() <= this.declared.until ? this.declared.cause : null;
      this.declared = null;
      void this.relayout(declared ?? "resize");
    });
    this.observer.observe(host);
    void this.relayout("initial");
  }

  // ---------- public API ----------

  get config(): ConfigResolution {
    return this.configs[this.session.state.activeConfiguration]!;
  }

  dispatch(action: Action): Outcome {
    return this.session.dispatch(action); // rendering follows from the session event
  }

  /**
   * An input by trigger name, as gestures and keys arrive: on-screen controls use `control.*` triggers
   * (ADR-012), so they go through the same bindings, journal source and replay. Null if nothing is bound.
   */
  input(trigger: string): Outcome | null {
    return this.session.input(trigger);
  }

  /**
   * The interface covers the reading area (`by`: what covers it) or no longer does (O17, r3-spec 02 §3). Each covering
   * element is its own source-keyed inhibition, journalled as an `execution` entry: intent is untouched, nothing advances
   * behind it, and closing one never clears another. `setObstructed(false)` with no `by` ends every obstruction this
   * reader reported. Reading state is never changed by the call itself.
   */
  setObstructed(obstructed: boolean, by: string | null = null, identity: Record<string, unknown> = {}): void {
    if (this.destroyed) return;
    const source = by ?? "interface";
    if (obstructed) {
      if (this.obstructions.has(source)) return;
      // O17 compatibility: one sheet replacing another over the text, reported without closing the first.
      // One observation says what covers the text now (O17); the replaced sheets' inhibitions are released after the new
      // one is raised, so execution is never uninhibited in between.
      const replaced = by !== null ? [...this.obstructions].filter((s) => s !== source && this.replaces) : [];
      for (const s of replaced) this.obstructions.delete(s);
      this.obstructions.add(source);
      this.observations.record("obstruction", replaced.length ? { obstructed: true, by: source, replaced } : { obstructed: true, by: source });
      this.session.setObstructed(source, true, { ...this.surface, ...identity });
      for (const s of replaced) this.session.setObstructed(s, false, { ...this.surface, ...identity });
      return;
    }
    const ending = by === null ? [...this.obstructions] : this.obstructions.has(source) ? [source] : [];
    for (const s of ending) this.endObstruction(s, identity);
  }
  private endObstruction(source: string, identity: Record<string, unknown>): void {
    this.obstructions.delete(source);
    this.observations.record("obstruction", { obstructed: this.obstructions.size > 0, by: this.obstructions.size ? [...this.obstructions].at(-1)! : null, ended: source });
    this.session.setObstructed(source, false, { ...this.surface, ...identity });
  }
  private readonly obstructions = new Set<string>();
  /** One covering sheet at a time replaces the previous one (the lab's sheets); false keeps them stacked. */
  replaces = true;
  /** The surface identity recorded with obstruction sources (r22); the current one after a change (R3.4). */
  private get surface(): Record<string, unknown> {
    const s = this.currentSurface ?? this.opts.context?.surface;
    return s && typeof s === "object" ? { surface: s } : {};
  }
  private currentSurface: Record<string, unknown> | null = null;
  private fallbackKey = "";
  /**
   * Another control surface applies from now on (R3.4): recorded as an `interface` observation, and named with later
   * obstructions. Reading state, the configuration and its identity are untouched.
   */
  setSurface(identity: { id: string; version: number; hash: string }, fallback?: { requested: { id: string; version: number; hash: string }; reasons: readonly string[] }): void {
    if (this.destroyed) return;
    const cur = this.surface.surface as { id?: string; version?: number; hash?: string } | undefined;
    // A change of request or of reasons is recorded too, even while the drawn surface stays the same (review of O30).
    const why = fallback ? JSON.stringify([fallback.requested, fallback.reasons]) : "";
    if (cur && cur.id === identity.id && cur.version === identity.version && cur.hash === identity.hash && why === this.fallbackKey) return;
    this.fallbackKey = why;
    this.currentSurface = { ...identity };
    // A fallback names the surface the reader asked for and why it is not the one in use (O30 §2).
    this.observations.record("interface", fallback
      ? { event: "surface", surface: { ...identity }, requested: { ...fallback.requested }, reasons: [...fallback.reasons] }
      : { event: "surface", surface: { ...identity } });
  }
  private declared: { cause: string; until: number } | null = null;
  /**
   * The interface is about to change the reading area's size on purpose (R3.4): the next resize within a second is laid
   * out, and recorded, as `layout:<cause>` instead of `layout:resize`. A size change after that is a resize again.
   */
  declareLayout(cause: "surface" | "allocation"): void {
    if (!this.destroyed) this.declared = { cause, until: performance.now() + 1000 };
  }
  private readonly inputListeners = new Set<(trigger: string) => void>();
  /** The action each key's last press performed, which its repeats may continue (O30 §3). */
  private readonly held = new Map<string, string>();
  /**
   * Called after a reading input from the text (a key, tap or swipe the adapter offered and a binding performed). Pointer
   * presses, selection drags and keys nothing is bound to never reach it (O30 §4). Returns the way to stop listening.
   */
  onReadingInput(f: (trigger: string) => void): () => void {
    this.inputListeners.add(f);
    return () => this.inputListeners.delete(f);
  }
  /** Bars shown on request were shown or hidden (R3.4). */
  noteReveal(shown: boolean): void {
    if (this.destroyed) return;
    this.observations.record("interface", { event: "reveal", shown, surface: (this.surface.surface as { id?: string } | undefined)?.id ?? null });
  }

  /** The derived playback state (r3-spec 02 §6): manual, paused or playing. */
  get playback(): "manual" | "paused" | "playing" {
    return this.session.playback;
  }

  /** The on-screen controls that apply now: `control.<name>` → the action it sends in the current state. */
  controls(): Record<string, string> {
    const status = this.session.playback;
    const out: Record<string, string> = {};
    for (const b of Object.values(this.config.effective.spec.interaction.bindings)) {
      if (b.trigger.startsWith("control.") && (!b.when || b.when.includes(status))) out[b.trigger.slice("control.".length)] = b.action;
    }
    return out;
  }

  switchMode(id: string): Outcome {
    return this.dispatch({ type: "mode.switch", payload: { configuration: id } });
  }

  /** New effective configurations (device or preference change). Reading state is untouched. */
  reconfigure(configurations: Record<string, ConfigResolution>): void {
    if (this.destroyed) return; // a closed reader accepts no configuration (M5-12)
    this.configs = configurations;
    this.remember(configurations);
    // Decided before the scheduler hears of the change: only an unchanged presentation keeps the measured layout (and
    // with it the elapsed dwell of a rate-only change). Anything else invalidates the page map at once (O28 §6).
    const unchanged = !this.pending && this.current;
    if (!unchanged) void this.relayout("reconfigure");
    const { extents: before, ...context } = this.session.ctx;
    const next: ReadingContext = { ...context, modes: this.modeConfigs() };
    // Drawn and measured before the scheduler plans, as for a new layout: a plan must not be scheduled on one measurement
    // and fired on another (the reader may have scrolled a little since the last one). What is presented did not change,
    // so a reader who has scrolled away is not taken back; the plan then waits with what it relied on (`scrolled`).
    const measured = unchanged ? this.draw(next, true, false) : null;
    const p0 = this.session.state.progress.start;
    const extents = measured && before && coveredRun(next, measured.visible, p0)[1] <= p0 ? before : measured;
    this.session.replaceContext(extents ? { ...next, extents } : next, "reconfigure");
    this.applyPresentation();
    if (unchanged) {
      this.present(null, "reconfigure");
      this.opts.onChange?.(this);
    }
  }

  get pending(): boolean {
    return this.applied?.generation !== this.generation;
  }

  /** True when the applied layout was measured for the current host size and for what the configuration presents. */
  get current(): boolean {
    const a = this.applied;
    const host = this.opts.host;
    return a !== null && a.width === host.clientWidth && a.height === host.clientHeight && (a.effectiveHash === this.config.effectiveHash || (a.presentation !== null && a.presentation === this.presentationKey()));
  }

  /**
   * Resolves once the applied layout is both the latest requested one *and*
   * matches the current geometry and configuration. A change that no observer
   * has reported yet (e.g. a resize between frames) triggers a catch-up layout.
   */
  async settled(): Promise<void> {
    for (;;) {
      if (this.pending) {
        await nextFrame();
        continue;
      }
      if (this.current) return;
      void this.relayout("catch-up");
      await nextFrame();
    }
  }

  describe() {
    const ctx = this.session.ctx;
    const state = this.session.state;
    const focus = deriveFocus(ctx, state);
    return {
      state,
      focusText: focus ? this.projection.textOf(focus.span) : null,
      focusSource: focus?.source ?? null,
      contextSpans: deriveContext(ctx, state).length,
      pages: ctx.layers.page?.spans.length ?? 0,
      layout: this.layout ? { policy: this.config.effective.spec.presentation.layout.policy, ...this.layout.describe() } : null,
      regions: this.regionReports,
      applied: this.applied,
      generation: this.generation,
      timeline: this.scheduler.describe(),
      actual: this.scheduler.actual(),
      playback: this.session.playback,
      progression: availability(ctx, state),
      inhibitions: this.session.inhibitions,
      configurationName: this.config.effective.metadata.name,
      layoutPolicy: this.config.effective.spec.presentation.layout.policy,
      timing: this.config.effective.spec.timing,
      interfaceProfile: this.config.effective.resolvedFrom.interface,
      controls: this.controls(),
      effectiveHash: this.config.effectiveHash,
      requestedHash: this.config.requestedHash,
      report: this.config.report,
    };
  }

  /** True once `destroy` ran: the reader accepts nothing more. */
  get closed(): boolean {
    return this.destroyed;
  }

  destroy(reason = "closed"): void {
    if (this.destroyed) return;
    // A layout pass still awaiting fonts or a frame must not apply, nor call onChange, after destroy (W3).
    this.generation++;
    this.destroyed = true;
    this.observations.record("session.end", { reason });
    this.scheduler.stop();
    this.unsubscribe();
    const doc_ = this.opts.host.ownerDocument;
    doc_.removeEventListener("visibilitychange", this.onVisibility);
    for (const t of ["freeze", "resume", "pageshow", "pagehide"]) doc_.defaultView?.removeEventListener(t, this.onLifecycle);
    for (const t of ["freeze", "resume"]) doc_.removeEventListener(t, this.onLifecycle);
    cancelAnimationFrame(this.presentFrame);
    cancelAnimationFrame(this.scrollFrame);
    if (this.scrollSettled !== null) clearTimeout(this.scrollSettled);
    this.detach();
    this.observer.disconnect();
    this.emphasis.clear();
    this.layout?.destroy();
    this.style.remove();
  }

  // ---------- internals ----------

  private modeConfigs(): Record<string, ModeConfig> {
    return Object.fromEntries(Object.entries(this.configs).map(([id, c]) => [id, { ...toModeConfig(c.effective), effectiveHash: c.effectiveHash }]));
  }

  private presentationKey(): string | null {
    return toModeConfig(this.config.effective).presentationKey ?? null;
  }

  /**
   * While a requested layout is not applied, the context still holds the previous page map. Automatic progression may not
   * rely on it: the `layout` inhibition stops execution, and the completed layout releases it. Raised only while playing
   * (nothing else depends on coverage). Presentation requests continue, so the new layout can be drawn and acknowledged.
   */
  private guardLayout(): void {
    if (this.pending && this.session.state.intent === "playing") this.session.inhibit(LAYOUT_PENDING, "a new layout is being measured", { source: "layout" });
  }

  private remember(configurations: Record<string, ConfigResolution>): void {
    for (const [modeId, resolution] of Object.entries(configurations)) {
      if (!this.configurationHistory.has(resolution.effectiveHash)) this.configurationHistory.set(resolution.effectiveHash, { modeId, resolution });
    }
  }

  private recordState(seq: number, entry: "action" | "context"): void {
    const ctx = this.session.ctx;
    const state = this.session.state;
    this.observations.record("state", {
      seq, entry, focus: deriveFocus(ctx, state)?.span ?? null, configuration: state.activeConfiguration,
      effectiveHash: this.configs[state.activeConfiguration]?.effectiveHash ?? null, playback: this.session.playback,
    }, seq);
  }

  /** Internal link → excursion or return, decided by note markup first (see `classifyLink`). */
  private followLink(index: number): void {
    const top = this.session.state.excursions.at(-1);
    const d = classifyLink(this.session.ctx.doc.structure, index, top?.target ?? null);
    this.lastLink = d;
    if (d.kind === "return") this.dispatch({ type: "nav.return" });
    else if (d.kind === "excursion") this.dispatch({ type: "nav.excursion", payload: { kind: d.excursion, start: d.start, end: d.end } });
  }

  /** Typography variables, emphasis CSS and the layout implementation for the active configuration. */
  private applyPresentation(): void {
    const eff = this.config.effective.spec.presentation;
    const host = this.opts.host;
    const t = eff.typography;
    host.style.setProperty("--rf-font-family", String(t.fontFamily));
    host.style.setProperty("--rf-font-size", `${String(t.fontSizePx)}px`);
    host.style.setProperty("--rf-line-height", String(t.lineHeight));
    host.style.setProperty("--rf-letter-spacing", `${String(t.letterSpacingEm)}em`);
    host.style.setProperty("--rf-word-spacing", `${String(t.wordSpacingEm)}em`);
    this.style.textContent = emphasisCss(eff.emphasis);
    const key = `${JSON.stringify(eff.layout.params)}:${JSON.stringify(eff.regions)}`;
    if (key !== this.layoutKey) {
      this.layout?.destroy();
      const { paragraph, chapter, word } = this.opts.layers;
      this.layout = new RegionLayout({
        host, projection: this.projection, words: word, regions: eff.regions, params: eff.layout.params,
        project: () => new Projection(this.opts.doc, paragraph, host.ownerDocument, chapter),
        report: (p) => this.observations.record("focus", p),
        onScroll: () => this.scrolled(),
      });
      this.layoutKey = key;
    }
  }

  /** Measure layout-dependent layers, then apply them unless a newer layout was requested meanwhile. */
  private async relayout(reason: string): Promise<void> {
    if (this.destroyed) return; // M5-12: never lay out on a host that belongs to another reader now
    const gen = ++this.generation;
    this.guardLayout(); // synchronously, before the old page map can be relied on again
    try {
      await this.layOut(gen, reason);
    } catch (e) {
      // A failed measurement must not leave playback waiting forever, nor continue on the old page map (O28 review 3):
      // it pauses with its reason, and the layout inhibition stays until a later layout succeeds.
      if (gen !== this.generation || this.destroyed) return;
      this.observations.record("layout-failed", { reason, message: e instanceof Error ? e.message : String(e) });
      if (this.session.state.intent === "playing") this.session.dispatch({ type: "playback.pause" }, { kind: "system", reason: "layout-failed" });
      throw e;
    }
  }

  private async layOut(gen: number, reason: string): Promise<void> {
    await this.opts.host.ownerDocument.fonts.ready; // pagination waits for fonts to settle
    await nextFrame();
    if (gen !== this.generation || !this.layout) return; // stale: a newer request exists
    const host = this.opts.host;
    const stamp: LayoutStamp = { generation: gen, width: host.clientWidth, height: host.clientHeight, effectiveHash: this.config.effectiveHash, presentation: this.presentationKey(), reason };
    const pages = this.layout.measure(this.config.effective.spec.presentation.typography);
    let pageLayer: SpanLayer | null = null;
    if (pages) {
      pageLayer = await makeLayer(this.session.ctx.doc, {
        layerKind: "page",
        origin: "computed",
        partition: false,
        nestedIn: null,
        fingerprint: {
          name: this.config.effective.spec.presentation.layout.policy,
          version: "1",
          locale: null,
          granularity: "page",
          params: { width: stamp.width, height: stamp.height, effectiveHash: stamp.effectiveHash },
          runtime: runtimeInfo(),
        },
        spans: pages,
      });
    }
    if (gen !== this.generation || this.destroyed) return; // a newer layout started while hashing, or the reader closed
    const layers = { ...this.session.ctx.layers };
    if (pageLayer) layers.page = pageLayer;
    else delete layers.page; // page maps are invalid outside a paginated layout
    // Drawn and measured before the change is announced: the scheduler plans with what the regions now show.
    const { extents: _stale, ...context } = this.session.ctx;
    const next: ReadingContext = { ...context, layers };
    const extents = this.draw(next, true);
    this.session.replaceContext(extents ? { ...next, extents } : next, `layout:${reason}`);
    this.applied = stamp;
    this.session.release(LAYOUT_PENDING, "the new layout is measured", { source: "layout" });
    this.session.release(SCROLLED_AWAY, "the position is shown again", { source: "scroll" });
    this.present(null, `layout:${reason}`);
    this.opts.onChange?.(this);
  }

  /**
   * At the next rendering opportunity, record that the current state is presented and acknowledge its presentation
   * generation to the scheduler (presentation-driven scheduling starts a plan's dwell here, 04 §5–§6). Each request
   * takes a new generation; a superseded frame is cancelled, so only the latest generation is ever acknowledged. A
   * requestAnimationFrame callback runs *before* the browser paints, so this is an estimate of presentation, not proof
   * that pixels reached the display, and says nothing about perception.
   */
  private present(causeSeq: number | null, reason: string | null = null): void {
    if (this.destroyed) return;
    // M5-13: an action's request is never replaced by a later non-action request (relayout, visibility);
    // a later *action* supersedes an earlier one (only its result will be on screen).
    if (causeSeq !== null) this.pendingCause.seq = causeSeq;
    if (reason) this.pendingCause.reasons.add(reason);
    cancelAnimationFrame(this.presentFrame);
    const requestedAtSeq = this.session.journal.entries.length - 1;
    this.pendingGeneration = this.scheduler.requestPresentation();
    const generation = this.pendingGeneration;
    this.presentFrame = requestAnimationFrame(() => {
      if (this.destroyed || generation !== this.pendingGeneration) return;
      const cause = this.pendingCause;
      this.pendingCause = { seq: null, reasons: new Set() };
      const ctx = this.session.ctx;
      const state = this.session.state;
      const focus = deriveFocus(ctx, state);
      const stateSeq = this.session.journal.entries.length - 1;
      const started = this.scheduler.acknowledge(generation);
      const running = this.scheduler.describe();
      this.observations.record("presented", {
        estimated: true,
        basis: "raf-before-paint",
        focus: focus?.span ?? null,
        configuration: state.activeConfiguration,
        effectiveHash: this.config.effectiveHash,
        presentation: this.presentationKey(),
        playback: this.session.playback,
        layoutGeneration: this.applied?.generation ?? null,
        stateSeq: stateSeq >= 0 ? stateSeq : null,
        causeSeq: cause.seq,
        cause: [...(cause.seq !== null ? ["action"] : []), ...cause.reasons],
        presentationGeneration: generation,
        requestedAtSeq: requestedAtSeq >= 0 ? requestedAtSeq : null,
        executionGeneration: started?.executionGeneration ?? null,
        planKey: started?.planKey ?? null,
        subjects: this.subjects(focus?.span ?? null, running?.phase === "dwelling" ? running.interval : null),
      }, stateSeq >= 0 ? stateSeq : null);
    });
  }

  /**
   * The subjects of this presentation (06 §4, O29 §5). What was *selected* (the focus), *intended* (what a rule marks) and
   * *planned* (the running advancement) is recorded whether or not any region shows it. What was *visible* of the regions,
   * the focus and the marks is recorded apart, from the measured extents alone.
   */
  private subjects(focus: { start: number; end: number } | null, advancement: [number, number] | null): PresentationSubject[] {
    const out: PresentationSubject[] = [];
    const { emphasis, regions } = this.config.effective.spec.presentation;
    // Every shown region, with the text measured inside its box (R3.3). Before the first measurement there is none.
    // While the reader scrolls, what passes by is not a presentation of any of it.
    const seen = !this.pending && this.scrollSettled === null ? this.regionReports.filter((r) => r.visible.length) : [];
    for (const r of seen) out.push({ kind: "region", quantity: "visible", regionId: r.id, scope: r.scope, spans: r.visible, extent: "measured" });
    const visible = (kind: "focal" | "highlighted", spans: Array<[number, number]>, where: typeof seen, rule?: string) => {
      const shown = intersectSpans(spans, where.flatMap((r) => r.visible));
      if (shown.length) out.push({ kind, quantity: "visible", ...(rule !== undefined ? { rule } : {}), spans: shown, extent: "measured" });
    };
    if (focus) {
      const spans: Array<[number, number]> = [[focus.start, focus.end]];
      out.push({ kind: "focal", quantity: "selected", spans, extent: "estimated" });
      visible("focal", spans, seen);
    }
    // What the emphasis rules that single text out (focus, advancement) mark, each rule its own subject.
    for (const [id, r] of Object.entries(emphasis)) {
      if (!Object.values(regions).some((x) => x.visibility === "shown" && x.emphasis.includes(id))) continue;
      const spans = r.target === "focus" ? (focus ? [focus] : []) : r.target === "advancement" ? advancementScope(this.session.ctx, this.session.state) : [];
      if (!spans.length) continue;
      const marked = spans.map((s): [number, number] => [s.start, s.end]);
      out.push({ kind: "highlighted", quantity: "intended", rule: id, spans: marked, extent: "estimated" });
      visible("highlighted", marked, seen.filter((x) => regions[x.id]?.emphasis.includes(id)), id); // only where the rule draws
    }
    if (advancement) out.push({ kind: "advancement", quantity: "planned", spans: [advancement], extent: "estimated" });
    return out;
  }

  private afterChange(seq: number | null = null, reason: string | null = null): void {
    if (this.destroyed) return;
    this.session.setExtents(this.draw(this.session.ctx, !this.pending));
    this.session.release(SCROLLED_AWAY, "the position is shown again", { source: "scroll" });
    this.present(seq, reason);
    this.opts.onChange?.(this);
  }

  /**
   * Draw the current state with `ctx` and measure what every region shows. Returns the measured extents, or null while a
   * requested layout is not applied (`laidOut` false): the boxes are not sized for it, so nothing measured may be relied on.
   */
  private draw(ctx: ReadingContext, laidOut: boolean, follow = true): MeasuredExtents | null {
    const state = this.session.state;
    const layout = this.layout;
    if (!layout) return null;
    const focus = deriveFocus(ctx, state);
    layout.show({
      at: focus?.source === "explicit" ? focus.span.start : positionOf(state), focus: focus?.span ?? null,
      scope: (s) => deriveScope(ctx, state, s), playing: state.intent === "playing",
    }, follow);
    this.regionReports = layout.reports();
    this.emphasise(ctx);
    return laidOut ? { presentation: this.presentationKey(), origin: state.progress.start, visible: this.regionReports.flatMap((r) => r.visible) } : null;
  }

  /**
   * Other text is on screen after a scroll, so it is presented: at once, without region subjects (the exposure of the old
   * text ends), and again with them when the scrolling has stopped. The text passing by in between is credited to nothing.
   */
  private presentScroll(): void {
    const first = this.scrollSettled === null;
    if (this.scrollSettled !== null) clearTimeout(this.scrollSettled);
    if (first) this.present(null, "scroll");
    this.scrollSettled = setTimeout(() => {
      this.scrollSettled = null;
      this.present(null, "scroll");
    }, 200);
  }

  private emphasise(ctx: ReadingContext): void {
    const state = this.session.state;
    this.emphasis.apply(this.layout!.surfaces(), this.config.effective, deriveFocus(ctx, state)?.span ?? null, deriveContext(ctx, state), () => advancementScope(ctx, state));
  }

  /**
   * A region was scrolled (handled once per frame). The emphasis follows the text. While playing, if the interval being
   * timed is no longer wholly visible, execution waits: the reader looking elsewhere is not taken back, and nothing
   * advances unseen. It continues, with a new dwell, when the interval is in view again or the position changes.
   */
  private scrolled(): void {
    if (this.scrollFrame || this.destroyed) return;
    this.scrollFrame = requestAnimationFrame(() => {
      this.scrollFrame = 0;
      this.lookAgain();
    });
  }

  /** Measure what the regions show now, and hold or release execution by whether the timed text is still covered. */
  private lookAgain(): void {
    if (this.destroyed || !this.layout || this.pending) return;
    const before = JSON.stringify(this.regionReports.map((r) => r.visible));
    this.regionReports = this.layout.reports();
    const { ctx, state, inhibitions } = this.session;
    if (JSON.stringify(this.regionReports.map((r) => r.visible)) !== before) {
      this.presentScroll();
      this.emphasise(ctx);
    }
    if (state.intent !== "playing" || ctx.modes[state.activeConfiguration]?.coverage !== "extents" || !ctx.extents) return;
    const p0 = state.progress.start;
    const needed = advancementScope(ctx, state)[0];
    const pages = ctx.modes[state.activeConfiguration]?.paginated ? ctx.layers.page?.spans : undefined;
    const relied = needed ? Math.min(needed.end, coveredRun(ctx, ctx.extents.visible, p0, pages)[1]) : p0;
    const away = coveredRun(ctx, this.regionReports.flatMap((r) => r.visible), p0, pages)[1] < relied;
    const held = inhibitions.some((i) => i.kind === SCROLLED_AWAY.kind && i.source === SCROLLED_AWAY.source);
    if (away && !held) this.session.inhibit(SCROLLED_AWAY, "the text being timed was scrolled out of view", { source: "scroll" });
    else if (!away && held) this.session.release(SCROLLED_AWAY, "the text being timed is in view again", { source: "scroll" });
  }
}

export function totalCodePoints(doc: CanonicalDocument): number {
  return indexOf(doc).cpLength;
}
