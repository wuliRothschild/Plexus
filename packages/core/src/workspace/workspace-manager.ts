import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { WorkspaceIsolationMode } from "@plexus/protocol";
import type { PlexusDaemon } from "../daemon/server.js";

export interface WorkspaceRecord {
  workspaceId: string;
  mode: WorkspaceIsolationMode;
  repoRoot: string;
  worktreePath: string;
  branchName?: string;
  baseRef?: string;
  status: "active" | "landed" | "cleaned";
  createdAt: number;
  updatedAt: number;
}

export interface WorkspaceDiffReport {
  workspaceId: string;
  statusPorcelain: string;
  changedFiles: string[];
  diffPatch: string;
  aheadCommits: string[];
}

export class MergeConflictError extends Error {
  constructor(workspaceId: string, detail: string) {
    super(`Workspace "${workspaceId}" encountered merge conflict during land: ${detail}`);
    this.name = "MergeConflictError";
  }
}

async function execGit(
  cwd: string,
  args: readonly string[],
  timeoutMs = 30_000,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolveCmd, rejectCmd) => {
    const child = spawn("git", [...args], {
      cwd,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectCmd(new Error(`git ${args.join(" ")} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => err.push(chunk));
    child.once("error", (e) => {
      clearTimeout(timer);
      rejectCmd(e);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolveCmd({
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        exitCode: code ?? 1,
      });
    });
  });
}

async function execShellCheck(
  cwd: string,
  cmd: string,
  args: readonly string[] = [],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolveCmd, rejectCmd) => {
    const child = spawn(cmd, [...args], {
      cwd,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout?.on("data", (c: Buffer) => out.push(c));
    child.stderr?.on("data", (c: Buffer) => err.push(c));
    child.once("error", rejectCmd);
    child.once("close", (code) =>
      resolveCmd({
        exitCode: code ?? 1,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      }),
    );
  });
}

async function assertGitOk(cwd: string, args: readonly string[]): Promise<string> {
  const res = await execGit(cwd, args);
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${res.exitCode}): ${res.stderr.trim() || res.stdout.trim()}`);
  }
  return res.stdout.trim();
}

function removeDirWithRetry(dirPath: string): void {
  if (!existsSync(dirPath)) return;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      rmSync(dirPath, { recursive: true, force: true });
      return;
    } catch {
      // Windows handles occasionally release asynchronously after git closes.
    }
  }
  rmSync(dirPath, { recursive: true, force: true });
}

interface RawWorkspaceRow {
  workspace_id: string;
  mode: WorkspaceIsolationMode;
  repo_root: string;
  worktree_path: string;
  branch_name: string | null;
  base_ref: string | null;
  status: WorkspaceRecord["status"];
  created_at: number;
  updated_at: number;
}

