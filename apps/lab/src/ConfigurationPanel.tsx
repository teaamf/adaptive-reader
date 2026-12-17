/**
 * The laboratory's configuration documents (R3.5, O30 §7, F-R33-3): an advanced, validated path, not a visual editor.
 *
 * - **Regions**: the regions of the running configuration are discovered from it (with where each comes from), any
 *   region can be added by name, changed one field at a time, and removed when the session added it. A region that a
 *   preset, fragment or the layout itself defines is changed or hidden here, and removed in a presentation document.
 * - **Presentation document**: the presentation as a `PresetFragment` that replaces layout, regions, typography and
 *   emphasis. Edit it as text, check it, apply it, save or load it as a file.
 * - **Configuration document**: the whole configuration as a portable document with everything it depends on. Export,
 *   load, check (compatibility, migrations, dependencies, reconstruction) and apply.
 * - **Requested and effective**: what the running configuration asked for and what runs instead, where they differ.
 *
 * Every check validates without changing anything; refused documents are listed with where and why and never repaired.
 */
import {
  applyPresentation, checkPresentationDocument, type Composition, ConfigurationError, type PortableReport, REGION_FIELDS, REGION_ID, type ReadingResolution,
  resolveReading, SCOPES, type SettingLiteral, templateRegions,
} from "@reader/core";
import { DOM_RENDERER } from "@reader/dom";
import { useEffect, useRef, useState } from "react";
import { decodeSetting, encodeSetting, regionRows } from "./composition-settings";
import { adoptConfiguration, checkConfiguration, exportConfiguration, forgetDocument, isDocumentBased, storedDocuments, labName, presentationOf, REGISTRY, toV2, withPresentation } from "./documents";
import { devices, INTERFACE, interfaces, type ReaderPrefs, resolveOne } from "./load";

interface Props {
  composition: Composition;
  device: string;
  prefs: ReaderPrefs;
  /** Make a composition the session's; false if refused (the note says why). */
  apply(c: Composition, note?: string | null): Promise<boolean>;
  /** Set or (null) reset several session settings at once. */
  modifySettings(changes: Record<string, SettingLiteral | null>): void;
  download(name: string, text: string, type: string): void;
}

const issueText = (e: unknown) => (e instanceof ConfigurationError ? e.issues.map((i) => `${i.path ? `${i.path}: ` : ""}${i.message}`) : [e instanceof Error ? e.message : String(e)]);
const fmt = (v: unknown) => (v === undefined ? "—" : JSON.stringify(v));
const readFile = (input: HTMLInputElement | null): Promise<string | null> => {
  const f = input?.files?.[0];
  return f ? f.text() : Promise.resolve(null);
};

