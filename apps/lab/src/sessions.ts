/**
 * Reading-session durability (ADR-010 integrity amendment, M5-8). The journal and observations live in
 * memory while reading; a page can be discarded without any final callback, and a write started at shutdown
 * may not complete. So the lab checkpoints the whole session export to IndexedDB periodically and when the
 * page is hidden, not only on close. On the next start, a session still marked active (no successful final
 * write) is recovered as `interrupted`, never as completed.
 *
 * These records are personal reading data: they stay on this device, and are exported only by the reader.
 */
import type { SessionExport, SessionManifest } from "@reader/core";
import { tx } from "./idb";

export interface StoredSession {
  sessionId: string;
  docId: string;
  title: string;
  startedAt: string | null;
  updatedAt: string;
  /** "active": the last write was a checkpoint of a running session. */
  status: "active" | "completed" | "interrupted";
  entries: number;
  journalText: string;
  observationsText: string;
  manifest: SessionManifest;
  names: SessionExport["names"];
}

/**
 * A session open in another tab (or a page in the back/forward cache) keeps checkpointing every 10 s. Only a
 * session whose last checkpoint is older than this is taken as lost (F4). Nothing is ever deleted
 * automatically: sessions are removed only by the reader, from the sessions panel (F3).
 */
export const STALE_MS = 60_000;

export async function putSession(x: SessionExport, meta: { title: string; startedAt: string | null; status: StoredSession["status"] }): Promise<void> {
  const record: StoredSession = {
    sessionId: x.manifest.sessionId, docId: x.manifest.document.docId, title: meta.title, startedAt: meta.startedAt, updatedAt: new Date().toISOString(),
    status: meta.status, entries: x.manifest.files.journal.entries, journalText: x.journalText, observationsText: x.observationsText, manifest: x.manifest, names: x.names,
  };
  await tx("sessions", "readwrite", (s) => s.put(record));
}

export async function listSessions(): Promise<StoredSession[]> {
  try {
    const all = await tx("sessions", "readonly", (s) => s.getAll() as IDBRequest<StoredSession[]>);
    return all.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  } catch {
    return []; // storage unavailable: nothing was kept
  }
}

export async function removeSession(sessionId: string): Promise<void> {
  await tx("sessions", "readwrite", (s) => s.delete(sessionId));
}

/**
 * Sessions whose last write was a checkpoint (status "active") and that have not checkpointed for
 * `STALE_MS` belong to a page that was lost or closed before the session ended. Mark them interrupted: the
 * manifest says so, with the last checkpoint; the journal and observation files are unchanged (their hashes
 * still verify). A page that was only suspended and comes back writes its next checkpoint as active again.
 */
export async function recoverInterrupted(now = Date.now(), exclude: ReadonlySet<string> = new Set()): Promise<number> {
  let n = 0;
  for (const s of await listSessions()) {
    if (s.status !== "active" || exclude.has(s.sessionId) || now - Date.parse(s.updatedAt) < STALE_MS) continue;
    const manifest: SessionManifest = {
      ...s.manifest,
      status: { state: "interrupted", reason: "the page was closed or lost before the session ended; recovered from the last checkpoint", lastCheckpoint: s.manifest.status.lastCheckpoint },
    };
    await tx("sessions", "readwrite", (st) => st.put({ ...s, status: "interrupted", manifest }));
    n++;
  }
  return n;
}
