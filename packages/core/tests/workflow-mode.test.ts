import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  AdapterCapabilities,
  HarnessAdapter,
  HarnessId,
  ModelTarget,
  SendTurnInput,
  SessionRecord,
  SpawnSessionInput,
  TurnOutcome,
} from "@plexus/protocol";
import { resolvePlexusPaths } from "../src/config/paths.js";
import { PlexusDaemon } from "../src/daemon/index.js";
import { sha256Hex, WorkflowRunService } from "../src/modes/workflow/index.js";

const tempDirs: string[] = [];
const daemons: PlexusDaemon[] = [];

function createTempDir(prefix = "plexus-wf-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class MockHarnessAdapter implements HarnessAdapter {
  public available = true;
  public turnCalls: Array<{ sessionId: string; modelTarget: ModelTarget; prompt: string }> = [];
  private readonly sessions = new Map<string, SessionRecord>();

  private turnCounter = new Map<string, number>();
  readonly runtime: HarnessAdapter["runtime"];

  constructor(
    readonly harnessId: HarnessId,
    readonly tier: "L1" | "L2",
    readonly ownedPrefixes: string[],
    private readonly responder: (
      ctx: { session: SessionRecord; prompt: string; turnIndex: number },
      onEvent?: Parameters<HarnessAdapter["runtime"]["sendTurn"]>[1],
    ) => Promise<TurnOutcome>,
  ) {
    this.runtime = {
      harnessId,
      tier,
      isAvailable: async () => this.available,
      ownsModel: (target: ModelTarget) =>
        target.harnessId === this.harnessId &&
        this.ownedPrefixes.some(
          (p) => target.providerId === p || `${target.providerId}/${target.modelId}`.startsWith(`${p}/`),
        ),
      spawnSession: async (input: SpawnSessionInput): Promise<SessionRecord> => {
        const now = Date.now();
        const record: SessionRecord = {
          sessionId: input.sessionId,
          harnessId: this.harnessId,
          runtimeTier: this.tier,
          modelTarget: input.modelTarget,
          ...(this.tier === "L1" ? { nativeSessionId: `native_${input.sessionId}` } : {}),
          cwd: input.cwd,
          workspaceMode: "inherit",
          status: "running",
          parentSessionId: input.parentSessionId,
          role: input.role,
          createdAt: now,
          updatedAt: now,
        };
        this.sessions.set(input.sessionId, record);
        return record;
      },
      sendTurn: async (
        input: SendTurnInput,
        onEvent?: Parameters<HarnessAdapter["runtime"]["sendTurn"]>[1],
      ): Promise<TurnOutcome> => {
        const session = this.sessions.get(input.sessionId);
        if (!session) throw new Error(`Unknown session ${input.sessionId}`);
        const count = (this.turnCounter.get(input.sessionId) ?? 0) + 1;
        this.turnCounter.set(input.sessionId, count);
        this.turnCalls.push({
          sessionId: input.sessionId,
          modelTarget: session.modelTarget,
          prompt: input.prompt,
        });
        return this.responder({ session, prompt: input.prompt, turnIndex: count }, onEvent);
      },
      cancelSession: async (sessionId: string): Promise<void> => {
        const s = this.sessions.get(sessionId);
        if (s) s.status = "cancelled";
      },
      getSessionStatus: async (sessionId: string): Promise<SessionRecord | undefined> =>
        this.sessions.get(sessionId),
    };
  }

  async capabilities(): Promise<AdapterCapabilities> {
    return {
      harnessId: this.harnessId,
      displayName: this.harnessId,
      tiers: [this.tier],
      nativeRuntimeAvailable: true,
      nativeUiPushAvailable: this.tier === "L1",
      supportsNativeDeepLink: this.tier === "L1",
      ownedModelPrefixes: this.ownedPrefixes,
    };
  }
}

async function createTestEnv() {
  const home = createTempDir("plexus-home-");
  const project = createTempDir("plexus-proj-");
  writeFileSync(join(project, "README.md"), "# Plexus Demo Repo\nLine2", "utf8");
  const paths = resolvePlexusPaths({ env: { PLEXUS_HOME: home } });
  const daemon = new PlexusDaemon({ paths, port: 0, enableLock: false });
  daemons.push(daemon);
  const conn = await daemon.start();
  const service = new WorkflowRunService(daemon);
  service.registerRoutes(daemon);
  return { home, project, paths, daemon, conn, service };
}

