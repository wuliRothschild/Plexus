import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const MAX_SINGLE_FILE_BACKUP_BYTES = 16 * 1024 * 1024;

export interface BeginTurnRollbackInput {
  sessionId: string;
  cwd: string;
  workspaceMode?: "inherit" | "share" | "branch";
  turnIndex?: number;
}

export interface RollbackTurnResult {
  restoredFiles: string[];
  deletedFiles: string[];
  gitResetApplied: boolean;
}

interface BackupEntry {
  absPath: string;
  existed: boolean;
  backupPath?: string;
}

interface ActiveTurnRollbackState {
  sessionId: string;
  cwdRoot: string;
  workspaceMode: "inherit" | "share" | "branch";
  sessionRollbackDir: string;
  backups: Map<string, BackupEntry>;
  gitTopLevel?: string;
  gitTreeSha?: string;
  gitExistingRelPaths?: Set<string>;
}

function sanitizeDirSegment(value: string): string {
  const safe = value.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64);
  const hash = createHash("sha256").update(value).digest("hex").slice(0, 10);
  return `${safe || "session"}_${hash}`;
}

function isConfinedInside(rootDir: string, targetPath: string): string | undefined {
  try {
    const root = resolve(rootDir);
    const candidate = isAbsolute(targetPath) ? resolve(targetPath) : resolve(root, targetPath);
    const rel = relative(root, candidate);
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
      return candidate;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

async function runGit(cwd: string, args: string[], envExtra?: Record<string, string>): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      timeout: 8_000,
      windowsHide: true,
      env: envExtra ? { ...process.env, ...envExtra } : process.env,
    });
    return stdout.trim();
  } catch {
    return undefined;
  }
}

