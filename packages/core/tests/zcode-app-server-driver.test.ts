import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolvePlexusPaths } from "../src/config/paths.js";
import { PlexusDaemon } from "../src/daemon/index.js";
import { WorkflowRunService } from "../src/modes/workflow/index.js";
import { probeZCodeAppServerHarness, resolveZCodeModelSelection } from "../src/runtime/zcode-app-server-driver.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function writeMockZCodeAppServerScript(dir: string, closeCountFile?: string): string {
  const scriptPath = join(dir, "mock-zcode-app-server.mjs");
  writeFileSync(
    scriptPath,
    `
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const closeCountFile = ${JSON.stringify(closeCountFile ?? "")};
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

send({
  method: "startup/storageState",
  params: { schemaVersion: 1, attemptId: "a1", sequence: 1, databaseId: "db1", databaseKind: "session", phase: "ready", elapsedMs: 1 }
});

let lastPromptSeen = "";
let prefAsked = false;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if ("jsonrpc" in msg) {
    send({ id: "invalid-message", error: { code: -32600, message: "Invalid ZCode Protocol message" } });
    return;
  }
  if (msg.method === "runtime/capabilities") {
    send({ id: msg.id, result: { sessionLifecycleWorkspace: true, worktreeCwd: true } });
    return;
  }
  if (msg.method === "session/create") {
    const createReqId = msg.id;
    const mcpServers = msg.params?.mcpServers ?? [];
    send({ id: "srv-pref-1", method: "session/requestRuntimePreferences", params: { sessionId: "sess_z_1", scope: "runtime-materialization" } });
    const waitPref = (replyLine) => {
      const r = JSON.parse(replyLine);
      if (r.id === "srv-pref-1") {
        rl.off("line", waitPref);
        prefAsked = r.result?.nativeSearchEnhancementsEnabled === false;
        send({
          id: createReqId,
          result: {
            session: {
              sessionId: "sess_z_1",
              model: msg.params?.model ?? { providerId: "default", modelId: "default" },
              mcpCount: mcpServers.length
            }
          }
        });
      }
    };
    rl.on("line", waitPref);
    return;
  }
  if (msg.method === "session/subscribe") {
    send({ id: msg.id, result: { eventSeq: 0, events: [], sessionId: msg.params.sessionId } });
    return;
  }
  if (msg.method === "session/send") {
    send({ id: msg.id, result: { accepted: true } });
    lastPromptSeen = String(msg.params?.content ?? "");
    send({ id: "srv-perm-1", method: "interaction/requestPermission", params: { sessionId: "sess_z_1", requestId: "perm-1", toolName: "bash", reason: "Check status" } });
    const waitPerm = (replyLine) => {
      const r = JSON.parse(replyLine);
      if (r.id === "srv-perm-1") {
        rl.off("line", waitPerm);
        send({
          method: "session/event",
          params: { eventId: "e1", sessionId: "sess_z_1", seq: 1, timestamp: Date.now(), type: "model.streaming", payload: { kind: "reasoning_delta", delta: "Planning..." } }
        });
        const outObj = { ok: true, prefAsked, permDecision: r.result?.decision, promptLen: lastPromptSeen.length };
        send({
          method: "session/event",
          params: { eventId: "e2", sessionId: "sess_z_1", seq: 2, timestamp: Date.now(), type: "model.streaming", payload: { kind: "text_delta", delta: JSON.stringify(outObj) } }
        });
        send({
          method: "session/event",
          params: { eventId: "e3", sessionId: "sess_z_1", seq: 3, timestamp: Date.now(), type: "turn.completed", payload: { response: JSON.stringify(outObj), tokenCount: 12, usage: { inputTokens: 8, outputTokens: 4 } } }
        });
      }
    };
    rl.on("line", waitPerm);
    return;
  }
  if (msg.method === "session/stop") {
    send({ id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/close") {
    if (closeCountFile) {
      let cur = 0;
      try { cur = Number(readFileSync(closeCountFile, "utf8").trim()) || 0; } catch {}
      writeFileSync(closeCountFile, String(cur + 1), "utf8");
    }
    send({ id: msg.id, result: { closed: true } });
  }
});
`,
    "utf8",
  );
  return scriptPath;
}

