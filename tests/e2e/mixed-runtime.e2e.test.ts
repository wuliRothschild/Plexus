import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  HarnessAdapter,
  ModelTarget,
  SendTurnInput,
  SessionRecord,
  SpawnSessionInput,
} from "@plexus/protocol";
import {
  KanbanService,
  PlexusDaemon,
  TeamworkService,
  WorkflowRunService,
  WorkspaceManager,
  resolvePlexusPaths,
} from "../../packages/core/dist/index.js";
import {
  AntigravityHarnessAdapter,
  startPlexusSidecarServer,
} from "../../adapters/antigravity/dist/index.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function runCmd(cmd: string, args: string[], cwd: string): Promise<string> {
  return new Promise((resolveCmd, rejectCmd) => {
    const child = spawn(cmd, args, {
      cwd,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout?.on("data", (c: Buffer) => out.push(c));
    child.stderr?.on("data", (c: Buffer) => err.push(c));
    child.once("close", (code) => {
      if (code === 0) resolveCmd(Buffer.concat(out).toString("utf8").trim());
      else {
        rejectCmd(
          new Error(
            `${cmd} ${args.join(" ")} failed (${code}): ${Buffer.concat(err).toString("utf8")}`,
          ),
        );
      }
    });
  });
}

async function startMockOpenAiSseServer() {
  const requests: Array<{ path: string; body: Record<string, unknown>; lastUserText: string }> = [];

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const msgs = (body.messages as Array<{ role?: string; content?: string }>) ?? [];
      const lastUser = [...msgs].reverse().find((m) => m.role === "user");
      const lastUserText = String(lastUser?.content ?? "");
      requests.push({ path: req.url ?? "/", body, lastUserText });

      let replyContent = "OK";
      if (lastUserText.includes("Implement") && !lastUserText.includes("Human response to escalation")) {
        replyContent = JSON.stringify({
          __plexusEscalate: {
            question: "Approve production rollout?",
            context: "External harness coder awaiting human signoff",
          },
        });
      } else if (
        lastUserText.includes("Human response to escalation") ||
        lastUserText.includes("Approved for prod")
      ) {
        replyContent = JSON.stringify({ summary: "implemented", verified: true });
      } else if (lastUserText.includes("Verify appended step")) {
        replyContent = "QA appended step passed";
      }

      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "Thinking..." } }] })}\n\n`,
      );
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: replyContent } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ usage: { prompt_tokens: 18, completion_tokens: 9 } })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const { port } = server.address() as AddressInfo;
  cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
  return { baseUrl: `http://127.0.0.1:${port}`, requests };
}

async function startMockAntigravityRpc(csrfToken: string) {
  const rpcLog: Array<{ method: string; body: Record<string, unknown> }> = [];
  let seq = 1;

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      if (
        req.headers["connect-protocol-version"] !== "1" ||
        req.headers["x-antigravity-csrf-token"] !== csrfToken
      ) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized Connect request" }));
        return;
      }
      const method = (req.url ?? "").replace("/product.v1.ConversationService/", "");
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<
        string,
        unknown
      >;
      rpcLog.push({ method, body });

      if (method === "CreateConversation") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ conversation: { id: `conv-e2e-${seq++}`, status: "idle" } }));
        return;
      }
      if (method === "SendMessage") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            text: "AGY architecture plan approved",
            usage: { inputTokens: 14, outputTokens: 7 },
          }),
        );
        return;
      }
      if (method === "GetConversation") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({ conversation: { id: body.conversationId, status: "completed" } }),
        );
        return;
      }
      if (method === "CancelConversation") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ cancelled: true }));
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: `Unknown method ${method}` }));
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const { port } = server.address() as AddressInfo;
  cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
  return { address: `127.0.0.1:${port}`, rpcLog };
}

