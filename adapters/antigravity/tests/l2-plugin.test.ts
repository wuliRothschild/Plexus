import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PlexusDaemon, resolvePlexusPaths } from "@plexus/core";
import { PLEXUS_VERSION } from "@plexus/protocol";
import {
  AntigravityUiSurfacePlugin,
  formatWorkflowWakeupMessage,
  installAntigravityPlugin,
  loadAntigravityPluginManifest,
  startPlexusSidecarServer,
} from "../src/index.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function walkAllSourceAndBundleFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist") continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walkAllSourceAndBundleFiles(full));
    else if (/\.(ts|js|mjs|json|md|html)$/.test(entry)) out.push(full);
  }
  return out;
}

describe("Antigravity L2 Plugin Bundle & Sidecar Bridge", () => {
  it("validates official plugin.json, mcp_config.json, sidecar.json, and skills", () => {
    const manifest = loadAntigravityPluginManifest();
    const plugin = manifest.plugin as {
      name: string;
      version: string;
      displayName: string;
      description: string;
      logo: string;
      suggestedPrompts: string[];
    };
    const sidecar = manifest.sidecar as {
      command: string;
      args: string[];
      has_web_ui: boolean;
      ui_config: { views: Array<{ path: string; entrypoint: string; title: string }> };
    };
    const mcp = manifest.mcpConfig as {
      mcpServers: { plexus?: { command: string; args: string[] } };
    };

    expect(plugin.name).toBe("plexus");
    expect(plugin.version).toBe(PLEXUS_VERSION);
    expect(plugin.displayName).toBe("Plexus");
    expect(plugin.description.length).toBeGreaterThan(20);
    expect(plugin.logo).toBe("assets/logo.svg");
    expect(plugin.suggestedPrompts).toHaveLength(3);

    const pluginRoot = resolve(import.meta.dirname, "../plugin");
    expect(existsSync(join(pluginRoot, plugin.logo))).toBe(true);
    expect(existsSync(join(pluginRoot, "sidecars", "plexus", "main.mjs"))).toBe(true);

    expect(sidecar.command).toBe("node");
    expect(sidecar.args).toEqual(["main.mjs"]);
    expect(sidecar.has_web_ui).toBe(true);
    expect(sidecar.ui_config.views[0]?.entrypoint).toBe("SIDECAR_UI_ENTRYPOINT_AUX_PANE");

    expect(mcp.mcpServers.plexus?.command).toBe("node");

    for (const skillName of [
      "plexus-bridge",
      "plexus-dynamic-workflow",
      "plexus-kanban-swarm",
      "plexus-teamwork",
    ]) {
      const skillPath = join(pluginRoot, "skills", skillName, "SKILL.md");
      expect(existsSync(skillPath)).toBe(true);
      const raw = readFileSync(skillPath, "utf8");
      expect(raw).toMatch(/^---\r?\n/);
      expect(raw).toContain(`name: ${skillName}`);
    }

    const uiSurface = new AntigravityUiSurfacePlugin();
    expect(uiSurface.surfaceType).toBe("sidecar");
    expect((uiSurface.describeManifest().plugin as { name: string }).name).toBe("plexus");
  });

  it("contains zero CDP flags, host binary edits, or host config writes", () => {
    const adapterRoot = resolve(import.meta.dirname, "..");
    const files = walkAllSourceAndBundleFiles(adapterRoot);
    expect(files.length).toBeGreaterThan(5);
    for (const file of files) {
      if (file.endsWith("l2-plugin.test.ts")) continue;
      const content = readFileSync(file, "utf8");
      expect(content).not.toMatch(/remote-debugging-port/i);
      expect(content).not.toMatch(/app\.asar/i);
      expect(content).not.toMatch(/\.gemini\/config\/config\.json/i);
    }
  });

  it("serves preload.js, enforces sidecar auth, wires toggleConversation, and proxies live daemon SSE", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "plexus-l2-home-"));
    const repoDir = mkdtempSync(join(tmpdir(), "plexus-l2-repo-"));
    const agyAppDataDir = mkdtempSync(join(tmpdir(), "plexus-agy-sdk-"));
    cleanups.push(() => {
      rmSync(homeDir, { recursive: true, force: true });
      rmSync(repoDir, { recursive: true, force: true });
      rmSync(agyAppDataDir, { recursive: true, force: true });
    });

    const preloadDir = join(agyAppDataDir, "lib", "node_modules", "sidecar_sdk");
    mkdirSync(preloadDir, { recursive: true });
    writeFileSync(preloadDir + "/preload.js", "window.__SIDECAR_SDK_LOADED__ = true;", "utf8");

    const paths = resolvePlexusPaths({ plexusHome: homeDir, cwd: repoDir });
    const daemon = new PlexusDaemon({ paths, port: 0, enableLock: false });
    const daemonConn = await daemon.start();
    cleanups.push(() => daemon.stop());

    const sidecarToken = "sidecar-secret-token";
    const sidecar = await startPlexusSidecarServer({
      port: 0,
      uiToken: sidecarToken,
      env: { ANTIGRAVITY_APP_DATA_DIR: agyAppDataDir },
      getDaemonEndpoint: () => ({ url: daemonConn.url, token: daemonConn.token }),
    });
    cleanups.push(() => sidecar.stop());

    // /preload.js returns host sidecar SDK preload
    const preloadRes = await fetch(`${sidecar.url}/preload.js`);
    expect(preloadRes.status).toBe(200);
    expect(await preloadRes.text()).toContain("__SIDECAR_SDK_LOADED__");

    // / renders Aux Pane HTML with native toggleConversation & onWorkspaceChange bridge
    const htmlRes = await fetch(`${sidecar.url}/`);
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain('/preload.js');
    expect(html).toContain("window.sidecar?.ui?.toggleConversation?.");
    expect(html).toContain("window.sidecar?.onWorkspaceChange");
    expect(html).toContain("window.sidecar?.agent?.sendMessage");

    // Auth enforcement on /api/status
    const unauthStatus = await fetch(`${sidecar.url}/api/status`);
    expect(unauthStatus.status).toBe(401);

    const authStatus = await fetch(`${sidecar.url}/api/status`, {
      headers: { "x-sidecar-token": sidecarToken },
    });
    expect(authStatus.status).toBe(200);
    expect(await authStatus.json()).toEqual({
      ok: true,
      daemonUrl: daemonConn.url,
      connected: true,
    });

    // Live SSE push from PlexusDaemon through Sidecar /api/events proxy
    const sseAbort = new AbortController();
    cleanups.push(() => sseAbort.abort());
    const sseRes = await fetch(
      `${sidecar.url}/api/events?token=${encodeURIComponent(sidecarToken)}`,
      { signal: sseAbort.signal },
    );
    expect(sseRes.status).toBe(200);

    daemon.bus.publish({
      scope: "global",
      type: "session.updated",
      payload: {
        session: {
          sessionId: "sess-l1-sidecar",
          nativeSessionId: "conv-native-777",
          harnessId: "antigravity",
          runtimeTier: "L1",
          status: "running",
        },
      },
    });

    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseBody = "";
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !sseBody.includes("conv-native-777")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      sseBody += decoder.decode(chunk.value, { stream: true });
    }
    expect(sseBody).toContain("session.updated");
    expect(sseBody).toContain("conv-native-777");

    // Authorized /api/snapshot returns workflows & sessions JSON cleanly
    const unauthSnap = await fetch(`${sidecar.url}/api/snapshot`);
    expect(unauthSnap.status).toBe(401);
    const snapRes = await fetch(`${sidecar.url}/api/snapshot`, {
      headers: { "x-sidecar-token": sidecarToken },
    });
    expect(snapRes.status).toBe(200);
    expect(await snapRes.json()).toMatchObject({
      connected: true,
      workflows: [],
      sessions: [],
      pendingApprovals: [],
    });
  });

  it("pushes live daemon workflow wakeups into active Antigravity conversation and skips pre-connect backlog", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "plexus-wake-home-"));
    const repoDir = mkdtempSync(join(tmpdir(), "plexus-wake-repo-"));
    cleanups.push(() => {
      rmSync(homeDir, { recursive: true, force: true });
      rmSync(repoDir, { recursive: true, force: true });
    });

    const paths = resolvePlexusPaths({ plexusHome: homeDir, cwd: repoDir });
    const daemon = new PlexusDaemon({ paths, port: 0, enableLock: false });
    const daemonConn = await daemon.start();
    cleanups.push(() => daemon.stop());

    // Pre-connect historical event should NOT replay when sidecar connects later.
    daemon.bus.publish({
      scope: "run:old_run",
      type: "workflow.notification",
      payload: { kind: "settled", runId: "old_run", status: "completed", parentSessionId: "conv-main-1" },
    });

    const wakes: Array<{ conversationId: string; message: string }> = [];
    const sidecarToken = "wake-secret-token";
    const sidecar = await startPlexusSidecarServer({
      port: 0,
      uiToken: sidecarToken,
      getDaemonEndpoint: () => ({ url: daemonConn.url, token: daemonConn.token }),
      onWakeConversation: (target) => {
        wakes.push({ conversationId: target.conversationId, message: target.message });
      },
    });
    cleanups.push(() => sidecar.stop());

    // Auth guard on /_sidecar/send-message and /api/register-conversation
    const unauthReg = await fetch(`${sidecar.url}/api/register-conversation`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId: "conv-registered-2" }),
    });
    expect(unauthReg.status).toBe(401);

    const regRes = await fetch(`${sidecar.url}/api/register-conversation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-sidecar-token": sidecarToken,
      },
      body: JSON.stringify({ conversationId: "conv-registered-2", cwd: repoDir }),
    });
    expect(regRes.status).toBe(200);

    daemon.bus.publish({
      scope: "run:r1",
      type: "workflow.hole-reached",
      payload: {
        runId: "r1",
        runName: "DemoPipeline",
        parentSessionId: "conv-main-1",
        event: { type: "hole-reached", siteId: "hole#1", name: "stage4_gate", prompt: "请确认方案" },
      },
    });
    daemon.bus.publish({
      scope: "run:r1",
      type: "workflow.hole_decision",
      payload: {
        runId: "r1",
        runName: "DemoPipeline",
        siteId: "hole#1",
        decision: "选择方案A进行验证",
      },
    });
    daemon.bus.publish({
      scope: "run:r1",
      type: "workflow.notification",
      payload: {
        kind: "settled",
        runId: "r1",
        runName: "DemoPipeline",
        parentSessionId: "conv-main-1",
        status: "stopped",
        reason: "provider",
        error: { code: "ProviderStop", message: "Quota exhausted" },
      },
    });

    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && wakes.length < 3) {
      await new Promise((r) => setTimeout(r, 25));
    }

    expect(wakes).toHaveLength(3);
    expect(wakes[0]?.conversationId).toBe("conv-main-1");
    expect(wakes[0]?.message).toContain("<workflow-hole");
    expect(wakes[0]?.message).toContain("hole#1");
    expect(wakes[1]?.conversationId).toBe("conv-registered-2");
    expect(wakes[1]?.message).toContain("<workflow-hole-decision");
    expect(wakes[1]?.message).toContain("选择方案A进行验证");
    expect(wakes[2]?.conversationId).toBe("conv-main-1");
    expect(wakes[2]?.message).toContain("<workflow-stopped");
    expect(wakes[2]?.message).toContain("Quota exhausted");
    expect(wakes.some((w) => w.message.includes("old_run"))).toBe(false);
  });

  it("installs plugin cleanly to an external directory with resolved .plexus-paths.json and rules/AGENTS.md", () => {
    const fakePluginsRoot = mkdtempSync(join(tmpdir(), "plexus-agy-install-"));
    cleanups.push(() => rmSync(fakePluginsRoot, { recursive: true, force: true }));

    const targetDir = join(fakePluginsRoot, "plexus");
    const res = installAntigravityPlugin({ targetDir });
    expect(res.installedDir).toBe(targetDir);
    expect(res.copiedSkills).toEqual([
      "plexus-bridge",
      "plexus-dynamic-workflow",
      "plexus-group",
      "plexus-kanban-swarm",
      "plexus-teamwork",
    ]);
    expect(existsSync(join(targetDir, "plugin.json"))).toBe(true);
    expect(existsSync(join(targetDir, "mcp_config.json"))).toBe(true);
    expect(existsSync(join(targetDir, "rules", "AGENTS.md"))).toBe(true);
    expect(existsSync(join(targetDir, "scripts", "plexus-mcp.mjs"))).toBe(true);
    expect(existsSync(join(targetDir, "sidecars", "plexus", "main.mjs"))).toBe(true);
    expect(existsSync(join(targetDir, ".plexus-paths.json"))).toBe(true);
    const rules = readFileSync(join(targetDir, "rules", "AGENTS.md"), "utf8");
    expect(rules.startsWith("---")).toBe(false);
    expect(res.pathsManifest.mcpEntry).toMatch(/mcp[\\/]dist[\\/]index\.js$/);

    // In-place reinstall prunes stale files without deleting active directories
    writeFileSync(join(targetDir, "assets", "stale.txt"), "stale", "utf8");
    installAntigravityPlugin({ targetDir });
    expect(existsSync(join(targetDir, "assets", "stale.txt"))).toBe(false);
    expect(existsSync(join(targetDir, "sidecars", "plexus", "main.mjs"))).toBe(true);
    expect(existsSync(join(targetDir, "assets", "logo.svg"))).toBe(true);
  });

  it("formats <workflow-stopped> for user/interrupted stops, recovers from initial connect failures, persists wakeup cursor across restarts, and receives final SSE on daemon.stop()", async () => {
    const stoppedUserMsg = formatWorkflowWakeupMessage({
      sequence: 10,
      timestamp: Date.now(),
      scope: "run:r-stop",
      type: "workflow.notification",
      payload: {
        kind: "settled",
        runId: "r-stop",
        runName: "StopTest",
        status: "stopped",
        reason: "user",
      },
    });
    expect(stoppedUserMsg).toContain('<workflow-stopped run_id="r-stop" run_name="StopTest" reason="user">');
    expect(stoppedUserMsg).toContain('plexus_workflow(action: "resume", runId: "r-stop")');

    const stoppedInterruptedMsg = formatWorkflowWakeupMessage({
      sequence: 11,
      timestamp: Date.now(),
      scope: "run:r-int",
      type: "workflow.notification",
      payload: {
        kind: "settled",
        runId: "r-int",
        runName: "InterruptedTest",
        status: "stopped",
        reason: "interrupted",
        stopSource: "daemon:shutdown",
      },
    });
    expect(stoppedInterruptedMsg).toContain(
      '<workflow-stopped run_id="r-int" run_name="InterruptedTest" reason="interrupted" source="daemon:shutdown">',
    );
    expect(stoppedInterruptedMsg).toContain("触发来源：daemon:shutdown");

    const stoppedModelMsg = formatWorkflowWakeupMessage({
      sequence: 12,
      timestamp: Date.now(),
      scope: "run:r-mcp",
      type: "workflow.notification",
      payload: {
        kind: "settled",
        runId: "r-mcp",
        runName: "McpStopTest",
        status: "stopped",
        reason: "model",
        stopSource: "mcp",
      },
    });
    expect(stoppedModelMsg).toContain(
      '<workflow-stopped run_id="r-mcp" run_name="McpStopTest" reason="model" source="mcp">',
    );
    expect(stoppedModelMsg).toContain("触发来源：mcp");

    const homeDir = mkdtempSync(join(tmpdir(), "plexus-agy-resume-home-"));
    const repoDir = mkdtempSync(join(tmpdir(), "plexus-agy-resume-repo-"));
    const cursorFilePath = join(homeDir, "sidecar-wakeup-cursor.json");
    cleanups.push(() => {
      rmSync(homeDir, { recursive: true, force: true });
      rmSync(repoDir, { recursive: true, force: true });
    });

    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: homeDir, cwd: repoDir }),
      port: 0,
      enableLock: false,
    });
    const conn = await daemon.start();
    let daemonStopped = false;
    cleanups.push(async () => {
      if (!daemonStopped) await daemon.stop();
    });

    // Sidecar starts while endpoint is initially unreachable -> later resolves live daemon endpoint
    let endpointReady = false;
    const wakes1: Array<{ conversationId: string; message: string }> = [];
    const sidecar1 = await startPlexusSidecarServer({
      cursorFilePath,
      getDaemonEndpoint: () =>
        endpointReady
          ? { url: conn.url, token: conn.token }
          : { url: "http://127.0.0.1:1", token: "stale" },
      onWakeConversation: (t) => {
        wakes1.push({ conversationId: t.conversationId, message: t.message });
      },
    });
    cleanups.push(() => sidecar1.stop());

    // Flip endpoint ready; reconnect loop must recover even though initial connect failed
    endpointReady = true;
    await new Promise((r) => setTimeout(r, 1350));

    daemon.bus.publish({
      scope: "run:r-live",
      type: "workflow.notification",
      payload: {
        kind: "settled",
        runId: "r-live",
        runName: "RecoveredRun",
        parentSessionId: "conv-parent-a",
        status: "stopped",
        reason: "user",
      },
    });

    const d1 = Date.now() + 4000;
    while (Date.now() < d1 && wakes1.length < 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(wakes1).toHaveLength(1);
    expect(wakes1[0]!.message).toContain('<workflow-stopped run_id="r-live"');
    expect(existsSync(cursorFilePath)).toBe(true);

    // Simulate Sidecar restart while offline missed a workflow interruption notification
    await sidecar1.stop();
    daemon.bus.publish({
      scope: "run:r-offline",
      type: "workflow.notification",
      payload: {
        kind: "settled",
        runId: "r-offline",
        runName: "OfflineInterrupted",
        parentSessionId: "conv-parent-a",
        status: "stopped",
        reason: "interrupted",
      },
    });

    const wakes2: Array<{ conversationId: string; message: string }> = [];
    const sidecar2 = await startPlexusSidecarServer({
      cursorFilePath,
      getDaemonEndpoint: () => ({ url: conn.url, token: conn.token }),
      onWakeConversation: (t) => {
        wakes2.push({ conversationId: t.conversationId, message: t.message });
      },
    });
    cleanups.push(() => sidecar2.stop());

    const d2 = Date.now() + 4000;
    while (Date.now() < d2 && wakes2.length < 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(wakes2).toHaveLength(1);
    expect(wakes2[0]!.message).toContain('run_id="r-offline"');
    expect(wakes2[0]!.message).toContain('reason="interrupted"');
    // Must not replay r-live which sidecar1 already delivered & persisted
    expect(wakes2.some((w) => w.message.includes("r-live"))).toBe(false);

    // Daemon shutdown hook publishes final workflow.notification -> delivered before SSE sockets close
    daemon.registerBeforeStop(() => {
      daemon.bus.publish({
        scope: "run:r-shutdown",
        type: "workflow.notification",
        payload: {
          kind: "settled",
          runId: "r-shutdown",
          runName: "ShutdownRun",
          parentSessionId: "conv-parent-a",
          status: "stopped",
          reason: "interrupted",
        },
      });
    });

    daemonStopped = true;
    await daemon.stop();
    const d3 = Date.now() + 2000;
    while (Date.now() < d3 && wakes2.length < 2) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(wakes2.some((w) => w.message.includes('run_id="r-shutdown"'))).toBe(true);
    await sidecar2.stop();
  });

  it("retries failed wakeups without prematurely advancing cursor, and drains unacked wakeups from read-only SQLite when daemon is offline", async () => {
    const repoDir = mkdtempSync(join(tmpdir(), "plexus-agy-retry-repo-"));
    const homeDir = mkdtempSync(join(tmpdir(), "plexus-agy-retry-home-"));
    cleanups.push(() => rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    cleanups.push(() => rmSync(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

    const cursorFilePath = join(homeDir, "sidecar-wakeup-cursor.json");
    const paths = resolvePlexusPaths({ plexusHome: homeDir, cwd: repoDir });
    const daemon = new PlexusDaemon({ paths, port: 0, enableLock: false });
    const conn = await daemon.start();
    let daemonStopped = false;
    cleanups.push(async () => {
      if (!daemonStopped) await daemon.stop();
    });

    // Establish initial cursor and exercise transient failure beyond the inline 3-attempt burst.
    let flakyAttempts = 0;
    const delivered: Array<{ conversationId: string; message: string }> = [];
    const sidecar = await startPlexusSidecarServer({
      cursorFilePath,
      dbPath: paths.dbPath,
      wakeRetryBaseMs: 40,
      maxWakeAttempts: 6,
      getDaemonEndpoint: () => (daemonStopped ? undefined : { url: conn.url, token: conn.token }),
      onWakeConversation: (target) => {
        if (target.message.includes("r-flaky")) {
          flakyAttempts += 1;
          if (flakyAttempts <= 4) {
            throw new Error(`temporary agentapi error #${flakyAttempts}`);
          }
        }
        delivered.push({ conversationId: target.conversationId, message: target.message });
      },
    });
    cleanups.push(() => sidecar.stop());

    const flakyEnv = daemon.bus.publish({
      scope: "run:r-flaky",
      type: "workflow.notification",
      payload: {
        kind: "settled",
        runId: "r-flaky",
        runName: "FlakyRun",
        parentSessionId: "conv-parent-b",
        status: "stopped",
        reason: "user",
      },
    });
    daemon.bus.publish({
      scope: "run:r-after",
      type: "workflow.notification",
      payload: {
        kind: "settled",
        runId: "r-after",
        runName: "AfterRun",
        parentSessionId: "conv-parent-b",
        status: "stopped",
        reason: "user",
      },
    });

    // Wait for both inline and backoff retries to complete; r-flaky must succeed on attempt #5 without duplicate r-after.
    const d1 = Date.now() + 4000;
    while (Date.now() < d1 && delivered.length < 2) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(flakyAttempts).toBe(5);
    expect(delivered.filter((w) => w.message.includes('run_id="r-flaky"'))).toHaveLength(1);
    expect(delivered.filter((w) => w.message.includes('run_id="r-after"'))).toHaveLength(1);
    const savedAfterRetry = JSON.parse(readFileSync(cursorFilePath, "utf8")) as { lastWakeSeq: number };
    expect(savedAfterRetry.lastWakeSeq).toBeGreaterThan(flakyEnv.sequence);
    await sidecar.stop();

    // Publish an interruption notification right before daemon exits (while NO Sidecar is connected),
    // stop the daemon completely, then boot a Sidecar with daemon offline — read-only SQLite fallback MUST deliver it.
    daemon.bus.publish({
      scope: "run:r-sqlite-only",
      type: "workflow.notification",
      payload: {
        kind: "settled",
        runId: "r-sqlite-only",
        runName: "QuitWhileDisconnected",
        parentSessionId: "conv-parent-b",
        status: "stopped",
        reason: "interrupted",
        error: { code: "Interrupted", message: "Desktop exited" },
      },
    });
    daemonStopped = true;
    await daemon.stop();

    const offlineWakes: Array<{ conversationId: string; message: string }> = [];
    const offlineSidecar = await startPlexusSidecarServer({
      cursorFilePath,
      dbPath: paths.dbPath,
      getDaemonEndpoint: () => undefined,
      onWakeConversation: (target) => {
        offlineWakes.push({ conversationId: target.conversationId, message: target.message });
      },
    });
    cleanups.push(() => offlineSidecar.stop());

    const d2 = Date.now() + 3000;
    while (Date.now() < d2 && offlineWakes.length < 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(offlineWakes).toHaveLength(1);
    expect(offlineWakes[0]!.conversationId).toBe("conv-parent-b");
    expect(offlineWakes[0]!.message).toContain('run_id="r-sqlite-only"');
    expect(offlineWakes[0]!.message).toContain('reason="interrupted"');
    expect(offlineWakes.some((w) => w.message.includes("r-flaky"))).toBe(false);
    await offlineSidecar.stop();
  });

  it("extracts nested instance.siteId on workflow.hole-reached and delivers human_responded wakeups via interaction.parentSessionId", async () => {
    const holeMsg = formatWorkflowWakeupMessage({
      sequence: 83060,
      createdAt: Date.now(),
      scope: "run:dwfrun-hole-live",
      type: "workflow.hole-reached",
      payload: {
        runId: "dwfrun-hole-live",
        runName: "架构重构流水线",
        parentSessionId: "conv-hole-parent",
        event: {
          type: "hole-reached",
          instance: { siteId: "hole#b962c4b0", ordinal: 1 },
          name: "确认发布方案与回滚策略",
          prompt: "内部提示：不要在前端暴露路径",
        },
      },
    });
    expect(holeMsg).toBeDefined();
    expect(holeMsg).toContain('hole_site_id="hole#b962c4b0"');
    expect(holeMsg).toContain('action: "request_decision"');
    expect(holeMsg).toContain('action: "fill_hole"');

    const root = mkdtempSync(join(tmpdir(), "plexus-l2-human-resp-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const paths = resolvePlexusPaths({ homeDir: join(root, ".plexus"), appDataDir: join(root, ".appdata") });
    const daemon = new PlexusDaemon({ paths, enableLock: false });
    cleanups.push(() => daemon.stop());
    const conn = await daemon.start();

    const wakes: Array<{ conversationId: string; message: string }> = [];
    const sidecar = await startPlexusSidecarServer({
      cursorFilePath: join(root, "wake-cursor.json"),
      dbPath: paths.dbPath,
      getDaemonEndpoint: () => ({ url: conn.url, token: conn.token }),
      onWakeConversation: (target) => {
        wakes.push({ conversationId: target.conversationId, message: target.message });
      },
    });
    cleanups.push(() => sidecar.stop());

    daemon.bus.publish({
      scope: "session:conv-standalone-parent",
      type: "interaction.human_responded",
      payload: {
        interaction: {
          interactionId: "int-standalone-1",
          title: "最终方案确认",
          summaryLabel: "架构重构流水线",
          runId: "dwfrun-hole-live",
          parentSessionId: "conv-standalone-parent",
        },
        decision: {
          outcome: "selected",
          value: "opt_a",
          label: "方案 A（主分支验证）",
          reason: "保持核心接口兼容性",
        },
      },
    });

    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && wakes.length < 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.conversationId).toBe("conv-standalone-parent");
    expect(wakes[0]!.message).toContain("<interaction-decision");
    expect(wakes[0]!.message).toContain("方案 A（主分支验证） (opt_a)");
    expect(wakes[0]!.message).toContain("补充说明：保持核心接口兼容性");

    // Verify group.native_wakeup delivers directly to targetConversationId + projectId
    const groupWakes: Array<{ conversationId: string; projectId?: string; message: string }> = [];
    const sidecarGroup = await startPlexusSidecarServer({
      cursorFilePath: join(root, "group-wake-cursor.json"),
      dbPath: paths.dbPath,
      getDaemonEndpoint: () => ({ url: conn.url, token: conn.token }),
      onWakeConversation: (target) => {
        groupWakes.push(target);
      },
    });
    cleanups.push(() => sidecarGroup.stop());
    const sseReadyDeadline = Date.now() + 3000;
    while (Date.now() < sseReadyDeadline && daemon.activeSseClientCount < 2) {
      await new Promise((r) => setTimeout(r, 20));
    }

    daemon.bus.publish({
      scope: "group:grp_demo",
      type: "group.native_wakeup",
      senderId: "codex-1",
      targetIds: ["conv-agy-member-2"],
      payload: {
        groupId: "grp_demo",
        groupName: "核心协作群",
        boardId: "board_demo",
        seq: 7,
        channel: "main",
        fromAlias: "codex-1",
        targetAlias: "agy-2",
        targetConversationId: "conv-agy-member-2",
        projectId: "proj-agy-workspace-2",
        body: "@agy-2 请检查最新看板卡片",
        roster: ["@codex-1 (codex)", "@agy-2 (antigravity)"],
      },
    });

    const gDeadline = Date.now() + 4000;
    while (Date.now() < gDeadline && groupWakes.length < 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(groupWakes).toHaveLength(1);
    expect(groupWakes[0]!.conversationId).toBe("conv-agy-member-2");
    expect(groupWakes[0]!.projectId).toBe("proj-agy-workspace-2");
    expect(groupWakes[0]!.message).toContain('<plexus-group-message group_id="grp_demo"');
    expect(groupWakes[0]!.message).toContain("@agy-2 请检查最新看板卡片");

    // Multimodal group.native_wakeup carries staged image/file paths & /skills cleanly (including empty body).
    const mmWakeMsg = formatWorkflowWakeupMessage({
      sequence: 88,
      scope: "group:grp_demo",
      type: "group.native_wakeup",
      createdAt: Date.now(),
      payload: {
        groupId: "grp_demo",
        groupName: "核心协作群",
        boardId: "board_demo",
        seq: 8,
        channel: "main",
        fromAlias: "用户",
        targetAlias: "agy-2",
        targetConversationId: "conv-agy-member-2",
        body: "",
        skills: ["wish-coding-principles"],
        images: [{ name: "shot.png", mimeType: "image/png", path: "C:/Plexus/group-attachments/grp_demo/m8/img-01-shot.png" }],
        files: [{ name: "spec.pdf", mimeType: "application/pdf", path: "C:/Plexus/group-attachments/grp_demo/m8/file-01-spec.pdf" }],
      },
    });
    expect(mmWakeMsg).toBeDefined();
    expect(mmWakeMsg).toContain("/wish-coding-principles");
    expect(mmWakeMsg).toContain("img-01-shot.png");
    expect(mmWakeMsg).toContain("file-01-spec.pdf");
    expect(mmWakeMsg).toContain("read_file");

    await sidecarGroup.stop();
    await sidecar.stop();
  });
});
