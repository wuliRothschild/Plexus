import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { StageSpec } from "@plexus/protocol";
import { PlexusDaemon, TeamworkService, resolvePlexusPaths } from "../src/index.js";

const tempDirs: string[] = [];
const daemons: PlexusDaemon[] = [];

async function setupTeamEnv() {
  const root = mkdtempSync(join(tmpdir(), "plexus-open-team-"));
  tempDirs.push(root);
  const home = join(root, "home");
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  const daemon = new PlexusDaemon({
    paths: resolvePlexusPaths({ plexusHome: home, cwd: repo }),
    port: 0,
    enableLock: false,
  });
  daemons.push(daemon);
  await daemon.start();
  const team = new TeamworkService(daemon);
  team.registerRoutes(daemon);
  return { root, repo, daemon, team };
}

afterEach(async () => {
  while (daemons.length > 0) {
    await daemons.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Open N-stage Teamwork, custom roles, loopBackTo & InteractionStore gate approval", () => {
  it("supports a 14-stage research pipeline, custom domain roles, loopBackTo reset, and undeclared rejection", async () => {
    const { repo, team } = await setupTeamEnv();

    const stages: StageSpec[] = [
      { id: "env-recon", label: "侦察环境", mode: "hybrid", roles: ["环境侦察员"], loopBackTo: [], requiresHumanApproval: false },
      { id: "lit-survey", label: "文献与数据调研", mode: "workflow", roles: ["文献调研员"], loopBackTo: ["env-recon"], requiresHumanApproval: false },
      { id: "data-clean", label: "数据清洗", mode: "workflow", roles: ["数据工程师"], loopBackTo: ["lit-survey"], requiresHumanApproval: false },
      { id: "eda-screen", label: "广泛探索性分析", mode: "workflow", roles: ["探索分析员"], loopBackTo: ["data-clean"], requiresHumanApproval: false },
      { id: "feasibility-gate", label: "确认项目可行", mode: "manual", roles: ["主任医师"], loopBackTo: ["eda-screen"], requiresHumanApproval: true },
      { id: "deep-analysis", label: "精细分析打磨", mode: "workflow", roles: ["高级统计师"], loopBackTo: ["data-clean"], requiresHumanApproval: false },
      { id: "stats-figures", label: "统计核算绘图", mode: "workflow", roles: ["可视化工程师"], loopBackTo: ["deep-analysis"], requiresHumanApproval: false },
      { id: "outline", label: "制定写作大纲", mode: "manual", roles: ["通讯作者"], loopBackTo: ["stats-figures"], requiresHumanApproval: false },
      { id: "writing", label: "文档撰写", mode: "kanban", roles: ["技术撰稿人"], loopBackTo: ["outline"], requiresHumanApproval: false },
      { id: "polish", label: "核查润色规范化", mode: "workflow", roles: ["语言润色员"], loopBackTo: ["writing"], requiresHumanApproval: false },
      { id: "devil-review", label: "独立盲审", mode: "workflow", roles: ["独立方法学审稿人"], loopBackTo: ["deep-analysis", "writing"], requiresHumanApproval: false },
      { id: "revision", label: "返修完善", mode: "kanban", roles: ["技术撰稿人"], loopBackTo: ["writing"], requiresHumanApproval: false },
      { id: "re-review", label: "复审终核", mode: "workflow", roles: ["独立方法学审稿人"], loopBackTo: ["revision"], requiresHumanApproval: false },
      { id: "bundle-pack", label: "构建交付包", mode: "manual", roles: ["发布协调员"], loopBackTo: [], requiresHumanApproval: false },
    ];

    const run = await team.createRun({
      title: "多阶段研发交付 14 阶段全流程",
      cwd: repo,
      specProvider: "none",
      stages,
      roster: [
        {
          id: "r1",
          name: "gemini-lead",
          role: "独立方法学审稿人",
          target: { harnessId: "acp-claude", providerId: "google", modelId: "gemini-2.5-pro" },
        },
        {
          id: "r2",
          name: "ds-coder",
          role: "高级统计师",
          target: { harnessId: "dsh", providerId: "deepseek", modelId: "deepseek-chat" },
        },
      ],
    });

    expect(run.stages).toHaveLength(14);
    expect(run.currentStage).toBe("env-recon");
    expect(run.gates).toHaveLength(14);

    // Advance from stage 1 through stage 11 (devil-review)
    for (let i = 0; i < 10; i += 1) {
      const cur = team.getRun(run.id)!;
      const gate = cur.gates.find((g) => g.stage === cur.currentStage)!;
      team.recordGate(run.id, gate.id, { passed: true, verifierSessionId: "pi" });
      await team.advanceStage(run.id);
    }

    const atReview = team.getRun(run.id)!;
    expect(atReview.currentStage).toBe("devil-review");

    // Undeclared loopBackTo target must throw
    expect(() => team.loopBack(run.id, "bundle-pack")).toThrow(/does not allow loopBackTo/);

    // Valid loopBackTo to "writing" resets intermediate gates ("writing", "polish", "devil-review")
    const looped = team.loopBack(run.id, "writing", {
      reason: "补充亚组敏感性分析表述",
    });
    expect(looped.currentStage).toBe("writing");
    expect(looped.loopHistory).toHaveLength(1);
    expect(looped.loopHistory![0]).toMatchObject({
      from: "devil-review",
      to: "writing",
      reason: "补充亚组敏感性分析表述",
    });
    expect(looped.gates.find((g) => g.stage === "writing")?.passed).toBe(false);
    expect(looped.gates.find((g) => g.stage === "polish")?.passed).toBe(false);
    // Earlier stage gate ("env-recon") remains intact
    expect(looped.gates.find((g) => g.stage === "env-recon")?.passed).toBe(true);
  });

  it("routes teamwork gates through InteractionStore (approve, requireReason on reject, and loop_back:<target>)", async () => {
    const { repo, daemon, team } = await setupTeamEnv();
    const run = await team.createRun({
      title: "Gate Interaction Pipeline",
      cwd: repo,
      specProvider: "none",
    });

    // Gate 1: approve via InteractionStore
    const intakeGate = run.gates.find((g) => g.stage === "Intake")!;
    const req1 = team.requestGateApproval(run.id, intakeGate.id, {
      prompt: "Approve Intake scope?",
    });
    expect(() =>
      daemon.interactions.respond(req1.interaction.interactionId, {
        outcome: "selected",
        value: "reject",
      }),
    ).toThrow(/requires a reason/i);

    daemon.interactions.respond(
      req1.interaction.interactionId,
      { outcome: "selected", value: "approve", reason: "Intake verified" },
      "lead-reviewer",
    );
    const afterApprove = team.getRun(run.id)!;
    expect(afterApprove.gates.find((g) => g.id === intakeGate.id)?.passed).toBe(true);
    await team.advanceStage(run.id);
    expect(team.getRun(run.id)?.currentStage).toBe("Specification");

    // Gate 2: choose loop_back:Intake via InteractionStore
    const specGate = team.getRun(run.id)!.gates.find((g) => g.stage === "Specification")!;
    const req2 = team.requestGateApproval(run.id, specGate.id, {
      prompt: "Verify API specification coverage",
    });
    daemon.interactions.respond(
      req2.interaction.interactionId,
      { outcome: "selected", value: "loop_back:Intake", reason: "Missing inclusion criteria" },
      "reviewer",
    );
    const afterLoop = team.getRun(run.id)!;
    expect(afterLoop.currentStage).toBe("Intake");
    expect(afterLoop.loopHistory).toHaveLength(1);
    expect(afterLoop.gates.find((g) => g.stage === "Intake")?.passed).toBe(false);
  });
});
