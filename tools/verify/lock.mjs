// Exclusive ownership of the machine's expensive verification workload (O31 §5): browser suites and O13 runs.
//
// One lock file per repository, in the git common directory, so every worktree of this repository sees the same lock.
// It records who holds it (process id, host, label, command, start time, token). A lock whose process no longer runs
// on this host is stale: it is moved aside as a record (never silently deleted) and the new owner takes over. A lock
// held by a live process, or by another host, is never taken: the caller is refused with the holder's details.
//
// A child started by the holder may run under the same lock by inheriting EREADER_VERIFY_LOCK (the token).
// Known limit: a process id reused by an unrelated process makes a stale lock look live; the lock is then refused (safe),
// and the owner removes it by hand after checking its contents.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export function lockPath(cwd = process.cwd()) {
  const common = execFileSync("git", ["rev-parse", "--git-common-dir"], { cwd, encoding: "utf8" }).trim();
  return join(isAbsolute(common) ? common : resolve(cwd, common), "ereader-verify.lock");
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM"; // exists, owned by someone else
  }
};

export function readLock(path = lockPath()) {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { unreadable: true };
  }
}

/** Is the current process covered by a lock its parent holds? */
export function inheritedLock(path = lockPath()) {
  const token = process.env.EREADER_VERIFY_LOCK;
  const held = readLock(path);
  return Boolean(token && held && held.token === token && alive(held.pid));
}

/**
 * Take the lock or throw with who holds it. Returns { token, release() }. A stale lock is renamed to
 * `<lock>.stale-<time>` and reported in `staleRecord`.
 */
export function acquireLock({ label, command }, path = lockPath()) {
  const me = { pid: process.pid, host: hostname(), label, command, startedAt: new Date().toISOString(), token: randomUUID() };
  let staleRecord = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx");
      writeSync(fd, JSON.stringify(me, null, 1) + "\n");
      closeSync(fd);
      const release = () => {
        const now = readLock(path);
        if (now && now.token === me.token) unlinkSync(path);
      };
      return { ...me, path, staleRecord, release };
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      const held = readLock(path);
      const stale = held && !held.unreadable && held.host === hostname() && !alive(held.pid);
      if (!stale) {
        const who = held?.unreadable ? "an unreadable lock file (inspect it; it is not removed automatically)" : `${held.label} (pid ${held.pid} on ${held.host}, since ${held.startedAt}): ${held.command}`;
        const err = new Error(`verification workload is owned by ${who}; lock ${path}`);
        err.code = "ELOCKED";
        err.holder = held;
        throw err;
      }
      staleRecord = `${path}.stale-${Date.now()}-${process.pid}`;
      try {
        renameSync(path, staleRecord); // kept as a record of the abandoned run
      } catch (e2) {
        if (e2.code === "ENOENT") continue; // another process moved it first: try to create again
        throw e2;
      }
      // P3-1: another process may have moved the stale lock and created its own between our read and our
      // rename; then what we moved is its live lock. Put it back and refuse.
      const moved = readLock(staleRecord);
      if (!moved || moved.token !== held.token) {
        // Put it back without replacing anything that appeared meanwhile (re-P3-3).
        let restored = false;
        try {
          const fd = openSync(path, "wx");
          writeSync(fd, readFileSync(staleRecord, "utf8"));
          closeSync(fd);
          unlinkSync(staleRecord);
          restored = true;
        } catch {}
        const err = new Error(`verification lock ${path} was taken over by another process at the same moment; not taken${restored ? "" : `. Its lock could not be put back and is at ${staleRecord}: check both files by hand`}`);
        err.code = "ELOCKED";
        throw err;
      }
    }
  }
  throw new Error(`could not take the verification lock ${path}`);
}