describe("Plexus End-to-End Mixed-Runtime Integration", () => {
  function createMockExternalOpenAiHarness(
    harnessId: string,
    getProviders: () => Array<{ id: string; baseUrl: string }>,
  ): HarnessAdapter {
    const sessions = new Map<string, SessionRecord>();
    const histories = new Map<string, Array<{ role: string; content: string }>>();
    return {
      async capabilities() {
        return {
          harnessId,
          displayName: "External OpenAI Mock Harness",
          tiers: ["L1"],
          nativeRuntimeAvailable: true,
          nativeUiPushAvailable: false,
          supportsNativeDeepLink: false,
          ownedModelPrefixes: ["deepseek/"],
        };
      },
      runtime: {
        harnessId,
        tier: "L1",
        isAvailable: async () => true,
        ownsModel: (t: ModelTarget) =>
          t.harnessId === harnessId || t.providerId === "deepseek",
        async spawnSession(input: SpawnSessionInput): Promise<SessionRecord> {
          const rec: SessionRecord = {
            sessionId: input.sessionId,
            harnessId,
            runtimeTier: "L1",
            modelTarget: input.modelTarget,
            nativeSessionId: `ext-${input.sessionId}`,
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "idle",
            parentSessionId: input.parentSessionId,
            role: input.role,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          sessions.set(input.sessionId, rec);
          histories.set(input.sessionId, []);
          return rec;
        },
        async sendTurn(input: SendTurnInput, onEvent) {
          const rec = sessions.get(input.sessionId);
          if (!rec) throw new Error(`Missing session ${input.sessionId}`);
          const provider = getProviders().find((p) => p.id === rec.modelTarget.providerId);
          if (!provider) throw new Error(`Missing provider ${rec.modelTarget.providerId}`);
          const msgs = histories.get(input.sessionId) ?? [];
          msgs.push({ role: "user", content: input.prompt });
          const res = await fetch(`${provider.baseUrl}/v1/chat/completions`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ model: rec.modelTarget.modelId, messages: msgs }),
            signal: input.signal,
          });
          const sse = await res.text();
          let text = "";
          for (const line of sse.split(/\r?\n/)) {
            if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
            const chunk = JSON.parse(line.slice(6)) as {
              choices?: Array<{ delta?: { content?: string; reasoning_content?: string } }>;
            };
            const rDelta = chunk.choices?.[0]?.delta?.reasoning_content;
            if (rDelta) onEvent?.({ kind: "reasoning", data: { delta: rDelta } });
            const cDelta = chunk.choices?.[0]?.delta?.content;
            if (cDelta) {
              text += cDelta;
              onEvent?.({ kind: "token", data: { delta: cDelta } });
            }
          }
          msgs.push({ role: "assistant", content: text });
          let structuredResult: unknown;
          try {
            structuredResult = input.outputSchema ? JSON.parse(text) : undefined;
          } catch {
            structuredResult = undefined;
          }
          return {
            status: "completed",
            text,
            ...(structuredResult !== undefined ? { structuredResult } : {}),
            inputTokens: 18,
            outputTokens: 9,
          };
        },
        async cancelSession() {},
        async getSessionStatus(sessionId: string) {
          return sessions.get(sessionId);
        },
      },
    };
  }

  it("orchestrates Heterogeneous L1 Dynamic Workflow, Kanban worktrees, Teamwork (with/without OpenSpec), Dual SSE Push, and SEP-1865 cards", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "plexus-e2e-"));
    const homeDir = join(rootDir, "home");
    const repoDir = join(rootDir, "repo");
    const plainRepoDir = join(rootDir, "plain-repo");
    const specRepoDir = join(rootDir, "spec-repo");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(plainRepoDir, { recursive: true });
    mkdirSync(specRepoDir, { recursive: true });

    cleanups.push(() => {
      rmSync(rootDir, { recursive: true, force: true });
    });

    // Initialize temporary Git repo for Kanban share-worktree isolation
    writeFileSync(join(repoDir, "README.md"), "# E2E Repo\n", "utf8");
    await runCmd("git", ["init", "-b", "main"], repoDir);
    await runCmd("git", ["config", "user.email", "e2e@plexus.local"], repoDir);
    await runCmd("git", ["config", "user.name", "Plexus E2E"], repoDir);
    await runCmd("git", ["add", "."], repoDir);
    await runCmd("git", ["commit", "-m", "init"], repoDir);

    const openAiMock = await startMockOpenAiSseServer();
    const agyCsrf = "csrf-e2e-99";
    const agyMock = await startMockAntigravityRpc(agyCsrf);

    const webDistDir = resolve(import.meta.dirname, "../../apps/web/dist");
    const paths = resolvePlexusPaths({ plexusHome: homeDir, cwd: repoDir });
    const daemon = new PlexusDaemon({
      paths,
      port: 0,
      enableLock: false,
      staticUiDir: webDistDir,
    });

    daemon.providers.upsert({
      id: "deepseek",
      displayName: "DeepSeek Mock",
      protocol: "openai",
      baseUrl: openAiMock.baseUrl,
      defaultModel: "deepseek-chat",
      maxOutputTokens: 2048,
      thinking: { mode: "none" },
      vision: false,
    });

    const extHarness = createMockExternalOpenAiHarness("dsh", () => daemon.providers.list());
    const l1Adapter = new AntigravityHarnessAdapter({
      lsAddress: agyMock.address,
      csrfToken: agyCsrf,
      env: {},
    });

    daemon.registerAdapter(l1Adapter, "antigravity");
    daemon.registerAdapter(extHarness, "dsh");

    const workflows = new WorkflowRunService(daemon);
    const kanban = new KanbanService(daemon);
    const workspaces = new WorkspaceManager(daemon);
    const teamwork = new TeamworkService(daemon);

    workflows.registerRoutes(daemon);
    kanban.registerRoutes(daemon);
    workspaces.registerRoutes(daemon);
    teamwork.registerRoutes(daemon, { workflows, kanban });

    const conn = await daemon.start();
    cleanups.push(() => daemon.stop());

    const sidecarToken = "sidecar-e2e-token";
    const sidecar = await startPlexusSidecarServer({
      port: 0,
      uiToken: sidecarToken,
      env: {},
      getDaemonEndpoint: () => ({ url: conn.url, token: conn.token }),
    });
    cleanups.push(() => sidecar.stop());

    // Open concurrent SSE subscribers on BOTH Standalone Web & Antigravity Sidecar
    const webSseAbort = new AbortController();
    const sidecarSseAbort = new AbortController();
    cleanups.push(() => {
      webSseAbort.abort();
      sidecarSseAbort.abort();
    });

    const webSseRes = await fetch(`${conn.url}/events?token=${encodeURIComponent(conn.token)}`, {
      signal: webSseAbort.signal,
    });
    const sidecarSseRes = await fetch(
      `${sidecar.url}/api/events?token=${encodeURIComponent(sidecarToken)}`,
      { signal: sidecarSseAbort.signal },
    );
    expect(webSseRes.status).toBe(200);
    expect(sidecarSseRes.status).toBe(200);

    // 1. Standalone Web & Sidecar HTML smoke
    const webIndexRes = await fetch(`${conn.url}/`);
    expect(webIndexRes.status).toBe(200);
    expect(await webIndexRes.text()).toContain("<title>Plexus</title>");

    const sidecarHtmlRes = await fetch(`${sidecar.url}/`);
    expect(sidecarHtmlRes.status).toBe(200);
    expect(await sidecarHtmlRes.text()).toContain("window.sidecar?.ui?.toggleConversation?.");

    // 2. Scenario A: Heterogeneous (antigravity + external dsh) Dynamic Workflow with escalate + hole<T>() + amend + parity
    const mixedScript = `
      phase("Architecture");
      const arch = agent("architect", { model: model("antigravity/gemini-3.5-pro") });
      const plan = await arch.ask("Draft architecture");

      phase("Implementation");
      const coder = agent("coder", { model: model("deepseek/deepseek-chat") });
      const impl = await coder.ask<{ summary: string; verified: boolean }>("Implement after " + plan);

      phase("ReleaseTail");
      const releaseNote = await hole<string>("release-tail", "Supply final release note");
      return { plan, impl, releaseNote };
    `;

    const handle = await workflows.launch({
      scriptText: mixedScript,
      cwd: repoDir,
      name: "e2e-mixed-workflow",
      confirmed: true,
    });

    // Wait for external coder's escalation and answer via daemon REST API
    let qid: string | undefined;
    let earlySettle: unknown;
    void handle.settled.then((s) => {
      earlySettle = s;
    });
    const escDeadline = Date.now() + 8000;
    while (!qid && !earlySettle && Date.now() < escDeadline) {
      const escRes = await fetch(
        `${conn.url}/api/escalations?scope=${encodeURIComponent(`run:${handle.runId}`)}&status=pending`,
        { headers: { Authorization: `Bearer ${conn.token}` } },
      );
      const { escalations } = (await escRes.json()) as {
        escalations: Array<{ qid: string }>;
      };
      if (escalations[0]) {
        qid = escalations[0].qid;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(qid).toBeTruthy();

    const replyRes = await fetch(`${conn.url}/api/escalations/${encodeURIComponent(qid!)}/reply`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${conn.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ answer: "Approved for prod", responderId: "e2e-user" }),
    });
    expect(replyRes.status).toBe(200);

    // Wait for hole-reached and fill hole dynamically via daemon REST API
    let holeSiteId: string | undefined;
    const holeDeadline = Date.now() + 8000;
    while (!holeSiteId && !earlySettle && Date.now() < holeDeadline) {
      const ev = daemon.journal
        .listEvents(handle.runId, { types: ["hole-reached"], reportItems: "all" })[0]?.event;
      if (ev?.type === "hole-reached") {
        holeSiteId = ev.instance.siteId;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(holeSiteId).toBeTruthy();

    const fillRes = await fetch(
      `${conn.url}/api/workflows/${encodeURIComponent(handle.runId)}/holes/${encodeURIComponent(holeSiteId!)}/fill`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${conn.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          body: `return "v0.1.0 ready";`,
          filledBy: "e2e-operator",
        }),
      },
    );
    expect(fillRes.status).toBe(200);

    const wfOutcome = await handle.settled;
    expect(wfOutcome.status).toBe("completed");
    if (wfOutcome.status === "completed") {
      expect(wfOutcome.artifact).toEqual({
        plan: "AGY architecture plan approved",
        impl: { summary: "implemented", verified: true },
        releaseNote: "v0.1.0 ready",
      });
    }

    // Verify native Connect RPC was called cleanly for Antigravity + OpenAI SSE mock for external harness
    const agyCountBeforeAmend = agyMock.rpcLog.filter((r) => r.method === "SendMessage").length;
    const oaiCountBeforeAmend = openAiMock.requests.length;
    expect(agyCountBeforeAmend).toBe(1);
    expect(oaiCountBeforeAmend).toBe(2);

    const actors = daemon.journal.listActors(handle.runId, { withPersona: false });
    const l1Actor = actors.find((a) => a.name === "architect");
    expect(l1Actor).toBeDefined();
    expect(l1Actor?.sessionId).toBeTruthy();
    const l1ActorStatus = await l1Adapter.runtime.getSessionStatus(l1Actor!.sessionId!);
    expect(l1ActorStatus?.nativeSessionId).toMatch(/^conv-e2e-/);

    // Cold-vs-live projection parity check
    const liveProj = workflows.getLiveRunState(handle.runId);
    const coldProj = workflows.projectColdRunState(handle.runId);
    expect(JSON.stringify(liveProj)).toEqual(JSON.stringify(coldProj));

    // Amend reusing imported cache: architect + coder hit cache; only new "qa" executes live
    const amendedScript = `
      phase("Architecture");
      const arch = agent("architect", { model: model("antigravity/gemini-3.5-pro") });
      const plan = await arch.ask("Draft architecture");

      phase("Implementation");
      const coder = agent("coder", { model: model("deepseek/deepseek-chat") });
      const impl = await coder.ask<{ summary: string; verified: boolean }>("Implement after " + plan);

      phase("QA");
      const qa = agent("qa", { model: model("deepseek/deepseek-chat") });
      const qaNote = await qa.ask("Verify appended step");
      return { plan, impl, qaNote };
    `;
    const amendHandle = await workflows.amend(handle.runId, amendedScript);
    const amendOutcome = await amendHandle.settled;
    expect(amendOutcome.status).toBe("completed");
    expect(agyMock.rpcLog.filter((r) => r.method === "SendMessage").length).toBe(
      agyCountBeforeAmend,
    );
    expect(openAiMock.requests.length).toBe(oaiCountBeforeAmend + 1);

    // Model-to-Runtime Sovereignty: daemon WITHOUT antigravity adapter MUST fail antigravity model without hitting external harness
    const sovHome = join(rootDir, "sov-home");
    const sovDaemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: sovHome, cwd: repoDir }),
      port: 0,
      enableLock: false,
    });
    const sovExternal = createMockExternalOpenAiHarness("dsh", () => [
      {
        id: "deepseek",
        baseUrl: openAiMock.baseUrl,
      },
    ]);
    sovDaemon.registerAdapter(sovExternal, "dsh");
    const sovWf = new WorkflowRunService(sovDaemon);
    await sovDaemon.start();
    cleanups.push(() => sovDaemon.stop());

    const reqCountBeforeSov = openAiMock.requests.length;
    await expect(
      sovWf.launch({
        scriptText: `const a = agent("a", { model: model("antigravity/gemini-3.5-pro") }); return await a.ask("hi");`,
        cwd: repoDir,
        confirmed: true,
      }),
    ).rejects.toThrow(/No registered runtime adapter owns model/i);
    expect(openAiMock.requests.length).toBe(reqCountBeforeSov);

    // 3. Scenario B: Kanban Swarm + share Git worktree isolation + atomic lease
    const board = kanban.createBoard({
      name: "E2E Worktree Sprint",
      cwd: repoDir,
      policy: { readOnlyCoordinator: true, requireReviewGateBeforeDone: true },
    });
    const card = kanban.createCard({
      boardId: board.id,
      title: "Add feature module",
      column: "Ready",
      workspaceMode: "share",
    });

    const claimRes = await fetch(
      `${conn.url}/api/kanban/cards/${encodeURIComponent(card.id)}/claim`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${conn.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ workerSessionId: "sess-worktree-worker" }),
      },
    );
    expect(claimRes.status).toBe(200);
    const { lease } = (await claimRes.json()) as { lease: { leaseToken: string } };

    const ws = await workspaces.provision({ repoRoot: repoDir, mode: "share" });
    writeFileSync(join(ws.worktreePath, "feature.ts"), "export const ok = true;\n", "utf8");
    const diff = await workspaces.diff(ws.workspaceId);
    expect(diff.changedFiles).toContain("feature.ts");

    const landed = await workspaces.land(ws.workspaceId, {
      commitMessage: "feat: isolated kanban worktree commit",
      cleanupAfter: true,
    });
    expect(landed.landed).toBe(true);
    expect(existsSync(join(repoDir, "feature.ts"))).toBe(true);
    expect(existsSync(ws.worktreePath)).toBe(false);

    kanban.releaseLease(card.id, {
      leaseToken: lease.leaseToken,
      targetColumn: "Review",
      summary: "Landed cleanly from worktree",
    });
    const doneCard = kanban.moveCard(card.id, "Done");
    expect(doneCard.column).toBe("Done");

    // 4. Scenario C: Teamwork WITH OpenSpec AND WITHOUT OpenSpec
    const osChangeDir = join(specRepoDir, "openspec", "changes", "e2e-change");
    mkdirSync(join(osChangeDir, "specs", "core"), { recursive: true });
    writeFileSync(join(osChangeDir, "proposal.md"), "# Proposal\n", "utf8");
    writeFileSync(join(osChangeDir, "design.md"), "# Design\n", "utf8");
    writeFileSync(join(osChangeDir, "tasks.md"), "- [ ] 1.1 Deliver\n", "utf8");
    writeFileSync(join(osChangeDir, "specs", "core", "spec.md"), "## Requirements\n", "utf8");

    const teamWithSpec = await teamwork.createRun({
      title: "Teamwork With OpenSpec",
      cwd: specRepoDir,
      specChangeId: "e2e-change",
    });
    expect(teamWithSpec.specProvider).toBe("openspec");
    for (const gate of teamWithSpec.gates) {
      teamwork.recordGate(teamWithSpec.id, gate.id, { passed: true, evidence: "ok" });
      await teamwork.advanceStage(teamWithSpec.id);
    }
    expect(teamwork.getRun(teamWithSpec.id)?.status).toBe("completed");

    const teamPlain = await teamwork.createRun({
      title: "Teamwork Spec-Free",
      cwd: plainRepoDir,
    });
    expect(teamPlain.specProvider).toBe("none");
    for (const gate of teamPlain.gates) {
      teamwork.recordGate(teamPlain.id, gate.id, { passed: true, evidence: "ok" });
      await teamwork.advanceStage(teamPlain.id);
    }
    expect(teamwork.getRun(teamPlain.id)?.status).toBe("completed");
    expect(existsSync(join(plainRepoDir, "openspec"))).toBe(false);

    // 5. Scenario D: Dual Live Push SSE Verification + Built Single-File SEP-1865 Cards
    const markerEvent = daemon.bus.publish({
      scope: "global",
      type: "e2e.dual_push_probe",
      payload: { probe: "dual-surface-sync" },
    });

    async function readUntil(res: Response, needle: string): Promise<string> {
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline && !buf.includes(needle)) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buf += decoder.decode(chunk.value, { stream: true });
      }
      return buf;
    }

    const [webStreamText, sidecarStreamText] = await Promise.all([
      readUntil(webSseRes, `"sequence":${markerEvent.sequence}`),
      readUntil(sidecarSseRes, `"sequence":${markerEvent.sequence}`),
    ]);
    expect(webStreamText).toContain("e2e.dual_push_probe");
    expect(sidecarStreamText).toContain("e2e.dual_push_probe");

    for (const cardFile of ["workflow-card.html", "kanban-card.html", "team-card.html"]) {
      const html = readFileSync(
        resolve(import.meta.dirname, "../../apps/web/dist-cards", cardFile),
        "utf8",
      );
      expect(html).toContain("ui/initialize");
      expect(html).toContain("<script");
    }
  }, 45_000);
});
