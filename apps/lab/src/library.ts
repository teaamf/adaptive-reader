/**
 * The shelf: the regression fixture, the R1 corpus, and documents imported from
 * this device. Imported files are untrusted: they are parsed with DOMParser
 * (which never runs scripts), read into canonical text, and rendered only
 * through the projection, never as source markup. Their bytes are kept in
 * IndexedDB on this device only.
 */
import {
  type BlockKind, type CanonicalDocument, type Chapter, chapterLayer, chapters, ingestHtml, ingestText, paragraphLayer, phraseLayer,
  sentenceLayer, sha256Hex, wordLayer,
} from "@reader/core";
import type { ReaderLayers } from "@reader/dom";
import { tx as idbTx } from "./idb";
import corpus from "../../../corpus/manifest.json";
import fixtureUrl from "../../../fixtures/multilingual/rev1.html?url";

export interface ImportProfile {
  contentRoot?: string;
  exclude?: string[];
  blocks?: Record<string, BlockKind>;
}

export interface ShelfEntry {
  id: string;
  title: string;
  author: string | null;
  language: string | null;
  format: "text/html" | "text/plain";
  origin: "fixture" | "corpus" | "local";
  profile: ImportProfile;
  bytes(): Promise<Uint8Array>;
}

export interface OpenDocument {
  entry: ShelfEntry;
  doc: CanonicalDocument;
  layers: ReaderLayers;
  chapters: Chapter[];
  /** Milliseconds spent ingesting and segmenting (shown in the lab; a real-book performance check). */
  loadMs: number;
}

const fetchBytes = async (url: string) => new Uint8Array(await (await fetch(url)).arrayBuffer());
const corpusUrls = import.meta.glob("../../../corpus/raw/*", { query: "?url", import: "default" }) as Record<string, () => Promise<string>>;

export const FIXTURE_ID = "fixture-multilingual";

const builtIn: ShelfEntry[] = [
  {
    id: FIXTURE_ID, title: "Multilingual fixture (regression)", author: null, language: "en", format: "text/html", origin: "fixture", profile: {},
    bytes: () => fetchBytes(fixtureUrl),
  },
  // Only documents whose file is bundled: a distribution may leave some corpus files out (the public build does).
  ...(corpus.documents as Array<{ id: string; title: string; author: string; language: string; file: string; format: string; import: ImportProfile }>)
    .filter((d) => `../../../corpus/${d.file}` in corpusUrls).map((d): ShelfEntry => ({
    id: d.id, title: d.title, author: d.author, language: d.language, format: d.format as ShelfEntry["format"], origin: "corpus", profile: d.import,
    bytes: async () => {
      const load = corpusUrls[`../../../corpus/${d.file}`];
      if (!load) throw new Error(`corpus file ${d.file} is not bundled`);
      return fetchBytes(await load());
    },
  })),
];

// ---------- local documents (IndexedDB) ----------

interface StoredDocument { id: string; title: string; format: ShelfEntry["format"]; bytes: ArrayBuffer; importedAt: string }

const tx = <T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>) => idbTx("documents", mode, fn);

const localEntry = (s: StoredDocument): ShelfEntry => ({
  id: s.id, title: s.title, author: null, language: null, format: s.format, origin: "local", profile: {},
  bytes: async () => new Uint8Array(s.bytes),
});

export async function shelf(): Promise<ShelfEntry[]> {
  let local: StoredDocument[] = [];
  try {
    local = await tx("readonly", (s) => s.getAll() as IDBRequest<StoredDocument[]>);
  } catch {
    // Storage unavailable (private mode): built-in documents still work.
  }
  return [...builtIn, ...local.map(localEntry)];
}

/** Import a local .html/.htm/.xhtml/.txt file. Its id is derived from its bytes, so re-importing the same file is idempotent. */
export async function importFile(file: File): Promise<ShelfEntry> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  // Validate before storing, so a file that cannot be read never lands on the shelf (F8).
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`"${file.name}" is not UTF-8 text. Save it as UTF-8 and import it again.`);
  }
  const format: ShelfEntry["format"] = /\.txt$/i.test(file.name) || file.type === "text/plain" ? "text/plain" : "text/html";
  if (format === "text/html" && !/\.(x?html?|xht)$/i.test(file.name) && !/html/.test(file.type)) throw new Error(`unsupported file type: ${file.name}`);
  const id = `local-${(await sha256Hex(bytes)).slice(0, 16)}`;
  const stored: StoredDocument = { id, title: file.name.replace(/\.[^.]+$/, ""), format, bytes: bytes.slice().buffer, importedAt: new Date().toISOString() };
  await tx("readwrite", (s) => s.put(stored));
  return localEntry(stored);
}

export async function removeLocal(id: string): Promise<void> {
  await tx("readwrite", (s) => s.delete(id));
}

// ---------- opening ----------

const parse = (html: string) => new DOMParser().parseFromString(html, "text/html");
const cache = new Map<string, Promise<OpenDocument>>();

export function openDocument(entry: ShelfEntry): Promise<OpenDocument> {
  let p = cache.get(entry.id);
  if (!p) {
    p = (async () => {
      const t0 = performance.now();
      const source = await entry.bytes();
      const href = entry.origin === "local" ? `local:${entry.id}` : entry.id;
      const doc = entry.format === "text/plain"
        ? await ingestText({ docId: entry.id, href, source, parse, ...(entry.language ? { language: entry.language } : {}) })
        : await ingestHtml({ docId: entry.id, href, source, parse, ...entry.profile });
      const word = await wordLayer(doc);
      const sentence = await sentenceLayer(doc);
      const layers: ReaderLayers = {
        word, sentence, paragraph: await paragraphLayer(doc), phrase: await phraseLayer(doc, word, sentence), chapter: await chapterLayer(doc),
      };
      return { entry, doc, layers, chapters: chapters(doc), loadMs: performance.now() - t0 };
    })();
    p.catch(() => cache.delete(entry.id));
    cache.set(entry.id, p);
  }
  return p;
}
