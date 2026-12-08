import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolvePlexusPaths } from "../src/config/paths.js";
import { PlexusDaemon } from "../src/daemon/index.js";
import { KanbanService } from "../src/modes/kanban/index.js";
import { TeamworkService } from "../src/modes/teamwork/index.js";

const tempDirs: string[] = [];
const daemons: PlexusDaemon[] = [];

async function setupTeamworkEnv() {
  const root = mkdtempSync(join(tmpdir(), "plexus-team-test-"));
  tempDirs.push(root);
  const home = join(root, "home");
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  const paths = resolvePlexusPaths({ env: { PLEXUS_HOME: home } });
  const daemon = new PlexusDaemon({ paths, port: 0, enableLock: false });
  daemons.push(daemon);
  await daemon.start();
  const team = new TeamworkService(daemon);
  const kanban = new KanbanService(daemon);
  team.registerRoutes(daemon, { kanban });
  return { root, repo, daemon, team, kanban };
}

afterEach(async () => {
  while (daemons.length > 0) {
    await daemons.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("TeamworkService & pluggable SpecProviders", () => {
  it("runs complete 6-stage Teamwork pipeline and Kanban delegation in a repo with OpenSpec stripped (NoSpecProvider)", async () => {
    const { repo, team, kanban } = await setupTeamworkEnv();
    expect(existsSync(join(repo, "openspec"))).toBe(false);

    const created = await team.createRun({
      title: "Pure Task-Only Delivery",
      cwd: repo,
    });
    expect(created.specProvider).toBe("none");
    expect(created.currentStage).toBe("Intake");

    // Assign multi-harness role roster.
    const withRoles = team.assignRole(created.id, {
      id: "m1",
      name: "lead-architect",
      role: "Architect",
      target: { harnessId: "antigravity", providerId: "antigravity", modelId: "gemini-3-pro" },
    });
    expect(withRoles.roster).toHaveLength(1);

    // Stage transition requires passing the current stage verification gate.
    await expect(team.advanceStage(created.id)).rejects.toThrow(/unpassed gate/);

    // Delegate Kanban board cleanly across modes.
    const delegated = team.delegateKanban(created.id, kanban, {
      name: "Team Execution Board",
      readOnlyCoordinator: true,
    });
    expect(delegated.teamRun.linkedBoardIds).toEqual([delegated.board.id]);

    // Walk cleanly through all 6 stages to completion with zero openspec/ files created.
    for (const gate of withRoles.gates) {
      team.recordGate(created.id, gate.id, {
        passed: true,
        verifierSessionId: "verifier-1",
        evidence: "Verified clean",
      });
      await team.advanceStage(created.id);
    }

    const doneRun = team.getRun(created.id)!;
    expect(doneRun.currentStage).toBe("Delivery");
    expect(doneRun.status).toBe("completed");
    expect(existsSync(join(repo, "openspec"))).toBe(false);
  });

  it("auto-detects OpenSpecProvider when openspec/ exists, validates spec gate, and allows explicit spec-free override", async () => {
    const { repo, team } = await setupTeamworkEnv();
    const changeDir = join(repo, "openspec", "changes", "add-feature");
    mkdirSync(join(changeDir, "specs", "core"), { recursive: true });
    writeFileSync(join(changeDir, "proposal.md"), "# Proposal\n", "utf8");
    writeFileSync(join(changeDir, "design.md"), "# Design\n", "utf8");
    writeFileSync(join(changeDir, "tasks.md"), "- [ ] 1.1 Build engine\n", "utf8");
    writeFileSync(join(changeDir, "specs", "core", "spec.md"), "## Requirements\n", "utf8");

    const openSpecRun = await team.createRun({
      title: "OpenSpec Tracked Feature",
      cwd: repo,
      specChangeId: "add-feature",
    });
    expect(openSpecRun.specProvider).toBe("openspec");

    // Passes Intake -> Specification.
    team.recordGate(openSpecRun.id, "gate_intake", { passed: true });
    await team.advanceStage(openSpecRun.id);

    // Remove design.md -> advancing past Specification must fail spec validation gate.
    rmSync(join(changeDir, "design.md"));
    team.recordGate(openSpecRun.id, "gate_specification", { passed: true });
    await expect(team.advanceStage(openSpecRun.id)).rejects.toThrow(/Missing or empty design\.md/);

    // Explicit specProvider: "none" completely ignores OpenSpec even inside an openspec repo.
    const strippedRun = await team.createRun({
      title: "Explicit No-Spec Run",
      cwd: repo,
      specProvider: "none",
    });
    expect(strippedRun.specProvider).toBe("none");
    team.recordGate(strippedRun.id, "gate_intake", { passed: true });
    await team.advanceStage(strippedRun.id);
    team.recordGate(strippedRun.id, "gate_specification", { passed: true });
    const atPlan = await team.advanceStage(strippedRun.id);
    expect(atPlan.currentStage).toBe("Plan & Shard");
  });

  it("supports BuiltinMarkdownSpecProvider without OpenSpec", async () => {
    const { repo, team } = await setupTeamworkEnv();
    mkdirSync(join(repo, ".plexus", "team-specs"), { recursive: true });
    writeFileSync(
      join(repo, ".plexus", "team-specs", "sprint-a.md"),
      "# Sprint A\n\n- [x] 1.1 Define contracts\n",
      "utf8",
    );

    const mdRun = await team.createRun({
      title: "Markdown Spec Delivery",
      cwd: repo,
      specChangeId: "sprint-a",
    });
    expect(mdRun.specProvider).toBe("markdown");
    const check = await team.validateSpecGate(mdRun.id);
    expect(check.ok).toBe(true);
    expect(readFileSync(join(repo, ".plexus", "team-specs", "sprint-a.md"), "utf8")).toContain("1.1");
  });
});
