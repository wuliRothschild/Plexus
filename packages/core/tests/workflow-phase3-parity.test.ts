import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BusEventEnvelope } from "@plexus/protocol";
import { classifyRuntimeError } from "@plexus/protocol";
import { detectHostAllowsNonWorkspaceRead, detectHostPermissionPolicy } from "../src/config/host-permissions.js";
import { resolvePlexusPaths } from "../src/config/paths.js";
import { PlexusDaemon, computeDaemonBuildHash } from "../src/daemon/index.js";
import { SqliteJournalStore } from "../src/storage/index.js";
import { WorkflowRunService, resolveWorkflowSkills } from "../src/modes/workflow/index.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function writeRichAcpServerScript(
  dir: string,
  opts: {
    mode: "dsh" | "antigravity" | "flaky" | "external-read";
    stateFile?: string;
    externalFile?: string;
  },
): string {
  const scriptPath = join(dir, `mock-acp-${opts.mode}.mjs`);
  writeFileSync(
    scriptPath,
    `
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const mode = ${JSON.stringify(opts.mode)};
const stateFile = ${JSON.stringify(opts.stateFile ?? "")};
const externalFile = ${JSON.stringify(opts.externalFile ?? "")};
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const saveState = (st) => {
  const tmp = stateFile + "." + process.pid + "." + Math.random().toString(36).slice(2) + ".tmp";
  writeFileSync(tmp, JSON.stringify(st), "utf8");
  renameSync(tmp, stateFile);
};

let capturedSystemPrompt = "";
let setConfigCalls = [];
let setModelCalls = [];

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "mock-" + mode, version: "1.0.0" },
        ...(mode === "antigravity"
          ? { agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } }
          : mode === "flaky"
            ? { agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } }
            : {})
      }
    });
    return;
  }

  if (msg.method === "session/resume") {
    if (mode === "flaky" && stateFile) {
      const st = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : { step1: 0, step2: 0 };
      st.resumeCalls = (st.resumeCalls ?? 0) + 1;
      st.lastResumedSessionId = msg.params?.sessionId;
      saveState(st);
    }
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/close") {
    if (mode === "flaky" && stateFile) {
      const st = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : { step1: 0, step2: 0 };
      st.closeCalls = (st.closeCalls ?? 0) + 1;
      saveState(st);
    }
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/new") {
    const metaPrompt = msg.params?._meta?.antigravity?.systemPrompt?.append;
    if (typeof metaPrompt === "string") capturedSystemPrompt = metaPrompt;
    if (mode === "dsh") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "sess-dsh-1",
          configOptions: [
            {
              id: "model",
              category: "model",
              type: "select",
              currentValue: '["deepseek","deepseek-flash"]',
              options: [
                { value: '["deepseek","deepseek-flash"]', name: "deepseek-flash" },
                { value: '["custom-gateway","deepseek/deepseek-v4.1-flash"]', name: "deepseek-v4.1-flash" },
                { value: '["stepfun","step-5"]', name: "step-5" }
              ]
            },
            {
              id: "reasoning_effort",
              category: "thought_level",
              type: "select",
              currentValue: "high",
              options: [
                { value: "off", name: "Off" },
                { value: "low", name: "Low" },
                { value: "high", name: "High" },
                { value: "max", name: "Max" }
              ]
            },
            {
              id: "mode",
              category: "mode",
              type: "select",
              currentValue: "default",
              options: [
                { value: "default", name: "Default" },
                { value: "bypass", name: "Bypass" }
              ]
            }
          ]
        }
      });
      return;
    }
    if (mode === "antigravity") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "sess-agy-1",
          models: {
            availableModels: [
              { modelId: "gemini-4-hydrogen" },
              { modelId: "gemini-4-hydrogen-xhigh" }
            ]
          },
          configOptions: [
            {
              id: "model",
              category: "model",
              type: "select",
              currentValue: "gemini-4-neon",
              options: [
                { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" }
              ]
            },
            {
              id: "thought_level",
              category: "thought_level",
              type: "select",
              currentValue: "low",
              options: [
                { value: "low", name: "Low" },
                { value: "medium", name: "Medium" },
                { value: "high", name: "High" },
                { value: "xhigh", name: "Extra High" }
              ]
            }
          ]
        }
      });
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-" + mode } });
    return;
  }

  if (msg.method === "session/set_config_option") {
    setConfigCalls.push({ configId: msg.params?.configId, value: msg.params?.value });
    send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
    return;
  }

  if (msg.method === "session/set_model") {
    setModelCalls.push(msg.params?.modelId);
    send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
    return;
  }

  if (msg.method === "session/prompt") {
    const promptText = msg.params?.prompt?.[0]?.text ?? "";

    if (mode === "flaky") {
      const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : { step1: 0, step2: 0 };
      if (promptText.includes("STEP_TWO")) {
        state.step2 += 1;
        saveState(state);
        if (state.failStep2) {
          send({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32005, message: "getaddrinfo ENOTFOUND api.example.com" }
          });
          return;
        }
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "sess-flaky",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "step2-recovered" } }
          }
        });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        return;
      }
      state.step1 += 1;
      saveState(state);
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-flaky",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "step1-ok" } }
        }
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    if (mode === "external-read") {
      send({
        jsonrpc: "2.0",
        id: 951,
        method: "fs/read_text_file",
        params: { sessionId: "sess-external-read", path: externalFile }
      });
      const onReply = (replyLine) => {
        const r = JSON.parse(replyLine);
        if (r.id === 951) {
          rl.off("line", onReply);
          if (r.error) {
            send({ jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: r.error.message || "read failed" } });
            return;
          }
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "sess-external-read",
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: r.result?.content ?? "" } }
            }
          });
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        }
      };
      rl.on("line", onReply);
      return;
    }

    const out = {
      mode,
      capturedSystemPrompt: capturedSystemPrompt || promptText,
      setConfigCalls,
      setModelCalls
    };
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: mode === "dsh" ? "sess-dsh-1" : "sess-agy-1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(out) } }
      }
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
    "utf8",
  );
  return scriptPath;
}

describe("Workflow Parity: ACP Tuple+$Effort Routing, Deterministic Skills, ProviderPause+Resume & Approval Flow", () => {
  it("routes DSH JSON-tuple + $max effort, Antigravity hyphen effort, and deterministic skills across harnesses", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "plexus-parity-home-"));
    const repoDir = mkdtempSync(join(tmpdir(), "plexus-parity-repo-"));
    cleanups.push(() => {
      rmSync(homeDir, { recursive: true, force: true });
      rmSync(repoDir, { recursive: true, force: true });
    });

    mkdirSync(join(repoDir, ".agents", "skills", "clinical-audit"), { recursive: true });
    writeFileSync(
      join(repoDir, ".agents", "skills", "clinical-audit", "SKILL.md"),
      `---\nname: clinical-audit\ndescription: Clinical audit rules\n---\nAlways check sample sizes.`,
      "utf8",
    );
    mkdirSync(join(repoDir, "skillsarchive", "OmicOS", ".agents", "中文", "agents"), {
      recursive: true,
    });
    writeFileSync(
      join(repoDir, "skillsarchive", "OmicOS", ".agents", "中文", "agents", "survey_epidemiology_analyst.md"),
      `# Survey Epi Analyst\nVerify complex survey weights.`,
      "utf8",
    );

    const resolvedSkills = resolveWorkflowSkills(
      ["/clinical-audit", "survey_epidemiology_analyst"],
      repoDir,
      { USERPROFILE: homeDir, HOME: homeDir },
    );
    expect(resolvedSkills).toHaveLength(2);
    expect(() =>
      resolveWorkflowSkills(["definitely-missing-skill-404"], repoDir, {
        USERPROFILE: homeDir,
        HOME: homeDir,
      }),
    ).toThrow(/not found/i);

    const dshScript = writeRichAcpServerScript(repoDir, { mode: "dsh" });
    const agyScript = writeRichAcpServerScript(repoDir, { mode: "antigravity" });

    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: homeDir, cwd: repoDir }),
      port: 0,
      enableLock: false,
    });
    cleanups.push(() => daemon.stop());

    daemon.harnesses.upsert({
      id: "dsh",
      displayName: "DSH",
      transport: "acp-stdio",
      command: process.execPath,
      args: [dshScript],
      modelInjection: { mode: "none" },
      permissionPolicy: "full-auto",
      advertiseFsWrite: false,
      injectPlexusMcp: false,
      enabled: true,
      defaultForExternalModels: true,
    });
    daemon.harnesses.upsert({
      id: "antigravity",
      displayName: "Antigravity",
      transport: "acp-stdio",
      command: process.execPath,
      args: [agyScript],
      modelInjection: { mode: "none" },
      permissionPolicy: "full-auto",
      advertiseFsWrite: false,
      injectPlexusMcp: false,
      enabled: true,
      defaultForExternalModels: false,
    });
    await daemon.syncConfiguredHarnesses();

    const workflows = new WorkflowRunService(daemon);
    workflows.registerRoutes(daemon);
    await daemon.start();

    const launched = await workflows.launch({
      cwd: repoDir,
      name: "Model & Skill Parity",
      confirmed: true,
      permissionPolicy: "full-auto",
      scriptText: `
        phase("并行验证");
        const coder = agent("编码代理", {
          model: "dsh:custom-gateway/deepseek/deepseek-v4.1-flash$max",
          skills: ["/clinical-audit"]
        });
        const arch = agent("架构代理", {
          model: "antigravity/gemini-4-hydrogen-xhigh",
          skills: ["survey_epidemiology_analyst"]
        });
        const [a, b] = await Promise.all([
          coder.ask("RUN_DSH"),
          arch.ask("RUN_AGY")
        ]);
        return { dsh: JSON.parse(a), agy: JSON.parse(b) };
      `,
    });

    const settlement = await launched.settled;
    expect(settlement.status).toBe("completed");
    if (settlement.status !== "completed") {
      throw new Error(`Expected completed settlement, got ${settlement.status}`);
    }

    const res = settlement.artifact as {
      dsh: {
        capturedSystemPrompt: string;
        setConfigCalls: Array<{ configId: string; value: string }>;
      };
      agy: {
        capturedSystemPrompt: string;
        setConfigCalls: Array<{ configId: string; value: string }>;
        setModelCalls: string[];
      };
    };

    expect(res.dsh.setConfigCalls).toContainEqual({
      configId: "model",
      value: '["custom-gateway","deepseek/deepseek-v4.1-flash"]',
    });
    expect(res.dsh.setConfigCalls).toContainEqual({
      configId: "reasoning_effort",
      value: "max",
    });
    expect(res.dsh.setConfigCalls).toContainEqual({
      configId: "mode",
      value: "bypass",
    });
    expect(res.dsh.capturedSystemPrompt).toContain("# Mandatory Skills (Preloaded)");
    expect(res.dsh.capturedSystemPrompt).toContain("Always check sample sizes.");

    expect(res.agy.setModelCalls).toContain("gemini-4-hydrogen-xhigh");
    expect(res.agy.setConfigCalls).toContainEqual({
      configId: "thought_level",
      value: "xhigh",
    });
    expect(res.agy.capturedSystemPrompt).toContain("Verify complex survey weights.");
  });

  it("pauses cleanly as stopped(provider) on network disconnect and resumes losslessly without repeating finished steps", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "plexus-pause-home-"));
    const repoDir = mkdtempSync(join(tmpdir(), "plexus-pause-repo-"));
    cleanups.push(() => {
      rmSync(homeDir, { recursive: true, force: true });
      rmSync(repoDir, { recursive: true, force: true });
    });

    const stateFile = join(repoDir, "flaky-state.json");
    writeFileSync(
      stateFile,
      JSON.stringify({ step1: 0, step2: 0, failStep2: true, resumeCalls: 0, closeCalls: 0 }),
      "utf8",
    );
    const flakyScript = writeRichAcpServerScript(repoDir, { mode: "flaky", stateFile });

    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: homeDir, cwd: repoDir }),
      port: 0,
      enableLock: false,
    });
    cleanups.push(() => daemon.stop());

    daemon.harnesses.upsert({
      id: "dsh",
      displayName: "DSH",
      transport: "acp-stdio",
      command: process.execPath,
      args: [flakyScript],
      modelInjection: { mode: "none" },
      permissionPolicy: "full-auto",
      advertiseFsWrite: false,
      injectPlexusMcp: false,
      enabled: true,
      defaultForExternalModels: true,
    });
    await daemon.syncConfiguredHarnesses();

    const workflows = new WorkflowRunService(daemon);
    workflows.registerRoutes(daemon);
    await daemon.start();

    const launched = await workflows.launch({
      cwd: repoDir,
      name: "Network Auto-Pause & Resume",
      confirmed: true,
      subagentModel: "dsh/default",
      scriptText: `
        phase("阶段一");
        const w1 = agent("step1-agent");
        const r1 = await w1.ask("STEP_ONE");
        phase("阶段二");
        const w2 = agent("step2-agent");
        const r2 = await w2.ask("STEP_TWO");
        return { r1, r2 };
      `,
    });

    const firstSettle = await launched.settled;
    expect(firstSettle.status).toBe("stopped");
    if (firstSettle.status === "stopped") {
      expect(firstSettle.reason).toBe("provider");
      expect(firstSettle.error?.message).toContain("ENOTFOUND");
    }

    // Wait briefly for async dispose -> session/close to finish flushing stateFile before toggling failStep2
    for (let i = 0; i < 40; i += 1) {
      const snap = JSON.parse(readFileSync(stateFile, "utf8")) as { closeCalls?: number };
      if ((snap.closeCalls ?? 0) >= 1) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    // Heal network & resume
    const curState = JSON.parse(readFileSync(stateFile, "utf8")) as {
      step1: number;
      step2: number;
      failStep2: boolean;
    };
    writeFileSync(stateFile, JSON.stringify({ ...curState, failStep2: false }), "utf8");

    const resumed = await workflows.resume(launched.runId);
    expect(resumed.ok).toBe(true);
    if (!resumed.ok) throw new Error(resumed.message);

    const secondSettle = await resumed.handle.settled;
    expect(secondSettle.status).toBe("completed");
    if (secondSettle.status === "completed") {
      expect(secondSettle.artifact).toEqual({ r1: "step1-ok", r2: "step2-recovered" });
    }

    const finalState = JSON.parse(readFileSync(stateFile, "utf8")) as {
      step1: number;
      step2: number;
      resumeCalls: number;
      closeCalls: number;
      lastResumedSessionId?: string;
    };
    expect(finalState.step1).toBe(1);
    expect(finalState.step2).toBe(2);
    expect(finalState.resumeCalls).toBeGreaterThanOrEqual(1);
    expect(finalState.closeCalls).toBeGreaterThanOrEqual(1);
    expect(finalState.lastResumedSessionId).toBe("sess-flaky");
    const runSessions = daemon.sessions.list({ scopeId: `run:${launched.runId}` });
    expect(runSessions.some((s) => s.nativeSessionId === "sess-flaky")).toBe(true);
  });

  it("reads host TURBO permission preset read-only, allows external read only under full-auto, and handles prepare approvals & hole decisions", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "plexus-appr-home-"));
    const repoDir = mkdtempSync(join(tmpdir(), "plexus-appr-repo-"));
    const outsideDir = mkdtempSync(join(tmpdir(), "plexus-appr-outside-"));
    cleanups.push(() => {
      rmSync(homeDir, { recursive: true, force: true });
      rmSync(repoDir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    });

    const cfgDir = join(homeDir, ".gemini", "config");
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(
      join(cfgDir, "config.json"),
      JSON.stringify({
        userSettings: {
          permissionPreset: "AGENT_PERMISSION_PRESET_TURBO",
          autoExecutionPolicy: "CASCADE_COMMANDS_AUTO_EXECUTION_EAGER",
          nonWorkspaceFileAccessPolicy: "AGENT_SETTING_POLICY_ALLOW",
        },
      }),
      "utf8",
    );
    expect(detectHostPermissionPolicy({}, homeDir)).toBe("full-auto");
    expect(detectHostAllowsNonWorkspaceRead({}, homeDir)).toBe(true);

    const externalFile = join(outsideDir, "shared-data.csv");
    writeFileSync(externalFile, "id,val\n1,42\n", "utf8");
    const extReadScript = writeRichAcpServerScript(repoDir, {
      mode: "external-read",
      externalFile,
    });

    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: homeDir, cwd: repoDir }),
      port: 0,
      enableLock: false,
    });
    cleanups.push(() => daemon.stop());

    daemon.harnesses.upsert({
      id: "dsh",
      displayName: "DSH",
      transport: "acp-stdio",
      command: process.execPath,
      args: [extReadScript],
      modelInjection: { mode: "none" },
      permissionPolicy: "auto-edit",
      advertiseFsWrite: false,
      injectPlexusMcp: false,
      enabled: true,
      defaultForExternalModels: true,
    });
    await daemon.syncConfiguredHarnesses();

    // Auto-edit must still block external path reads, while explicit full-auto permits them.
    const adapter = daemon.getAdapter("dsh")!;
    await adapter.runtime.spawnSession({
      sessionId: "sess-restrict",
      cwd: repoDir,
      modelTarget: { harnessId: "dsh", providerId: "dsh", modelId: "default" },
      permissionPolicy: "auto-edit",
    });
    const restrictedOut = await adapter.runtime.sendTurn({
      sessionId: "sess-restrict",
      prompt: "READ",
    });
    expect(restrictedOut.status).toBe("failed");

    await adapter.runtime.spawnSession({
      sessionId: "sess-turbo",
      cwd: repoDir,
      modelTarget: { harnessId: "dsh", providerId: "dsh", modelId: "default" },
      permissionPolicy: "full-auto",
    });
    const turboOut = await adapter.runtime.sendTurn({
      sessionId: "sess-turbo",
      prompt: "READ",
    });
    expect(turboOut.status).toBe("completed");
    expect(turboOut.text).toContain("id,val");

    const workflows = new WorkflowRunService(daemon);
    workflows.registerRoutes(daemon);
    const conn = await daemon.start();

    const busEvents: BusEventEnvelope[] = [];
    const unsub = daemon.bus.subscribe((ev) => busEvents.push(ev));
    cleanups.push(() => unsub());

    // Prepare -> Live Pending Approval -> Approve -> Launches run -> Hole Decision event
    const prepRes = await fetch(`${conn.url}/api/workflows/prepare`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${conn.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        cwd: repoDir,
        name: "Approval & Hole Flow",
        parentSessionId: "conv-main-999",
        permissionPolicy: "full-auto",
        scriptText: `
          phase("前段");
          const s = agent("scout", { model: "dsh/default" });
          const first = await s.ask("PING");
          const dec = await hole<string>("stage_gate", "请审阅结果");
          return { first, dec };
        `,
      }),
    });
    expect(prepRes.status).toBe(200);
    const prepJson = (await prepRes.json()) as { approvalId?: string; prepared: { ok: boolean } };
    expect(prepJson.prepared.ok).toBe(true);
    expect(prepJson.approvalId).toBeTruthy();
    expect(busEvents.some((e) => e.type === "workflow.approval_pending")).toBe(true);

    const listRes = await fetch(`${conn.url}/api/workflows/pending-approvals`, {
      headers: { Authorization: `Bearer ${conn.token}` },
    });
    const listJson = (await listRes.json()) as { approvals: Array<{ approvalId: string }> };
    expect(listJson.approvals.some((a) => a.approvalId === prepJson.approvalId)).toBe(true);

    const approveRes = await fetch(
      `${conn.url}/api/workflows/pending-approvals/${encodeURIComponent(prepJson.approvalId!)}/approve`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${conn.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ maxConcurrency: 2 }),
      },
    );
    expect(approveRes.status).toBe(202);
    const { runId } = (await approveRes.json()) as { runId: string };
    expect(runId).toBeTruthy();

    // Wait until workflow reaches the hole
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !busEvents.some((e) => e.type === "workflow.hole-reached")) {
      await new Promise((r) => setTimeout(r, 30));
    }
    const holeEvt = busEvents.find((e) => e.type === "workflow.hole-reached");
    expect(holeEvt?.payload?.parentSessionId).toBe("conv-main-999");
    const holeSiteId = String(
      (holeEvt?.payload?.event as { instance?: { siteId?: string } } | undefined)?.instance
        ?.siteId ??
        holeEvt?.payload?.siteId ??
        "",
    );
    expect(holeSiteId).toBeTruthy();

    // Push human-language hole decision against the actual waiting hole siteId
    const decRes = await fetch(
      `${conn.url}/api/workflows/${encodeURIComponent(runId)}/holes/${encodeURIComponent(holeSiteId)}/decision`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${conn.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ decision: "选择主路径 A 继续执行" }),
      },
    );
    expect(decRes.status).toBe(200);
    const decEvt = busEvents.find((e) => e.type === "workflow.hole_decision");
    expect(decEvt?.payload).toMatchObject({
      runId,
      siteId: holeSiteId,
      decision: "选择主路径 A 继续执行",
      parentSessionId: "conv-main-999",
    });

    await workflows.stop(runId, "user");
  });

  it("skips hidden non-skill dirs and encrypted/binary markdown blobs and resolves ancestor skillsarchive by locale or explicit subpath", () => {
    const homeDir = mkdtempSync(join(tmpdir(), "plexus-skill-home-"));
    const rootDir = mkdtempSync(join(tmpdir(), "plexus-skill-root-"));
    cleanups.push(() => {
      rmSync(homeDir, { recursive: true, force: true });
      rmSync(rootDir, { recursive: true, force: true });
    });

    const hiddenEncryptedDir = join(rootDir, "skillsarchive", ".encrypted");
    const binaryDir = join(rootDir, "skillsarchive", "00_binary");
    const origAgentsDir = join(rootDir, "skillsarchive", "valid", ".agents", "原版", "agents");
    const zhAgentsDir = join(rootDir, "skillsarchive", "valid", ".agents", "中文", "agents");
    const nestedCwd = join(rootDir, "sub", "project");

    mkdirSync(hiddenEncryptedDir, { recursive: true });
    mkdirSync(binaryDir, { recursive: true });
    mkdirSync(origAgentsDir, { recursive: true });
    mkdirSync(zhAgentsDir, { recursive: true });
    mkdirSync(nestedCwd, { recursive: true });

    // Hidden directory with plaintext spoof and unhidden directory with binary OCE1/NUL payload
    writeFileSync(join(hiddenEncryptedDir, "foo.md"), "---\nname: foo\n---\nHIDDEN_BAD", "utf8");
    writeFileSync(
      join(binaryDir, "foo.md"),
      Buffer.from([0x4f, 0x43, 0x45, 0x31, 0x00, 0xff, 0xfe]),
    );
    writeFileSync(
      join(origAgentsDir, "foo.md"),
      "---\nname: foo\ndescription: Original English skill\n---\nUse English original clinical guidance.",
      "utf8",
    );
    writeFileSync(
      join(zhAgentsDir, "foo.md"),
      "---\nname: foo\ndescription: Valid UTF-8 zh skill\n---\nUse Chinese clinical guidance.",
      "utf8",
    );

    const resolvedZh = resolveWorkflowSkills(["foo"], nestedCwd, {
      USERPROFILE: homeDir,
      HOME: homeDir,
      LANG: "zh_CN.UTF-8",
    });
    expect(resolvedZh).toHaveLength(1);
    expect(resolvedZh[0]!.filePath).toBe(join(zhAgentsDir, "foo.md"));
    expect(resolvedZh[0]!.content).toContain("Use Chinese clinical guidance.");
    expect(resolvedZh[0]!.content).not.toContain("HIDDEN_BAD");

    const resolvedEn = resolveWorkflowSkills(["foo"], nestedCwd, {
      USERPROFILE: homeDir,
      HOME: homeDir,
      LANG: "en_US.UTF-8",
    });
    expect(resolvedEn).toHaveLength(1);
    expect(resolvedEn[0]!.filePath).toBe(join(origAgentsDir, "foo.md"));
    expect(resolvedEn[0]!.content).toContain("Use English original clinical guidance.");

    const resolvedExplicit = resolveWorkflowSkills(
      ["valid/.agents/中文/agents/foo.md"],
      nestedCwd,
      {
        USERPROFILE: homeDir,
        HOME: homeDir,
        LANG: "en_US.UTF-8",
      },
    );
    expect(resolvedExplicit).toHaveLength(1);
    expect(resolvedExplicit[0]!.filePath).toBe(join(zhAgentsDir, "foo.md"));
  });

  it("uses post-switch ACP configOptions for $effort, fails loudly on unsupported effort, and rejects mismatched $effort pre-flight in prepare", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "plexus-eff-home-"));
    const repoDir = mkdtempSync(join(tmpdir(), "plexus-eff-repo-"));
    cleanups.push(() => {
      rmSync(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const acpScript = join(repoDir, "mock-acp-switched-effort.mjs");
    writeFileSync(
      acpScript,
      `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");

let currentModel = '["deepseek","deepseek-flash"]';
let setConfigCalls = [];

function buildConfigOptions() {
  const effortOpts =
    currentModel === '["custom-gateway","deepseek/deepseek-v4.1-flash"]'
      ? [
          { value: "off", name: "Off" },
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
          { value: "max", name: "Max" }
        ]
      : [
          { value: "off", name: "Off" },
          { value: "low", name: "Low" }
        ];
  return [
    {
      id: "model",
      category: "model",
      type: "select",
      currentValue: currentModel,
      options: [
        { value: '["deepseek","deepseek-flash"]', name: "deepseek-flash" },
        { value: '["custom-gateway","deepseek/deepseek-v4.1-flash"]', name: "deepseek-v4.1-flash" },
        { value: '["other","model-no-max"]', name: "model-no-max" }
      ]
    },
    {
      id: "reasoning_effort",
      category: "thought_level",
      type: "select",
      currentValue: "low",
      options: effortOpts
    }
  ];
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "mock-switch", version: "1.0.0" } } });
    return;
  }
  if (msg.method === "session/new") {
    currentModel = '["deepseek","deepseek-flash"]';
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-sw-1", configOptions: buildConfigOptions() } });
    return;
  }
  if (msg.method === "session/set_config_option") {
    setConfigCalls.push({ configId: msg.params?.configId, value: msg.params?.value });
    if (msg.params?.configId === "model") {
      currentModel = msg.params.value;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: buildConfigOptions() } });
    return;
  }
  if (msg.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-sw-1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify({ setConfigCalls }) } }
      }
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf8",
    );

    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: homeDir, cwd: repoDir }),
      port: 0,
      enableLock: false,
    });
    cleanups.push(() => daemon.stop());
    await daemon.start();

    daemon.providers.upsert({
      id: "custom-gateway",
      displayName: "CommandCode",
      protocol: "openai",
      baseUrl: "http://127.0.0.1:9",
      defaultModel: "deepseek/deepseek-v4.1-flash",
      models: [
        {
          id: "deepseek/deepseek-v4.1-flash",
          enabled: true,
          vision: false,
          reasoningLevels: ["low", "high", "max"],
        },
      ],
      vision: false,
    });
    daemon.providers.upsert({
      id: "other",
      displayName: "Limited",
      protocol: "openai",
      baseUrl: "http://127.0.0.1:9",
      defaultModel: "model-no-max",
      models: [
        {
          id: "model-no-max",
          enabled: true,
          vision: false,
          reasoningLevels: ["off", "low"],
        },
      ],
      vision: false,
    });

    daemon.harnesses.upsert({
      id: "dsh",
      displayName: "DSH",
      transport: "acp-stdio",
      command: process.execPath,
      args: [acpScript],
      modelInjection: { mode: "none" },
      permissionPolicy: "auto-edit",
      advertiseFsWrite: false,
      injectPlexusMcp: false,
      enabled: true,
      defaultForExternalModels: true,
    });
    await daemon.syncConfiguredHarnesses();

    const adapter = daemon.getAdapter("dsh")!;
    // Even though session/new default model does NOT expose "max", switching model returns refreshed configOptions WITH "max".
    await adapter.runtime.spawnSession({
      sessionId: "sess-ok-max",
      cwd: repoDir,
      modelTarget: {
        harnessId: "dsh",
        providerId: "custom-gateway",
        modelId: "deepseek/deepseek-v4.1-flash",
        thinking: { mode: "effort", effort: "max" },
      },
    });
    const okOut = await adapter.runtime.sendTurn({ sessionId: "sess-ok-max", prompt: "ping" });
    expect(okOut.status).toBe("completed");
    const parsedOk = JSON.parse(okOut.text ?? "{}");
    expect(parsedOk.setConfigCalls).toEqual(
      expect.arrayContaining([
        { configId: "model", value: '["custom-gateway","deepseek/deepseek-v4.1-flash"]' },
        { configId: "reasoning_effort", value: "max" },
      ]),
    );

    // Switching to model-no-max whose refreshed configOptions only allows off/low MUST throw loudly instead of swallowing/downgrading.
    await expect(
      adapter.runtime.spawnSession({
        sessionId: "sess-bad-max",
        cwd: repoDir,
        modelTarget: {
          harnessId: "dsh",
          providerId: "other",
          modelId: "model-no-max",
          thinking: { mode: "effort", effort: "max" },
        },
      }),
    ).rejects.toThrow(/max/i);

    const workflows = new WorkflowRunService(daemon);
    workflows.registerRoutes(daemon);

    // Prepare must reject unsupported $effort pre-flight with 9011 diagnostic and save no approval.
    const badPrep = await workflows.prepare({
      cwd: repoDir,
      scriptText: 'phase("P");\nconst w = agent("w", { model: "dsh:other/model-no-max$max" });\nreturn await w.ask("hi");',
    });
    expect(badPrep.ok).toBe(false);
    expect(badPrep.diagnostics.some((d) => d.code === 9011 && d.message.includes("max"))).toBe(true);
    expect(workflows.listPendingApprovals()).toHaveLength(0);

    const goodPrep = await workflows.prepare({
      cwd: repoDir,
      scriptText: 'phase("P");\nconst w = agent("w", { model: "dsh:custom-gateway/deepseek/deepseek-v4.1-flash$max" });\nreturn await w.ask("hi");',
    });
    expect(goodPrep.ok).toBe(true);
    expect(goodPrep.diagnostics).toHaveLength(0);

    // Direct launch (bypassing prepare) targeting unsupported $effort throws if uncompiled,
    // and stops cleanly as stopped(provider) when runtime catalog rejects a pre-prepared script.
    await expect(
      workflows.launch({
        cwd: repoDir,
        name: "Direct Bad Effort",
        scriptText: 'phase("P");\nconst w = agent("w", { model: "dsh:other/model-no-max$max" });\nreturn await w.ask("hi");',
        confirmed: true,
      }),
    ).rejects.toThrow(/max/i);

    daemon.providers.upsert({
      id: "custom-gateway",
      displayName: "CommandCode",
      protocol: "openai",
      baseUrl: "http://127.0.0.1:9",
      defaultModel: "deepseek/deepseek-v4.1-flash",
      models: [
        {
          id: "deepseek/deepseek-v4.1-flash",
          enabled: true,
          vision: false,
          reasoningLevels: ["low"],
        },
      ],
      vision: false,
    });
    const directBad = await workflows.launch({
      cwd: repoDir,
      name: "Runtime Bad Effort",
      prepared: goodPrep,
      confirmed: true,
    });
    const stopDeadline = Date.now() + 5000;
    while (Date.now() < stopDeadline) {
      const snap = workflows.getLiveRunState(directBad.runId) ?? workflows.projectColdRunState(directBad.runId);
      if (snap?.status === "stopped" || snap?.status === "errored") break;
      await new Promise((r) => setTimeout(r, 30));
    }
    const stoppedSnap = workflows.getLiveRunState(directBad.runId) ?? workflows.projectColdRunState(directBad.runId);
    expect(stoppedSnap?.status).toBe("stopped");
    expect(stoppedSnap?.stopReason).toBe("provider");
  });

  it("exposes buildHash health & idle-guarded shutdown, persists SQLite approvals, and cascades workflow run deletion", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "plexus-del-home-"));
    const repoDir = mkdtempSync(join(tmpdir(), "plexus-del-repo-"));
    cleanups.push(() => {
      rmSync(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const paths = resolvePlexusPaths({ plexusHome: homeDir, cwd: repoDir });
    const daemon1 = new PlexusDaemon({
      paths,
      port: 0,
      enableLock: false,
      buildHash: computeDaemonBuildHash(repoDir),
    });
    let daemon1Stopped = false;
    cleanups.push(async () => {
      if (!daemon1Stopped) await daemon1.stop();
    });
    const wf1 = new WorkflowRunService(daemon1);
    wf1.registerRoutes(daemon1);
    const conn1 = await daemon1.start();

    const holeScript = [
      'phase("S1");',
      'const h = await hole<string>("WaitPoint", "Wait here");',
      "return h;",
    ].join("\n");

    const prepRes = await fetch(`${conn1.url}/api/workflows/prepare`, {
      method: "POST",
      headers: { Authorization: `Bearer ${conn1.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: repoDir, name: "Persisted Approval", scriptText: holeScript }),
    });
    expect(prepRes.status).toBe(200);
    const prepBody = (await prepRes.json()) as { approvalId?: string; prepared: { ok: boolean; diagnostics?: unknown[] } };
    expect(prepBody.prepared.ok).toBe(true);
    const approvalId = prepBody.approvalId!;
    expect(approvalId).toMatch(/^appr_/);

    // Restart daemon against same SQLite DB and verify pending approval survived
    await daemon1.stop();
    daemon1Stopped = true;

    const daemon2 = new PlexusDaemon({
      paths,
      port: 0,
      enableLock: false,
      buildHash: "test-build-hash-v2",
    });
    cleanups.push(() => daemon2.stop());
    const wf2 = new WorkflowRunService(daemon2);
    wf2.registerRoutes(daemon2);
    const conn2 = await daemon2.start();

    const listAppr = await fetch(`${conn2.url}/api/workflows/pending-approvals`, {
      headers: { Authorization: `Bearer ${conn2.token}` },
    });
    expect(listAppr.status).toBe(200);
    const apprJson = (await listAppr.json()) as { approvals: Array<{ approvalId: string }> };
    expect(apprJson.approvals.some((a) => a.approvalId === approvalId)).toBe(true);

    const busEvents: BusEventEnvelope[] = [];
    const unsub = daemon2.bus.subscribe((ev) => busEvents.push(ev));
    cleanups.push(() => unsub());

    // Approve & launch a waiting run
    const approveRes = await fetch(
      `${conn2.url}/api/workflows/pending-approvals/${encodeURIComponent(approvalId)}/approve`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${conn2.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      },
    );
    expect(approveRes.status).toBe(202);
    const { runId } = (await approveRes.json()) as { runId: string };

    // Wait for active hole state
    const activeDeadline = Date.now() + 5000;
    while (Date.now() < activeDeadline) {
      const snap = wf2.getLiveRunState(runId) ?? wf2.projectColdRunState(runId);
      if ((snap?.holes ?? []).some((h) => h.state === "waiting")) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    // Verify /api/health telemetry & 409 conflict on /api/shutdown?ifIdle=1 while run is active
    const healthRes = await fetch(`${conn2.url}/api/health`, {
      headers: { Authorization: `Bearer ${conn2.token}` },
    });
    const healthJson = (await healthRes.json()) as { ok: boolean; buildHash: string; pid: number; activeRuns: number };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.buildHash).toBe("test-build-hash-v2");
    expect(healthJson.pid).toBe(process.pid);
    expect(healthJson.activeRuns).toBeGreaterThanOrEqual(1);

    const busyShutdown = await fetch(`${conn2.url}/api/shutdown?ifIdle=1`, {
      method: "POST",
      headers: { Authorization: `Bearer ${conn2.token}` },
    });
    expect(busyShutdown.status).toBe(409);

    // Add a scoped interaction so we can assert cascade cleanup
    daemon2.interactions.raise({
      interactionId: "int-cascade-test",
      scope: `run:${runId}`,
      sourceKind: "workflow_ask",
      sessionId: `wf_${runId}_s1`,
      title: "Cascade test",
      prompt: "Confirm?",
    });

    // DELETE running workflow -> stops cleanly, cascades SQLite, emits workflow.deleted
    const delRes = await fetch(`${conn2.url}/api/workflows/${encodeURIComponent(runId)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${conn2.token}` },
    });
    expect(delRes.status).toBe(200);
    expect(wf2.listRuns()).toHaveLength(0);
    expect(busEvents.some((e) => e.type === "workflow.deleted" && (e.payload as { runId?: string }).runId === runId)).toBe(true);

    const afterDelGet = await fetch(`${conn2.url}/api/workflows/${encodeURIComponent(runId)}`, {
      headers: { Authorization: `Bearer ${conn2.token}` },
    });
    expect(afterDelGet.status).toBe(404);

    // Check SQLite cascade directly
    const journal = new SqliteJournalStore(daemon2.db);
    expect(journal.getRun(runId)).toBeUndefined();
    expect(daemon2.interactions.get("int-cascade-test")).toBeUndefined();

    // Now idle -> health reports activeRuns === 0 and shutdown?ifIdle=1 returns 200
    const idleHealth = (await (
      await fetch(`${conn2.url}/api/health`, { headers: { Authorization: `Bearer ${conn2.token}` } })
    ).json()) as { activeRuns: number };
    expect(idleHealth.activeRuns).toBe(0);

    let shutdownCalled = false;
    daemon2.setShutdownHandler(async () => {
      shutdownCalled = true;
    });
    const idleShutdown = await fetch(`${conn2.url}/api/shutdown?ifIdle=1`, {
      method: "POST",
      headers: { Authorization: `Bearer ${conn2.token}` },
    });
    expect(idleShutdown.status).toBe(200);
    const shutDeadline = Date.now() + 300;
    while (!shutdownCalled && Date.now() < shutDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(shutdownCalled).toBe(true);
  });

  it("pauses and resumes active runs cleanly and continues errored runs via POST /api/workflows/:id/amend omitting scriptText", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "plexus-t38-home-"));
    const repoDir = mkdtempSync(join(tmpdir(), "plexus-t38-repo-"));
    cleanups.push(() => {
      rmSync(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const stateFile = join(repoDir, "acp-state.json");
    const counterFile = join(repoDir, "world-counter.txt");
    writeFileSync(stateFile, JSON.stringify({ failOnce: true }), "utf8");

    const counterScript = join(repoDir, "count.mjs");
    writeFileSync(
      counterScript,
      `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(counterFile)}, "tick\\n", "utf8");
process.stdout.write("counted");
`,
      "utf8",
    );

    const acpScript = join(repoDir, "mock-acp-amend.mjs");
    writeFileSync(
      acpScript,
      `import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const statePath = ${JSON.stringify(stateFile)};
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "mock-t38", version: "1.0.0" } } });
    return;
  }
  if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "sess-t38",
        configOptions: [
          {
            id: "model",
            category: "model",
            type: "select",
            currentValue: '["p38","m1"]',
            options: [{ value: '["p38","m1"]', name: "m1" }]
          },
          {
            id: "reasoning_effort",
            category: "thought_level",
            type: "select",
            currentValue: "max",
            options: [{ value: "low", name: "Low" }, { value: "max", name: "Max" }]
          }
        ]
      }
    });
    return;
  }
  if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.method === "session/prompt") {
    const st = JSON.parse(readFileSync(statePath, "utf8"));
    if (st.failOnce) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Simulated invalid params error" } });
      return;
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-t38",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "recovered-ok" } }
      }
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf8",
    );

    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: homeDir, cwd: repoDir }),
      port: 0,
      enableLock: false,
    });
    cleanups.push(() => daemon.stop());
    const wf = new WorkflowRunService(daemon);
    wf.registerRoutes(daemon);
    const conn = await daemon.start();

    daemon.providers.upsert({
      id: "p38",
      displayName: "P38",
      protocol: "openai",
      baseUrl: "http://127.0.0.1:9",
      defaultModel: "m1",
      models: [{ id: "m1", enabled: true, vision: false, reasoningLevels: ["low", "max"] }],
      vision: false,
    });
    daemon.harnesses.upsert({
      id: "dsh",
      displayName: "DSH",
      transport: "acp-stdio",
      command: process.execPath,
      args: [acpScript],
      modelInjection: { mode: "none" },
      permissionPolicy: "full-auto",
      advertiseFsWrite: false,
      injectPlexusMcp: false,
      enabled: true,
      defaultForExternalModels: true,
    });
    await daemon.syncConfiguredHarnesses();

    // 1. Pause & in-place resume on a live hole-waiting run
    const waitScript = [
      'phase("Wait");',
      'const h = await hole<string>("WaitPause", "Hold");',
      "return h;",
    ].join("\n");
    const waitLaunch = await wf.launch({
      cwd: repoDir,
      name: "Pause Resume Test",
      scriptText: waitScript,
      confirmed: true,
    });
    const waitHoleDeadline = Date.now() + 5000;
    while (Date.now() < waitHoleDeadline) {
      const snap = wf.getLiveRunState(waitLaunch.runId);
      if ((snap?.holes ?? []).some((h) => h.state === "waiting")) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    const stopRes = await fetch(`${conn.url}/api/workflows/${encodeURIComponent(waitLaunch.runId)}/stop`, {
      method: "POST",
      headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "user" }),
    });
    expect(stopRes.status).toBe(200);
    expect(await stopRes.json()).toEqual({
      stopped: true,
      reason: "user",
      stopSource: "http:unknown",
    });
    expect(daemon.journal.getRun(waitLaunch.runId)).toMatchObject({
      status: "stopped",
      stopReason: "user",
    });

    const resumeRes = await fetch(`${conn.url}/api/workflows/${encodeURIComponent(waitLaunch.runId)}/resume`, {
      method: "POST",
      headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(resumeRes.status).toBe(202);
    expect(await resumeRes.json()).toEqual({ ok: true, runId: waitLaunch.runId });

    // Cleanly pause it again before Part 2
    const resumeDeadline = Date.now() + 5000;
    while (Date.now() < resumeDeadline) {
      const snap = wf.getLiveRunState(waitLaunch.runId);
      if ((snap?.holes ?? []).some((h) => h.state === "waiting")) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    await wf.stop(waitLaunch.runId, "user");

    // 2. Continue an errored run via POST /api/workflows/:id/amend omitting scriptText
    const errScript = [
      'phase("Prep");',
      `await world.run("node", [${JSON.stringify(counterScript)}]);`,
      'phase("Exec");',
      'const w = agent("worker", { model: "dsh:p38/m1$max" });',
      'const reply = await w.ask<string>("STEP");',
      "return reply;",
    ].join("\n");

    const errLaunch = await wf.launch({
      cwd: repoDir,
      name: "Errored Continue Test",
      scriptText: errScript,
      subagentModel: "dsh:p38/m1$max",
      confirmed: true,
    });
    const errDeadline = Date.now() + 8000;
    while (Date.now() < errDeadline) {
      const rec = daemon.journal.getRun(errLaunch.runId);
      if (rec?.status === "errored" || rec?.status === "completed" || rec?.status === "stopped") break;
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(daemon.journal.getRun(errLaunch.runId)?.status).toBe("errored");
    expect(readFileSync(counterFile, "utf8").trim().split(/\r?\n/)).toHaveLength(1);

    // Clear simulated failure and invoke POST /api/workflows/:id/amend with empty JSON body
    writeFileSync(stateFile, JSON.stringify({ failOnce: false }), "utf8");
    const amendRes = await fetch(
      `${conn.url}/api/workflows/${encodeURIComponent(errLaunch.runId)}/amend`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
        body: "{}",
      },
    );
    expect(amendRes.status).toBe(202);
    const amendJson = (await amendRes.json()) as { runId: string; resumedFrom: string };
    expect(amendJson.resumedFrom).toBe(errLaunch.runId);
    expect(amendJson.runId).toMatch(/^dwfrun_/);

    const succDeadline = Date.now() + 8000;
    while (Date.now() < succDeadline) {
      const rec = daemon.journal.getRun(amendJson.runId);
      if (rec?.status === "completed" || rec?.status === "errored" || rec?.status === "stopped") break;
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(daemon.journal.getRun(amendJson.runId)?.status).toBe("completed");
    // Predecessor remains immutable `errored`, completed world.run node was reused (still 1 line!)
    expect(daemon.journal.getRun(errLaunch.runId)?.status).toBe("errored");
    expect(readFileSync(counterFile, "utf8").trim().split(/\r?\n/)).toHaveLength(1);
    const succLaunchEvt = daemon.journal.listEvents(amendJson.runId, {
      types: ["run-launched"],
      reportItems: "all",
      limit: 1,
    })[0]?.event;
    expect(succLaunchEvt && succLaunchEvt.type === "run-launched" ? succLaunchEvt.subagentModel : undefined).toBe(
      "dsh:p38/m1$max",
    );
  });

  it("classifies ACP disconnects as transient, restores native sessions via session/resume and session/load, fails closed, and resumes recoverable errored runs in-place", async () => {
    // 1. Disconnection and child-exit messages classify cleanly as resumable transient failures.
    expect(classifyRuntimeError("ACP connection closed")).toMatchObject({
      kind: "transient",
      retryable: true,
    });
    expect(classifyRuntimeError('ACP harness "dsh" exited (code=1): pipe broken')).toMatchObject({
      kind: "transient",
      retryable: true,
    });

    const homeDir = mkdtempSync(join(tmpdir(), "plexus-t39-home-"));
    const repoDir = mkdtempSync(join(tmpdir(), "plexus-t39-repo-"));
    cleanups.push(() => {
      rmSync(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const logFile = join(repoDir, "t39-log.json");
    writeFileSync(
      logFile,
      JSON.stringify({
        crashOnTaskTwo: true,
        failInvalidParamsOnTaskTwo: false,
        failResume: false,
        nextNativeSeq: 1,
        newSessions: [],
        resumedSessions: [],
        closedSessions: [],
        prompts: [],
      }),
      "utf8",
    );

    const acpResumeScript = join(repoDir, "mock-acp-resume-t39.mjs");
    writeFileSync(
      acpResumeScript,
      `import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const logPath = ${JSON.stringify(logFile)};
const readLog = () => JSON.parse(readFileSync(logPath, "utf8"));
const writeLog = (d) => writeFileSync(logPath, JSON.stringify(d, null, 2), "utf8");
let activeNativeId = "";
const mockConfigOptions = [
  {
    id: "model",
    category: "model",
    type: "select",
    currentValue: '["p39","m1"]',
    options: [{ value: '["p39","m1"]', name: "m1" }]
  },
  {
    id: "reasoning_effort",
    category: "thought_level",
    type: "select",
    currentValue: "low",
    options: [{ value: "low", name: "Low" }, { value: "max", name: "Max" }]
  },
  {
    id: "mode",
    category: "mode",
    type: "select",
    currentValue: "default",
    options: [{ value: "default", name: "Default" }, { value: "bypass", name: "Bypass" }]
  }
];

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "mock-t39-resume", version: "1.0.0" },
        agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } }
      }
    });
    return;
  }
  if (msg.method === "session/new") {
    const d = readLog();
    activeNativeId = "native-t39-" + d.nextNativeSeq++;
    d.newSessions.push(activeNativeId);
    writeLog(d);
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: activeNativeId, configOptions: mockConfigOptions } });
    return;
  }
  if (msg.method === "session/resume") {
    const d = readLog();
    d.resumedSessions.push(msg.params?.sessionId);
    writeLog(d);
    if (d.failResume) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: "Session snapshot locked" } });
      return;
    }
    activeNativeId = msg.params?.sessionId || "";
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: mockConfigOptions } });
    return;
  }
  if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: mockConfigOptions } });
    return;
  }
  if (msg.method === "session/close") {
    const d = readLog();
    d.closedSessions.push(msg.params?.sessionId);
    writeLog(d);
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/prompt") {
    const text = msg.params?.prompt?.[0]?.text ?? "";
    const d = readLog();
    d.prompts.push({ sessionId: msg.params?.sessionId, text });
    if (d.crashOnTaskTwo && text.includes("TASK_TWO")) {
      d.crashOnTaskTwo = false;
      writeLog(d);
      process.exit(1);
      return;
    }
    if (d.failInvalidParamsOnTaskTwo && text.includes("TASK_TWO")) {
      d.failInvalidParamsOnTaskTwo = false;
      writeLog(d);
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Simulated DriverError on TASK_TWO" } });
      return;
    }
    writeLog(d);
    const tag = text.includes("TASK_ONE")
      ? "out-1"
      : text.includes("TASK_TWO")
        ? "out-2"
        : text.includes("TASK_THREE")
          ? "out-3"
          : "out-other";
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: activeNativeId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: tag } }
      }
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf8",
    );

    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: homeDir, cwd: repoDir }),
      port: 0,
      enableLock: false,
    });
    cleanups.push(() => daemon.stop());
    const wf = new WorkflowRunService(daemon);
    wf.registerRoutes(daemon);
    const conn = await daemon.start();

    daemon.providers.upsert({
      id: "p39",
      displayName: "P39",
      protocol: "openai",
      baseUrl: "http://127.0.0.1:9",
      defaultModel: "m1",
      models: [{ id: "m1", enabled: true, vision: false, reasoningLevels: ["low", "max"] }],
      vision: false,
    });
    daemon.harnesses.upsert({
      id: "dsh",
      displayName: "DSH",
      transport: "acp-stdio",
      command: process.execPath,
      args: [acpResumeScript],
      modelInjection: { mode: "none" },
      permissionPolicy: "full-auto",
      advertiseFsWrite: false,
      injectPlexusMcp: false,
      enabled: true,
      defaultForExternalModels: true,
    });

    // Secondary ACP mock testing `session/load` fallback suppressing historical replay notifications.
    const acpLoadOnlyScript = join(repoDir, "mock-acp-load-only.mjs");
    writeFileSync(
      acpLoadOnlyScript,
      `import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "mock-load-only", version: "1.0.0" },
        agentCapabilities: { loadSession: true }
      }
    });
    return;
  }
  if (msg.method === "session/load") {
    // Emit historical replay updates that MUST be suppressed during session/load.
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params?.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "STALE_HISTORY_" } }
      }
    });
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params?.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "FRESH_ONLY" } }
      }
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf8",
    );
    daemon.harnesses.upsert({
      id: "kimi-load",
      displayName: "KimiLoadOnly",
      transport: "acp-stdio",
      command: process.execPath,
      args: [acpLoadOnlyScript],
      modelInjection: { mode: "none" },
      permissionPolicy: "full-auto",
      advertiseFsWrite: false,
      injectPlexusMcp: false,
      enabled: true,
      defaultForExternalModels: false,
    });
    await daemon.syncConfiguredHarnesses();

    // Part A: session/load fallback suppresses replay chunks & skips model/effort check when `{}` returned.
    const loadOnlyAdapter = daemon.getAdapter("kimi-load")!;
    const loadedRec = await loadOnlyAdapter.runtime.resumeSession!({
      sessionId: "load-only-local-1",
      nativeSessionId: "load-only-native-1",
      cwd: repoDir,
      modelTarget: {
        harnessId: "kimi-load",
        providerId: "p39",
        modelId: "m1",
        thinking: { mode: "effort", effort: "max" },
      },
      role: "loader",
    });
    expect(loadedRec.nativeSessionId).toBe("load-only-native-1");
    expect(loadedRec.role).toBe("loader");
    const loadedTurn = await loadOnlyAdapter.runtime.sendTurn({
      sessionId: "load-only-local-1",
      prompt: "PING",
    });
    expect(loadedTurn.status).toBe("completed");
    expect(loadedTurn.text).toBe("FRESH_ONLY");
    expect(loadedTurn.text).not.toContain("STALE_HISTORY_");

    // Part B: Mid-turn disconnect pauses as stopped(provider), failResume keeps native_session_id,
    // then in-place resume restores same runId & native-t39-1 with continuation directive on TASK_TWO only.
    const seqScript = [
      'phase("Sequential Continuity");',
      'const analyst = agent("analyst", { model: "dsh:p39/m1$max" });',
      'const r1 = await analyst.ask("TASK_ONE");',
      'const r2 = await analyst.ask("TASK_TWO");',
      'const r3 = await analyst.ask("TASK_THREE");',
      "return { r1, r2, r3 };",
    ].join("\n");

    const seqLaunch = await wf.launch({
      cwd: repoDir,
      name: "Continuity Run",
      scriptText: seqScript,
      confirmed: true,
    });
    const firstStop = await seqLaunch.settled;
    expect(firstStop.status).toBe("stopped");
    if (firstStop.status === "stopped") {
      expect(firstStop.reason).toBe("provider");
    }

    const storedAfterDrop = daemon.sessions.list({ scopeId: `run:${seqLaunch.runId}` });
    expect(storedAfterDrop[0]?.nativeSessionId).toBe("native-t39-1");

    // Part C: Fail-closed resume when session/resume rejects must pause without spawning session/new or wiping native_session_id.
    const logPaused = JSON.parse(readFileSync(logFile, "utf8")) as {
      failResume: boolean;
      newSessions: string[];
    };
    writeFileSync(logFile, JSON.stringify({ ...logPaused, failResume: true }, null, 2), "utf8");
    const failedResumeRes = await wf.resume(seqLaunch.runId);
    expect(failedResumeRes.ok).toBe(true);
    if (!failedResumeRes.ok) throw new Error(failedResumeRes.message);
    const failedResumeSettle = await failedResumeRes.handle.settled;
    expect(failedResumeSettle.status).toBe("stopped");
    const logAfterFailResume = JSON.parse(readFileSync(logFile, "utf8")) as {
      newSessions: string[];
      resumedSessions: string[];
      failResume: boolean;
    };
    expect(logAfterFailResume.newSessions).toEqual(["native-t39-1"]);
    expect(logAfterFailResume.resumedSessions).toEqual(["native-t39-1"]);
    expect(daemon.sessions.list({ scopeId: `run:${seqLaunch.runId}` })[0]?.nativeSessionId).toBe(
      "native-t39-1",
    );

    // Clear failResume & resume cleanly over HTTP with exact same runId.
    writeFileSync(
      logFile,
      JSON.stringify({ ...logAfterFailResume, failResume: false }, null, 2),
      "utf8",
    );
    const httpResume = await fetch(
      `${conn.url}/api/workflows/${encodeURIComponent(seqLaunch.runId)}/resume`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
        body: "{}",
      },
    );
    expect(httpResume.status).toBe(202);
    expect(await httpResume.json()).toEqual({ ok: true, runId: seqLaunch.runId });

    const doneDeadline = Date.now() + 10_000;
    while (Date.now() < doneDeadline) {
      const rec = daemon.journal.getRun(seqLaunch.runId);
      if (rec?.status === "completed" || rec?.status === "errored" || rec?.status === "stopped") break;
      await new Promise((r) => setTimeout(r, 30));
    }
    const finalRec = daemon.journal.getRun(seqLaunch.runId);
    expect(finalRec?.status).toBe("completed");
    expect(finalRec?.result).toEqual({ r1: "out-1", r2: "out-2", r3: "out-3" });

    // Allow post-settlement driver.dispose() a moment to flush session/close.
    const closeDeadline = Date.now() + 2_000;
    while (Date.now() < closeDeadline) {
      const snap = JSON.parse(readFileSync(logFile, "utf8")) as { closedSessions: string[] };
      if (snap.closedSessions.includes("native-t39-1")) break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const finalLog = JSON.parse(readFileSync(logFile, "utf8")) as {
      newSessions: string[];
      resumedSessions: string[];
      closedSessions: string[];
      prompts: Array<{ sessionId: string; text: string }>;
    };
    expect(finalLog.newSessions).toEqual(["native-t39-1"]);
    expect(finalLog.resumedSessions).toEqual(["native-t39-1", "native-t39-1"]);
    expect(finalLog.closedSessions).toContain("native-t39-1");
    expect(finalLog.prompts).toHaveLength(4);
    expect(finalLog.prompts[0]!.text).toContain("TASK_ONE");
    expect(finalLog.prompts[0]!.text).not.toContain("[Workflow Resumed — Original Native Session Restored]");
    expect(finalLog.prompts[1]!.text).toContain("TASK_TWO");
    expect(finalLog.prompts[1]!.text).not.toContain("[Workflow Resumed — Original Native Session Restored]");
    expect(finalLog.prompts[2]!.text).toContain("TASK_TWO");
    expect(finalLog.prompts[2]!.text).toContain("[Workflow Resumed — Original Native Session Restored]");
    expect(finalLog.prompts[2]!.text).not.toContain("# Working inside a workflow");
    expect(finalLog.prompts[3]!.text).toContain("TASK_THREE");
    expect(finalLog.prompts[3]!.text).not.toContain("[Workflow Resumed — Original Native Session Restored]");

    // Part D: Engine-produced recoverable errored run (`DriverError`) resumes in-place under EXACT same runId,
    // keeping ask#1 cached and resuming ask#2 on original nativeSessionId, whereas non-recoverable `ScriptError`
    // rejects POST /resume with 409.
    writeFileSync(
      logFile,
      JSON.stringify({ ...finalLog, failInvalidParamsOnTaskTwo: true, failResume: false }, null, 2),
      "utf8",
    );
    const legacyScript = [
      'phase("Recoverable Legacy");',
      'const legacy = agent("legacy", { model: "dsh:p39/m1$max" });',
      'const s1 = await legacy.ask("TASK_ONE");',
      'const s2 = await legacy.ask("TASK_TWO");',
      "return { s1, s2 };",
    ].join("\n");
    const legacyLaunch = await wf.launch({
      cwd: repoDir,
      name: "Recoverable Errored In-Place",
      scriptText: legacyScript,
      confirmed: true,
    });
    const legacyFirstSettle = await legacyLaunch.settled;
    expect(legacyFirstSettle.status).toBe("errored");

    const legacyRunId = legacyLaunch.runId;
    const legacySessionRec = daemon.sessions.list({ scopeId: `run:${legacyRunId}` })[0];
    expect(legacySessionRec?.nativeSessionId).toBe("native-t39-2");

    const logBeforeLegacyResume = JSON.parse(readFileSync(logFile, "utf8")) as {
      prompts: Array<{ sessionId: string; text: string }>;
    };
    const promptsBeforeLegacy = logBeforeLegacyResume.prompts.length;

    const legacyResumeRes = await fetch(
      `${conn.url}/api/workflows/${encodeURIComponent(legacyRunId)}/resume`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
        body: "{}",
      },
    );
    expect(legacyResumeRes.status).toBe(202);
    expect(await legacyResumeRes.json()).toEqual({ ok: true, runId: legacyRunId });

    const legacyDeadline = Date.now() + 10_000;
    while (Date.now() < legacyDeadline) {
      const rec = daemon.journal.getRun(legacyRunId);
      if (rec?.status === "completed" || rec?.status === "errored" || rec?.status === "stopped") break;
      await new Promise((r) => setTimeout(r, 30));
    }
    const legacyDone = daemon.journal.getRun(legacyRunId);
    expect(legacyDone?.status).toBe("completed");
    expect(legacyDone?.result).toEqual({ s1: "out-1", s2: "out-2" });

    const postLegacyLog = JSON.parse(readFileSync(logFile, "utf8")) as {
      newSessions: string[];
      resumedSessions: string[];
      prompts: Array<{ sessionId: string; text: string }>;
    };
    expect(postLegacyLog.newSessions).toEqual(["native-t39-1", "native-t39-2"]);
    expect(postLegacyLog.resumedSessions).toContain("native-t39-2");
    const newPrompts = postLegacyLog.prompts.slice(promptsBeforeLegacy);
    expect(newPrompts).toHaveLength(1);
    expect(newPrompts[0]!.sessionId).toBe("native-t39-2");
    expect(newPrompts[0]!.text).toContain("TASK_TWO");
    expect(newPrompts[0]!.text).toContain("[Workflow Resumed — Original Native Session Restored]");

    // Non-recoverable ScriptError run must still reject in-place resume with 409.
    const scriptErrLaunch = await wf.launch({
      cwd: repoDir,
      name: "Non-Recoverable Script Error",
      scriptText: 'phase("Boom");\nthrow new Error("fatal script logic error");',
      confirmed: true,
    });
    const scriptErrSettle = await scriptErrLaunch.settled;
    expect(scriptErrSettle.status).toBe("errored");
    const rejectResumeRes = await fetch(
      `${conn.url}/api/workflows/${encodeURIComponent(scriptErrLaunch.runId)}/resume`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
        body: "{}",
      },
    );
    expect(rejectResumeRes.status).toBe(409);
    expect(daemon.journal.getRun(scriptErrLaunch.runId)?.status).toBe("errored");
  });

  it("resumes recoverable timed-out world-run nodes in-place and persists live and offline workflow settings (maxConcurrency + subagentModel)", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "plexus-t310-home-"));
    const repoDir = mkdtempSync(join(tmpdir(), "plexus-t310-repo-"));
    cleanups.push(() => {
      rmSync(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const logFile = join(repoDir, "t310-state.json");
    writeFileSync(
      logFile,
      JSON.stringify({ sleepWorld: true, askCalls: 0, worldCalls: 0, modelsSeen: [] }),
      "utf8",
    );

    const worldScript = join(repoDir, "world-flaky.mjs");
    writeFileSync(
      worldScript,
      `import { readFileSync, writeFileSync } from "node:fs";
const p = ${JSON.stringify(logFile)};
const st = JSON.parse(readFileSync(p, "utf8"));
st.worldCalls += 1;
writeFileSync(p, JSON.stringify(st), "utf8");
if (st.sleepWorld) {
  await new Promise((r) => setTimeout(r, 3500));
}
process.stdout.write("world-ok");
`,
      "utf8",
    );

    const acpScript = join(repoDir, "mock-acp-t310.mjs");
    writeFileSync(
      acpScript,
      `import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const logPath = ${JSON.stringify(logFile)};
const readLog = () => JSON.parse(readFileSync(logPath, "utf8"));
const writeLog = (d) => writeFileSync(logPath, JSON.stringify(d, null, 2), "utf8");

let currentModel = '["p310a","m1"]';
let seq = 1;
function cfg() {
  return [
    {
      id: "model",
      category: "model",
      type: "select",
      currentValue: currentModel,
      options: [
        { value: '["p310a","m1"]', name: "m1" },
        { value: '["p310b","m2"]', name: "m2" }
      ]
    },
    {
      id: "reasoning_effort",
      category: "thought_level",
      type: "select",
      currentValue: "max",
      options: [{ value: "low", name: "Low" }, { value: "max", name: "Max" }]
    }
  ];
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "mock-t310", version: "1.0.0" },
        agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } }
      }
    });
    return;
  }
  if (msg.method === "session/new") {
    currentModel = '["p310a","m1"]';
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "nat-310-" + seq++, configOptions: cfg() } });
    return;
  }
  if (msg.method === "session/resume") {
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: cfg() } });
    return;
  }
  if (msg.method === "session/set_config_option") {
    if (msg.params?.configId === "model") currentModel = msg.params.value;
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: cfg() } });
    return;
  }
  if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/prompt") {
    const d = readLog();
    d.askCalls += 1;
    d.modelsSeen.push(currentModel);
    writeLog(d);
    const out = JSON.stringify({ model: currentModel, prompt: msg.params?.prompt?.[0]?.text ?? "" });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params?.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: out } }
      }
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf8",
    );

    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: homeDir, cwd: repoDir }),
      port: 0,
      enableLock: false,
    });
    cleanups.push(() => daemon.stop());
    const wf = new WorkflowRunService(daemon);
    wf.registerRoutes(daemon);
    const conn = await daemon.start();

    daemon.providers.upsert({
      id: "p310a",
      displayName: "P310A",
      protocol: "openai",
      baseUrl: "http://127.0.0.1:9",
      defaultModel: "m1",
      models: [{ id: "m1", enabled: true, vision: false, reasoningLevels: ["low", "max"] }],
      vision: false,
    });
    daemon.providers.upsert({
      id: "p310b",
      displayName: "P310B",
      protocol: "openai",
      baseUrl: "http://127.0.0.1:9",
      defaultModel: "m2",
      models: [{ id: "m2", enabled: true, vision: false, reasoningLevels: ["low", "max"] }],
      vision: false,
    });
    daemon.harnesses.upsert({
      id: "dsh",
      displayName: "DSH",
      transport: "acp-stdio",
      command: process.execPath,
      args: [acpScript],
      modelInjection: { mode: "none" },
      permissionPolicy: "full-auto",
      advertiseFsWrite: false,
      injectPlexusMcp: false,
      enabled: true,
      defaultForExternalModels: true,
    });
    await daemon.syncConfiguredHarnesses();

    const busEvents: BusEventEnvelope[] = [];
    const unsub = daemon.bus.subscribe((ev) => busEvents.push(ev));
    cleanups.push(() => unsub());

    // 1. Timed-out world.run settles errored with explicit timeout message, then resumes in-place.
    const worldScriptText = [
      'phase("AskThenWorld");',
      'const scout = agent("scout", { model: "dsh:p310a/m1$max" });',
      'const a1 = await scout.ask("FIRST");',
      `const w = await world.run("node", [${JSON.stringify(worldScript)}], { timeoutMs: 800 });`,
      'const tail = agent("tail");',
      'const a2 = await tail.ask("TAIL");',
      "return { a1: JSON.parse(a1), wStdout: w.stdout, a2: JSON.parse(a2) };",
    ].join("\n");

    const launchWorld = await wf.launch({
      cwd: repoDir,
      name: "World Timeout In-Place",
      scriptText: worldScriptText,
      subagentModel: "dsh:p310a/m1$max",
      maxConcurrency: 4,
      confirmed: true,
    });
    const firstSettle = await launchWorld.settled;
    expect(firstSettle.status).toBe("errored");
    if (firstSettle.status === "errored") {
      expect(firstSettle.error.message).toContain("timed out after");
    }

    // While errored/offline: PATCH /settings rejects bad values (400) cleanly without mutating DB,
    // and valid updates persist maxConcurrency + subagentModel and update GET projection.
    const badRangeRes = await fetch(
      `${conn.url}/api/workflows/${encodeURIComponent(launchWorld.runId)}/settings`,
      {
        method: "PATCH",
        headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ maxConcurrency: 9999 }),
      },
    );
    expect(badRangeRes.status).toBe(400);

    const badModelRes = await fetch(
      `${conn.url}/api/workflows/${encodeURIComponent(launchWorld.runId)}/settings`,
      {
        method: "PATCH",
        headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ maxConcurrency: 12, subagentModel: "unknown-harness:missing/x$max" }),
      },
    );
    expect(badModelRes.status).toBe(400);

    const badEffortRes = await fetch(
      `${conn.url}/api/workflows/${encodeURIComponent(launchWorld.runId)}/settings`,
      {
        method: "PATCH",
        headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ maxConcurrency: 12, subagentModel: "dsh:p310a/m1$xhigh" }),
      },
    );
    expect(badEffortRes.status).toBe(400);
    expect(daemon.journal.getRun(launchWorld.runId)?.caps.maxConcurrency).toBe(4);

    const patchOfflineRes = await fetch(
      `${conn.url}/api/workflows/${encodeURIComponent(launchWorld.runId)}/settings`,
      {
        method: "PATCH",
        headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ maxConcurrency: 12, subagentModel: "p310b/m2$max" }),
      },
    );
    expect(patchOfflineRes.status).toBe(200);
    const patchOfflineJson = (await patchOfflineRes.json()) as {
      ok: boolean;
      maxConcurrency: number;
      subagentModel: string | null;
      projection?: {
        subagentModel?: string;
        concurrencyCeiling?: number;
        concurrency?: { limit?: number };
      };
    };
    expect(patchOfflineJson.ok).toBe(true);
    expect(patchOfflineJson.maxConcurrency).toBe(12);
    expect(patchOfflineJson.subagentModel).toBe("dsh:p310b/m2$max");
    expect(patchOfflineJson.projection?.concurrencyCeiling).toBe(4);
    expect(patchOfflineJson.projection?.concurrency?.limit).toBe(12);
    expect(patchOfflineJson.projection?.subagentModel).toBe("dsh:p310b/m2$max");

    const getDetailRes = await fetch(
      `${conn.url}/api/workflows/${encodeURIComponent(launchWorld.runId)}`,
      { headers: { Authorization: `Bearer ${conn.token}` } },
    );
    const getDetailJson = (await getDetailRes.json()) as {
      run: { caps: { maxConcurrency: number } };
      projection: {
        subagentModel?: string;
        concurrencyCeiling?: number;
        concurrency?: { limit?: number };
      };
    };
    expect(getDetailJson.run.caps.maxConcurrency).toBe(12);
    expect(getDetailJson.projection.concurrency?.limit).toBe(12);
    expect(getDetailJson.projection.subagentModel).toBe("dsh:p310b/m2$max");

    // Disable sleepWorld & resume in-place under EXACT same runId:
    // scout's ask#1 stays cached, world.run re-runs cleanly, and newly created `tail` uses p310b/m2!
    const curState = JSON.parse(readFileSync(logFile, "utf8")) as Record<string, unknown>;
    writeFileSync(logFile, JSON.stringify({ ...curState, sleepWorld: false }, null, 2), "utf8");

    const resumeWorldRes = await fetch(
      `${conn.url}/api/workflows/${encodeURIComponent(launchWorld.runId)}/resume`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
        body: "{}",
      },
    );
    expect(resumeWorldRes.status).toBe(202);
    expect(await resumeWorldRes.json()).toEqual({ ok: true, runId: launchWorld.runId });

    const doneDeadline = Date.now() + 10_000;
    while (Date.now() < doneDeadline) {
      const rec = daemon.journal.getRun(launchWorld.runId);
      if (rec?.status === "completed" || rec?.status === "errored" || rec?.status === "stopped") break;
      await new Promise((r) => setTimeout(r, 30));
    }
    const worldDone = daemon.journal.getRun(launchWorld.runId);
    expect(worldDone?.status).toBe("completed");
    expect(worldDone?.result).toMatchObject({
      a1: { model: '["p310a","m1"]', prompt: expect.stringContaining("FIRST") },
      wStdout: "world-ok",
      a2: { model: '["p310b","m2"]', prompt: expect.stringContaining("TAIL") },
    });
    const postWorldState = JSON.parse(readFileSync(logFile, "utf8")) as {
      askCalls: number;
      worldCalls: number;
    };
    expect(postWorldState.askCalls).toBe(2); // ask#1 ran once (cached on resume), tail ran once
    expect(postWorldState.worldCalls).toBe(2);

    // Terminal completed run rejects settings changes with 409.
    const terminalPatchRes = await fetch(
      `${conn.url}/api/workflows/${encodeURIComponent(launchWorld.runId)}/settings`,
      {
        method: "PATCH",
        headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ maxConcurrency: 6 }),
      },
    );
    expect(terminalPatchRes.status).toBe(409);

    // 2. Live PATCH /settings on active hole-waiting run applies dynamically to post-hole actors + clears override with null.
    const holeLiveScript = [
      'phase("Gate");',
      'const h = await hole<string>("WaitSettings", "Edit settings now");',
      'const after = agent("after_gate");',
      'return JSON.parse(await after.ask("AFTER:" + h));',
    ].join("\n");
    const liveRun = await wf.launch({
      cwd: repoDir,
      name: "Live Settings Update",
      scriptText: holeLiveScript,
      subagentModel: "dsh:p310a/m1$max",
      maxConcurrency: 4,
      confirmed: true,
    });
    let holeSiteId: string | undefined;
    const holeWaitDeadline = Date.now() + 5_000;
    while (Date.now() < holeWaitDeadline) {
      const ev = daemon.journal
        .listEvents(liveRun.runId, { types: ["hole-reached"], reportItems: "all" })[0]?.event;
      const snap = wf.getLiveRunState(liveRun.runId);
      if (ev?.type === "hole-reached" && (snap?.holes ?? []).some((h) => h.state === "waiting")) {
        holeSiteId = ev.instance.siteId;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(holeSiteId).toBeTruthy();

    const patchLiveRes = await fetch(
      `${conn.url}/api/workflows/${encodeURIComponent(liveRun.runId)}/settings`,
      {
        method: "PATCH",
        headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ maxConcurrency: 10, subagentModel: "p310b/m2$max" }),
      },
    );
    expect(patchLiveRes.status).toBe(200);
    const patchLiveJson = (await patchLiveRes.json()) as {
      maxConcurrency: number;
      subagentModel: string | null;
      projection?: { subagentModel?: string; concurrency?: { limit?: number } };
    };
    expect(patchLiveJson.maxConcurrency).toBe(10);
    expect(patchLiveJson.subagentModel).toBe("dsh:p310b/m2$max");
    expect(patchLiveJson.projection?.concurrency?.limit).toBe(10);
    expect(
      busEvents.some(
        (e) =>
          e.type === "workflow.settings_updated" &&
          (e.payload as { runId?: string; maxConcurrency?: number }).runId === liveRun.runId &&
          (e.payload as { maxConcurrency?: number }).maxConcurrency === 10,
      ),
    ).toBe(true);

    // Also test resetting subagentModel back to null clears projection key cleanly.
    const resetModelRes = await fetch(
      `${conn.url}/api/workflows/${encodeURIComponent(liveRun.runId)}/settings`,
      {
        method: "PATCH",
        headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ maxConcurrency: 10, subagentModel: null }),
      },
    );
    expect(resetModelRes.status).toBe(200);
    const resetModelJson = (await resetModelRes.json()) as {
      subagentModel: string | null;
      projection?: { subagentModel?: string };
    };
    expect(resetModelJson.subagentModel).toBeNull();
    expect(resetModelJson.projection?.subagentModel).toBeUndefined();

    // Re-set to p310b/m2$max before filling hole so newly spawned `after_gate` picks it up live.
    await fetch(`${conn.url}/api/workflows/${encodeURIComponent(liveRun.runId)}/settings`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${conn.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ maxConcurrency: 10, subagentModel: "p310b/m2$max" }),
    });
    const fillRes = wf.fillHole(liveRun.runId, holeSiteId!, 'return "go";', "user");
    expect(fillRes.ok).toBe(true);
    const liveSettled = await liveRun.settled;
    expect(liveSettled.status).toBe("completed");
    if (liveSettled.status === "completed") {
      expect(liveSettled.artifact).toMatchObject({
        model: '["p310b","m2"]',
        prompt: expect.stringContaining("AFTER:go"),
      });
    }
  });
});
