import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PlexusPaths } from "../config/paths.js";
import { PLEXUS_CORE_VERSION } from "../version.js";

export interface DaemonLockInfo {
  pid: number;
  host: string;
  port: number;
  version: string;
  buildHash?: string;
  startedAt: number;
}

export class DaemonAlreadyRunningError extends Error {
  constructor(public readonly existing: DaemonLockInfo) {
    super(
      `Plexus daemon is already running (pid=${existing.pid}, url=http://${existing.host}:${existing.port})`,
    );
    this.name = "DaemonAlreadyRunningError";
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

/** Ensures a 256-bit per-install loopback bearer token exists with restrictive permissions. */
export function ensureDaemonToken(tokenPath: string): string {
  mkdirSync(dirname(tokenPath), { recursive: true });
  if (existsSync(tokenPath)) {
    const existing = readFileSync(tokenPath, "utf8").trim();
    if (existing.length >= 32) return existing;
  }
  const token = randomBytes(32).toString("hex");
  writeFileSync(tokenPath, `${token}\n`, "utf8");
  if (process.platform !== "win32") {
    chmodSync(tokenPath, 0o600);
  }
  return token;
}

export function readDaemonLock(lockPath: string): DaemonLockInfo | undefined {
  if (!existsSync(lockPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as Partial<DaemonLockInfo>;
    if (
      typeof parsed.pid === "number" &&
      typeof parsed.host === "string" &&
      typeof parsed.port === "number"
    ) {
      return {
        pid: parsed.pid,
        host: parsed.host,
        port: parsed.port,
        version: typeof parsed.version === "string" ? parsed.version : PLEXUS_CORE_VERSION,
        ...(typeof parsed.buildHash === "string" && parsed.buildHash
          ? { buildHash: parsed.buildHash }
          : {}),
        startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : 0,
      };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function writeDaemonLockJsonAtomic(lockPath: string, payload: DaemonLockInfo): void {
  mkdirSync(dirname(lockPath), { recursive: true });
  const tmpPath = `${lockPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(payload, null, 2), "utf8");
  renameSync(tmpPath, lockPath);
}

export interface ExclusiveDaemonLockHandle {
  readonly lockDbPath: string;
  readonly lockJsonPath: string;
  updateMetadata(info: Omit<DaemonLockInfo, "pid" | "startedAt">): void;
  release(): void;
}

/**
 * Acquires an OS-kernel exclusive lock via SQLite `PRAGMA locking_mode = EXCLUSIVE` on
 * `<plexusHome>/daemon.lock.db` BEFORE opening business `plexus.db`, preventing split-brain
 * startup and recovering in 0ms if a prior process was SIGKILLed.
 *
 * Also checks legacy `daemon.lock.json` to avoid colliding with an already running older daemon.
 */
export function acquireExclusiveDaemonLock(
  lockDbPath: string,
  lockJsonPath: string,
  initialInfo?: Omit<DaemonLockInfo, "pid" | "startedAt">,
): ExclusiveDaemonLockHandle {
  mkdirSync(dirname(lockDbPath), { recursive: true });

  // Guard against a live older daemon holding only legacy `daemon.lock.json`.
  const existingLegacy = readDaemonLock(lockJsonPath);
  if (
    existingLegacy &&
    existingLegacy.pid !== process.pid &&
    isProcessAlive(existingLegacy.pid)
  ) {
    throw new DaemonAlreadyRunningError(existingLegacy);
  }

  let lockDb: DatabaseSync | undefined;
  const startedAt = Date.now();
  try {
    lockDb = new DatabaseSync(lockDbPath);
    lockDb.exec(`
      PRAGMA busy_timeout = 0;
      PRAGMA journal_mode = DELETE;
      PRAGMA synchronous = FULL;
      PRAGMA locking_mode = EXCLUSIVE;
    `);
    lockDb.exec(`
      BEGIN EXCLUSIVE;
      CREATE TABLE IF NOT EXISTS daemon_lock_owner (
        slot INTEGER PRIMARY KEY CHECK(slot = 1),
        pid INTEGER NOT NULL,
        host TEXT NOT NULL,
        port INTEGER NOT NULL,
        version TEXT NOT NULL,
        build_hash TEXT,
        started_at INTEGER NOT NULL
      );
      INSERT OR REPLACE INTO daemon_lock_owner (slot, pid, host, port, version, build_hash, started_at)
      VALUES (1, ${process.pid}, '${(initialInfo?.host ?? "127.0.0.1").replace(/'/g, "''")}', ${Math.trunc(initialInfo?.port ?? 0)}, '${(initialInfo?.version ?? PLEXUS_CORE_VERSION).replace(/'/g, "''")}', ${initialInfo?.buildHash ? `'${initialInfo.buildHash.replace(/'/g, "''")}'` : "NULL"}, ${startedAt});
      COMMIT;
    `);
  } catch (err) {
    try {
      lockDb?.close();
    } catch {
      // Ignore close error on failed lock acquisition.
    }
    const existing = readDaemonLock(lockJsonPath);
    if (existing) {
      throw new DaemonAlreadyRunningError(existing);
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (/locked|busy/i.test(msg)) {
      throw new DaemonAlreadyRunningError({
        pid: 0,
        host: initialInfo?.host ?? "127.0.0.1",
        port: initialInfo?.port ?? 0,
        version: PLEXUS_CORE_VERSION,
        startedAt: 0,
      });
    }
    throw err;
  }

  let released = false;
  const writeMeta = (info: Omit<DaemonLockInfo, "pid" | "startedAt">) => {
    if (released || !lockDb) return;
    const payload: DaemonLockInfo = {
      pid: process.pid,
      host: info.host,
      port: info.port,
      version: info.version,
      ...(info.buildHash ? { buildHash: info.buildHash } : {}),
      startedAt,
    };
    try {
      lockDb
        .prepare(
          `INSERT OR REPLACE INTO daemon_lock_owner (slot, pid, host, port, version, build_hash, started_at)
           VALUES (1, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          payload.pid,
          payload.host,
          payload.port,
          payload.version,
          payload.buildHash ?? null,
          payload.startedAt,
        );
    } catch {
      // Best-effort metadata update inside lock DB.
    }
    writeDaemonLockJsonAtomic(lockJsonPath, payload);
  };

  if (initialInfo && initialInfo.port > 0) {
    writeMeta(initialInfo);
  }

  return {
    lockDbPath,
    lockJsonPath,
    updateMetadata: writeMeta,
    release: () => {
      if (released) return;
      released = true;
      try {
        const current = readDaemonLock(lockJsonPath);
        if (current && current.pid === process.pid) {
          rmSync(lockJsonPath, { force: true });
        }
      } catch {
        // Ignore cleanup errors.
      }
      try {
        lockDb?.close();
      } catch {
        // Ignore lock DB close errors.
      }
      lockDb = undefined;
    },
  };
}

/**
 * Backward-compatible lock helper wrapping the OS-kernel exclusive lock on `<dir>/daemon.lock.db`
 * alongside legacy `daemon.lock.json` metadata.
 */
export function acquireDaemonLock(
  lockPath: string,
  info: Omit<DaemonLockInfo, "pid" | "startedAt">,
): () => void {
  const lockDbPath = join(dirname(lockPath), "daemon.lock.db");
  const handle = acquireExclusiveDaemonLock(lockDbPath, lockPath, info);
  handle.updateMetadata(info);
  return () => handle.release();
}

export function readDaemonConnection(paths: PlexusPaths): {
  url: string;
  token: string;
  lock: DaemonLockInfo;
} | undefined {
  const lock = readDaemonLock(paths.lockPath);
  if (!lock || !isProcessAlive(lock.pid)) return undefined;
  if (!existsSync(paths.tokenPath)) return undefined;
  const token = readFileSync(paths.tokenPath, "utf8").trim();
  if (!token) return undefined;
  return {
    url: `http://${lock.host}:${lock.port}`,
    token,
    lock,
  };
}
