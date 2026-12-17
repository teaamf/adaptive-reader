/**
 * The lab's one IndexedDB database on this device: imported documents (R1) and reading-session
 * checkpoints (M5.1). Both are personal data and never leave the device unless the reader exports them.
 */
const NAME = "reading-lab";
const VERSION = 2;

let opening: Promise<IDBDatabase> | null = null;

export function db(): Promise<IDBDatabase> {
  opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(NAME, VERSION);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains("documents")) d.createObjectStore("documents", { keyPath: "id" });
      if (!d.objectStoreNames.contains("sessions")) d.createObjectStore("sessions", { keyPath: "sessionId" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }).catch((e: unknown) => {
    opening = null;
    throw e;
  });
  return opening;
}

/** One request in its own transaction; resolves when the transaction has committed, not merely when the request succeeded. */
export async function tx<T>(store: "documents" | "sessions", mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const req = fn(t.objectStore(store));
    t.oncomplete = () => resolve(req.result);
    t.onerror = () => reject(t.error ?? req.error);
    t.onabort = () => reject(t.error ?? new Error("transaction aborted"));
  });
}
