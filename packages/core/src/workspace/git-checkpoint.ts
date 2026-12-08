import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const TOPIC_GIT_CHECKPOINT = "workspace.git_checkpoint";

export interface CaptureGitCheckpointInput {
  cwd: string;
  sessionId: string;
  turnIndex?: number;
  label?: string;
  message?: string;
}

export type CaptureGitCheckpointResult =
  | { ok: true; skipped: false; ref: string; commitSha: string; treeSha: string }
  | { ok: false; skipped: true; reason: string };

export interface HiddenGitCheckpointRecord {
  ref: string;
  commitSha: string;
}

function execGit(
  cwd: string,
  args: readonly string[],
  extraEnv?: NodeJS.ProcessEnv,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      "git",
      [...args],
      {
        cwd,
        env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ code: 0, stdout: stdout.trim(), stderr: stderr.trim() });
          return;
        }
        const numericCode =
          typeof (error as { code?: unknown }).code === "number"
            ? ((error as { code: number }).code ?? 1)
            : 1;
        resolve({ code: numericCode, stdout: stdout.trim(), stderr: stderr.trim() });
      },
    );
  });
}

function sanitizeRefSegment(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_.-]+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned.slice(0, 80) || "session";
}

/**
 * Captures a full workspace snapshot under `refs/plexus/checkpoints/...` using an
 * ephemeral `GIT_INDEX_FILE` so the repository's `.git/index`, `HEAD`, and `git status`
 * remain completely untouched.
 */
export async function captureHiddenGitCheckpoint(
  input: CaptureGitCheckpointInput,
): Promise<CaptureGitCheckpointResult> {
  const inside = await execGit(input.cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.code !== 0 || inside.stdout !== "true") {
    return { ok: false, skipped: true, reason: "not_a_git_repo" };
  }

  const headCheck = await execGit(input.cwd, ["rev-parse", "--verify", "HEAD"]);
  const headSha = headCheck.code === 0 && headCheck.stdout ? headCheck.stdout : undefined;

  const tempIndex = join(tmpdir(), `plexus-ckpt-${randomUUID()}.index`);
  const gitEnv: NodeJS.ProcessEnv = {
    GIT_INDEX_FILE: tempIndex,
    GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || "Plexus Checkpoint",
    GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || "checkpoint@plexus.local",
    GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || "Plexus Checkpoint",
    GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || "checkpoint@plexus.local",
  };

  try {
    if (headSha) {
      await execGit(input.cwd, ["read-tree", headSha], gitEnv);
    }
    const staged = await execGit(input.cwd, ["add", "-A"], gitEnv);
    if (staged.code !== 0) {
      return { ok: false, skipped: true, reason: staged.stderr || "git_add_failed" };
    }
    const tree = await execGit(input.cwd, ["write-tree"], gitEnv);
    if (tree.code !== 0 || !tree.stdout) {
      return { ok: false, skipped: true, reason: tree.stderr || "git_write_tree_failed" };
    }
    const treeSha = tree.stdout;
    const msg =
      input.message ??
      `plexus checkpoint session=${input.sessionId}${input.turnIndex !== undefined ? ` turn=${input.turnIndex}` : ""}${input.label ? ` (${input.label})` : ""}`;
    const commitArgs = headSha
      ? ["commit-tree", treeSha, "-p", headSha, "-m", msg]
      : ["commit-tree", treeSha, "-m", msg];
    const commit = await execGit(input.cwd, commitArgs, gitEnv);
    if (commit.code !== 0 || !commit.stdout) {
      return { ok: false, skipped: true, reason: commit.stderr || "git_commit_tree_failed" };
    }
    const commitSha = commit.stdout;
    const turnTag = input.turnIndex !== undefined ? `t${input.turnIndex}` : "snap";
    const ref = `refs/plexus/checkpoints/${sanitizeRefSegment(input.sessionId)}/${turnTag}-${Date.now()}`;
    const updated = await execGit(input.cwd, ["update-ref", ref, commitSha]);
    if (updated.code !== 0) {
      return { ok: false, skipped: true, reason: updated.stderr || "git_update_ref_failed" };
    }
    return { ok: true, skipped: false, ref, commitSha, treeSha };
  } finally {
    rmSync(tempIndex, { force: true });
  }
}

/** Lists captured hidden checkpoint refs (`refs/plexus/checkpoints/...`), newest-sorted by ref. */
export async function listHiddenGitCheckpoints(
  cwd: string,
  sessionId?: string,
): Promise<HiddenGitCheckpointRecord[]> {
  const prefix = sessionId
    ? `refs/plexus/checkpoints/${sanitizeRefSegment(sessionId)}`
    : "refs/plexus/checkpoints";
  const res = await execGit(cwd, [
    "for-each-ref",
    "--format=%(refname) %(objectname)",
    prefix,
  ]);
  if (res.code !== 0 || !res.stdout) return [];
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [ref, commitSha] = line.split(/\s+/, 2);
      return { ref: ref ?? "", commitSha: commitSha ?? "" };
    })
    .filter((entry) => entry.ref.length > 0 && entry.commitSha.length > 0);
}