afterEach(async () => {
  while (daemons.length > 0) {
    await daemons.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("WorkflowRunService & Dynamic Workflow orchestration", () => {
  it("runs multi-actor DAG with schema repair/nudge, world reads, escalate pause/resume, and cold-vs-live parity", async () => {
    const { project, daemon, service } = await createTestEnv();
    let reviewerRepairPhase = 0;

    const extAdapter = new MockHarnessAdapter("dsh", "L1", ["openai"], async (ctx, onEvent) => {
      onEvent?.({
        kind: "tool_start",
        data: { toolName: "read_file", target: "README.md" },
      });
      if (ctx.session.role === "planner") {
        // First turn triggers nudge (text instead of structured JSON), second submits.
        if (ctx.turnIndex === 1) {
          return { status: "completed", text: "Thinking aloud...", inputTokens: 10, outputTokens: 5 };
        }
        return {
          status: "completed",
          text: "",
          structuredResult: { plan: "inspect-readme", steps: 2 },
          inputTokens: 12,
          outputTokens: 8,
        };
      }
      // reviewer triggers one repair violation then succeeds after escalating once.
      reviewerRepairPhase += 1;
      if (reviewerRepairPhase === 1) {
        return {
          status: "completed",
          text: "",
          structuredResult: { approved: "not-a-boolean" },
          inputTokens: 8,
          outputTokens: 4,
        };
      }
      if (reviewerRepairPhase === 2) {
        return {
          status: "completed",
          text: JSON.stringify({
            __plexusEscalate: {
              question: "Proceed with README approval?",
              context: "Schema repaired",
            },
          }),
          inputTokens: 6,
          outputTokens: 4,
        };
      }
      return {
        status: "completed",
        text: "",
        structuredResult: { approved: true, note: ctx.prompt.includes("Yes approved") ? "human-ok" : "auto" },
        inputTokens: 10,
        outputTokens: 6,
      };
    });

    const l1Adapter = new MockHarnessAdapter("antigravity", "L1", ["antigravity"], async () => ({
      status: "completed",
      text: "L1 host review complete",
      inputTokens: 15,
      outputTokens: 10,
    }));

    daemon.registerAdapter(extAdapter, "dsh");
    daemon.registerAdapter(l1Adapter, "antigravity");

    const script = `
      phase("Plan");
      const filesList = await files.glob("*.md");
      const readme = await files.read("README.md");
      const planner = agent("planner", { model: model("openai/gpt-5"), system: "Plan cleanly" });
      const planOut = await planner.ask<{ plan: string; steps: number }>("Plan over " + filesList.join(","));

      phase("Review");
      const reviewer = agent("reviewer", { model: model("openai/gpt-5"), system: "Review cleanly" });
      const hostReviewer = agent("host", { model: model("antigravity/gemini-3-pro"), system: "Native AGY" });
      const [rev, hostText] = await Promise.all([
        reviewer.ask<{ approved: boolean; note: string }>("Verify: " + planOut.plan),
        hostReviewer.ask("Summarize " + readme),
      ]);
      report({ plan: planOut.plan, hostText });
      return { rev, hostText, readmeLen: readme.length };
    `;

    // Confirm-before-run enforced.
    await expect(
      service.launch({ scriptText: script, cwd: project, confirmed: false }),
    ).rejects.toThrow(/confirmation/);

    const prepared = await service.prepare({ scriptText: script, cwd: project });
    expect(prepared.ok).toBe(true);
    expect(prepared.phaseNames).toEqual(["Plan", "Review"]);
    expect(prepared.modelBindings).toEqual({
      "openai/gpt-5": "dsh:openai/gpt-5",
      "antigravity/gemini-3-pro": "antigravity:antigravity/gemini-3-pro",
    });

    const handle = await service.launch({
      prepared,
      cwd: project,
      name: "mixed-dag",
      confirmed: true,
    });

    // Wait for escalation and resolve it via MessageBroker (or surface early failure immediately).
    let qid: string | undefined;
    let earlySettle: unknown;
    void handle.settled.then((s) => {
      earlySettle = s;
    });
    const deadline = Date.now() + 8000;
    while (!qid && !earlySettle && Date.now() < deadline) {
      const pending = daemon.broker.listEscalations({
        scope: `run:${handle.runId}`,
        status: "pending",
      });
      if (pending[0]) {
        qid = pending[0].qid;
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    if (!qid) {
      const events = daemon.journal.listEvents(handle.runId, { types: "all", reportItems: "all" });
      throw new Error(
        `No escalation arrived; earlySettle=${JSON.stringify(earlySettle)} events=${JSON.stringify(events.map((e) => e.event))}`,
      );
    }
    daemon.broker.replyEscalation(qid, "Yes approved");

    const settlement = await handle.settled;
    expect(settlement.status).toBe("completed");
    if (settlement.status === "completed") {
      expect(settlement.artifact).toMatchObject({
        rev: { approved: true, note: "human-ok" },
        hostText: "L1 host review complete",
      });
    }

    // Verify sovereignty: Antigravity handled only antigravity model, dsh handled only openai model.
    expect(l1Adapter.turnCalls).toHaveLength(1);
    expect(l1Adapter.turnCalls[0]!.modelTarget.harnessId).toBe("antigravity");
    expect(extAdapter.turnCalls.every((c) => c.modelTarget.providerId === "openai")).toBe(true);

    // Cold-vs-live projection parity check.
    const liveProj = service.getLiveRunState(handle.runId);
    const coldProj = service.projectColdRunState(handle.runId);
    expect(liveProj).toBeDefined();
    expect(JSON.stringify(liveProj)).toEqual(JSON.stringify(coldProj));
  });

  it("enforces strict Model-to-Runtime Sovereignty and all 7 resume validation codes", async () => {
    const { project, daemon, service } = await createTestEnv();

    const extOnly = new MockHarnessAdapter("dsh", "L1", ["openai"], async () => ({
      status: "completed",
      text: "done",
      inputTokens: 4,
      outputTokens: 2,
    }));
    daemon.registerAdapter(extOnly, "dsh");

    const agyScript = `
      const g = agent("gemini", { model: model("antigravity/gemini-3-pro") });
      return await g.ask("hello");
    `;
    // Must fail loudly at prepare time because antigravity adapter is missing (never falls back to another harness).
    await expect(service.prepare({ scriptText: agyScript, cwd: project })).rejects.toThrow(
      /No registered runtime adapter owns model "antigravity\/gemini-3-pro"/,
    );

    const openAiScript = `
      const a = agent("worker", { model: model("openai/gpt-5") });
      return await a.ask("hi");
    `;
    const handle = await service.launch({
      scriptText: openAiScript,
      cwd: project,
      args: { mode: "fast" },
      confirmed: true,
    });
    expect(await (await service.resume(handle.runId)).ok).toBe(false);
    expect((await service.resume(handle.runId)) as { code: string }).toMatchObject({
      code: "still_running",
    });

    await handle.settled;

    expect(await service.resume("missing-id")).toMatchObject({ code: "not_found" });
    expect(await service.resume(handle.runId)).toMatchObject({ code: "already_completed" });

    // Create a stopped(interrupted) run to exercise script_changed, args_changed, model_unavailable, superseded, and plain resume.
    const slowAdapter = new MockHarnessAdapter("slow-harness", "L1", ["slow"], async () => ({
      status: "completed",
      text: "ok",
    }));
    daemon.registerAdapter(slowAdapter, "slow-harness");
    daemon.journal.createRun({
      runId: "stopped-run",
      cwd: project,
      scriptText: `const w = agent("w", { model: model("slow/m1") }); return await w.ask("x");`,
      scriptHash: (await service.prepare({
        scriptText: `const w = agent("w", { model: model("slow/m1") }); return await w.ask("x");`,
        cwd: project,
      })).scriptHash,
      args: { k: 1 },
      caps: { maxConcurrency: 2 },
      spentTokens: 0,
      status: "stopped",
      stopReason: "interrupted",
    });
    daemon.journal.putActor({
      runId: "stopped-run",
      siteId: "actor#1",
      ordinal: 1,
      name: "w",
      resolvedModel: "slow-harness:slow/m1",
    });

    expect(await service.resume("stopped-run", { scriptText: "return 1;" })).toMatchObject({
      code: "script_changed",
    });
    expect(await service.resume("stopped-run", { args: { k: 2 } })).toMatchObject({
      code: "args_changed",
    });

    daemon.unregisterAdapter("slow-harness");
    expect(await service.resume("stopped-run")).toMatchObject({
      code: "model_unavailable",
    });
    daemon.registerAdapter(slowAdapter, "slow-harness");

    daemon.journal.updateRunStatus("stopped-run", "stopped", {
      stopReason: "superseded",
      supersededBy: "other-run",
    });
    expect(await service.resume("stopped-run")).toMatchObject({
      code: "superseded",
    });
  });

  it("supports hole<T>() live splicing, amend imported caching, orphan recovery, and Saved Workflow Hub", async () => {
    const { home, project, daemon, service } = await createTestEnv();

    let aCalls = 0;
    let bCalls = 0;
    const adapter = new MockHarnessAdapter("dsh", "L1", ["openai"], async (ctx) => {
      if (ctx.session.role === "a") {
        aCalls += 1;
        return { status: "completed", text: `A:${aCalls}`, inputTokens: 20, outputTokens: 10 };
      }
      bCalls += 1;
      return { status: "completed", text: `B:${ctx.prompt}:${bCalls}`, inputTokens: 15, outputTokens: 5 };
    });
    daemon.registerAdapter(adapter, "dsh");

    // 1. Live hole splicing
    const holeScript = `
      phase("Draft");
      const a = agent("a", { model: model("openai/gpt-5") });
      const first = await a.ask("step1");
      phase("Finish");
      const tail = await hole<string>("finish", "Provide tail step");
      return { first, tail };
    `;
    const holeRun = await service.launch({
      scriptText: holeScript,
      cwd: project,
      confirmed: true,
    });

    const waitHole = Date.now() + 8000;
    let holeSiteId: string | undefined;
    let holeEarlySettle: unknown;
    void holeRun.settled.then((s) => {
      holeEarlySettle = s;
    });
    while (!holeSiteId && !holeEarlySettle && Date.now() < waitHole) {
      const ev = daemon.journal
        .listEvents(holeRun.runId, { types: ["hole-reached"], reportItems: "all" })[0]?.event;
      if (ev?.type === "hole-reached") {
        holeSiteId = ev.instance.siteId;
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    if (!holeSiteId) {
      const events = daemon.journal.listEvents(holeRun.runId, { types: "all", reportItems: "all" });
      throw new Error(
        `No hole arrived; earlySettle=${JSON.stringify(holeEarlySettle)} events=${JSON.stringify(events.map((e) => e.event))}`,
      );
    }

    const filled = service.fillHole(
      holeRun.runId,
      holeSiteId!,
      `const b = agent("b", { model: model("openai/gpt-5") }); return await b.ask("step2");`,
      "human-ui",
    );
    expect(filled.ok).toBe(true);
    const holeRes = await holeRun.settled;
    expect(holeRes.status).toBe("completed");
    if (holeRes.status === "completed") {
      expect(holeRes.artifact).toMatchObject({ first: "A:1" });
    }
    expect(aCalls).toBe(1);
    expect(bCalls).toBe(1);

    // 2. Amend predecessor with identical actor "a" -> imported cache hit skips calling "a" again.
    const amendedScript = `
      const a = agent("a", { model: model("openai/gpt-5") });
      const first = await a.ask("step1");
      const c = agent("c", { model: model("openai/gpt-5") });
      const tail = await c.ask("after " + first);
      return { first, tail };
    `;
    const amendedHandle = await service.amend(holeRun.runId, amendedScript);
    const amendedSettlement = await amendedHandle.settled;
    expect(amendedSettlement.status).toBe("completed");
    expect(aCalls).toBe(1); // Cache hit! Still 1!
    expect(bCalls).toBe(2); // "c" executed live once.

    // 3. Orphan recovery on boot
    daemon.journal.createRun({
      runId: "orphan-run",
      caps: { maxConcurrency: 2 },
      spentTokens: 0,
      status: "running",
      scriptText: openAiOneLiner(),
      scriptHash: sha256Hex(openAiOneLiner()),
    });
    expect(service.recoverOrphansOnBoot()).toEqual(["orphan-run"]);
    const orphan = daemon.journal.getRun("orphan-run");
    expect(orphan?.status).toBe("stopped");
    expect(orphan?.stopReason).toBe("interrupted");

    // 4. Saved Workflow Hub project > global precedence
    const globalHubDir = join(home, "workflows");
    const projectHubDir = join(project, ".plexus", "workflows");
    mkdirSync(globalHubDir, { recursive: true });
    mkdirSync(projectHubDir, { recursive: true });
    writeFileSync(
      join(globalHubDir, "triage.dwf.ts"),
      `/* @plexus-workflow {"name":"Global Triage","description":"from global","args":{"target":{"type":"string","default":"src"}}} */\n${openAiOneLiner()}`,
      "utf8",
    );
    writeFileSync(
      join(projectHubDir, "triage.dwf.ts"),
      `/* @plexus-workflow {"name":"Project Triage","description":"from project","args":{"target":{"type":"string","default":"apps"}}} */\n${openAiOneLiner()}`,
      "utf8",
    );
    const listed = service.hub.list(project);
    expect(listed).toHaveLength(1);
    expect(listed[0]!.source).toBe("project");
    expect(listed[0]!.name).toBe("Project Triage");
    const hubPrep = await service.prepare({ savedWorkflowId: "triage", cwd: project });
    expect(hubPrep.resolvedArgs).toEqual({ target: "apps" });
  });

  it("serializes POST /api/workflows/prepare cleanly over HTTP without circular AST errors", async () => {
    const { project, daemon, conn } = await createTestEnv();
    const extAdapter = new MockHarnessAdapter("dsh", "L1", ["openai"], async () => ({
      status: "completed",
      text: "ok",
    }));
    daemon.registerAdapter(extAdapter, "dsh");

    const scriptText = `
      phase("Plan");
      const a = agent("architect", { model: model("openai/gpt-5") });
      const res = await a.ask("Inspect workspace");
      phase("Verify");
      return res;
    `;
    const res = await fetch(`${conn.url}/api/workflows/prepare`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${conn.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ scriptText, cwd: project }),
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      prepared: {
        ok: boolean;
        phaseNames: string[];
        boundedGraph?: { phases: Array<{ id: string }> };
        compiled?: unknown;
      };
    };
    expect(data.prepared.ok).toBe(true);
    expect(data.prepared.phaseNames).toEqual(["Plan", "Verify"]);
    expect(data.prepared.boundedGraph?.phases.length).toBeGreaterThanOrEqual(2);
    expect(data.prepared.compiled).toBeUndefined();
  });

  it("injects ZCode-parity Workflow Actor Identity system prompt, pretty JSON schema epilogue, and enforces 3-escalation cap", async () => {
    const { project, daemon, service } = await createTestEnv();

    let capturedSystemPrompt: string | undefined;
    const promptsSeen: string[] = [];
    let escalationsReturned = 0;

    const customAdapter = new MockHarnessAdapter("dsh", "L1", ["openai"], async (ctx) => {
      promptsSeen.push(ctx.prompt);
      if (ctx.prompt.includes("Escalation budget exhausted")) {
        return {
          status: "completed",
          text: JSON.stringify({ ok: true, assumed: "fallback-assumption" }),
        };
      }
      if (escalationsReturned < 4) {
        escalationsReturned += 1;
        return {
          status: "completed",
          text: JSON.stringify({
            __plexusEscalate: {
              question: `Question #${escalationsReturned}`,
              context: "Need clarification",
            },
          }),
        };
      }
      return { status: "completed", text: JSON.stringify({ ok: true }) };
    });

    const origSpawn = customAdapter.runtime.spawnSession.bind(customAdapter.runtime);
    customAdapter.runtime.spawnSession = async (input) => {
      capturedSystemPrompt = input.systemPrompt;
      return origSpawn(input);
    };
    daemon.registerAdapter(customAdapter, "dsh");

    const script = `
      interface Out {
        /** Verified outcome flag. */
        ok: boolean;
      }
      const w = agent("审计员", { model: model("openai/gpt-5"), system: "Inspect carefully." });
      return await w.ask<Out>("Check target");
    `;
    const handle = await service.launch({ scriptText: script, cwd: project, confirmed: true });

    let resolvedCount = 0;
    const deadline = Date.now() + 5_000;
    while (resolvedCount < 3 && Date.now() < deadline) {
      const pending = daemon.broker.listEscalations({ scope: `run:${handle.runId}` })
        .filter((e) => !e.answeredAt);
      for (const esc of pending) {
        daemon.broker.replyEscalation(esc.qid, `Answer ${++resolvedCount}`);
      }
      await new Promise((r) => setTimeout(r, 20));
    }

    const res = await handle.settled;
    expect(res.status).toBe("completed");
    expect(resolvedCount).toBe(3);
    expect(capturedSystemPrompt).toContain('You are a subagent inside a dynamic workflow run, named "审计员".');
    expect(capturedSystemPrompt).toContain("Inspect carefully.");
    expect(capturedSystemPrompt).toContain("# Working inside a workflow");
    expect(promptsSeen.some((p) => p.includes("Escalation budget exhausted: at most 3 escalations per task."))).toBe(true);
  });
});

function openAiOneLiner(): string {
  return `const a = agent("a", { model: model("openai/gpt-5") }); return await a.ask("hi");`;
}