async function captureGitTreeSnapshot(
  cwd: string,
  tempIndexPath: string,
): Promise<{ gitTopLevel: string; treeSha: string; existingRelPaths: Set<string> } | undefined> {
  const topLevel = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (!topLevel) return undefined;

  const envExtra = { GIT_INDEX_FILE: tempIndexPath };
  try {
    const addOk = await runGit(topLevel, ["add", "-A"], envExtra);
    if (addOk === undefined) return undefined;
    const treeSha = await runGit(topLevel, ["write-tree"], envExtra);
    if (!treeSha) return undefined;
    const lsOut = await runGit(topLevel, ["ls-tree", "-r", "--name-only", treeSha]);
    const existingRelPaths = new Set(
      (lsOut ?? "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    );
    return { gitTopLevel: topLevel, treeSha, existingRelPaths };
  } finally {
    if (existsSync(tempIndexPath)) {
      try {
        unlinkSync(tempIndexPath);
      } catch {
        // Ignore cleanup failure on temp index.
      }
    }
  }
}

/**
 * Coordinates pre-turn workspace snapshots and zero-garbage rollback for both
 * Git repositories (isolated worktrees and shared `inherit` paths) and plain
 * non-Git shared workspaces without touching sibling parallel agents' files.
 */
export class TurnRollbackManager {
  private readonly rollbackRootDir: string;
  private readonly activeTurns = new Map<string, ActiveTurnRollbackState>();
  private readonly aliasToPrimary = new Map<string, string>();

  constructor(homeDir: string) {
    this.rollbackRootDir = join(resolve(homeDir), "rollback");
  }

  /** Associates a transient runtimeSessionId alias cleanly with the primary logical sessionId. */
  registerAlias(aliasSessionId: string, primarySessionId: string): void {
    if (aliasSessionId && primarySessionId && aliasSessionId !== primarySessionId) {
      this.aliasToPrimary.set(aliasSessionId, primarySessionId);
    }
  }

  private resolvePrimaryId(sessionId: string): string {
    return this.aliasToPrimary.get(sessionId) ?? sessionId;
  }

  async beginTurn(input: BeginTurnRollbackInput): Promise<void> {
    const primaryId = this.resolvePrimaryId(input.sessionId);
    this.cleanupSessionDir(primaryId);

    const cwdRoot = resolve(input.cwd || ".");
    const dirName = sanitizeDirSegment(primaryId);
    const sessionRollbackDir = join(this.rollbackRootDir, dirName);
    mkdirSync(sessionRollbackDir, { recursive: true });

    const state: ActiveTurnRollbackState = {
      sessionId: primaryId,
      cwdRoot,
      workspaceMode: input.workspaceMode ?? "inherit",
      sessionRollbackDir,
      backups: new Map(),
    };

    const tempIndexPath = join(sessionRollbackDir, "preturn.index");
    const gitSnap = await captureGitTreeSnapshot(cwdRoot, tempIndexPath);
    if (gitSnap) {
      state.gitTopLevel = gitSnap.gitTopLevel;
      state.gitTreeSha = gitSnap.treeSha;
      state.gitExistingRelPaths = gitSnap.existingRelPaths;
    }

    this.activeTurns.set(primaryId, state);
  }

  /**
   * Captures a pre-edit backup for `targetPath` before a session writes or mutates it.
   * Safe to call repeatedly within the same turn; preserves the earliest pre-turn state.
   */
  recordBeforeWrite(sessionId: string, targetPath: string): void {
    const primaryId = this.resolvePrimaryId(sessionId);
    const state = this.activeTurns.get(primaryId);
    if (!state || !targetPath.trim()) return;

    const abs = isConfinedInside(state.cwdRoot, targetPath.trim());
    if (!abs) return;

    const normKey = process.platform === "win32" ? abs.toLowerCase() : abs;
    if (state.backups.has(normKey)) return;

    if (existsSync(abs)) {
      try {
        const st = statSync(abs);
        if (!st.isFile() || st.size > MAX_SINGLE_FILE_BACKUP_BYTES) {
          return;
        }
        mkdirSync(state.sessionRollbackDir, { recursive: true });
        const backupPath = join(
          state.sessionRollbackDir,
          `${state.backups.size}_${createHash("sha256").update(normKey).digest("hex").slice(0, 10)}.bak`,
        );
        copyFileSync(abs, backupPath);
        state.backups.set(normKey, { absPath: abs, existed: true, backupPath });
      } catch {
        // Skip unreadable files cleanly.
      }
    } else {
      state.backups.set(normKey, { absPath: abs, existed: false });
    }
  }

  /** Rolls back in-flight edits for a single session cleanly and removes all temp backups. */
  async rollbackTurn(sessionId: string): Promise<RollbackTurnResult> {
    const primaryId = this.resolvePrimaryId(sessionId);
    const state = this.activeTurns.get(primaryId);
    if (!state) {
      this.cleanupSessionDir(primaryId);
      return { restoredFiles: [], deletedFiles: [], gitResetApplied: false };
    }

    const restoredFiles: string[] = [];
    const deletedFiles: string[] = [];
    let gitResetApplied = false;

    try {
      // Restore explicitly backed-up per-session touched files first (safe in shared non-Git & shared Git dirs).
      for (const entry of state.backups.values()) {
        if (entry.existed && entry.backupPath && existsSync(entry.backupPath)) {
          mkdirSync(dirname(entry.absPath), { recursive: true });
          copyFileSync(entry.backupPath, entry.absPath);
          restoredFiles.push(entry.absPath);
        } else if (!entry.existed && existsSync(entry.absPath)) {
          try {
            unlinkSync(entry.absPath);
            deletedFiles.push(entry.absPath);
          } catch {
            // Ignore already removed file.
          }
        }
      }

      // For isolated Git worktrees (share/branch), also reconcile any untracked/shell-mutated files via tree snapshot.
      if (
        state.workspaceMode !== "inherit" &&
        state.gitTopLevel &&
        state.gitTreeSha
      ) {
        const tempIndex = join(state.sessionRollbackDir, "restore.index");
        const envExtra = { GIT_INDEX_FILE: tempIndex };
        try {
          const readOk = await runGit(state.gitTopLevel, ["read-tree", state.gitTreeSha], envExtra);
          if (readOk !== undefined) {
            await runGit(state.gitTopLevel, ["checkout-index", "-a", "-f"], envExtra);
            gitResetApplied = true;
            // Remove newly created untracked files created after snapshot.
            const statusOut = await runGit(state.gitTopLevel, [
              "ls-files",
              "--others",
              "--exclude-standard",
            ]);
            for (const relPath of (statusOut ?? "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
              if (state.gitExistingRelPaths?.has(relPath)) continue;
              const abs = isConfinedInside(state.gitTopLevel, relPath);
              if (abs && existsSync(abs)) {
                try {
                  unlinkSync(abs);
                  deletedFiles.push(abs);
                } catch {
                  // Ignore non-empty or locked paths.
                }
              }
            }
          }
        } finally {
          if (existsSync(tempIndex)) {
            try {
              unlinkSync(tempIndex);
            } catch {
              // Ignore temp index cleanup failure.
            }
          }
        }
      }
    } finally {
      this.activeTurns.delete(primaryId);
      this.cleanupSessionDir(primaryId);
    }

    return { restoredFiles, deletedFiles, gitResetApplied };
  }

  /** Commits a finished turn by purging its transient pre-turn backups immediately. */
  commitTurn(sessionId: string): void {
    const primaryId = this.resolvePrimaryId(sessionId);
    this.activeTurns.delete(primaryId);
    this.cleanupSessionDir(primaryId);
  }

  /** Removes orphaned rollback temp directories across restarts/shutdowns. */
  cleanupOrphanedBackups(): void {
    this.activeTurns.clear();
    this.aliasToPrimary.clear();
    if (!existsSync(this.rollbackRootDir)) return;
    try {
      for (const entry of readdirSync(this.rollbackRootDir)) {
        rmSync(join(this.rollbackRootDir, entry), { recursive: true, force: true });
      }
      rmSync(this.rollbackRootDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup race cleanly.
    }
  }

  private cleanupSessionDir(primaryId: string): void {
    const dir = join(this.rollbackRootDir, sanitizeDirSegment(primaryId));
    if (existsSync(dir)) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup failure cleanly.
      }
    }
    try {
      if (existsSync(this.rollbackRootDir) && readdirSync(this.rollbackRootDir).length === 0) {
        rmSync(this.rollbackRootDir, { recursive: true, force: true });
      }
    } catch {
      // Ignore empty root cleanup race.
    }
  }
}
