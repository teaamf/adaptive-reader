/**
 * The laboratory's Controls panel (R3.4, O29 §9): look at a control surface document, change it as text, and check it
 * without changing source. Checking validates the document (problems are listed with where and why, nothing is repaired),
 * gives its identity, and asks the core what the standard front end would let a reader reach with the running
 * configuration. A checked document can be tried in the reader (`?ui=custom`); it is kept on this device only.
 * R3.5: a document can be saved as a file and loaded from one; loading only fills the text, which is checked as any other.
 * A surface document is its own file with its own identity: it is never part of a configuration document.
 */
import { type Binding, loadSurface, surfaceGaps, surfaceIdentity, SurfaceError, type SurfaceIdentity, waysTo } from "@reader/core";
import { useRef, useState } from "react";
import { surfaceDocs } from "./load";
import { saveCustomSurface, STANDARD_DRAWS } from "./surfaces";

interface Props {
  bindings: Record<string, Binding> | null;
  automatic: boolean;
  panelProps: Record<string, unknown>;
}
type Checked = { problems: string[] } | { identity: SurfaceIdentity; gaps: string[]; reach: Array<[string, string]> };

export function SurfacesPanel(p: Props) {
  const [from, setFrom] = useState("standard");
  const [text, setText] = useState(() => JSON.stringify(surfaceDocs.standard, null, 2));
  const [checked, setChecked] = useState<Checked | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const save = () => {
    let name = "surface";
    try {
      name = String((JSON.parse(text) as { metadata?: { id?: unknown } }).metadata?.id ?? name).replace(/[^a-z0-9-]/gi, "") || name;
    } catch { /* saved as written; checking says what is wrong */ }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type: "application/json" }));
    a.download = `${name}.surface.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000); // revoked later: a revoke right after click() can cancel the download (F11)
  };
  const check = async () => {
    let doc: unknown;
    try {
      doc = JSON.parse(text);
    } catch (e) {
      return setChecked({ problems: [`not JSON: ${(e as Error).message}`] });
    }
    try {
      const s = loadSurface(doc);
      if (s.metadata.id in surfaceDocs) return setChecked({ problems: [`/metadata/id: "${s.metadata.id}" is the id of a shipped surface; give it a name of its own`] });
      const x = { bindings: p.bindings ?? {}, surface: s.spec, drawable: STANDARD_DRAWS };
      const gaps = surfaceGaps({ ...x, automatic: p.automatic }).map((g) => `${g.path}: ${g.message}`);
      const states = p.automatic ? (["paused", "playing"] as const) : (["manual"] as const);
      const reach: Array<[string, string]> = [];
      for (const st of states) for (const a of ["nav.previous", "nav.next", p.automatic ? (st === "playing" ? "playback.pause" : "playback.resume") : null]) {
        if (!a) continue;
        const w = waysTo(a, st, x).ways.map((w) => `${w.by} ${w.name}${"bar" in w && w.bar ? ` (${w.bar}${w.steps ? `, ${w.steps} step` : ""})` : ""}${w.only ? ` (only ${w.only})` : ""}`);
        reach.push([`${a} (${st})`, w.join("; ") || "none"]);
      }
      setChecked({ identity: await surfaceIdentity(s), gaps, reach });
    } catch (e) {
      setChecked({ problems: e instanceof SurfaceError ? e.problems.map((q) => `${q.path}: ${q.message}`) : [String(e)] });
    }
  };
  return (
    <section className="report" aria-label="Control surfaces" data-testid="surfaces-panel" {...p.panelProps}>
      <p>A control surface says which controls the reader draws, where, how they look and when they show. It never changes what an action does or the configuration.</p>
      <label>
        Start from{" "}
        <select value={from} onChange={(e) => { setFrom(e.target.value); setText(JSON.stringify(surfaceDocs[e.target.value], null, 2)); setChecked(null); }} data-testid="surface-from">
          {Object.keys(surfaceDocs).map((id) => <option key={id} value={id}>{id}</option>)}
        </select>
      </label>
      <p>
        <label>Load file <input type="file" accept=".json,application/json" ref={file} onChange={() => void file.current?.files?.[0]?.text().then((t) => { setText(t); setChecked(null); })} data-testid="surface-file" /></label>{" "}
        <button type="button" onClick={save} data-testid="surface-save">Save as file</button>
      </p>
      <textarea value={text} onChange={(e) => { setText(e.target.value); setChecked(null); }} rows={14} spellCheck={false} aria-label="Surface document" data-testid="surface-text" style={{ width: "100%", fontFamily: "monospace", fontSize: 12 }} />
      <p>
        <button type="button" onClick={() => void check()} data-testid="surface-check">Check</button>{" "}
        {checked && "identity" in checked && checked.gaps.length === 0 && (
          <button type="button" onClick={() => { saveCustomSurface(text); window.open("/?ui=custom", "_blank", "noopener"); }} data-testid="surface-try">Try in the reader</button>
        )}
      </p>
      {checked && "problems" in checked && <ul data-testid="surface-problems">{checked.problems.map((q) => <li key={q}>{q}</li>)}</ul>}
      {checked && "identity" in checked && (
        <div data-testid="surface-result">
          <p>{checked.identity.id} v{checked.identity.version}, <code>{checked.identity.hash.slice(0, 12)}</code></p>
          {checked.gaps.length ? <ul data-testid="surface-gaps">{checked.gaps.map((g) => <li key={g}>{g}</li>)}</ul> : <p data-testid="surface-gaps">Predicted from the document: every required action has a control with the running configuration.</p>}
          <p>A prediction only. In the reader, what was actually drawn is measured in its window: a control that does not fit is not counted, and while a required one is missing the standard controls are shown instead. Whether a person can use it is not checked here.</p>
          <table><tbody>{checked.reach.map(([a, w]) => <tr key={a}><td>{a}</td><td>{w}</td></tr>)}</tbody></table>
        </div>
      )}
    </section>
  );
}