function decodeWorkspace(row: RawWorkspaceRow): WorkspaceRecord {
  return {
    workspaceId: row.workspace_id,
    mode: row.mode,
    repoRoot: row.repo_root,
    worktreePath: row.worktree_path,
    ...(row.branch_name ? { branchName: row.branch_name } : {}),
    ...(row.base_ref ? { baseRef: row.base_ref } : {}),
    status: row.status,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/**
 * Isolated workspace provisioning (`inherit`, `share` Git worktree, `branch` local clone),
 * diff inspection, verified landing gates, and safe cleanup.
 */
export class WorkspaceManager {
  constructor(private readonly daemon: PlexusDaemon) {}

  async provision(input: {
    workspaceId?: string;
    repoRoot: string;
    mode: WorkspaceIsolationMode;
    baseRef?: string;
    branchName?: string;
  }): Promise<WorkspaceRecord> {
    const workspaceId = input.workspaceId ?? `ws_${randomUUID().slice(0, 12)}`;
    const repoRoot = resolve(input.repoRoot);
    const now = Date.now();

    if (input.mode === "inherit") {
      this.daemon.db.run(
        `INSERT INTO plexus_workspaces (
          workspace_id, mode, repo_root, worktree_path, branch_name, base_ref, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
        workspaceId,
        "inherit",
        repoRoot,
        repoRoot,
        null,
        null,
        now,
        now,
      );
      const record = this.get(workspaceId)!;
      this.daemon.bus.publish({
        scope: `workspace:${workspaceId}`,
        type: "workspace.provisioned",
        payload: { workspace: record },
      });
      return record;
    }

    const baseRef =
      input.baseRef ?? (await assertGitOk(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]));
    const branchName = input.branchName ?? `plexus/${workspaceId}`;
    mkdirSync(this.daemon.paths.worktreesDir, { recursive: true });
    const worktreePath = join(this.daemon.paths.worktreesDir, workspaceId);

    if (input.mode === "share") {
      await assertGitOk(repoRoot, ["worktree", "add", "-b", branchName, worktreePath, baseRef]);
    } else {
      await assertGitOk(repoRoot, [
        "clone",
        "--no-hardlinks",
        "--branch",
        baseRef,
        repoRoot,
        worktreePath,
      ]);
      await assertGitOk(worktreePath, ["checkout", "-b", branchName]);
    }

    this.daemon.db.run(
      `INSERT INTO plexus_workspaces (
        workspace_id, mode, repo_root, worktree_path, branch_name, base_ref, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
      workspaceId,
      input.mode,
      repoRoot,
      worktreePath,
      branchName,
      baseRef,
      now,
      now,
    );

    const record = this.get(workspaceId)!;
    this.daemon.bus.publish({
      scope: `workspace:${workspaceId}`,
      type: "workspace.provisioned",
      payload: { workspace: record },
    });
    return record;
  }

  get(workspaceId: string): WorkspaceRecord | undefined {
    const row = this.daemon.db
      .prepare(`SELECT * FROM plexus_workspaces WHERE workspace_id = ?`)
      .get(workspaceId) as RawWorkspaceRow | undefined;
    return row ? decodeWorkspace(row) : undefined;
  }

  list(): WorkspaceRecord[] {
    const rows = this.daemon.db
      .prepare(`SELECT * FROM plexus_workspaces ORDER BY updated_at DESC`)
      .all() as unknown as RawWorkspaceRow[];
    return rows.map(decodeWorkspace);
  }

  async diff(workspaceId: string): Promise<WorkspaceDiffReport> {
    const ws = this.get(workspaceId);
    if (!ws) throw new Error(`Unknown workspace "${workspaceId}"`);
    if (ws.status === "cleaned") {
      throw new Error(`Workspace "${workspaceId}" is already cleaned`);
    }

    const statusPorcelain = await assertGitOk(ws.worktreePath, ["status", "--porcelain"]);
    const unstagedDiff = await assertGitOk(ws.worktreePath, ["diff"]);
    const baseRef = ws.baseRef ?? "HEAD";
    const committedDiff =
      ws.mode === "inherit"
        ? ""
        : (await execGit(ws.worktreePath, ["diff", `${baseRef}..HEAD`])).stdout;
    const aheadOut =
      ws.mode === "inherit"
        ? ""
        : (await execGit(ws.worktreePath, ["log", "--oneline", `${baseRef}..HEAD`])).stdout;

    const changedFiles = new Set<string>();
    for (const line of statusPorcelain.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length >= 3) {
        changedFiles.add(trimmed.slice(2).trim());
      }
    }
    if (ws.mode !== "inherit") {
      const committedNames = (
        await execGit(ws.worktreePath, ["diff", "--name-only", `${baseRef}..HEAD`])
      ).stdout;
      for (const name of committedNames.split(/\r?\n/)) {
        if (name.trim()) changedFiles.add(name.trim());
      }
    }

    return {
      workspaceId,
      statusPorcelain,
      changedFiles: [...changedFiles],
      diffPatch: [committedDiff, unstagedDiff].filter(Boolean).join("\n"),
      aheadCommits: aheadOut
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean),
    };
  }

  async land(
    workspaceId: string,
    opts: {
      commitMessage?: string;
      verifyCommand?: { cmd: string; args?: string[] };
      cleanupAfter?: boolean;
    } = {},
  ): Promise<{ landed: boolean; mergedCommit?: string }> {
    const ws = this.get(workspaceId);
    if (!ws) throw new Error(`Unknown workspace "${workspaceId}"`);
    if (ws.status === "cleaned") {
      throw new Error(`Cannot land cleaned workspace "${workspaceId}"`);
    }

    if (opts.verifyCommand) {
      const check = await execShellCheck(
        ws.worktreePath,
        opts.verifyCommand.cmd,
        opts.verifyCommand.args ?? [],
      );
      if (check.exitCode !== 0) {
        throw new Error(
          `Verification gate failed in "${workspaceId}" (${check.exitCode}): ${check.stderr || check.stdout}`,
        );
      }
    }

    if (ws.mode === "inherit") {
      this.daemon.db.run(
        `UPDATE plexus_workspaces SET status = 'landed', updated_at = ? WHERE workspace_id = ?`,
        Date.now(),
        workspaceId,
      );
      return { landed: true };
    }

    const dirty = await assertGitOk(ws.worktreePath, ["status", "--porcelain"]);
    if (dirty.length > 0) {
      if (!opts.commitMessage) {
        throw new Error(
          `Workspace "${workspaceId}" has uncommitted changes; pass commitMessage or commit before landing`,
        );
      }
      await assertGitOk(ws.worktreePath, ["add", "-A"]);
      await assertGitOk(ws.worktreePath, [
        "-c",
        "user.name=Plexus Worker",
        "-c",
        "user.email=plexus@local",
        "commit",
        "-m",
        opts.commitMessage,
      ]);
    }

    const branchName = ws.branchName!;
    if (ws.mode === "branch") {
      await assertGitOk(ws.repoRoot, ["fetch", ws.worktreePath, `${branchName}:${branchName}`]);
    }

    const mergeRes = await execGit(ws.repoRoot, [
      "-c",
      "user.name=Plexus Merger",
      "-c",
      "user.email=plexus@local",
      "merge",
      "--no-ff",
      branchName,
      "-m",
      `Land ${workspaceId} (${branchName})`,
    ]);

    if (mergeRes.exitCode !== 0) {
      await execGit(ws.repoRoot, ["merge", "--abort"]).catch(() => {});
      throw new MergeConflictError(workspaceId, mergeRes.stderr || mergeRes.stdout);
    }

    const mergedCommit = await assertGitOk(ws.repoRoot, ["rev-parse", "HEAD"]);
    this.daemon.db.run(
      `UPDATE plexus_workspaces SET status = 'landed', updated_at = ? WHERE workspace_id = ?`,
      Date.now(),
      workspaceId,
    );
    this.daemon.bus.publish({
      scope: `workspace:${workspaceId}`,
      type: "workspace.landed",
      payload: { workspaceId, branchName, mergedCommit },
    });

    if (opts.cleanupAfter) {
      await this.cleanup(workspaceId);
    }
    return { landed: true, mergedCommit };
  }

  async cleanup(workspaceId: string): Promise<void> {
    const ws = this.get(workspaceId);
    if (!ws || ws.status === "cleaned") return;

    if (ws.mode === "share") {
      await execGit(ws.repoRoot, ["worktree", "remove", "--force", ws.worktreePath]);
      removeDirWithRetry(ws.worktreePath);
      await execGit(ws.repoRoot, ["worktree", "prune"]).catch(() => {});
      if (ws.branchName) {
        await execGit(ws.repoRoot, ["branch", "-D", ws.branchName]).catch(() => {});
      }
    } else if (ws.mode === "branch") {
      removeDirWithRetry(ws.worktreePath);
      if (ws.branchName) {
        await execGit(ws.repoRoot, ["branch", "-D", ws.branchName]).catch(() => {});
      }
    }

    this.daemon.db.run(
      `UPDATE plexus_workspaces SET status = 'cleaned', updated_at = ? WHERE workspace_id = ?`,
      Date.now(),
      workspaceId,
    );
    this.daemon.bus.publish({
      scope: `workspace:${workspaceId}`,
      type: "workspace.cleaned",
      payload: { workspaceId },
    });
  }

  registerRoutes(daemon: PlexusDaemon): void {
    daemon.addRoute(async (ctx) => {
      if (ctx.pathname === "/api/workspaces" && ctx.method === "GET") {
        ctx.sendJson(200, { workspaces: this.list() });
        return true;
      }
      if (ctx.pathname === "/api/workspaces" && ctx.method === "POST") {
        const body = await ctx.readJsonBody<Parameters<WorkspaceManager["provision"]>[0]>();
        const ws = await this.provision(body);
        ctx.sendJson(201, { workspace: ws });
        return true;
      }
      const diffMatch = /^\/api\/workspaces\/([^/]+)\/diff$/.exec(ctx.pathname);
      if (diffMatch && ctx.method === "GET") {
        const wsId = decodeURIComponent(diffMatch[1]!);
        ctx.sendJson(200, { diff: await this.diff(wsId) });
        return true;
      }
      const landMatch = /^\/api\/workspaces\/([^/]+)\/land$/.exec(ctx.pathname);
      if (landMatch && ctx.method === "POST") {
        const wsId = decodeURIComponent(landMatch[1]!);
        const body = await ctx.readJsonBody<Parameters<WorkspaceManager["land"]>[1]>();
        ctx.sendJson(200, await this.land(wsId, body));
        return true;
      }
      const delMatch = /^\/api\/workspaces\/([^/]+)$/.exec(ctx.pathname);
      if (delMatch && ctx.method === "DELETE") {
        const wsId = decodeURIComponent(delMatch[1]!);
        await this.cleanup(wsId);
        ctx.sendJson(200, { cleaned: true });
        return true;
      }
      return false;
    });
  }
}
