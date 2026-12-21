import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolvePlexusPaths } from "../src/config/paths.js";
import { PlexusDaemon } from "../src/daemon/index.js";
import { MergeConflictError, WorkspaceManager } from "../src/workspace/index.js";

const tempDirs: string[] = [];
const daemons: PlexusDaemon[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function createTempRepo(): { repoDir: string; homeDir: string; daemon: PlexusDaemon; manager: WorkspaceManager } {
  const root = mkdtempSync(join(tmpdir(), "plexus-ws-test-"));
  tempDirs.push(root);
  const repoDir = join(root, "repo");
  const homeDir = join(root, "home");

  execFileSync("git", ["init", "-b", "main", repoDir], { encoding: "utf8" });
  git(repoDir, "config", "user.name", "Test User");
  git(repoDir, "config", "user.email", "test@example.com");
  writeFileSync(join(repoDir, "app.ts"), "export const v = 1;\n", "utf8");
  git(repoDir, "add", ".");
  git(repoDir, "commit", "-m", "initial commit");

  const paths = resolvePlexusPaths({ env: { PLEXUS_HOME: homeDir } });
  const daemon = new PlexusDaemon({ paths, port: 0, enableLock: false });
  daemons.push(daemon);
  const manager = new WorkspaceManager(daemon);
  return { repoDir, homeDir, daemon, manager };
}

afterEach(async () => {
  while (daemons.length > 0) {
    await daemons.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("WorkspaceManager (inherit, share worktree, branch clone)", () => {
  it("isolates edits in share worktree and branch clone, inspects diff, lands cleanly, and removes dirs", async () => {
    const { repoDir, daemon, manager } = createTempRepo();
    await daemon.start();

    // 1. Share mode (git worktree) isolation + diff + verified landing + cleanup
    const shareWs = await manager.provision({
      workspaceId: "share-worker-1",
      repoRoot: repoDir,
      mode: "share",
    });
    expect(existsSync(shareWs.worktreePath)).toBe(true);
    writeFileSync(join(shareWs.worktreePath, "feature.ts"), "export const f = 42;\n", "utf8");

    // Main repo remains untouched before landing.
    expect(existsSync(join(repoDir, "feature.ts"))).toBe(false);

    const diffBefore = await manager.diff(shareWs.workspaceId);
    expect(diffBefore.changedFiles).toContain("feature.ts");

    const landed = await manager.land(shareWs.workspaceId, {
      commitMessage: "feat: add feature.ts",
      cleanupAfter: true,
    });
    expect(landed.landed).toBe(true);
    expect(landed.mergedCommit).toBeTruthy();
    expect(existsSync(join(repoDir, "feature.ts"))).toBe(true);
    expect(existsSync(shareWs.worktreePath)).toBe(false);

    // 2. Branch mode (clone) isolation + land + cleanup
    const branchWs = await manager.provision({
      workspaceId: "branch-worker-2",
      repoRoot: repoDir,
      mode: "branch",
    });
    expect(existsSync(branchWs.worktreePath)).toBe(true);
    writeFileSync(join(branchWs.worktreePath, "clone.ts"), "export const c = true;\n", "utf8");

    await manager.land(branchWs.workspaceId, {
      commitMessage: "feat: add clone.ts",
      cleanupAfter: true,
    });
    expect(existsSync(join(repoDir, "clone.ts"))).toBe(true);
    expect(existsSync(branchWs.worktreePath)).toBe(false);

    // 3. Inherit mode leaves repoRoot untouched on cleanup
    const inheritWs = await manager.provision({
      workspaceId: "inherit-1",
      repoRoot: repoDir,
      mode: "inherit",
    });
    expect(inheritWs.worktreePath).toBe(repoDir);
    await manager.cleanup(inheritWs.workspaceId);
    expect(existsSync(repoDir)).toBe(true);
  }, 15_000);

  it("aborts cleanly and throws MergeConflictError when concurrent worktrees conflict", async () => {
    const { repoDir, daemon, manager } = createTempRepo();
    await daemon.start();

    const wsA = await manager.provision({ workspaceId: "conflict-a", repoRoot: repoDir, mode: "share" });
    const wsB = await manager.provision({ workspaceId: "conflict-b", repoRoot: repoDir, mode: "share" });

    writeFileSync(join(wsA.worktreePath, "app.ts"), "export const v = 'A';\n", "utf8");
    writeFileSync(join(wsB.worktreePath, "app.ts"), "export const v = 'B';\n", "utf8");

    await manager.land(wsA.workspaceId, { commitMessage: "commit A", cleanupAfter: true });
    await expect(
      manager.land(wsB.workspaceId, { commitMessage: "commit B" }),
    ).rejects.toBeInstanceOf(MergeConflictError);

    // Repo remains cleanly checked out with A's state, not stuck mid-merge.
    expect(readFileSync(join(repoDir, "app.ts"), "utf8")).toContain("'A'");
    expect(git(repoDir, "status", "--porcelain")).toBe("");
    await manager.cleanup(wsB.workspaceId);
  }, 15_000);
});
