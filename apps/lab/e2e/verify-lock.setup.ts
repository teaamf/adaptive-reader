// O31 §5: a browser suite owns the machine's expensive verification workload while it runs. It takes the repository's
// verification lock (refused while another live process holds it, for example an O13 run), unless it was started by
// the holder (tools/verify/run.mjs passes its token on). Released when the run ends.
import { fileURLToPath } from "node:url";

export default async function globalSetup(): Promise<() => void> {
  const lock = await import(fileURLToPath(new URL("../../../tools/verify/lock.mjs", import.meta.url)).replace(/\\/g, "/").replace(/^([A-Za-z]):/, "file:///$1:"));
  if (lock.inheritedLock()) return () => {};
  const held = lock.acquireLock({ label: "playwright", command: `playwright test ${process.argv.slice(2).join(" ")}`.trim() });
  if (held.staleRecord) console.warn(`took over a stale verification lock (kept as ${held.staleRecord})`);
  return () => held.release();
}
