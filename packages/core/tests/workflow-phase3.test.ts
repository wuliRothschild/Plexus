import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildContextHandoff,
  computeHandoffBudget,
  DEFAULT_HANDOFF_BUDGET_RATIO,
  type HarnessAdapter,
  type ModelTarget,
  type SessionRecord,
} from "@plexus/protocol";
import {
  captureHiddenGitCheckpoint,
  listHiddenGitCheckpoints,
  PlexusDaemon,
  resolvePlexusPaths,
  WorkflowRunService,
} from "../src/index.js";

const tempDirs: string[] = [];
const daemons: PlexusDaemon[] = [];

afterEach(async () => {
  while (daemons.length > 0) {
    await daemons.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function gitSync(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Author",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Author",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    encoding: "utf8",
  }).trim();
}

describe("Phase 3 Workflow: within() pools, rich ask choices, dynamic ContextHandoff failover & hidden Git checkpoints", () => {
  it("enforces within('gemini', { limit: 2 }) over 5 parallel branches, passes rich ask choices to NeedsYou inbox, and fails over cleanly on usage_limit", async () => {
    const root = mkdtempSync(join(tmpdir(), "plexus-wf-p3-"));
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

    let inFlight = 0;
    let maxObserved = 0;

    const primaryAdapter: HarnessAdapter = {
      capabilities: async () => ({
        harnessId: "gemini-primary",
        displayName: "Gemini Primary",
        tiers: ["L1"],
        nativeRuntimeAvailable: true,
        nativeUiPushAvailable: false,
        supportsNativeDeepLink: false,
        ownedModelPrefixes: ["gemini-primary"],
      }),
      runtime: {
        harnessId: "gemini-primary",
        tier: "L1",
        ownsModel: (target: ModelTarget) =>
          target.harnessId === "gemini-primary" || target.providerId === "gemini-primary",
        isAvailable: async () => true,
        spawnSession: async (input) => {
          const now = Date.now();
          return {
            sessionId: input.sessionId,
            harnessId: "gemini-primary",
            runtimeTier: "L1",
            modelTarget: input.modelTarget,
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "idle",
            createdAt: now,
            updatedAt: now,
          } satisfies SessionRecord;
        },
        resumeSession: async () => {
          throw new Error("Unsupported");
        },
        sendTurn: async (input) => {
          if (input.prompt.includes("quota-trigger")) {
            return {
              status: "failed",
              text: "",
              error: "429 quota exceeded / usage limit reached",
              errorClass: "usage_limit",
            };
          }
          inFlight += 1;
          maxObserved = Math.max(maxObserved, inFlight);
          await new Promise((r) => setTimeout(r, 35));
          inFlight -= 1;

          if (input.prompt.includes("ask-rich-escalate") && !input.prompt.includes("Human response")) {
            return {
              status: "completed",
              text: JSON.stringify({
                __plexusEscalate: {
                  question: "Choose statistical test",
                  context: "Shapiro-Wilk p < 0.01",
                },
              }),
            };
          }
          return {
            status: "completed",
            text: `ok:${input.prompt.split("\n")[0]}`,
            inputTokens: 10,
            outputTokens: 5,
          };
        },
        cancelSession: async () => {},
        getSessionStatus: async () => undefined,
        terminateSession: async () => {},
      },
    };

    const handoffPromptsSeen: string[] = [];
    const fallbackAdapter: HarnessAdapter = {
      capabilities: async () => ({
        harnessId: "deepseek-backup",
        displayName: "DeepSeek Backup",
        tiers: ["L1"],
        nativeRuntimeAvailable: true,
        nativeUiPushAvailable: false,
        supportsNativeDeepLink: false,
        ownedModelPrefixes: ["deepseek-backup"],
      }),
      runtime: {
        harnessId: "deepseek-backup",
        tier: "L1",
        ownsModel: (target: ModelTarget) =>
          target.harnessId === "deepseek-backup" || target.providerId === "deepseek-backup",
        isAvailable: async () => true,
        spawnSession: async (input) => {
          const now = Date.now();
          return {
            sessionId: input.sessionId,
            harnessId: "deepseek-backup",
            runtimeTier: "L1",
            modelTarget: input.modelTarget,
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "idle",
            createdAt: now,
            updatedAt: now,
          };
        },
        resumeSession: async () => {
          throw new Error("Unsupported");
        },
        sendTurn: async (input) => {
          handoffPromptsSeen.push(input.prompt);
          return {
            status: "completed",
            text: "recovered-by-fallback",
            inputTokens: 8,
            outputTokens: 4,
          };
        },
        cancelSession: async () => {},
        getSessionStatus: async () => undefined,
        terminateSession: async () => {},
      },
    };

    daemon.registerAdapter(primaryAdapter, "gemini-primary");
    daemon.registerAdapter(fallbackAdapter, "deepseek-backup");

    const busEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
    daemon.bus.subscribe((evt) => {
      busEvents.push({ type: evt.type, payload: evt.payload });
    });

    const workflows = new WorkflowRunService(daemon);
    workflows.registerRoutes(daemon);

    // 1. 5 parallel branches inside within("gemini", { limit: 2 })
    const poolRun = await workflows.launch({
      cwd: repo,
      name: "Pool Limit Run",
      confirmed: true,
      maxConcurrency: 8,
      subagentModel: "gemini-primary/g1",
      enableCheckpoints: false,
      scriptText: `
        const items = [1, 2, 3, 4, 5];
        const results = await Promise.all(
          items.map((n) =>
            within("gemini", { limit: 2 }, () => agent(\`w\${n}\`).ask(\`branch-\${n}\`))
          )
        );
        return results;
      `,
    });
    const poolSettle = await poolRun.settled;
    expect(poolSettle.status).toBe("completed");
    expect(maxObserved).toBeLessThanOrEqual(2);
    expect(maxObserved).toBe(2);

    // 2. Rich ask choices preserve description + requireReason in InteractionStore
    const richRun = await workflows.launch({
      cwd: repo,
      name: "Rich Choice Run",
      confirmed: true,
      subagentModel: "gemini-primary/g1",
      enableCheckpoints: false,
      scriptText: `
        return await agent("stat").ask("ask-rich-escalate", {
          choices: [
            { value: "mann_whitney", label: "Mann-Whitney U", description: "Non-parametric", requireReason: false },
            { value: "trim_outliers", label: "Trim Outliers", requireReason: true }
          ]
        });
      `,
    });

    let richIntId = "";
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && !richIntId) {
      const open = daemon.interactions.list({ statuses: ["pending", "escalated"] });
      if (open.length > 0) {
        richIntId = open[0]!.interactionId;
        expect(open[0]!.options?.some((o) => o.requireReason === true)).toBe(true);
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(richIntId).toBeTruthy();
    expect(() =>
      daemon.interactions.respond(richIntId, { outcome: "selected", value: "trim_outliers" }),
    ).toThrow(/requires a reason/i);
    daemon.interactions.respond(richIntId, {
      outcome: "selected",
      value: "trim_outliers",
      reason: "Confirmed artifact measurements",
    });
    const richSettle = await richRun.settled;
    expect(richSettle.status).toBe("completed");
    if (richSettle.status === "completed") {
      expect(String(richSettle.artifact)).toContain("ok:");
    }

    // 3. Explicit fallbackModels triggers ContextHandoff + session.handoff on usage_limit
    const failoverRun = await workflows.launch({
      cwd: repo,
      name: "Usage Limit Failover Run",
      confirmed: true,
      subagentModel: "gemini-primary/g1",
      fallbackModels: ["deepseek-backup/d1"],
      enableCheckpoints: false,
      scriptText: `
        return await agent("worker").ask("quota-trigger execute phase");
      `,
    });
    const failoverSettle = await failoverRun.settled;
    expect(failoverSettle.status).toBe("completed");
    if (failoverSettle.status === "completed") {
      expect(failoverSettle.artifact).toBe("recovered-by-fallback");
    }
    expect(handoffPromptsSeen).toHaveLength(1);
    expect(handoffPromptsSeen[0]).toContain("[Plexus Context Handoff (usage_limit)]");
    expect(busEvents.some((e) => e.type === "session.handoff")).toBe(true);
  }, 15_000);

  it("sizes ContextHandoff proportionally to target window, preserves lossless unbounded handoffs, rejects invalid budgets, and captures hidden Git checkpoints cleanly", async () => {
    // 1. Ratio-based dynamic budget subtracting target maxOutputTokens (1M - 128k) * 0.25 = 218,000
    expect(
      computeHandoffBudget({
        targetContextWindow: 1_000_000,
        targetMaxOutputTokens: 128_000,
        budgetRatio: DEFAULT_HANDOFF_BUDGET_RATIO,
      }),
    ).toBe(218_000);

    // Tight 65,536-token target scales down proportionally instead of hardcoding 16k
    const tightHandoff = buildContextHandoff({
      fromSessionId: "s-1",
      fromHarnessId: "gemini",
      fromModel: "gemini/pro",
      reason: "model_swap",
      targetContextWindow: 65_536,
      targetMaxOutputTokens: 16_384,
      budgetRatio: 0.25,
      goal: "骨科临床回顾性研究数据分析".repeat(4_000),
      summary: "基线统计表格已完成".repeat(4_000),
      recentMessages: Array.from({ length: 40 }, (_, i) => ({
        role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
        text: `第${i}轮讨论内容：骨密度T值与术后愈合时间相关性`.repeat(30),
      })),
    });
    expect(tightHandoff.maxTokens).toBe(12_288);
    expect(tightHandoff.targetContextWindow).toBe(65_536);
    expect(tightHandoff.truncated).toBe(true);
    expect(tightHandoff.estimatedTokens).toBeLessThanOrEqual(12_288);
    expect(Buffer.from(tightHandoff.goal, "utf8").toString("utf8")).toBe(tightHandoff.goal);

    // 2. Lossless mode when no budget/window is specified
    const lossless = buildContextHandoff({
      fromSessionId: "s-2",
      fromHarnessId: "dsh",
      fromModel: "deepseek/deepseek-flash",
      reason: "manual",
      goal: "Preserve full analysis context",
      summary: "Summary".repeat(20),
      recentMessages: [{ role: "user", text: "Keep every turn intact" }],
    });
    expect(lossless.maxTokens).toBeUndefined();
    expect(lossless.truncated).toBe(false);
    expect(lossless.recentMessages).toHaveLength(1);

    // 3. Strict rejection of invalid budgets (zero clamping / faking)
    expect(() =>
      buildContextHandoff({
        fromSessionId: "s-bad",
        fromHarnessId: "dsh",
        fromModel: "deepseek/deepseek-flash",
        reason: "manual",
        goal: "Reject negative budget",
        maxTokens: -333_000,
      }),
    ).toThrow(RangeError);
    expect(() => computeHandoffBudget({ maxTokens: 0 })).toThrow(RangeError);
    expect(() => computeHandoffBudget({ maxTokens: Number.POSITIVE_INFINITY })).toThrow(RangeError);
    expect(() => computeHandoffBudget({ targetContextWindow: 100_000, budgetRatio: 0.95 })).toThrow(
      RangeError,
    );

    // Honest estimatedTokens even when tiny budget cannot hold fixed wrapper overhead
    const ultraTight = buildContextHandoff({
      fromSessionId: "s-tiny",
      fromHarnessId: "dsh",
      fromModel: "d/m",
      reason: "manual",
      goal: "Short",
      maxTokens: 10,
    });
    expect(ultraTight.estimatedTokens).toBeGreaterThanOrEqual(64);

    // Non-git folder skips gracefully
    const nonGit = mkdtempSync(join(tmpdir(), "plexus-nongit-"));
    tempDirs.push(nonGit);
    const nonGitRes = await captureHiddenGitCheckpoint({ cwd: nonGit, sessionId: "s-0", turnIndex: 1 });
    expect(nonGitRes).toEqual({ ok: false, skipped: true, reason: "not_a_git_repo" });

    // Real git repo preserves user's working tree & staged index completely
    const gitParent = mkdtempSync(join(tmpdir(), "plexus-git-ckpt-"));
    tempDirs.push(gitParent);
    const repo = join(gitParent, "repo");
    const home = join(gitParent, "home");
    mkdirSync(repo, { recursive: true });
    gitSync(repo, ["init"]);
    writeFileSync(join(repo, "README.md"), "v1\n", "utf8");
    gitSync(repo, ["add", "README.md"]);
    gitSync(repo, ["commit", "-m", "init"]);

    // Leave unstaged edit + untracked file
    writeFileSync(join(repo, "README.md"), "v2-unstaged\n", "utf8");
    writeFileSync(join(repo, "draft.R"), "summary(df)\n", "utf8");
    const statusBefore = gitSync(repo, ["status", "--porcelain"]);
    const headBefore = gitSync(repo, ["rev-parse", "HEAD"]);

    // Enqueue and drain through real PlexusDaemon Outbox + SessionLane
    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: home, cwd: repo }),
      port: 0,
      enableLock: false,
    });
    daemons.push(daemon);
    await daemon.start();

    daemon.outbox.enqueue({
      topic: "workspace.git_checkpoint",
      laneKey: "session:ortho-1",
      dedupeKey: "ckpt:ortho-1:1",
      payload: { cwd: repo, sessionId: "ortho-1", turnIndex: 1, label: "Stat" },
    });
    await daemon.drainOutbox();

    expect(gitSync(repo, ["status", "--porcelain"])).toBe(statusBefore);
    expect(gitSync(repo, ["rev-parse", "HEAD"])).toBe(headBefore);

    const ckpts = await listHiddenGitCheckpoints(repo, "ortho-1");
    expect(ckpts).toHaveLength(1);
    expect(ckpts[0]!.ref).toMatch(/^refs\/plexus\/checkpoints\/ortho-1\/t1-/);
    const treeFiles = gitSync(repo, ["ls-tree", "--name-only", ckpts[0]!.ref]);
    expect(treeFiles.split(/\r?\n/)).toContain("draft.R");
  });
});