export function ConfigurationPanel(p: Props) {
  const [reading, setReading] = useState<ReadingResolution | null>(null);
  const [readingError, setReadingError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    resolveOne(p.device, p.prefs, p.composition).then((r) => live && (setReading(r.reading), setReadingError(null)), (e) => live && setReadingError(issueText(e).join("; ")));
    return () => { live = false; };
  }, [JSON.stringify(p.composition), p.device, JSON.stringify(p.prefs)]);

  // ----- regions -----
  const [added, setAdded] = useState<string[]>([]);
  const [newId, setNewId] = useState("");
  const [addProblem, setAddProblem] = useState<string | null>(null);
  const session = p.composition.settings ?? {};
  const effective = reading?.resolution.effective.spec.presentation.regions ?? {};
  const sessionIds = Object.keys(session).flatMap((k) => /^regions\.([a-z][a-z0-9-]*)\./.exec(k)?.[1] ?? []);
  const ids = [...new Set([...Object.keys(effective), ...sessionIds, ...added])].sort();
  const layout = String(reading?.requested.settings["layout.policy"] ?? "");
  const template = layout ? templateRegions(layout.split("@")[0]!, {}) : {};
  // In a configuration that runs from a document, the document's own settings resolve as the session layer too: only
  // the keys in the lab's session settings are this session's (F1).
  const fromDocument = isDocumentBased(p.composition);
  // P3-10: the document's own keys, so a key both set is shown as the document's, changed here.
  const docSet = fromDocument ? ((storedDocuments()[(p.composition as unknown as { document: string }).document]?.spec as { composition?: { set?: Record<string, unknown> } } | undefined)?.composition?.set ?? {}) : {};
  const layerName = (k: string, o: { layer: string; source: string }) =>
    o.layer !== "session" ? `${o.layer} ${o.source}` : Object.hasOwn(session, k) ? (Object.hasOwn(docSet, k) ? "the configuration document, changed in this session" : "this session") : fromDocument ? "the configuration document" : "this session";
  /** Where a region comes from: the layout's template, or the layers that wrote its fields. */
  const origin = (id: string): string => {
    const layers = new Set<string>();
    for (const [k, o] of Object.entries(reading?.requested.origins ?? {})) if (k.startsWith(`regions.${id}.`)) layers.add(layerName(k, o));
    const from = [...(Object.hasOwn(template, id) ? [`the layout (${layout})`] : []), ...layers];
    return from.length ? from.join(", ") : "not in the configuration yet";
  };
  /** Removable here only when this session's own settings are all that define it. */
  const onlySession = (id: string) => !Object.hasOwn(template, id) && Object.keys(reading?.requested.origins ?? {}).every((k) => !k.startsWith(`regions.${id}.`) || (Object.hasOwn(session, k) && !Object.hasOwn(docSet, k)));
  const addRegion = () => {
    const id = newId.trim();
    if (!REGION_ID.test(id)) return setAddProblem(`"${id}" is not a region id: a lower-case letter, then lower-case letters, digits or hyphens, at most 32`);
    if (ids.includes(id)) return setAddProblem(`region "${id}" is already listed`);
    setAddProblem(null);
    setAdded([...added, id]);
    setNewId("");
  };
  const removeRegion = (id: string) => {
    const changes: Record<string, null> = {};
    for (const k of Object.keys(session)) if (k.startsWith(`regions.${id}.`)) changes[k] = null;
    setAdded(added.filter((x) => x !== id));
    if (Object.keys(changes).length) p.modifySettings(changes);
  };
  const row = (path: string, label: string, options: ReadonlyArray<readonly [SettingLiteral, string]>) => (
    <tr key={path}>
      <td><label htmlFor={`set-${path}`}>{label}</label></td>
      <td>
        <select id={`set-${path}`} value={encodeSetting(session[path])} onChange={(e) => p.modifySettings({ [path]: decodeSetting(e.target.value) })} data-testid={`set-${path}`}>
          <option value="">as in the parts above</option>
          {options.map(([v, l]) => <option key={encodeSetting(v)} value={encodeSetting(v)}>{l}</option>)}
          {session[path] !== undefined && !options.some(([v]) => encodeSetting(v) === encodeSetting(session[path])) && <option value={encodeSetting(session[path])} disabled>{fmt(session[path])} (set elsewhere)</option>}
        </select>
      </td>
      <td>{session[path] !== undefined && <button type="button" className="link" onClick={() => p.modifySettings({ [path]: null })} aria-label={`Reset ${label}`} data-testid={`unset-${path}`}>reset</button>}</td>
    </tr>
  );

  // ----- presentation document -----
  const [presentation, setPresentation] = useState("");
  const [presentationResult, setPresentationResult] = useState<{ ok: boolean; lines: string[] } | null>(null);
  const presentationFile = useRef<HTMLInputElement>(null);
  const checkPresentation = async (): Promise<unknown | null> => {
    let doc: unknown;
    try {
      doc = JSON.parse(presentation);
    } catch (e) {
      setPresentationResult({ ok: false, lines: [`not JSON: ${(e as Error).message}`] });
      return null;
    }
    const issues = checkPresentationDocument(REGISTRY, doc);
    if (issues.length) {
      setPresentationResult({ ok: false, lines: issues.map((i) => `${i.path}: ${i.message}`) });
      return null;
    }
    try {
      // A trial with the running composition, nothing kept: does the configuration with this presentation resolve here?
      const v2 = await toV2(p.composition);
      const applied = await applyPresentation(REGISTRY, v2.library, v2.composition, doc);
      const r = await resolveReading({ registry: REGISTRY, library: applied.library, originals: v2.originals, composition: applied.composition, device: devices[p.device], interfaceProfile: interfaces[INTERFACE], renderer: DOM_RENDERER });
      const regions = Object.entries(r.resolution.effective.spec.presentation.regions).map(([id, x]) => `${id}: ${x.scope}, ${x.placement}, ${x.visibility}`);
      const notes = r.resolution.report.filter((e) => e.path.startsWith("presentation.regions") && e.source !== "default").map((e) => `${e.path}: ${fmt(e.requested)} → ${fmt(e.effective)} (${e.reason ?? e.source})`);
      setPresentationResult({ ok: true, lines: [`Valid. With it, the regions would be: ${regions.join("; ")}`, ...notes] });
      return doc;
    } catch (e) {
      setPresentationResult({ ok: false, lines: issueText(e) });
      return null;
    }
  };
  const applyPresentationDoc = async () => {
    const doc = await checkPresentation();
    if (!doc) return;
    const before = new Set(Object.keys(storedDocuments()));
    try {
      const next = await withPresentation(p.composition, doc, p.device, `${labName(p.composition)} with ${(doc as { metadata: { id: string } }).metadata.id}`);
      if (await p.apply(next, "Presentation document applied; the configuration now runs from a document kept on this device.")) setPresentationResult({ ok: true, lines: ["Applied."] });
      else {
        forgetDocument(next.document, before);
        setPresentationResult({ ok: false, lines: ["not applied here: the note above says why"] });
      }
    } catch (e) {
      setPresentationResult({ ok: false, lines: issueText(e) });
    }
  };

  // ----- configuration document -----
  const [configuration, setConfiguration] = useState("");
  const [checked, setChecked] = useState<{ report: PortableReport | null; problems: string[]; doc?: unknown; text?: string } | null>(null);
  const configurationFile = useRef<HTMLInputElement>(null);
  const exportNow = async () => {
    try {
      const doc = await exportConfiguration(p.composition, p.device, labName(p.composition));
      const text = JSON.stringify(doc, null, 2);
      setConfiguration(text);
      setChecked(null);
      p.download("configuration.portable.json", text, "application/json");
    } catch (e) {
      setChecked({ report: null, problems: issueText(e) });
    }
  };
  // Re-P3-2: a report carries the text it is for, so a tick can only accept text whose report was shown.
  const check = async () => {
    const text = configuration;
    setChecked({ ...(await checkConfiguration(text, p.device)), text });
  };
  // P2-2: the acceptance belongs to the exact document text whose report the person saw when ticking
  // it; any other text (edited, loaded from a file, exported) is not accepted.
  const [acceptedText, setAcceptedText] = useState<string | null>(null);
  const acceptDifferences = acceptedText !== null && acceptedText === configuration;
  const adopt = async () => {
    const c = { ...(await checkConfiguration(configuration, p.device)), text: configuration };
    setChecked(c);
    if (!c.doc) return;
    // O31 §2: a document whose request differs from its record is adopted only once the person accepts the differences.
    if (c.report?.restoration.status === "differs" && !acceptDifferences) {
      setChecked({ ...c, problems: ["This configuration differs from the record of its export (see Reconstruction). Tick \"Accept the differences\" to adopt it anyway."] });
      return;
    }
    // F6: a failure to keep or apply is shown, and a document that is not applied is not left behind.
    const before = new Set(Object.keys(storedDocuments()));
    let next: Awaited<ReturnType<typeof adoptConfiguration>> | null = null;
    try {
      next = await adoptConfiguration(c.doc as never, c.report?.restoration.status === "differs" && acceptDifferences);
      if (!(await p.apply(next, "Configuration document applied; it runs from the document kept on this device."))) {
        forgetDocument(next.document, before);
        setChecked({ ...c, problems: ["not applied here: the note above says why"] });
      }
    } catch (e) {
      if (next) forgetDocument(next.document, before);
      setChecked({ ...c, problems: issueText(e) });
    }
  };

  const changed = (reading?.report ?? []).filter((e) => e.status !== "executed");
  const r = checked?.report;
  return (
    <div data-testid="configuration-documents">
      <details data-testid="regions">
        <summary>Regions: what is shown where</summary>
        {readingError && <p data-testid="regions-error">{readingError}</p>}
        <p>
          Regions of the running configuration, and any added here. Every region has the same fields; any id will do.
          A region the session added can be removed; one from the layout, a preset or a fragment is changed or hidden here, and removed in a presentation document.
        </p>
        {ids.map((id) => (
          <details key={id} data-testid={`region-${id}`}>
            <summary>{id}{effective[id] ? ` (${effective[id]!.scope}, ${effective[id]!.placement}, ${effective[id]!.visibility})` : " (not drawn)"}, from {origin(id)}</summary>
            <table><tbody>{regionRows(id).map((x) => row(x.path, x.label, x.options))}</tbody></table>
            {onlySession(id) && <button type="button" className="link" onClick={() => removeRegion(id)} data-testid={`remove-region-${id}`}>remove region {id}</button>}
          </details>
        ))}
        <p>
          <label>New region <input value={newId} onChange={(e) => setNewId(e.target.value)} maxLength={32} data-testid="region-new-id" /></label>{" "}
          <button type="button" onClick={addRegion} disabled={!newId.trim()} data-testid="region-add">Add</button>
          {addProblem && <span data-testid="region-add-problem"> {addProblem}</span>}
        </p>
        <details data-testid="region-fields">
          <summary>Region fields and scopes</summary>
          <p>Scopes: {SCOPES.join(", ")}. A region id is a lower-case letter, then lower-case letters, digits or hyphens.</p>
          <table>
            <thead><tr><th>Field</th><th>Values</th><th>Meaning</th></tr></thead>
            <tbody>
              {REGION_FIELDS.map((f) => (
                <tr key={f.field}><td>{f.field}</td><td>{"values" in f.type ? f.type.values.join(", ") : "min" in f.type ? `${f.type.min}–${f.type.max}` : f.type.kind}</td><td>{f.doc}</td></tr>
              ))}
            </tbody>
          </table>
        </details>
      </details>

      <details data-testid="presentation-document">
        <summary>Presentation document (advanced)</summary>
        <p>Layout, regions, typography and emphasis as one document. Applying it replaces those parts and nothing else: focus, context, movement, timing and inputs stay.</p>
        <p>
          <button type="button" onClick={() => void presentationOf(p.composition).then((d) => { setPresentation(JSON.stringify(d, null, 2)); setPresentationResult(null); }, (e) => setPresentationResult({ ok: false, lines: issueText(e) }))} data-testid="presentation-current">Current presentation</button>{" "}
          <label>Load file <input type="file" accept=".json,application/json" ref={presentationFile} onChange={() => void readFile(presentationFile.current).then((t) => { if (t !== null) { setPresentation(t); setPresentationResult(null); } })} data-testid="presentation-file" /></label>
        </p>
        <textarea value={presentation} onChange={(e) => { setPresentation(e.target.value); setPresentationResult(null); }} rows={10} spellCheck={false} aria-label="Presentation document" data-testid="presentation-text" style={{ width: "100%", fontFamily: "monospace", fontSize: 12 }} />
        <p>
          <button type="button" onClick={() => void checkPresentation()} disabled={!presentation.trim()} data-testid="presentation-check">Check</button>{" "}
          <button type="button" onClick={() => void applyPresentationDoc()} disabled={!presentation.trim()} data-testid="presentation-apply">Apply</button>{" "}
          <button type="button" onClick={() => p.download("presentation.json", presentation, "application/json")} disabled={!presentation.trim()} data-testid="presentation-download">Save as file</button>
        </p>
        {presentationResult && <ul data-testid="presentation-result" data-ok={String(presentationResult.ok)}>{presentationResult.lines.map((l) => <li key={l}>{l}</li>)}</ul>}
      </details>

      <details data-testid="configuration-document">
        <summary>Configuration document (advanced)</summary>
        <p>The whole configuration with every preset and fragment it depends on, so another device can rebuild it without them. Your text size, speed and width are not included, nor the control surface.</p>
        <p data-testid="configuration-scope">
          What it does not promise: the same request can run differently with another interface profile, your own preferences, another device or another control surface, and the report says where it does.
          Its digests show the document is consistent with itself, not who made it. An equal registry means the settings are declared alike, not that every policy behind them behaves alike.
        </p>
        <p>
          <button type="button" onClick={() => void exportNow()} data-testid="configuration-export">Export configuration</button>{" "}
          <label>Load file <input type="file" accept=".json,application/json" ref={configurationFile} onChange={() => void readFile(configurationFile.current).then((t) => { if (t !== null) { setConfiguration(t); setChecked(null); setAcceptedText(null); } })} data-testid="configuration-file" /></label>
        </p>
        <textarea value={configuration} onChange={(e) => { setConfiguration(e.target.value); setChecked(null); setAcceptedText(null); }} rows={8} spellCheck={false} aria-label="Configuration document" data-testid="configuration-text" style={{ width: "100%", fontFamily: "monospace", fontSize: 12 }} />
        <p>
          <button type="button" onClick={() => void check()} disabled={!configuration.trim()} data-testid="configuration-check">Check</button>{" "}
          <button type="button" onClick={() => void adopt()} disabled={!configuration.trim()} data-testid="configuration-apply">Apply</button>{" "}
          {r?.restoration.status === "differs" && checked?.text === configuration && (
            <label><input type="checkbox" checked={acceptDifferences} onChange={(e) => setAcceptedText(e.target.checked ? checked.text! : null)} data-testid="configuration-accept" /> Accept the differences</label>
          )}
        </p>
        {checked && (
          <div data-testid="configuration-result" data-ok={String(checked.problems.length === 0)}>
            {checked.problems.length > 0 && <ul data-testid="configuration-problems">{checked.problems.map((q) => <li key={q}>{q}</li>)}</ul>}
            {r && (
              <table><tbody>
                <tr><td>Restoration</td><td data-testid="report-restoration" data-status={r.restoration.status}>{r.restoration.status === "verified" ? "verified: this is the configuration that was exported" : r.restoration.status === "differs" ? "valid, but it differs from the record of its export (in what it rebuilds, or in the record itself): adopt it only if you accept the differences" : "a new configuration: no record of an export to verify it against"} ({r.restoration.reason})</td></tr>
                <tr><td>Format</td><td data-testid="report-format">{r.format.supported ? `${String(r.format.apiVersion)} ${String(r.format.kind)}: read by this engine` : `not read: ${r.format.reason}`}</td></tr>
                <tr><td>Engine</td><td data-testid="report-engine">{r.engine.exported === null ? `not recorded; here ${r.engine.here}` : `exported by ${r.engine.exported}, here ${r.engine.here}${r.engine.same ? "" : " (different)"}`}; registry {r.registry.same === null ? "not recorded" : r.registry.same ? "the same" : "different"}</td></tr>
                <tr><td>Migrations</td><td data-testid="report-migrations">{r.migrations.length ? r.migrations.map((m) => `${m.document}: ${m.from} → ${m.to} (${m.note})`).join("; ") : "none needed"}</td></tr>
                <tr><td>Dependencies</td><td data-testid="report-dependencies">{r.dependencies.map((d) => `${d.ref} ${d.status}${d.local === "not-compared" ? "" : `, local copy ${d.local}`}`).join("; ")}</td></tr>
                <tr><td>Reconstruction</td><td data-testid="report-reconstruction">{r.reconstruction.status === "identical" ? `the requested configuration is rebuilt exactly as the document records${r.engine.exported === null ? " (the document has no record of its export, so the presets its base extends are not covered by a digest)" : ""}` : r.reconstruction.status === "not-recorded" ? "nothing recorded to compare with" : `differs: ${r.reconstruction.differences.map((d) => `${d.path} ${fmt(d.recorded)} → ${fmt(d.here)}`).join("; ")}`}</td></tr>
                {r.identities && (
                  <tr><td>Identities</td><td data-testid="report-identities">{(["composition", "requested", "effective"] as const).map((k) => `${k} ${r.identities![k].here.slice(0, 12)} ${r.identities![k].same === null ? "(nothing recorded)" : r.identities![k].same ? "(as recorded)" : `(recorded ${r.identities![k].recorded!.slice(0, 12)})`}`).join("; ")}{r.identities.contextDiffers.length ? `. Here differs: ${r.identities.contextDiffers.join("; ")}` : ""}</td></tr>
                )}
                {r.notes.length > 0 && <tr><td>Notes</td><td data-testid="report-notes">{r.notes.join("; ")}</td></tr>}
              </tbody></table>
            )}
          </div>
        )}
      </details>

      <details data-testid="requested-effective">
        <summary>Requested and effective ({changed.length} differ{changed.length === 1 ? "s" : ""})</summary>
        {reading && (
          <p data-testid="running-identities">
            {isDocumentBased(p.composition) ? "Runs from a configuration document. " : ""}
            Identities: composition <code>{reading.identities.composition.slice(0, 12)}</code>, requested <code>{reading.identities.requested.slice(0, 12)}</code>, effective <code>{reading.identities.effective.slice(0, 12)}</code>. The control surface has an identity of its own.
          </p>
        )}
        <table>
          <thead><tr><th>Setting</th><th>Requested</th><th>Effective</th><th>Status</th><th>Why</th></tr></thead>
          <tbody>
            {changed.map((e) => (
              <tr key={e.path} data-path={e.path} data-status={e.status}><td>{e.path}</td><td>{fmt(e.requested)}</td><td>{fmt(e.executedValue ?? e.effective)}</td><td>{e.status}</td><td>{e.reason ?? ""}{e.adjustments ? ` ${e.adjustments.map((a) => `${a.property}: ${fmt(a.requested)} → ${fmt(a.effective)}`).join("; ")}` : ""}</td></tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}
