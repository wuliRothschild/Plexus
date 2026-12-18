import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { join, relative, resolve } from "node:path";

function safeRealPath(targetPath: string): string {
  try {
    return (realpathSync.native || realpathSync)(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

function runGit(
  args: readonly string[],
  opts: { cwd?: string; input?: string; timeoutMs?: number } = {},
): Promise<{ ok: boolean; exitCode: number; stdout: string; stderr: string }> {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  if (opts.input !== undefined) {
    return new Promise((resolveCmd) => {
      let stdout = "";
      let stderr = "";
      let settled = false;
      const child = spawn("git", [...args], {
        cwd: opts.cwd,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore kill error.
        }
        resolveCmd({ ok: false, exitCode: 124, stdout, stderr: stderr || "git command timed out" });
      }, timeoutMs);
      timer.unref?.();
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.once("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveCmd({ ok: false, exitCode: 1, stdout, stderr: err.message });
      });
      child.once("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveCmd({ ok: code === 0, exitCode: code ?? 1, stdout, stderr });
      });
      child.stdin.on("error", () => {});
      child.stdin.end(Buffer.from(opts.input!, "utf8"));
    });
  }

  return new Promise((resolveCmd) => {
    execFile(
      "git",
      [...args],
      {
        cwd: opts.cwd,
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        const code = err
          ? typeof (err as { code?: unknown }).code === "number"
            ? Number((err as { code?: unknown }).code)
            : 1
          : 0;
        resolveCmd({
          ok: code === 0,
          exitCode: code,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
        });
      },
    );
  });
}

