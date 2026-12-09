import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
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

/**
 * Atomically claims `daemon.lock.json`, cleaning stale locks only when the owning PID is dead.
 */
export function acquireDaemonLock(
  lockPath: string,
  info: Omit<DaemonLockInfo, "pid" | "startedAt">,
): () => void {
  mkdirSync(dirname(lockPath), { recursive: true });
  const payload: DaemonLockInfo = {
    pid: process.pid,
    host: info.host,
    port: info.port,
    version: info.version,
    ...(info.buildHash ? { buildHash: info.buildHash } : {}),
    startedAt: Date.now(),
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, "wx");
      try {
        writeFileSync(fd, JSON.stringify(payload, null, 2), "utf8");
      } finally {
        closeSync(fd);
      }
      return () => {
        const current = readDaemonLock(lockPath);
        if (current && current.pid === process.pid) {
          rmSync(lockPath, { force: true });
        }
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const existing = readDaemonLock(lockPath);
      if (existing && isProcessAlive(existing.pid)) {
        throw new DaemonAlreadyRunningError(existing);
      }
      rmSync(lockPath, { force: true });
    }
  }

  throw new Error(`Failed to acquire daemon lock at ${lockPath}`);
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