describe("ZCodeAppServerHarnessAdapter (native app-server --stdio)", () => {
  it("probes capabilities, handles server->client prefs & permission RPC, streams turns, and closes cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plexus-zcode-driver-"));
    const homeDir = join(dir, "home");
    const repoDir = join(dir, "repo");
    mkdirSync(repoDir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const closeCountFile = join(dir, "zcode-close-count.txt");
    const scriptPath = writeMockZCodeAppServerScript(dir, closeCountFile);
    const profile = {
      id: "zcode",
      displayName: "ZCode",
      transport: "zcode-app-server" as const,
      command: process.execPath,
      args: [scriptPath],
      modelInjection: { mode: "none" as const },
      permissionPolicy: "full-auto" as const,
      advertiseFsWrite: false,
      injectPlexusMcp: false,
      enabled: true,
      defaultForExternalModels: false,
    };

    const probe = await probeZCodeAppServerHarness(profile);
    expect(probe.ok).toBe(true);
    expect(probe.transport).toBe("zcode-app-server");
    expect(probe.commandFound).toBe(true);

    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: homeDir, cwd: repoDir }),
      port: 0,
      enableLock: false,
    });
    cleanups.push(() => daemon.stop());
    const workflows = new WorkflowRunService(daemon);
    workflows.registerRoutes(daemon);
    await daemon.start();

    daemon.harnesses.upsert(profile);
    await daemon.syncConfiguredHarnesses();

    const launched = await workflows.launch({
      cwd: repoDir,
      name: "ZCode Native Driver Test",
      confirmed: true,
      subagentModel: "zcode/default",
      scriptText: `
        const z = agent("coder");
        return await z.ask<{ ok: boolean; prefAsked: boolean; permDecision: string; promptLen: number }>("Summarize repository");
      `,
    });
    const settlement = await launched.settled;
    expect(settlement.status).toBe("completed");
    if (settlement.status !== "completed") {
      throw new Error(`Expected completed settlement, got ${settlement.status}`);
    }
    expect(settlement.artifact).toMatchObject({
      ok: true,
      prefAsked: true,
      permDecision: "allow",
    });
    expect((settlement.artifact as { promptLen: number }).promptLen).toBeGreaterThan(0);

    // R18-N01 (G2-R18-N01): Graceful session/close RPC must actually reach the live ZCode child on teardown.
    await daemon.stop();
    expect(existsSync(closeCountFile)).toBe(true);
    expect(Number(readFileSync(closeCountFile, "utf8").trim())).toBeGreaterThanOrEqual(1);
  });

  it("resolves options.reasoningLevel from builtin wildcard rules, personal explicit rules, and $level suffixes", () => {
    const dir = mkdtempSync(join(tmpdir(), "plexus-zcode-rl-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const builtinPath = join(dir, "builtin.json");
    writeFileSync(
      builtinPath,
      JSON.stringify({
        config: {
          modelConfigRules: {
            modelRules: [
              { modelMatch: ".*", config: { optionSpecs: { reasoningLevel: { values: ["disabled", "enabled"] } } } },
            ],
          },
        },
      }),
      "utf8",
    );

    const personalPath = join(dir, "personal.json");
    writeFileSync(
      personalPath,
      JSON.stringify({
        config: {
          providerConfigRules: {
            providerRules: [
              { providerId: "ds-uuid", providerName: "DeepSeek", config: { personalModelIds: ["deepseek-flash"] } },
              { providerId: "custom-uuid", providerName: "Custom Messages", config: { personalModelIds: ["ai-studio/gemini-4-hydrogen"] } },
            ],
          },
          modelConfigRules: {
            manualProviderModelRules: [
              {
                providerId: "custom-uuid",
                modelId: "ai-studio/gemini-4-hydrogen",
                config: { optionSpecs: { reasoningLevel: { values: ["low", "medium", "high", "xhigh"] } } },
              },
            ],
          },
        },
      }),
      "utf8",
    );

    expect(
      resolveZCodeModelSelection(
        { harnessId: "zcode", providerId: "deepseek", modelId: "deepseek-flash" },
        personalPath,
        builtinPath,
      ),
    ).toEqual({
      providerId: "ds-uuid",
      modelId: "deepseek-flash",
      options: { reasoningLevel: "enabled" },
    });

    expect(
      resolveZCodeModelSelection(
        { harnessId: "zcode", providerId: "custom-messages", modelId: "ai-studio/gemini-4-hydrogen" },
        personalPath,
        builtinPath,
      ),
    ).toEqual({
      providerId: "custom-uuid",
      modelId: "ai-studio/gemini-4-hydrogen",
      options: { reasoningLevel: "xhigh" },
    });

    expect(
      resolveZCodeModelSelection(
        { harnessId: "zcode", providerId: "custom-messages", modelId: "ai-studio/gemini-4-hydrogen$low" },
        personalPath,
        builtinPath,
      ),
    ).toEqual({
      providerId: "custom-uuid",
      modelId: "ai-studio/gemini-4-hydrogen",
      options: { reasoningLevel: "low" },
    });
  });
});