function removeDirWithRetry(dirPath: string): void {
  if (!existsSync(dirPath)) return;
  for (let i = 0; i < 4; i += 1) {
    try {
      rmSync(dirPath, { recursive: true, force: true });
      return;
    } catch {
      // Transient Windows handle release delay after git closes.
    }
  }
  try {
    rmSync(dirPath, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup.
  }
}

export interface BridgeWorktreeProvisionResult {
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly effectiveCwd: string;
  readonly baseCommit: string;
  readonly hasDirtyMain: boolean;
}

export interface BridgeWorktreeDiffSummary {
  readonly filesChanged: string[];
  readonly diffStat: string;
}

export interface BridgeWorktreeMergeResult {
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly applied?: boolean;
  readonly canApply?: boolean;
  readonly empty?: boolean;
  readonly discarded?: boolean;
  readonly conflict?: boolean;
  readonly cleaned: boolean;
  readonly filesChanged: string[];
  readonly diffStat: string;
  readonly patchPreview: string;
  readonly error?: string;
}

/**
 * Creates a detached Git worktree anchored at `HEAD` under `<worktreesDir>/bridge/<taskId>`
 * without creating or polluting any named branch in the user's repository.
 */
export async function createBridgeWorktree(opts: {
  cwd: string;
  taskId: string;
  worktreesDir: string;
}): Promise<BridgeWorktreeProvisionResult> {
  const dir = opts.cwd.trim();
  if (!dir || !existsSync(dir)) {
    throw new Error(`Workspace directory "${dir}" does not exist; cannot create bridge worktree`);
  }

  const top = await runGit(["-C", dir, "rev-parse", "--show-toplevel"]);
  if (!top.ok || !top.stdout.trim()) {
    throw new Error(
      `Directory "${dir}" is not inside a Git repository; use workspaceMode: "inherit" or initialize Git first`,
    );
  }
  const repoRoot = safeRealPath(top.stdout.trim());

  const head = await runGit(["-C", repoRoot, "rev-parse", "HEAD"]);
  if (!head.ok || !head.stdout.trim()) {
    throw new Error(
      `Git repository "${repoRoot}" has no initial commit (HEAD missing); cannot create isolated worktree`,
    );
  }
  const baseCommit = head.stdout.trim();
  const dirtyStatus = await runGit(["-C", repoRoot, "status", "--porcelain"]);

  const cleanId = opts.taskId.replace(/[^a-zA-Z0-9_-]/g, "");
  if (!cleanId) {
    throw new Error(`Invalid taskId "${opts.taskId}" for bridge worktree`);
  }

  const cwdReal = safeRealPath(dir);
  const relSubdir = relative(repoRoot, cwdReal);
  const parentDir = join(resolve(opts.worktreesDir), "bridge");
  mkdirSync(parentDir, { recursive: true });
  const worktreePath = join(parentDir, cleanId);

  if (existsSync(worktreePath)) {
    await removeBridgeWorktree({ repoRoot, worktreePath });
  }

  const add = await runGit(["-C", repoRoot, "worktree", "add", "--detach", worktreePath, baseCommit]);
  if (!add.ok) {
    throw new Error(
      `Failed to create isolated git worktree: ${add.stderr.trim() || add.stdout.trim() || "unknown git error"}`,
    );
  }

  const realWt = safeRealPath(worktreePath);
  const effectiveCwd =
    relSubdir && relSubdir !== "." && !relSubdir.startsWith("..") ? join(realWt, relSubdir) : realWt;

  return {
    repoRoot,
    worktreePath: realWt,
    effectiveCwd,
    baseCommit,
    hasDirtyMain: Boolean(dirtyStatus.stdout.trim()),
  };
}

export async function removeBridgeWorktree(opts: {
  repoRoot?: string;
  worktreePath?: string;
}): Promise<void> {
  const wt = opts.worktreePath?.trim();
  if (!wt) return;
  const root = opts.repoRoot?.trim();
  if (root && existsSync(root)) {
    await runGit(["-C", root, "worktree", "remove", "--force", wt]);
    await runGit(["-C", root, "worktree", "prune"]);
  }
  removeDirWithRetry(wt);
}

/**
 * Inspects changed files and `--stat` inside a private detached bridge worktree relative to `baseCommit`.
 */
export async function inspectBridgeWorktreeDiff(opts: {
  worktreePath: string;
  baseCommit?: string;
}): Promise<BridgeWorktreeDiffSummary> {
  if (!opts.worktreePath || !existsSync(opts.worktreePath)) {
    return { filesChanged: [], diffStat: "" };
  }
  const addRes = await runGit(["-C", opts.worktreePath, "add", "-A"]);
  if (!addRes.ok) {
    return { filesChanged: [], diffStat: "" };
  }
  const base = opts.baseCommit?.trim() || "HEAD";
  const [nameStatusRes, statRes] = await Promise.all([
    runGit(["-C", opts.worktreePath, "diff", "--cached", "--name-status", base]),
    runGit(["-C", opts.worktreePath, "diff", "--cached", "--stat", base]),
  ]);
  const filesChanged = nameStatusRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return {
    filesChanged,
    diffStat: statRes.stdout.trim(),
  };
}

/**
 * Applies (or dry-run checks / discards) changes from a bridge task's isolated detached worktree
 * into `repoRoot` using atomic `git apply --check` -> `git apply`.
 */
export async function mergeBridgeWorktree(opts: {
  repoRoot: string;
  worktreePath: string;
  baseCommit?: string;
  dryRun?: boolean;
  cleanup?: boolean;
  discard?: boolean;
}): Promise<BridgeWorktreeMergeResult> {
  const dryRun = opts.dryRun === true;
  const cleanup = opts.cleanup !== false;

  if (opts.discard) {
    await removeBridgeWorktree({ repoRoot: opts.repoRoot, worktreePath: opts.worktreePath });
    return {
      ok: true,
      dryRun: false,
      discarded: true,
      cleaned: true,
      filesChanged: [],
      diffStat: "",
      patchPreview: "",
    };
  }

  if (!opts.worktreePath || !existsSync(opts.worktreePath)) {
    throw new Error("Isolated worktree directory no longer exists or was already cleaned");
  }
  if (!opts.repoRoot || !existsSync(opts.repoRoot)) {
    throw new Error("Main repository directory does not exist; cannot merge worktree changes");
  }

  const addRes = await runGit(["-C", opts.worktreePath, "add", "-A"]);
  if (!addRes.ok) {
    throw new Error(`Failed to stage worktree changes: ${addRes.stderr.trim()}`);
  }

  const base = opts.baseCommit?.trim() || "HEAD";
  const [nameStatusRes, statRes, patchRes] = await Promise.all([
    runGit(["-C", opts.worktreePath, "diff", "--cached", "--name-status", base]),
    runGit(["-C", opts.worktreePath, "diff", "--cached", "--stat", base]),
    runGit(["-C", opts.worktreePath, "diff", "--cached", "--binary", base]),
  ]);
  if (!patchRes.ok) {
    throw new Error(`Failed to generate worktree patch: ${patchRes.stderr.trim()}`);
  }

  const filesChanged = nameStatusRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const diffStat = statRes.stdout.trim();
  const patch = patchRes.stdout;

  if (!patch.trim()) {
    let cleaned = false;
    if (!dryRun && cleanup) {
      await removeBridgeWorktree({ repoRoot: opts.repoRoot, worktreePath: opts.worktreePath });
      cleaned = true;
    }
    return {
      ok: true,
      empty: true,
      dryRun,
      cleaned,
      filesChanged: [],
      diffStat: "",
      patchPreview: "",
    };
  }

  const patchPreview = patch.slice(0, 4_000);
  const checkRes = await runGit(
    ["-C", opts.repoRoot, "apply", "--check", "--whitespace=nowarn", "-"],
    { cwd: opts.repoRoot, input: patch },
  );
  if (!checkRes.ok) {
    return {
      ok: false,
      conflict: true,
      dryRun,
      cleaned: false,
      filesChanged,
      diffStat,
      patchPreview,
      error: checkRes.stderr.trim() || "git apply --check failed (merge conflict)",
    };
  }

  if (dryRun) {
    return {
      ok: true,
      canApply: true,
      dryRun: true,
      cleaned: false,
      filesChanged,
      diffStat,
      patchPreview,
    };
  }

  const applyRes = await runGit(["-C", opts.repoRoot, "apply", "--whitespace=nowarn", "-"], {
    cwd: opts.repoRoot,
    input: patch,
  });
  if (!applyRes.ok) {
    return {
      ok: false,
      conflict: true,
      dryRun: false,
      cleaned: false,
      filesChanged,
      diffStat,
      patchPreview,
      error: applyRes.stderr.trim() || "git apply failed",
    };
  }

  let cleaned = false;
  if (cleanup) {
    await removeBridgeWorktree({ repoRoot: opts.repoRoot, worktreePath: opts.worktreePath });
    cleaned = true;
  }

  return {
    ok: true,
    applied: true,
    dryRun: false,
    cleaned,
    filesChanged,
    diffStat,
    patchPreview,
  };
}
