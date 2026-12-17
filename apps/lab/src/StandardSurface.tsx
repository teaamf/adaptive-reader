/**
 * The standard reader surface (ADR-013): a top bar (Contents, title, Reading settings), the reading area, and a
 * bottom bar (Previous, progress, Play/Pause, Return, Next). Panels are sheets over the text, so the reading
 * area never changes size. Sheets are modal (O17): while one is open the rest of the surface is inert, Tab
 * stays in the sheet, Escape or a click outside closes it, and focus returns to where it came from. Everything here is arrangement: reading actions are the interface profile's
 * `control.*` inputs and `nav.goto`, exactly as in the laboratory; the logic lives in App.
 */
import { type Composition, type Dimension, type PlaybackStatus, type SettingLiteral } from "@reader/core";
import type { Reader } from "@reader/dom";
import { type ReactNode, type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { decodeSetting, encodeSetting, SETTING_ROWS } from "./composition-settings";
import { isDocumentBased, isPlain } from "./documents";
import type { OpenDocument, ShelfEntry } from "./library";
import { devices, isTimedByInheritance, MODES, OFFERED_MODES, PRESET_NAMES } from "./load";
import type { CustomPreset } from "./store";
import { DIMENSION_LABELS, READER_NAMES, READER_SURFACES, type SurfaceBar, type SurfaceControl, type SurfaceId, type SurfaceProfile, SURFACES, TEXT_WIDTHS, UNIT_NAMES } from "./surfaces";

type Snapshot = ReturnType<Reader["describe"]>;
/** The state a control is drawn for: the live one, or a playback state measured out of sight. */
interface At { status: PlaybackStatus; controls: Record<string, string>; probe: boolean }
type PanelName = "contents" | "settings" | "customise";

const FONT_SIZES = [14, 16, 18, 20, 22, 24, 28, 32];
const SPEEDS = [120, 180, 240, 300, 400, 600];
const LAYERS = ["word", "phrase", "sentence", "paragraph", "page"] as const;
export const readerName = (id: string) => READER_NAMES[id] ?? PRESET_NAMES[id] ?? id;

/**
 * What the front end measured of the requested surface in this window (O30 §2): its height, and for each playback state the
 * controls (`bar/control`) drawn whole inside their bar and the window, at least 24 by 24 px.
 */
export interface Measured { key: string; height: number; fits: Partial<Record<PlaybackStatus, string[]>> }

export interface StandardProps {
  /** The surface drawn: the requested one, or the standard one while the requested one does not fit (O30 §2). */
  surface: SurfaceProfile;
  /** The surface the reader chose. It is measured even while another is drawn, so it comes back when it fits again. */
  requested: SurfaceProfile;
  /** Playback states the requested surface is measured in, and the reading controls bound in each. */
  probeStates: readonly PlaybackStatus[];
  controlsIn(state: PlaybackStatus): Record<string, string>;
  /** Names what a measurement was taken with (requested surface, playback states, bound controls). */
  probeKey: string;
  onMeasured(m: Measured): void;
  /** Bars over the text are about to show: the obstruction is raised now, before they are drawn (O30 §4). */
  coverNow(): void;
  /** Releases that obstruction when the bars it was raised for are not shown after all. */
  uncover(): void;
  /** Reading inputs a binding performed (from the reader): hides revealed bars with `hideRevealedOn: "reading"`. */
  onReadingInput(f: (trigger: string) => void): () => void;
  /** Choose another surface (R3.4): it takes effect at once, without reloading the page or the session. */
  setSurface(id: SurfaceId): void;
  /** Revealed bars that cover the text (overlay allocation), so the application holds paced playback (R3.4, like a sheet). */
  onCovered(covered: boolean): void;
  /** Bars shown on request were shown or hidden: recorded, not a reading action. */
  onReveal(shown: boolean): void;
  /** The reading area is about to change size on purpose (R3.4). */
  onDeclareLayout(cause: "surface" | "allocation"): void;
  host: RefObject<HTMLDivElement | null>;
  /** Reports the open sheet (or null), so the application can hold paced playback while the text is covered. */
  onPanel(name: string | null): void;
  announcer: ReactNode;
  boundaryMessage: ReactNode;
  error: string | null;
  notice: { text: string; suggestion: number | null; label: string } | null;
  onNoticeGo(): void;
  onNoticeStart(): void;
  entries: ShelfEntry[];
  docId: string | null;
  setDocId(id: string): void;
  busy: boolean;
  fileInput: RefObject<HTMLInputElement | null>;
  onImport(files: FileList | null): Promise<void>;
  onRemove(): Promise<void>;
  title: string;
  chapters: OpenDocument["chapters"];
  chapterIndex: number;
  goto(start: number): void;
  snap: Snapshot | null;
  totalLength: number;
  controls: Record<string, string>;
  inExcursion: boolean;
  press(name: string, byPointer: boolean): void;
  composition: Composition;
  modeValue: string;
  customPresets: CustomPreset[];
  switchMode(value: string): void;
  modify(d: Dimension, value: string | null): void;
  /** One registered setting by path (R3.3), or null to reset it. */
  modifySetting(path: string, value: SettingLiteral | null): void;
  resetAll(): void;
  presetName: string;
  setPresetName(v: string): void;
  savePreset(): Promise<void>;
  deletePreset(p: CustomPreset): void;
  composeNote: string | null;
  /** A saved configuration that could not be restored, in reader words (O31 §3, F5); null when there is none. */
  restoreNotice: string | null;
  dismissRestoreNotice(): void;
  device: string;
  setDevice(d: string): void;
  fontSizePx: number | null;
  setFontSizePx(v: number | null): void;
  largeText: boolean;
  setLargeText(v: boolean): void;
  wpm: number | null;
  setWpm(v: number | null): void;
  lineLengthCh: number | null;
  setLineLengthCh(v: number | null): void;
}

export function StandardSurface(p: StandardProps) {
  const [panel, setPanel] = useState<PanelName | null>(null);
  useEffect(() => p.onPanel(panel), [panel]);
  const spec = p.surface.doc.spec;
  const st = p.snap?.state;
  const status = p.snap?.playback ?? "manual";
  /** Bars with visibility "revealed" show after the reveal control; one step (r24). */
  const [revealed, setRevealed] = useState(false);
  useEffect(() => setRevealed(false), [p.surface.id]);
  /** Bars shown on request over the text: an obstruction while shown (ADR-013 R3.4), raised at once and held by the application. */
  const overlays = Object.values(spec.bars).some((b) => b.visibility === "revealed" && b.allocation === "overlay");
  const covers = revealed && overlays;
  useEffect(() => p.onCovered(covers), [covers]);
  // Bars given space only while shown change the reading area's size on purpose: say so before they do.
  const resizing = Object.values(spec.bars).some((b) => b.visibility === "revealed" && b.allocation === "resizes");
  // Shown: the obstruction comes first, in the same event, so no advance can fall between drawing and holding (O30 §4).
  const declareReveal = (next: boolean) => { if (resizing) p.onDeclareLayout("allocation"); if (next && overlays) { raised.current = true; p.coverNow(); } setRevealed(next); };
  // A cover raised in the click is released here if the bars it was for are not drawn after all (hidden or the surface
  // replaced before React drew them): the application's own obstruction state may never have seen them (review of O30).
  const raised = useRef(false);
  useLayoutEffect(() => { if (!covers && raised.current) { raised.current = false; p.uncover(); } });
  useEffect(() => () => { if (raised.current) p.uncover(); }, []);
  const firstReveal = useRef(true);
  useEffect(() => { if (firstReveal.current) firstReveal.current = false; else p.onReveal(revealed); }, [revealed]);
  // `hideRevealedOn: "reading"`: a reading action from the text hides them again, so the text is uncovered. Only an input a
  // binding performed counts (O30 §4): a click on text, a selection drag, Tab or an unbound key leaves them. A bar given
  // space while shown gives it back as a declared layout, not a resize.
  useEffect(() => {
    if (!revealed || spec.hideRevealedOn !== "reading") return;
    return p.onReadingInput((t) => { if (!t.startsWith("control.")) declareReveal(false); });
  }, [revealed, spec.hideRevealedOn, p.onReadingInput]); // a new book is a new reader: listen to that one
  // The speed setting shows whenever the configuration can progress automatically (retained pacing, O27 §4), not only while playing.
  const automatic = Boolean(p.snap?.progression.capability);
  const toggleOf: Record<PanelName, string> = { contents: "std-contents", settings: "std-settings", customise: "std-settings" };
  const focusReading = () => p.host.current?.focus();
  /**
   * Closing restores focus after the render that lifts `inert` from the rest of the surface: an inert element
   * cannot take focus, so focusing it in the same event would silently fail.
   */
  const restore = useRef<{ to: "toggle" | "reading"; from: PanelName | null } | null>(null);
  const close = (andFocus: "toggle" | "reading") => {
    restore.current = { to: andFocus === "reading" || !panel ? "reading" : "toggle", from: panel };
    setPanel(null);
  };
  useLayoutEffect(() => {
    const r = restore.current;
    if (panel || !r) return;
    restore.current = null;
    if (r.to === "reading" || !r.from) focusReading();
    else document.querySelector<HTMLElement>(`[data-testid="${toggleOf[r.from]}"]`)?.focus();
  }, [panel]);
  const modal = panel !== null;
  // Escape also closes a sheet when focus has fallen out of it (for example after the focused control became
  // disabled), but never when focus is in the reading area, where Escape means "return" (ADR-012).
  useEffect(() => {
    if (!panel) return;
    const onKey = (e: KeyboardEvent) => {
      const a = document.activeElement;
      if (e.key === "Escape" && !(a && p.host.current?.contains(a))) close("reading");
      // A focused control that removed itself (a Reset or Delete button) leaves focus on the page body: Tab
      // brings it back into the sheet rather than out of the modal (O17 P1-1).
      if (e.key === "Tab" && (!a || a === document.body)) {
        e.preventDefault();
        document.querySelector<HTMLElement>(".std .sheet")?.focus();
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  });
  /**
   * A button that its own action disables or removes (Reset all, Save, Reset, Delete) first hands focus to its sheet: Chromium sends no key
   * events while focus rests on a disabled button, so Escape and Tab would stop working.
   */
  const keepFocus = (e: React.MouseEvent) => (e.currentTarget.closest(".sheet") as HTMLElement | null)?.focus();
  const toggle = (name: PanelName) => setPanel((cur) => (cur === name ? null : name));
  /**
   * A sheet is a modal dialog: it takes focus when it opens, Tab and Shift+Tab wrap inside it, and Escape closes
   * it and returns focus to the reading area, so reading keys work at once (R3.1b, F-AUD-10; this replaces AC-10's
   * "returns focus to its toggle"). The Close button, used by keyboard, still returns to the toggle. The rest of
   * the surface is inert meanwhile, so no focus can land on a link hidden under the sheet.
   */
  const sheet = (name: PanelName, label: string) => ({
    className: "sheet",
    role: "dialog",
    "aria-modal": true,
    "aria-label": label,
    "data-testid": `std-${name}-panel`,
    tabIndex: -1,
    ref: (el: HTMLElement | null) => {
      if (el && el.dataset.opened !== name) {
        el.dataset.opened = name;
        el.focus();
      }
    },
    onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => {
      if (e.key === "Tab") {
        const all = [...e.currentTarget.querySelectorAll<HTMLElement>("button, select, input, textarea, a[href], [tabindex]:not([tabindex='-1'])")]
          .filter((el) => !(el as HTMLButtonElement).disabled && el.getClientRects().length > 0);
        const a = document.activeElement;
        const first = all[0];
        const last = all.at(-1);
        if (!first || !last) return e.preventDefault();
        if (e.shiftKey && (a === first || a === e.currentTarget)) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && a === last) {
          e.preventDefault();
          first.focus();
        }
        return;
      }
      if (e.key !== "Escape") return;
      e.stopPropagation(); // not the reader's Escape (return from an excursion)
      close("reading");
    },
  });
  const head = (title: string) => (
    <div className="sheet-head">
      <h2>{title}</h2>
      <button type="button" className="std-btn" onClick={(e) => close(e.detail > 0 ? "reading" : "toggle")} data-testid="std-close">Close</button>
    </div>
  );

  // ---------- progress (AC-4): page and chapter, or a percentage in focus layouts ----------
  const layout = p.snap?.layout as { page?: number } | null | undefined;
  const pages = p.snap?.pages ?? 0;
  const where = !st ? "" : pages > 0 ? `Page ${(layout?.page ?? 0) + 1} of ${pages}` : `${p.totalLength ? Math.floor((100 * st.progress.start) / p.totalLength) : 0}% read`;
  const chapterTitle = p.chapterIndex >= 0 && p.chapters.length > 1 ? p.chapters[p.chapterIndex]!.title : "";

  /**
   * A reading control draws only when the interface profile binds it in the current state, so a drawn button always sends
   * an action. Its look comes from the surface (`show`, `prominent`); its accessible name is always there.
   */
  const look = (c: SurfaceControl, icon: string, text: string, label = text) => ({
    "aria-label": c.show === "icon" ? label : label !== text ? label : undefined,
    children: <>{c.show !== "text" && <span aria-hidden="true">{icon}</span>}{c.show !== "icon" && text}</>,
  });
  const control = (c: SurfaceControl, key: string, onRevealedBar: boolean, at: At) => {
    const name = c.control as "previous" | "next" | "playPause" | "return";
    const action = at.controls[name];
    if (!action || (name === "return" && !p.inExcursion && !at.probe)) return null;
    const common = {
      type: "button" as const,
      // Play pressed on a revealed bar, or anywhere while revealed bars cover the text, hides them: otherwise they would cover,
      // and hold, the text it plays (R3.4 P2-2; the immersive strip's Play since F-R36-2).
      onClick: (e: React.MouseEvent) => { p.press(name, e.detail > 0); if (action === "playback.resume" && (onRevealedBar || (revealed && overlays))) declareReveal(false); },
      ...mark(null, name, at),
    };
    const cls = (base: string) => `std-btn${base}${c.prominent ? " primary" : ""}`;
    switch (name) {
      case "previous":
        return <button key={key} {...common} className={cls(c.show === "icon" ? " arrow" : "")} {...mark("std-previous", null, at)} {...look(c, "‹", "Previous")} />;
      case "next":
        return <button key={key} {...common} className={cls(c.show === "icon" ? " arrow" : "")} {...mark("std-next", null, at)} {...look(c, "›", "Next")} />;
      case "return":
        return <button key={key} {...common} className={cls("")} {...mark("std-return", null, at)} {...look(c, "↩", "Return", "Return to reading")} />;
      case "playPause": {
        // Named by what it does now, no aria-pressed (AC-6); the change is announced by the announcer. Its prominence is the
        // document's, like every other control's (O30 §5): a document that wants Play prominent says so for that state.
        const playing = action === "playback.pause";
        return <button key={key} {...common} className={cls("")} {...mark("std-playpause", null, at)} {...look(c, playing ? "❚❚" : "▶", playing ? "Pause" : "Play")} />;
      }
    }
  };
  const offers = (name: PanelName) => p.surface.panels.includes(name);
  /** Test ids and `data-control` belong to what is drawn; the measured copy carries only `data-probe-control`. */
  const mark = (testid: string | null, ctl: string | null, at: At): Record<string, string> =>
    at.probe ? (ctl ? { "data-probe-control": ctl } : {}) : { ...(testid ? { "data-testid": testid } : {}), ...(ctl ? { "data-control": ctl } : {}) };
  const live: At = { status, controls: p.controls, probe: false };
  const item = (c: SurfaceControl, key: string, onRevealedBar = false, at: At = live): ReactNode => {
    if (c.states.length && !c.states.includes(at.status)) return null;
    switch (c.control) {
      case "contents":
        return offers("contents") && (
          <button key={key} type="button" className={`std-btn${c.prominent ? " primary" : ""}`} aria-expanded={panel === "contents"} onClick={() => toggle("contents")} {...mark("std-contents", "contents", at)} {...look(c, "☰", "Contents")} />
        );
      case "settings":
        return offers("settings") && (
          <button key={key} type="button" className={`std-btn${c.prominent ? " primary" : ""}`} aria-expanded={panel === "settings" || panel === "customise"} onClick={() => setPanel((cur) => (cur === "settings" || cur === "customise" ? null : "settings"))} {...mark("std-settings", "settings", at)} {...look(c, "Aa", "Settings", "Reading settings")} />
        );
      case "reveal":
        return (
          // Measured with its longer label, so what fits does not depend on whether the bars are shown now.
          <button key={key} type="button" className={`std-btn${c.prominent ? " primary" : ""}`} aria-expanded={revealed} onClick={() => declareReveal(!revealed)} {...mark("std-reveal", "reveal", at)} {...look(c, revealed || at.probe ? "▾" : "▴", revealed || at.probe ? "Hide controls" : "Controls", revealed ? "Hide the controls" : "Show the controls")} />
        );
      case "title":
        return <span key={key} className="std-title" title={p.title} {...mark("std-title", "title", at)}>{p.title}</span>;
      case "progress":
        return (
          <span key={key} className="std-progress" {...mark("std-progress", "progress", at)}>
            {chapterTitle && <span className="chapter" title={chapterTitle}>{chapterTitle}</span>}
            <span>{where}</span>
          </span>
        );
      case "previous": case "next": case "playPause": case "return":
        return control(c, key, onRevealedBar, at);
      default:
        return null; // a control this front end does not draw: never counted as reachable (DRAWABLE, R3.4)
    }
  };
  /**
   * One bar of the surface document. Reserved space stays whether or not the bar shows, so the reading area never changes
   * size; an overlay covers the text while it shows; `resizes` gives space only while shown (a declared new layout).
   */
  const bar = ([id, b]: [string, SurfaceBar]) => {
    const shown = b.visibility === "shown" || (b.visibility === "revealed" && revealed);
    if (b.visibility === "hidden" || (!shown && b.allocation !== "reserved")) return null;
    return (
      <div key={id} className={`std-region ${b.edge}${b.allocation === "overlay" ? " overlaid" : ""}`} style={{ height: b.sizePx }} inert={modal}
        data-testid={`std-${id}`} data-bar={id} data-allocation={b.allocation} data-shown={shown ? "true" : "false"} role={b.edge === "top" ? "banner" : "toolbar"} aria-label={b.edge === "top" ? undefined : `${id} controls`}>
        {/* Keyed by control, not by entry: one control in two entries by playback state stays one element, so it keeps focus. */}
        {shown && b.groups.map((g, gi) => <span key={gi} className="std-group">{g.map((c) => item(c, c.control, b.visibility === "revealed"))}</span>)}
      </div>
    );
  };
  const bars = Object.entries(spec.bars);

  /**
   * The requested surface, drawn again out of sight in this window for each playback state, with Return as if in an
   * excursion: what fits is measured after every render and window change (O30 §2). It covers nothing and takes no input.
   */
  const probe = useRef<HTMLDivElement>(null);
  const probeKey = p.probeKey;
  const lastMeasured = useRef("");
  const probeControls = JSON.stringify(p.probeStates.map((s) => p.controlsIn(s)));
  useLayoutEffect(() => {
    const el = probe.current;
    if (!el) return;
    const measure = () => {
      const fits: Measured["fits"] = {};
      for (const b of el.querySelectorAll<HTMLElement>("[data-probe-bar]")) {
        const box = b.getBoundingClientRect();
        const s = b.dataset.probeState as PlaybackStatus;
        for (const c of b.querySelectorAll<HTMLElement>("button[data-probe-control]")) {
          const r = c.getBoundingClientRect();
          const whole = r.width >= 24 && r.height >= 24 && r.left >= box.left - 0.5 && r.right <= box.right + 0.5 && r.top >= box.top - 0.5 && r.bottom <= box.bottom + 0.5 && r.right <= innerWidth + 0.5;
          if (whole) (fits[s] ??= []).push(`${b.dataset.probeBar}/${c.dataset.probeControl}`);
        }
      }
      const m: Measured = { key: probeKey, height: el.parentElement!.clientHeight, fits };
      const text = JSON.stringify(m);
      if (text !== lastMeasured.current) { lastMeasured.current = text; p.onMeasured(m); }
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el.parentElement!);
    return () => ro.disconnect();
  }, [probeKey, p.requested, probeControls]);
  const probeBars = Object.entries(p.requested.doc.spec.bars).filter(([, b]) => b.visibility !== "hidden");
  const edge = (e: "top" | "bottom", overlay: boolean) => {
    const list = bars.filter(([, b]) => b.edge === e && (b.allocation === "overlay") === overlay).sort((x, y) => x[1].order - y[1].order);
    return e === "top" ? list : list.reverse(); // order counts from the edge inwards
  };

  // F3: a configuration from a document is never shown as the shipped style of the same name.
  const composedName = isPlain(p.composition) ? readerName(p.composition.base) : "Your own mix";
  const fromFile = isDocumentBased(p.composition);
  const dimensionOptions = (d: Dimension): ReadonlyArray<readonly [string, string]> =>
    d === "presentation" ? OFFERED_MODES.map((m) => [m, readerName(m)] as const)
    : d === "progression" ? OFFERED_MODES.map((m) => [m, `${readerName(m)}: ${isTimedByInheritance(m) ? "automatic" : "by hand"}`] as const)
    : LAYERS.map((l) => [l, UNIT_NAMES[l]!] as const);
  // R3.1b review M1: a saved style the catalogue no longer offers (the reserved inline magnifier) is still shown as
  // what is running, as a disabled entry, so the select never claims a different style.
  const notOffered = (v: string | undefined) => v !== undefined && MODES.includes(v) && !OFFERED_MODES.includes(v);
  const NOT_OFFERED = " (no longer offered)";
  const entry = p.entries.find((e) => e.id === p.docId);

  return (
    <div className="std" data-surface="standard">
      {/* Outside a modal sheet: a click here closes it and does nothing else (no page turn). */}
      {modal && <div className="scrim" aria-hidden="true" onClick={() => close("reading")} data-testid="std-scrim" />}
      {edge("top", false).map(bar)}
      <div className="stage">
        {/* Overlay bars cover the text while they show: the application holds paced playback meanwhile (onCovered). */}
        <div className="std-overbars top">{edge("top", true).map(bar)}</div>
        <div className="std-overbars bottom">{edge("bottom", true).map(bar)}</div>
        <main ref={p.host} className="reader" aria-label="Reading area" inert={modal} data-testid="reader" />
        {/* Errors stay outside the inert part: they usually come from an action taken in a sheet (O17 P2-3). */}
        <div className="overlay top">
          {p.error && <p role="alert" className="error">{p.error}</p>}
          {p.boundaryMessage}
          {p.restoreNotice && (
            <div className="notice" role="status" inert={modal} data-testid="std-restore-notice">
              <p>{p.restoreNotice}</p>
              <button type="button" className="std-btn" onClick={p.dismissRestoreNotice} data-testid="std-restore-dismiss">OK</button>
            </div>
          )}
          {p.notice && (
            <div className="notice" inert={modal} data-testid="position-notice">
              <p>{p.notice.text}</p>
              {p.notice.suggestion !== null && <button type="button" className="std-btn" onClick={p.onNoticeGo} data-testid="position-go">{p.notice.label}</button>}
              <button type="button" className="std-btn" onClick={p.onNoticeStart} data-testid="position-start">Start from the beginning</button>
            </div>
          )}
        </div>
        <div className="overlay bottom">
          {panel === "contents" && (
            <section {...sheet("contents", "Contents")}>
              {head("Contents")}
              {p.chapters.length > 1 ? (
                <ol className="chapters">
                  {p.chapters.map((c, i) => (
                    <li key={c.start}>
                      <button type="button" aria-current={i === p.chapterIndex ? "location" : undefined} onClick={() => { p.goto(c.start); close("reading"); }} data-testid="std-chapter">{c.title}</button>
                    </li>
                  ))}
                </ol>
              ) : <p>This document has no chapters.</p>}
              <h3>Library</h3>
              <div className="row">
                <label htmlFor="std-document">Book</label>
                <select value={p.docId ?? ""} onChange={(e) => p.setDocId(e.target.value)} disabled={p.busy} id="std-document" data-testid="std-document">
                  {p.entries.map((e) => <option key={e.id} value={e.id}>{e.title}{e.origin === "local" ? " (imported)" : ""}</option>)}
                </select>
              </div>
              <div className="buttons">
                <label className="std-btn file">
                  Import a file…
                  <input ref={p.fileInput} type="file" accept=".html,.htm,.xhtml,.txt,text/html,text/plain" onChange={(e) => void p.onImport(e.target.files)} data-testid="std-import" />
                </label>
                {entry?.origin === "local" && <button type="button" className="std-btn" onClick={() => void p.onRemove()} data-testid="std-remove">Remove this book</button>}
              </div>
              {p.busy && <p>Opening…</p>}
            </section>
          )}
          {panel === "settings" && (
            <section {...sheet("settings", "Reading settings")}>
              {head("Reading settings")}
              <div className="row">
                <label htmlFor="std-surface">Controls</label>
                <select value={p.requested.id} onChange={(e) => p.setSurface(e.target.value as SurfaceId)} id="std-surface" data-testid="std-surface">
                  {READER_SURFACES.map((s) => <option key={s} value={s}>{SURFACES[s].doc.metadata.name}</option>)}
                  {p.requested.id === "custom" && <option value="custom" disabled>{p.requested.doc.metadata.name} (from the laboratory)</option>}
                </select>
              </div>
              <div className="row">
                <label htmlFor="std-style">Reading style</label>
                <select value={p.modeValue} onChange={(e) => p.switchMode(e.target.value)} id="std-style" data-testid="std-style">
                  {OFFERED_MODES.map((m) => <option key={m} value={m}>{readerName(m)}</option>)}
                  {p.customPresets.map((c) => <option key={c.id} value={`custom:${c.id}`}>{c.name}</option>)}
                  {p.modeValue === "composed" && <option value="composed" disabled>{composedName}</option>}
                  {notOffered(p.modeValue) && <option value={p.modeValue} disabled>{readerName(p.modeValue) + NOT_OFFERED}</option>}
                </select>
              </div>
              <div className="row">
                <label htmlFor="std-font-size">Text size</label>
                <select value={p.fontSizePx ?? ""} onChange={(e) => p.setFontSizePx(e.target.value ? Number(e.target.value) : null)} id="std-font-size" data-testid="std-font-size">
                  <option value="">The style's own</option>
                  {FONT_SIZES.map((v) => <option key={v} value={v}>{v} px</option>)}
                </select>
              </div>
              <label className="check">
                <input type="checkbox" checked={p.largeText} onChange={(e) => p.setLargeText(e.target.checked)} data-testid="std-large-text" />
                Large text
              </label>
              <div className="row">
                <label htmlFor="std-text-width">Text width</label>
                <select value={TEXT_WIDTHS.find((w) => w.ch === p.lineLengthCh)?.id ?? "medium"} onChange={(e) => p.setLineLengthCh(TEXT_WIDTHS.find((w) => w.id === e.target.value)?.ch ?? null)} id="std-text-width" data-testid="std-text-width">
                  {TEXT_WIDTHS.map((w) => <option key={w.id} value={w.id}>{w.label}</option>)}
                </select>
              </div>
              {automatic && (
                <div className="row">
                  <label htmlFor="std-wpm">Speed</label>
                  <select value={p.wpm ?? ""} onChange={(e) => p.setWpm(e.target.value ? Number(e.target.value) : null)} id="std-wpm" data-testid="std-wpm">
                    <option value="">The style's own</option>
                    {SPEEDS.map((v) => <option key={v} value={v}>{v} words a minute</option>)}
                  </select>
                </div>
              )}
              <div className="row">
                <label htmlFor="std-device">Screen</label>
                <select value={p.device} onChange={(e) => p.setDevice(e.target.value)} id="std-device" data-testid="std-device">
                  {Object.keys(devices).map((d) => <option key={d} value={d}>{(devices[d] as { metadata: { name?: string } }).metadata.name ?? d}</option>)}
                </select>
              </div>
              <div className="buttons">
                {offers("customise") && <button type="button" className="std-btn" onClick={() => setPanel("customise")} data-testid="std-customise">Customise…</button>}
              </div>
            </section>
          )}
          {panel === "customise" && (
            <section {...sheet("customise", "Customise")}>
              {head("Customise")}
              {fromFile
                ? <p data-testid="std-from-file">This style came from a configuration file. Its parts cannot be changed one at a time here; choose a style, or Reset all, to start again.</p>
                : <p>Change one part of how you read; the others stay as they are. Based on <strong>{readerName(p.composition.base)}</strong>. Changing a part never starts automatic pacing.</p>}
              {(Object.keys(DIMENSION_LABELS) as Dimension[]).map((d) => (
                <div className="row dimension" key={d}>
                  <label htmlFor={`std-compose-${d}`}>{DIMENSION_LABELS[d]}</label>
                  <div className="with-reset">
                    <select id={`std-compose-${d}`} value={p.composition[d] ?? ""} onChange={(e) => p.modify(d, e.target.value)} disabled={fromFile} data-testid={`std-compose-${d}`}>
                      <option value="">Style default</option>
                      {dimensionOptions(d).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                      {(d === "presentation" || d === "progression") && notOffered(p.composition[d]) && <option value={p.composition[d]} disabled>{readerName(p.composition[d]!) + NOT_OFFERED}</option>}
                    </select>
                    {p.composition[d] !== undefined && <button type="button" className="std-btn" onClick={(e) => { keepFocus(e); p.modify(d, null); }} aria-label={`Reset ${DIMENSION_LABELS[d]}`} data-testid={`std-reset-${d}`}>Reset</button>}
                  </div>
                </div>
              ))}
              {SETTING_ROWS.filter((r) => r.standard).map(({ path, standard, options }) => (
                <div className="row dimension" key={path}>
                  <label htmlFor={`std-set-${path}`}>{standard}</label>
                  <div className="with-reset">
                    <select id={`std-set-${path}`} value={encodeSetting(p.composition.settings?.[path])} onChange={(e) => p.modifySetting(path, decodeSetting(e.target.value))} data-testid={`std-set-${path}`}>
                      <option value="">Style default</option>
                      {options.map(([v, l]) => <option key={encodeSetting(v)} value={encodeSetting(v)}>{l}</option>)}
                    </select>
                    {p.composition.settings?.[path] !== undefined && <button type="button" className="std-btn" onClick={(e) => { keepFocus(e); p.modifySetting(path, null); }} aria-label={`Reset ${standard}`} data-testid={`std-unset-${path}`}>Reset</button>}
                  </div>
                </div>
              ))}
              <div className="buttons">
                <button type="button" className="std-btn" disabled={isPlain(p.composition)} onClick={(e) => { keepFocus(e); p.resetAll(); }} data-testid="std-reset-all">Reset all</button>
              </div>
              <div className="row">
                <label htmlFor="std-preset-name">Save these choices as</label>
                <input value={p.presetName} onChange={(e) => p.setPresetName(e.target.value)} maxLength={60} id="std-preset-name" data-testid="std-preset-name" />
              </div>
              <div className="buttons">
                <button type="button" className="std-btn" disabled={!p.presetName.trim()} onClick={(e) => { keepFocus(e); void p.savePreset(); }} data-testid="std-preset-save">Save</button>
                <button type="button" className="std-btn" onClick={() => setPanel("settings")} data-testid="std-back">Back to settings</button>
              </div>
              {p.customPresets.length > 0 && (
                <ul className="presets">
                  {p.customPresets.map((c) => (
                    <li key={c.id}>{c.name} <button type="button" className="std-btn" onClick={(e) => { keepFocus(e); p.deletePreset(c); }} aria-label={`Delete ${c.name}`} data-testid="std-preset-delete">Delete</button></li>
                  ))}
                </ul>
              )}
              {p.composeNote && <p data-testid="std-compose-note">{p.composeNote}</p>}
            </section>
          )}
        </div>
      </div>
      {edge("bottom", false).map(bar)}
      <div ref={probe} className="std-probe" aria-hidden="true" inert data-testid="std-probe">
        {p.probeStates.map((s) => probeBars.map(([id, b]) => (
          <div key={`${s}.${id}`} className={`std-region ${b.edge}`} style={{ height: b.sizePx }} data-probe-bar={id} data-probe-state={s}>
            {b.groups.map((g, gi) => <span key={gi} className="std-group">{g.map((c, ci) => item(c, `${gi}.${ci}`, false, { status: s, controls: p.controlsIn(s), probe: true }))}</span>)}
          </div>
        )))}
      </div>
      {p.announcer}
    </div>
  );
}
