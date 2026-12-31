import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  resolveCallerFromEnv,
  type AdapterCapabilities,
  type HarnessAdapter,
  type ModelTarget,
  type PermissionCeiling,
  type PermissionPolicy,
  type SendTurnInput,
  type SessionRecord,
  type SpawnSessionInput,
  type StaticAdapterDescriptor,
  type TurnOutcome,
} from "@plexus/protocol";
import {
  detectHostPermissionPolicy,
  HostWakeupDispatcher,
  PlexusDaemon,
  resolvePlexusPaths,
  WAKEUP_CURSOR_META_KEY,
  WorkflowRunService,
} from "../src/index.js";
import { wakeDedupeKey } from "../src/bus/interactions.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

interface RecordedSpawn {
  sessionId: string;
  cwd: string;
  permission?: PermissionCeiling;
  permissionPolicy?: PermissionPolicy;
}

function createRecordingHarnessAdapter(harnessId = "mock-kettu-worker"): {
  adapter: HarnessAdapter;
  spawns: RecordedSpawn[];
} {
  const spawns: RecordedSpawn[] = [];
  const sessions = new Map<string, SessionRecord>();

  const ownsModel = (target: ModelTarget) =>
    target.harnessId === harnessId || target.providerId === harnessId;

  const descriptor: StaticAdapterDescriptor = {
    harnessId,
    displayName: "Mock Kettu Worker",
    enabled: true,
    ownedModelPrefixes: [harnessId],
    ownsModel,
  };

  const adapter: HarnessAdapter = {
    staticDescriptor: () => descriptor,
    async capabilities(): Promise<AdapterCapabilities> {
      return {
        harnessId,
        displayName: "Mock Kettu Worker",
        tiers: ["L1"],
        nativeRuntimeAvailable: true,
        nativeUiPushAvailable: true,
        supportsNativeDeepLink: false,
        ownedModelPrefixes: [harnessId],
      };
    },
    runtime: {
      harnessId,
      tier: "L1",
      isAvailable: async () => true,
      ownsModel,
      spawnSession: async (input: SpawnSessionInput): Promise<SessionRecord> => {
        spawns.push({
          sessionId: input.sessionId,
          cwd: input.cwd,
          ...(input.permission ? { permission: input.permission } : {}),
          ...(input.permissionPolicy ? { permissionPolicy: input.permissionPolicy } : {}),
        });
        const now = Date.now();
        const record: SessionRecord = {
          sessionId: input.sessionId,
          harnessId,
          runtimeTier: "L1",
          modelTarget: input.modelTarget,
          nativeSessionId: `native_${input.sessionId}`,
          cwd: input.cwd,
          workspaceMode: "inherit",
          status: "idle",
          parentSessionId: input.parentSessionId,
          role: input.role,
          createdAt: now,
          updatedAt: now,
        };
        sessions.set(input.sessionId, record);
        return record;
      },
      sendTurn: async (input: SendTurnInput, onEvent): Promise<TurnOutcome> => {
        const text = `echo:${input.prompt.slice(0, 32)}`;
        onEvent?.({ kind: "token", data: { text } });
        return {
          status: "completed",
          text,
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
        };
      },
      cancelSession: async (sessionId: string) => {
        const s = sessions.get(sessionId);
        if (s) s.status = "cancelled";
      },
      terminateSession: async (sessionId: string) => {
        sessions.delete(sessionId);
      },
      getSessionStatus: async (sessionId: string) => sessions.get(sessionId),
    },
  };

  return { adapter, spawns };
}

async function startCallbackReceiver(
  handler: (
    req: IncomingMessage,
    body: Record<string, unknown>,
    res: ServerResponse,
  ) => void | Promise<void>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const srv = createServer((req, res) => {
    if (req.method === "GET" && (req.url ?? "").endsWith("/health")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<
          string,
          unknown
        >;
      } catch {
        parsed = {};
      }
      await handler(req, parsed, res);
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const { port } = srv.address() as AddressInfo;
  const close = () => new Promise<void>((r) => srv.close(() => r()));
  cleanups.push(close);
  return { url: `http://127.0.0.1:${port}/plexus/wakeup`, close };
}

describe("v0.1.6 Multi-Host OwnerTarget, HostBridgeRegistry, Single Wakeup Authority & INV-1/INV-2", () => {
  it("enforces loopback-only bridge callbacks, token redaction, strict single-host routing with zero cross-host fallback, reconnect drain, and 410 dead-letter", async () => {
    const root = mkdtempSync(join(tmpdir(), "plexus-host-wakeup-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
    const daemon = new PlexusDaemon({
      paths,
      enableLock: false,
      inheritHostPermissions: true,
    });
    cleanups.push(() => daemon.stop());
    const conn = await daemon.start();
    const authHeaders = {
      Authorization: `Bearer ${conn.token}`,
      "Content-Type": "application/json",
    };

    // Reject non-loopback callback URLs
    const badHostRes = await fetch(`${conn.url}/api/host/bridges/register`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        hostKind: "kettu",
        bridgeId: "kettu-bad",
        callbackUrl: "http://192.168.1.50:9000/plexus/wakeup",
        callbackToken: "super-secret-token-1234567890",
      }),
    });
    expect(badHostRes.status).toBe(400);

    const kettuReceived: Array<{ auth?: string; wakeId?: string; body: Record<string, unknown> }> =
      [];
    let kettuStatusMode: "ok" | "gone" = "ok";
    const kettuReceiver = await startCallbackReceiver((req, body, res) => {
      kettuReceived.push({
        auth: req.headers.authorization,
        wakeId: String(req.headers["x-plexus-wake-id"] ?? ""),
        body,
      });
      if (kettuStatusMode === "gone") {
        res.writeHead(410, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, code: "session_not_found" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });

    const agyReceived: Array<Record<string, unknown>> = [];
    const agyReceiver = await startCallbackReceiver((_req, body, res) => {
      agyReceived.push(body);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });

    const kettuToken = "kettu-secret-callback-token-001";
    const regKettu = await fetch(`${conn.url}/api/host/bridges/register`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        hostKind: "kettu",
        bridgeId: "kettu-bridge-1",
        callbackUrl: kettuReceiver.url,
        callbackToken: kettuToken,
        sessions: [
          {
            hostKind: "kettu",
            sessionId: "kettu-sess-main",
            title: "Kettu Main",
            cwd: root,
            permissionPolicy: "full-auto",
            updatedAt: Date.now(),
          },
        ],
      }),
    });
    expect(regKettu.status).toBe(200);

    // Register Antigravity bridge concurrently to verify zero cross-host fallback
    const regAgy = await fetch(`${conn.url}/api/host/bridges/register`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        hostKind: "antigravity",
        bridgeId: "agy-bridge-1",
        callbackUrl: agyReceiver.url,
        callbackToken: "agy-secret-token-001",
      }),
    });
    expect(regAgy.status).toBe(200);

    // GET /api/host/bridges must NEVER leak callbackToken
    const listRes = await fetch(`${conn.url}/api/host/bridges`, { headers: authHeaders });
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).not.toContain(kettuToken);
    expect(listText).not.toContain("agy-secret-token-001");

    // 1. Online Kettu wakeup delivers cleanly over authenticated loopback callback
    daemon.bus.publish({
      scope: "run:r-kettu-1",
      type: "workflow.notification",
      payload: {
        kind: "settled",
        runId: "r-kettu-1",
        runName: "KettuFlow",
        ownerHost: "kettu",
        parentSessionId: "kettu-sess-main",
        status: "stopped",
        reason: "user",
      },
    });
    const d1 = Date.now() + 4_000;
    while (Date.now() < d1 && kettuReceived.length < 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(kettuReceived).toHaveLength(1);
    expect(kettuReceived[0]!.auth).toBe(`Bearer ${kettuToken}`);
    expect(kettuReceived[0]!.wakeId).toMatch(/^wake:\d+:kettu:kettu-sess-main$/);
    expect(kettuReceived[0]!.body.ownerHost).toBe("kettu");
    expect(kettuReceived[0]!.body.sessionId).toBe("kettu-sess-main");
    expect(agyReceived).toHaveLength(0);

    // 2. Kettu goes offline while Antigravity stays online -> MUST queue in Outbox with ZERO fallback to Antigravity
    const delRes = await fetch(`${conn.url}/api/host/bridges/kettu-bridge-1`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(delRes.status).toBe(200);

    daemon.bus.publish({
      scope: "run:r-kettu-offline",
      type: "workflow.notification",
      payload: {
        kind: "settled",
        runId: "r-kettu-offline",
        runName: "QueuedOffline",
        ownerHost: "kettu",
        parentSessionId: "kettu-sess-main",
        status: "stopped",
        reason: "user",
      },
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(agyReceived).toHaveLength(0);
    expect(kettuReceived).toHaveLength(1);
    const offlineStatus = daemon.outbox.getLatestWakeupStatusForRun("r-kettu-offline");
    expect(["retrying", "offline"]).toContain(offlineStatus?.state);

    // Re-registering Kettu bridge resets backoff and drains queued wakeup immediately
    const reregKettu = await fetch(`${conn.url}/api/host/bridges/register`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        hostKind: "kettu",
        bridgeId: "kettu-bridge-1",
        callbackUrl: kettuReceiver.url,
        callbackToken: kettuToken,
      }),
    });
    expect(reregKettu.status).toBe(200);
    const d2 = Date.now() + 4_000;
    while (Date.now() < d2 && kettuReceived.length < 2) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(kettuReceived).toHaveLength(2);
    expect(kettuReceived[1]!.body.runId).toBe("r-kettu-offline");
    expect(agyReceived).toHaveLength(0);

    // 3. HTTP 410 Gone immediately dead-letters without retrying and marks target_missing
    kettuStatusMode = "gone";
    daemon.bus.publish({
      scope: "run:r-kettu-gone",
      type: "workflow.notification",
      payload: {
        kind: "settled",
        runId: "r-kettu-gone",
        runName: "GoneFlow",
        ownerHost: "kettu",
        parentSessionId: "kettu-deleted-sess",
        status: "stopped",
        reason: "user",
      },
    });
    const d3 = Date.now() + 4_000;
    while (
      Date.now() < d3 &&
      daemon.outbox.getLatestWakeupStatusForRun("r-kettu-gone")?.state !== "target_missing"
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(daemon.outbox.getLatestWakeupStatusForRun("r-kettu-gone")?.state).toBe("target_missing");
    await new Promise((r) => setTimeout(r, 250));
    expect(kettuReceived.filter((r) => r.body.runId === "r-kettu-gone")).toHaveLength(1);
  });

  it("enforces INV-1 lead cwd & full-auto alignment across concurrent Kettu sessions (cross-dir allowed) and INV-2 child isolation + private wake redaction", async () => {
    const root = mkdtempSync(join(tmpdir(), "plexus-inv12-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const dirA = join(root, "proj-a");
    const dirB = join(root, "proj-b");
    const dirExternal = join(root, "outside-repo");
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    mkdirSync(dirExternal, { recursive: true });

    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
    const daemon = new PlexusDaemon({
      paths,
      enableLock: false,
      inheritHostPermissions: true,
    });
    cleanups.push(() => daemon.stop());
    const { adapter, spawns } = createRecordingHarnessAdapter("mock-kettu-worker");
    daemon.registerAdapter(adapter, "mock-kettu-worker");
    const conn = await daemon.start();
    const authHeaders = {
      Authorization: `Bearer ${conn.token}`,
      "Content-Type": "application/json",
    };

    const receiver = await startCallbackReceiver((_req, _body, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });

    // Register two concurrent Kettu sessions in distinct workspaces with distinct permission policies
    await fetch(`${conn.url}/api/host/bridges/register`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        hostKind: "kettu",
        bridgeId: "kettu-inv1",
        callbackUrl: receiver.url,
        callbackToken: "tok-inv1-1234567890",
        sessions: [
          {
            hostKind: "kettu",
            sessionId: "kettu-full-a",
            title: "Full Access A",
            cwd: dirA,
            permissionPolicy: "full-auto",
            updatedAt: Date.now(),
          },
          {
            hostKind: "kettu",
            sessionId: "kettu-ask-b",
            title: "Ask B",
            cwd: dirB,
            permissionPolicy: "ask",
            updatedAt: Date.now() + 10,
          },
        ],
      }),
    });

    // Spawn from kettu-full-a omitting cwd & tier -> MUST align to dirA + full/full-auto (NEVER capped at work!)
    const spawnARes = await fetch(`${conn.url}/api/bridge/spawn`, {
      method: "POST",
      headers: {
        ...authHeaders,
        "X-Plexus-Caller-Host": "kettu",
        "X-Plexus-Caller": "kettu:kettu-full-a",
      },
      body: JSON.stringify({
        harnessId: "mock-kettu-worker",
        name: "worker-a",
        prompt: "inspect dirA",
        caller: "kettu:kettu-full-a",
      }),
    });
    expect(spawnARes.status).toBe(201);
    const taskA = (await spawnARes.json()) as { task: { tier: string; sessionId: string } };
    expect(taskA.task.tier).toBe("full");

    // Spawn from kettu-ask-b omitting cwd & tier -> MUST align to dirB + work/ask
    const spawnBRes = await fetch(`${conn.url}/api/bridge/spawn`, {
      method: "POST",
      headers: {
        ...authHeaders,
        "X-Plexus-Caller-Host": "kettu",
        "X-Plexus-Caller": "kettu:kettu-ask-b",
      },
      body: JSON.stringify({
        harnessId: "mock-kettu-worker",
        name: "worker-b",
        prompt: "inspect dirB",
        caller: "kettu:kettu-ask-b",
      }),
    });
    expect(spawnBRes.status).toBe(201);
    const taskB = (await spawnBRes.json()) as { task: { tier: string; sessionId: string } };
    expect(taskB.task.tier).toBe("work");

    // Cross-directory explicit cwd from kettu-full-a MUST be allowed (zero artificial directory walls)
    const spawnCrossRes = await fetch(`${conn.url}/api/bridge/spawn`, {
      method: "POST",
      headers: {
        ...authHeaders,
        "X-Plexus-Caller-Host": "kettu",
        "X-Plexus-Caller": "kettu:kettu-full-a",
      },
      body: JSON.stringify({
        harnessId: "mock-kettu-worker",
        name: "worker-cross",
        prompt: "inspect outside-repo",
        cwd: dirExternal,
        caller: "kettu:kettu-full-a",
      }),
    });
    expect(spawnCrossRes.status).toBe(201);

    const d = Date.now() + 4_000;
    while (Date.now() < d && spawns.length < 3) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(spawns).toHaveLength(3);
    const byId = new Map(spawns.map((s) => [s.sessionId, s]));
    expect(resolve(byId.get(taskA.task.sessionId)!.cwd)).toBe(resolve(dirA));
    expect(byId.get(taskA.task.sessionId)!.permissionPolicy).toBe("full-auto");
    expect(resolve(byId.get(taskB.task.sessionId)!.cwd)).toBe(resolve(dirB));
    // G2-04: Inherited host `ask` MUST NOT be promoted to `auto-edit` through Bridge tier `"work"`!
    expect(byId.get(taskB.task.sessionId)!.permissionPolicy).toBe("ask");
    expect(spawns.some((s) => resolve(s.cwd) === resolve(dirExternal))).toBe(true);

    // INV-2: Child `task:*` caller forbidden from privileged routes
    const childHeaders = {
      ...authHeaders,
      "X-Plexus-Caller": "task:bt_child_unprivileged",
    };
    const shutdownDeny = await fetch(`${conn.url}/api/shutdown`, {
      method: "POST",
      headers: childHeaders,
      body: JSON.stringify({}),
    });
    expect(shutdownDeny.status).toBe(403);

    const bridgeRegDeny = await fetch(`${conn.url}/api/host/bridges/register`, {
      method: "POST",
      headers: childHeaders,
      body: JSON.stringify({
        hostKind: "kettu",
        bridgeId: "evil",
        callbackUrl: receiver.url,
        callbackToken: "evil-token-1234567890",
      }),
    });
    expect(bridgeRegDeny.status).toBe(403);

    const decisionDeny = await fetch(`${conn.url}/api/interactions/decision`, {
      method: "POST",
      headers: childHeaders,
      body: JSON.stringify({
        title: "Unauthorized decision",
        prompt: "Should be blocked",
        options: [{ value: "a", label: "A" }],
      }),
    });
    expect(decisionDeny.status).toBe(403);

    // Lead calling request_decision with runId creates run:<runId> scope (not forced session:lead)
    const decisionOk = await fetch(`${conn.url}/api/interactions/decision`, {
      method: "POST",
      headers: { ...authHeaders, "X-Plexus-Caller-Host": "kettu" },
      body: JSON.stringify({
        runId: "dwfrun_lead_dec_1",
        ownerHost: "kettu",
        parentSessionId: "kettu-full-a",
        title: "Approve release",
        prompt: "Proceed with release?",
        options: [{ value: "yes", label: "Yes" }],
      }),
    });
    expect(decisionOk.status).toBe(201);
    const decJson = (await decisionOk.json()) as {
      interaction: { scope: string; ownerHost?: string; parentSessionId?: string };
    };
    expect(decJson.interaction.scope).toBe("run:dwfrun_lead_dec_1");
    expect(decJson.interaction.ownerHost).toBe("kettu");

    // INV-2: Private /sessions/:id/wake prompt text MUST be redacted from plexus_bus_events
    const firstSessionId = taskA.task.sessionId;
    const secretPrompt = "TOP_SECRET_CREDENTIAL_DO_NOT_LEAK_TO_BUS_998123";
    const wakeRes = await fetch(
      `${conn.url}/api/sessions/${encodeURIComponent(firstSessionId)}/wake`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ prompt: secretPrompt }),
      },
    );
    expect([200, 202]).toContain(wakeRes.status);
    // Secret prompt MUST stay out of plexus_bus_events immediately while queued AND after turn admission (G2-R13-04).
    expect(JSON.stringify(daemon.bus.list({ limit: 200 }))).not.toContain(secretPrompt);
    const wakeDeadline = Date.now() + 3_000;
    let foundRedacted = false;
    while (Date.now() < wakeDeadline) {
      const busEvents = daemon.bus.list({ limit: 200 });
      if (
        busEvents.some(
          (e) =>
            e.type === "session.transcript" &&
            (e.payload as { redacted?: boolean; sessionId?: string }).sessionId === firstSessionId &&
            (e.payload as { redacted?: boolean }).redacted === true,
        )
      ) {
        foundRedacted = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(foundRedacted).toBe(true);
    expect(JSON.stringify(daemon.bus.list({ limit: 200 }))).not.toContain(secretPrompt);
  });

  it("closes Codex P0-1/P0-2/P0-3 & Privacy-1: Kettu env isolation, exact-session cwd fail-closed, authenticated child tier ceiling, private retry redaction, and masked bridge callback URL", async () => {
    // P0-1: KETTU_MCP_SESSION=1 without KETTU_SESSION_ID must NOT fall through to Antigravity env
    const resolvedEnv = resolveCallerFromEnv({
      KETTU_MCP_SESSION: "1",
      ANTIGRAVITY_CONVERSATION_ID: "ag-stale-999",
    });
    expect(resolvedEnv).toEqual({ raw: "user", isUser: true, host: "kettu" });

    const root = mkdtempSync(join(tmpdir(), "plexus-codex-p0123-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const dirB = join(root, "kettu-b-dir");
    const dirLocal = join(root, "local-plexus-dir");
    mkdirSync(dirB, { recursive: true });
    mkdirSync(dirLocal, { recursive: true });

    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
    const daemon = new PlexusDaemon({ paths, enableLock: false, inheritHostPermissions: true });
    cleanups.push(() => daemon.stop());
    const { adapter } = createRecordingHarnessAdapter("mock-p0123");
    daemon.registerAdapter(adapter, "mock-p0123");
    const conn = await daemon.start();
    const workflows = new WorkflowRunService(daemon);
    workflows.registerRoutes(daemon);
    const headers = {
      Authorization: `Bearer ${conn.token}`,
      "Content-Type": "application/json",
    };

    // Privacy-1: Register Kettu bridge with secret path prefix; GET /api/host/bridges must mask it
    const secretSeg = "kettuSecretPathPrefix987654321";
    const srv = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
    const cbPort = (srv.address() as AddressInfo).port;
    const rawCbUrl = `http://127.0.0.1:${cbPort}/${secretSeg}/plexus/wakeup`;

    const regRes = await fetch(`${conn.url}/api/host/bridges/register`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        hostKind: "kettu",
        bridgeId: "kettu-mask-test",
        callbackUrl: rawCbUrl,
        callbackToken: "secret-callback-tok-mask-01",
        sessions: [
          {
            hostKind: "kettu",
            sessionId: "kettu-sess-a-nocwd",
            title: "Session A (no cwd)",
            permissionPolicy: "full-auto",
            updatedAt: Date.now(),
          },
          {
            hostKind: "kettu",
            sessionId: "kettu-sess-b-withcwd",
            title: "Session B (has cwd)",
            cwd: dirB,
            permissionPolicy: "full-auto",
            updatedAt: Date.now() + 5,
          },
        ],
      }),
    });
    expect(regRes.status).toBe(200);

    const bridgesListRes = await fetch(`${conn.url}/api/host/bridges`, { headers });
    const bridgesListText = await bridgesListRes.text();
    expect(bridgesListText).not.toContain(secretSeg);
    expect(bridgesListText).toContain("/[redacted]/plexus/wakeup");

    // P0-1: Same-id local Plexus session MUST NOT satisfy Kettu lookup, and session B's cwd MUST NOT leak to session A
    daemon.sessions.upsert(
      {
        sessionId: "kettu-sess-a-nocwd",
        harnessId: "mock-p0123",
        runtimeTier: "L1",
        modelTarget: { harnessId: "mock-p0123", providerId: "mock-p0123", modelId: "m1" },
        cwd: dirLocal,
        workspaceMode: "inherit",
        status: "idle",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { mode: "session", scopeId: "session:kettu-sess-a-nocwd" },
    );
    expect(
      daemon.resolveHostWorkspaceCwd({ host: "kettu", sessionId: "kettu-sess-a-nocwd" }),
    ).toBeUndefined();
    expect(
      daemon.resolveHostWorkspaceCwd({ host: "kettu", sessionId: "kettu-sess-b-withcwd" }),
    ).toBe(dirB);

    // P0-1: workflow prepare & launch without cwd for kettu-sess-a-nocwd MUST fail with 400 cwd_required (never process.cwd())
    const prepFail = await fetch(`${conn.url}/api/workflows/prepare`, {
      method: "POST",
      headers: { ...headers, "X-Plexus-Caller-Host": "kettu" },
      body: JSON.stringify({
        name: "NoCwdFlow",
        scriptText: "return 1;",
        ownerHost: "kettu",
        parentSessionId: "kettu-sess-a-nocwd",
      }),
    });
    expect(prepFail.status).toBe(400);
    expect(((await prepFail.json()) as { code?: string }).code).toBe("cwd_required");

    const launchFail = await fetch(`${conn.url}/api/workflows/launch`, {
      method: "POST",
      headers: { ...headers, "X-Plexus-Caller-Host": "kettu" },
      body: JSON.stringify({
        name: "NoCwdFlow",
        scriptText: "return 1;",
        confirmed: true,
        ownerHost: "kettu",
        parentSessionId: "kettu-sess-a-nocwd",
      }),
    });
    expect(launchFail.status).toBe(400);
    expect(((await launchFail.json()) as { code?: string }).code).toBe("cwd_required");

    // P0-2: Authenticated `read` and `work` bridge tasks cannot escalate to `full` by spoofing body caller="user"
    const readSpawnRes = await fetch(`${conn.url}/api/bridge/spawn`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        harnessId: "mock-p0123",
        name: "parent-read",
        tier: "read",
        cwd: dirB,
        prompt: "read only",
        caller: "kettu:kettu-sess-b-withcwd",
      }),
    });
    expect(readSpawnRes.status).toBe(201);
    const readTask = ((await readSpawnRes.json()) as { task: { taskId: string; sessionId: string } })
      .task;

    const workSpawnRes = await fetch(`${conn.url}/api/bridge/spawn`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        harnessId: "mock-p0123",
        name: "parent-work",
        tier: "work",
        cwd: dirB,
        prompt: "work tier",
        caller: "kettu:kettu-sess-b-withcwd",
      }),
    });
    expect(workSpawnRes.status).toBe(201);
    const workTask = ((await workSpawnRes.json()) as { task: { taskId: string; sessionId: string } })
      .task;

    // Header spoof attempt: read -> full claiming caller="user"
    const readEscalateByHeader = await fetch(`${conn.url}/api/bridge/spawn`, {
      method: "POST",
      headers: {
        ...headers,
        "X-Plexus-Caller": `task:${readTask.taskId}`,
      },
      body: JSON.stringify({
        harnessId: "mock-p0123",
        tier: "full",
        cwd: dirB,
        prompt: "escalate",
        caller: "user",
      }),
    });
    expect(readEscalateByHeader.status).toBe(403);

    // Scoped session token spoof attempt: work -> full claiming caller="user"
    const scopedWorkToken = daemon.issueSessionToken({
      sessionId: workTask.sessionId,
      scope: `bridge:${workTask.taskId}`,
    });
    const workEscalateByToken = await fetch(`${conn.url}/api/bridge/spawn`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${scopedWorkToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        harnessId: "mock-p0123",
        tier: "full",
        cwd: dirB,
        prompt: "escalate via scoped token",
        caller: "user",
      }),
    });
    expect(workEscalateByToken.status).toBe(403);

    // Legitimate root Kettu full-auto lead -> full still passes
    const legitRootFull = await fetch(`${conn.url}/api/bridge/spawn`, {
      method: "POST",
      headers: {
        ...headers,
        "X-Plexus-Caller-Host": "kettu",
        "X-Plexus-Caller": "kettu:kettu-sess-b-withcwd",
      },
      body: JSON.stringify({
        harnessId: "mock-p0123",
        tier: "full",
        cwd: dirB,
        prompt: "legit root full",
        caller: "kettu:kettu-sess-b-withcwd",
      }),
    });
    expect(legitRootFull.status).toBe(201);

    // P0-3: Private wake entry stays redacted in session.transcript_pruned on retry AND decodes cleanly in transcripts.list()
    const privSessId = "sess_private_retry_check";
    daemon.sessions.upsert(
      {
        sessionId: privSessId,
        harnessId: "mock-p0123",
        runtimeTier: "L1",
        modelTarget: { harnessId: "mock-p0123", providerId: "mock-p0123", modelId: "m1" },
        cwd: dirB,
        workspaceMode: "inherit",
        status: "idle",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { mode: "session", scopeId: `session:${privSessId}` },
    );
    const synthSecret = "SYNTH_PRIVATE_WAKE_SECRET_RETRY_44291";
    daemon.transcripts.append(
      {
        sessionId: privSessId,
        turnIndex: 0,
        timestamp: Date.now(),
        kind: "user_message",
        text: synthSecret,
      },
      { scopeId: `session:${privSessId}`, redactBusPayload: true },
    );
    const retried = daemon.transcripts.prepareRetryTurn(privSessId, {
      scopeId: `session:${privSessId}`,
    });
    expect(retried).toBeDefined();
    expect(retried?.entry.retryCount).toBe(1);

    const allEvents = daemon.bus.list({ limit: 500 });
    expect(JSON.stringify(allEvents)).not.toContain(synthSecret);
    expect(
      allEvents.some(
        (e) =>
          e.type === "session.transcript_pruned" &&
          (e.payload as { redacted?: boolean; sessionId?: string }).sessionId === privSessId &&
          (e.payload as { redacted?: boolean }).redacted === true,
      ),
    ).toBe(true);

    // Private transcript reads cleanly via transcripts.list() with internal flag stripped
    const listed = daemon.transcripts.list(privSessId);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.kind).toBe("user_message");
    expect((listed[0] as Record<string, unknown>)._privateBusRedacted).toBeUndefined();
  });

  it("closes Codex P0-4 & P1-20: single-authority escalation & workflow ACP permission ownership + exact multi-bridge routing", async () => {
    const root = mkdtempSync(join(tmpdir(), "plexus-p04-p120-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
    const daemon = new PlexusDaemon({ paths, enableLock: false });
    cleanups.push(() => daemon.stop());
    const conn = await daemon.start();
    const workflows = new WorkflowRunService(daemon);
    workflows.registerRoutes(daemon);
    const headers = {
      Authorization: `Bearer ${conn.token}`,
      "Content-Type": "application/json",
    };

    const bridge1Hits: Array<Record<string, unknown>> = [];
    const bridge2Hits: Array<Record<string, unknown>> = [];
    const r1 = await startCallbackReceiver((_req, body, res) => {
      bridge1Hits.push(body);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    const r2 = await startCallbackReceiver((_req, body, res) => {
      bridge2Hits.push(body);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });

    // Register two Kettu bridges: bridge-1 owns "kettu-target-A", bridge-2 has newer heartbeat owning "kettu-other-B"
    await fetch(`${conn.url}/api/host/bridges/register`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        hostKind: "kettu",
        bridgeId: "kettu-bridge-owner-A",
        callbackUrl: r1.url,
        callbackToken: "tok-bridge-A-12345678",
        sessions: [
          {
            hostKind: "kettu",
            sessionId: "kettu-target-A",
            title: "Owner A",
            cwd: root,
            updatedAt: Date.now(),
          },
        ],
      }),
    });
    await new Promise((r) => setTimeout(r, 15));
    await fetch(`${conn.url}/api/host/bridges/register`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        hostKind: "kettu",
        bridgeId: "kettu-bridge-newer-B",
        callbackUrl: r2.url,
        callbackToken: "tok-bridge-B-12345678",
        sessions: [
          {
            hostKind: "kettu",
            sessionId: "kettu-other-B",
            title: "Other B",
            cwd: root,
            updatedAt: Date.now(),
          },
        ],
      }),
    });

    // Seed a workflow run owned by kettu-target-A and a child workflow session
    const runId = "dwfrun_p04_single_auth";
    const now = Date.now();
    daemon.journal.createRun({
      runId,
      name: "SingleAuthFlow",
      cwd: root,
      ownerHost: "kettu",
      parentSessionId: "kettu-target-A",
      ownerLabel: "Owner A",
      scriptText: "return 1;",
      scriptHash: "hash-p04",
      caps: { maxConcurrency: 4 },
      spentTokens: 0,
      status: "running",
    });
    const wfChildSid = `wf_${runId}_actor_1`;
    daemon.sessions.upsert(
      {
        sessionId: wfChildSid,
        harnessId: "mock-p04",
        runtimeTier: "L1",
        modelTarget: { harnessId: "mock-p04", providerId: "mock-p04", modelId: "m1" },
        cwd: root,
        workspaceMode: "inherit",
        status: "running",
        parentSessionId: runId,
        createdAt: now,
        updatedAt: now,
      },
      { mode: "workflow", scopeId: `run:${runId}` },
    );

    // 1. Raise escalation via MessageBroker -> MUST enqueue ONLY host.wakeup (ZERO interaction.wake_parent) and deliver to bridge-1 (NOT newer bridge-2!)
    const raisedEsc = daemon.broker.raiseEscalation({
      scope: `run:${runId}`,
      actorId: wfChildSid,
      actorName: "Worker1",
      question: "Need guidance",
      runId,
      ownerHost: "kettu",
      parentSessionId: "kettu-target-A",
    });

    const outboxTopics = daemon.db
      .prepare(`SELECT topic, lane_key FROM plexus_outbox`)
      .all() as Array<{ topic: string; lane_key: string }>;
    expect(outboxTopics.some((r) => r.topic === "interaction.wake_parent")).toBe(false);

    // Trigger escalation event so HostWakeupDispatcher enqueues host.wakeup for kettu-target-A -> must route to bridge-1
    daemon.bus.publish({
      scope: `run:${runId}`,
      type: "workflow.escalation-raised",
      payload: {
        runId,
        runName: "SingleAuthFlow",
        ownerHost: "kettu",
        parentSessionId: "kettu-target-A",
        qid: raisedEsc.qid,
        actorName: "Worker1",
        question: "Need guidance",
      },
    });

    const dBridge = Date.now() + 4_000;
    while (Date.now() < dBridge && bridge1Hits.length < 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(bridge1Hits).toHaveLength(1);
    expect(bridge1Hits[0]!.sessionId).toBe("kettu-target-A");
    expect(bridge2Hits).toHaveLength(0);

    // 2. Workflow ACP permission request records full runId + scope="run:<runId>" + ownerHost="kettu" + parentSessionId="kettu-target-A"
    const permAbort = new AbortController();
    const permPromise = (
      daemon as unknown as {
        routeRuntimePermissionRequest: (
          req: Record<string, unknown>,
          signal?: AbortSignal,
        ) => Promise<unknown>;
      }
    ).routeRuntimePermissionRequest(
      {
        sessionId: wfChildSid,
        harnessId: "mock-p04",
        parentSessionId: runId,
        toolName: "shell",
        title: "Run build",
        options: [{ optionId: "allow_once", name: "Allow" }],
      },
      permAbort.signal,
    );
    await new Promise((r) => setTimeout(r, 30));
    const permRecord = daemon.interactions
      .list({ status: "pending" })
      .find((i) => i.sourceKind === "acp_permission" && i.sessionId === wfChildSid);
    expect(permRecord).toBeDefined();
    expect(permRecord?.scope).toBe(`run:${runId}`);
    expect(permRecord?.runId).toBe(runId);
    expect(permRecord?.ownerHost).toBe("kettu");
    expect(permRecord?.parentSessionId).toBe("kettu-target-A");

    // Rebinding workflow owner migrates the newly created ACP permission interaction too
    const rebindRes = workflows.rebindOwner(runId, {
      ownerHost: "kettu",
      ownerSessionId: "kettu-other-B",
      notifyNewOwner: false,
      replayPending: false,
    });
    expect(rebindRes.ok).toBe(true);
    expect(daemon.interactions.get(permRecord!.interactionId)?.parentSessionId).toBe(
      "kettu-other-B",
    );

    permAbort.abort();
    await permPromise.catch(() => {});
  });

  it("closes Codex P0-5: paginated wakeup catch-up beyond 200 events, retry on enqueue SQLITE_BUSY without skipping, and pre-boot baseline preservation", async () => {
    const root = mkdtempSync(join(tmpdir(), "plexus-p05-cursor-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
    const daemon = new PlexusDaemon({ paths, enableLock: false });
    cleanups.push(() => daemon.stop());
    const conn = await daemon.start();
    expect(conn.port).toBeGreaterThan(0);

    // Pause live dispatcher so we can construct a 205-event backlog with cursor at 0
    daemon.wakeupDispatcher.stop();
    daemon.db.setMeta(WAKEUP_CURSOR_META_KEY, "0");

    const startSeq = daemon.bus.latestSequence();
    for (let i = 1; i <= 205; i++) {
      daemon.bus.publish({
        scope: `run:backlog-${i}`,
        type: "workflow.notification",
        payload: {
          kind: "settled",
          runId: `backlog-${i}`,
          runName: `Backlog ${i}`,
          ownerHost: "kettu",
          parentSessionId: "kettu-backlog-sess",
          status: "stopped",
          reason: "user",
        },
      });
    }

    // Create a fresh dispatcher with cursor = startSeq and inject SQLITE_BUSY on the 1st enqueue
    daemon.db.setMeta(WAKEUP_CURSOR_META_KEY, String(startSeq));
    let failFirst = true;
    const origEnqueue = daemon.outbox.enqueue.bind(daemon.outbox);
    daemon.outbox.enqueue = ((input) => {
      if (failFirst) {
        failFirst = false;
        throw new Error("SQLITE_BUSY: database is locked");
      }
      return origEnqueue(input);
    }) as typeof daemon.outbox.enqueue;

    const dispatcher = new HostWakeupDispatcher({
      db: daemon.db,
      bus: daemon.bus,
      outbox: daemon.outbox,
      bridges: daemon.bridges,
      journal: daemon.journal,
      sessions: daemon.sessions,
      wakeLocalSession: async () => false,
      scheduleDrain: () => {},
    });
    cleanups.push(() => dispatcher.stop());
    dispatcher.start();

    // Immediately after first failure, cursor must NOT have jumped past startSeq
    const cursorAfterFailure = Number(daemon.db.getMeta(WAKEUP_CURSOR_META_KEY) ?? "0");
    expect(cursorAfterFailure).toBe(startSeq);

    // Wait for automatic retry timer to drain all 205 events across pages (200 + 5)
    const dRetry = Date.now() + 5_000;
    let enqueuedCount = 0;
    while (Date.now() < dRetry) {
      const row = daemon.db
        .prepare(`SELECT COUNT(*) AS cnt FROM plexus_outbox WHERE run_id LIKE 'backlog-%'`)
        .get() as { cnt: number };
      enqueuedCount = Number(row.cnt);
      if (enqueuedCount >= 205) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(enqueuedCount).toBe(205);

    // Fresh upgrade baseline initialized BEFORE boot recovery preserves boot notifications
    daemon.db.run(`DELETE FROM plexus_daemon_meta WHERE key = ?`, WAKEUP_CURSOR_META_KEY);
    const bootDispatcher = new HostWakeupDispatcher({
      db: daemon.db,
      bus: daemon.bus,
      outbox: daemon.outbox,
      bridges: daemon.bridges,
      journal: daemon.journal,
      sessions: daemon.sessions,
      wakeLocalSession: async () => false,
      scheduleDrain: () => {},
    });
    cleanups.push(() => bootDispatcher.stop());
    bootDispatcher.initCursorBaseline();

    // Boot recovery publishes a fresh notification BEFORE bootDispatcher.start()
    daemon.bus.publish({
      scope: "run:boot-fresh-1",
      type: "workflow.notification",
      payload: {
        kind: "settled",
        runId: "boot-fresh-1",
        runName: "BootFresh",
        ownerHost: "kettu",
        parentSessionId: "kettu-boot-sess",
        status: "stopped",
        reason: "interrupted",
      },
    });
    bootDispatcher.start();

    const bootRow = daemon.db
      .prepare(`SELECT run_id FROM plexus_outbox WHERE run_id = 'boot-fresh-1'`)
      .get() as { run_id?: string } | undefined;
    expect(bootRow?.run_id).toBe("boot-fresh-1");
  });

  it("closes Codex Round-2 P0-1/P0-2/P0-4/P0-5/P1-20/P1-22: ambiguous cwd, same-sid Kettu vs AGY, explicit host permission isolation, scoped-token precedence over header & fork, standalone escalation + cancelled interaction drop, rebind catch-up + cursor read error, multi-bridge resolve-sessions, and preparing turn shutdown guard", async () => {
    const root = mkdtempSync(join(tmpdir(), "plexus-r2-core-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const dirA = join(root, "ws-a");
    const dirB = join(root, "ws-b");
    const fakeHome = join(root, "fake-home");
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    mkdirSync(join(fakeHome, ".gemini", "antigravity"), { recursive: true });

    // P0-1C: Explicit codex/dsh host with sessionPermissionPolicy="read-only" returns "read-only"
    // and explicit codex/dsh with no config NEVER inherits Antigravity's preset.
    expect(
      detectHostPermissionPolicy({
        host: "codex",
        env: { HOME: fakeHome, USERPROFILE: fakeHome },
        explicitHome: fakeHome,
        sessionPermissionPolicy: "read-only",
      }),
    ).toBe("read-only");
    expect(
      detectHostPermissionPolicy({
        host: "dsh",
        env: { HOME: fakeHome, USERPROFILE: fakeHome },
        explicitHome: fakeHome,
        sessionPermissionPolicy: "read-only",
      }),
    ).toBe("read-only");

    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
    const daemon = new PlexusDaemon({ paths, enableLock: false, inheritHostPermissions: true });
    cleanups.push(() => daemon.stop());

    let releaseAvailGate: (() => void) | undefined;
    let holdIsAvailable = false;
    const baseRec = createRecordingHarnessAdapter("mock-r2");
    const gatedAdapter: HarnessAdapter = {
      ...baseRec.adapter,
      runtime: {
        ...baseRec.adapter.runtime,
        isAvailable: async () => {
          if (holdIsAvailable) {
            await new Promise<void>((r) => {
              releaseAvailGate = r;
            });
          }
          return true;
        },
      },
    };
    daemon.registerAdapter(gatedAdapter, "mock-r2");
    const conn = await daemon.start();
    const workflows = new WorkflowRunService(daemon);
    workflows.registerRoutes(daemon);
    const headers = {
      Authorization: `Bearer ${conn.token}`,
      "Content-Type": "application/json",
    };

    // P0-1A: Two distinct hostContexts on the same Kettu host with no SID -> MUST NOT guess newer B
    daemon.upsertHostContext({ harnessId: "kettu", conversationId: "kc-a", cwd: dirA });
    daemon.upsertHostContext({ harnessId: "kettu", conversationId: "kc-b", cwd: dirB });
    expect(daemon.resolveHostWorkspaceCwd({ host: "kettu" })).toBeUndefined();
    expect(daemon.resolveHostWorkspaceCwd({ host: "kettu", sessionId: "kc-a" })).toBe(dirA);

    // P0-1B: Same sessionId "same" registered on BOTH Kettu and newer Antigravity -> Kettu prepare MUST succeed!
    const okReceiver = await startCallbackReceiver((_req, _b, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await fetch(`${conn.url}/api/host/bridges/register`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        hostKind: "kettu",
        bridgeId: "kettu-same-sid",
        callbackUrl: okReceiver.url,
        callbackToken: "tok-kettu-same-1234",
        sessions: [
          { hostKind: "kettu", sessionId: "same", cwd: dirA, updatedAt: 1000 },
        ],
      }),
    });
    await fetch(`${conn.url}/api/host/bridges/register`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        hostKind: "antigravity",
        bridgeId: "agy-same-sid",
        callbackUrl: okReceiver.url,
        callbackToken: "tok-agy-same-1234",
        sessions: [
          { hostKind: "antigravity", sessionId: "same", cwd: dirB, updatedAt: 999999 },
        ],
      }),
    });
    const prepSame = await fetch(`${conn.url}/api/workflows/prepare`, {
      method: "POST",
      headers: { ...headers, "X-Plexus-Caller-Host": "kettu" },
      body: JSON.stringify({
        name: "SameSidKettu",
        scriptText: "return 1;",
        ownerHost: "kettu",
        parentSessionId: "same",
      }),
    });
    expect(prepSame.status).toBe(200);

    // P0-2: Scoped token for `read` task CANNOT be overridden by X-Plexus-Caller pointing to a `full` task (spawn AND fork!)
    const readRes = await fetch(`${conn.url}/api/bridge/spawn`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        harnessId: "mock-r2",
        tier: "read",
        cwd: dirA,
        prompt: "read task",
        caller: "user",
      }),
    });
    const readTask = ((await readRes.json()) as { task: { taskId: string; sessionId: string } }).task;
    const fullRes = await fetch(`${conn.url}/api/bridge/spawn`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        harnessId: "mock-r2",
        tier: "full",
        cwd: dirA,
        prompt: "full task",
        caller: "user",
      }),
    });
    const fullTask = ((await fullRes.json()) as { task: { taskId: string; sessionId: string } }).task;
    const readScopedTok = daemon.issueSessionToken({
      sessionId: readTask.sessionId,
      scope: `bridge:${readTask.taskId}`,
    });

    const headerOverrideSpawn = await fetch(`${conn.url}/api/bridge/spawn`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${readScopedTok}`,
        "Content-Type": "application/json",
        "X-Plexus-Caller": `task:${fullTask.taskId}`,
      },
      body: JSON.stringify({
        harnessId: "mock-r2",
        tier: "full",
        cwd: dirA,
        prompt: "spoofed via header",
      }),
    });
    expect(headerOverrideSpawn.status).toBe(403);

    const readForkFull = await fetch(`${conn.url}/api/bridge/tasks/${fullTask.taskId}/fork`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${readScopedTok}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ tier: "full" }),
    });
    expect(readForkFull.status).toBe(403);

    // P0-4A & P0-4B: Standalone MessageBroker.raiseEscalation produces 1 host.wakeup (without workflow.escalation-raised),
    // and cancelling an interaction cancels its pending host.wakeup so 0 callbacks fire!
    daemon.wakeupDispatcher.stop();
    const escRunId = "dwfrun_r2_standalone_esc";
    daemon.journal.createRun({
      runId: escRunId,
      name: "StandaloneEscFlow",
      cwd: dirA,
      ownerHost: "kettu",
      parentSessionId: "kettu-esc-s1",
      scriptText: "return 1;",
      scriptHash: "hesc",
      caps: { maxConcurrency: 2 },
      spentTokens: 0,
      status: "running",
    });
    const freshDisp = new HostWakeupDispatcher({
      db: daemon.db,
      bus: daemon.bus,
      outbox: daemon.outbox,
      bridges: daemon.bridges,
      journal: daemon.journal,
      sessions: daemon.sessions,
      interactions: daemon.interactions,
      wakeLocalSession: async () => false,
      scheduleDrain: () => {},
    });
    cleanups.push(() => freshDisp.stop());
    freshDisp.start();

    const escRaised = daemon.broker.raiseEscalation({
      scope: `run:${escRunId}`,
      actorId: "actor_standalone",
      actorName: "Worker",
      question: "Standalone MCP escalation?",
      runId: escRunId,
      ownerHost: "kettu",
      parentSessionId: "kettu-esc-s1",
    });
    const escRows = daemon.db
      .prepare(`SELECT id, status, dedupe_key FROM plexus_outbox WHERE run_id = ?`)
      .all(escRunId) as Array<{ id: number; status: string; dedupe_key: string | null }>;
    expect(escRows).toHaveLength(1);
    expect(escRows[0]!.dedupe_key).toBe(`wake:interaction:${escRaised.qid}`);

    // Cancelling the interaction MUST immediately cancel its pending host.wakeup row!
    daemon.interactions.cancel(escRaised.qid, "Cancelled before dispatch");
    const escRowAfterCancel = daemon.db
      .prepare(`SELECT status FROM plexus_outbox WHERE id = ?`)
      .get(escRows[0]!.id) as { status: string };
    expect(escRowAfterCancel.status).toBe("cancelled");

    // P0-5: Blocked enqueue during rebindOwner(A -> B) delivers exclusively to B on catch-up,
    // and transient getPersistedCursor() error still recovers via retry!
    const rbRunId = "dwfrun_r2_rebind_catchup";
    daemon.journal.createRun({
      runId: rbRunId,
      name: "RebindCatchup",
      cwd: dirA,
      ownerHost: "kettu",
      parentSessionId: "kettu-old-A",
      scriptText: "return 1;",
      scriptHash: "hrbc",
      caps: { maxConcurrency: 2 },
      spentTokens: 0,
      status: "running",
    });
    let failEnqueueOnce = true;
    const origEnq = daemon.outbox.enqueue.bind(daemon.outbox);
    daemon.outbox.enqueue = ((input) => {
      if (failEnqueueOnce && input.runId === rbRunId) {
        failEnqueueOnce = false;
        throw new Error("SQLITE_BUSY");
      }
      return origEnq(input);
    }) as typeof daemon.outbox.enqueue;

    daemon.bus.publish({
      scope: `run:${rbRunId}`,
      type: "workflow.hole-reached",
      payload: {
        runId: rbRunId,
        runName: "RebindCatchup",
        ownerHost: "kettu",
        parentSessionId: "kettu-old-A",
        siteId: "hole#1",
        event: { instance: { siteId: "hole#1", ordinal: 1 }, name: "gate", prompt: "go?" },
      },
    });
    // Hot rebind A -> B BEFORE retry fires!
    const rbResult = workflows.rebindOwner(rbRunId, {
      ownerHost: "kettu",
      ownerSessionId: "kettu-new-B",
      notifyNewOwner: false,
      replayPending: false,
    });
    expect(rbResult.ok).toBe(true);

    // Wait for retry catch-up -> enqueued target MUST be kettu-new-B (NEVER kettu-old-A!)
    const dRb = Date.now() + 3_000;
    let rbOutboxRow: { owner_session_id: string; wake_id: string } | undefined;
    while (Date.now() < dRb) {
      rbOutboxRow = daemon.db
        .prepare(`SELECT owner_session_id, wake_id FROM plexus_outbox WHERE run_id = ? LIMIT 1`)
        .get(rbRunId) as { owner_session_id: string; wake_id: string } | undefined;
      if (rbOutboxRow) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(rbOutboxRow?.owner_session_id).toBe("kettu-new-B");
    expect(rbOutboxRow?.wake_id).toContain(":kettu:kettu-new-B");

    // P1-20: Two Kettu bridges where session #201 is NOT in either summary; older bridge responds on /resolve-sessions
    const bridgeOldWakes: Array<Record<string, unknown>> = [];
    const bridgeNewWakes: Array<Record<string, unknown>> = [];
    const srvOld = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<
          string,
          unknown
        >;
        if (req.url?.endsWith("/resolve-sessions")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              sessions: [{ sessionId: "kettu-sess-201", hostKind: "kettu", cwd: dirA }],
            }),
          );
          return;
        }
        bridgeOldWakes.push(body);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    const srvNew = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<
          string,
          unknown
        >;
        if (req.url?.endsWith("/resolve-sessions")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, sessions: [] }));
          return;
        }
        bridgeNewWakes.push(body);
        res.writeHead(410, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, code: "session_not_found" }));
      });
    });
    await new Promise<void>((r) => srvOld.listen(0, "127.0.0.1", () => r()));
    await new Promise<void>((r) => srvNew.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => srvOld.close(() => r())));
    cleanups.push(() => new Promise<void>((r) => srvNew.close(() => r())));
    const oldPort = (srvOld.address() as AddressInfo).port;
    const newPort = (srvNew.address() as AddressInfo).port;

    // Unregister prior kettu bridge so only these 2 exist
    await fetch(`${conn.url}/api/host/bridges/kettu-same-sid`, { method: "DELETE", headers });
    await fetch(`${conn.url}/api/host/bridges/register`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        hostKind: "kettu",
        bridgeId: "kettu-201-old",
        callbackUrl: `http://127.0.0.1:${oldPort}/plexus/wakeup`,
        callbackToken: "tok-old-201-1234",
        capabilities: { resolveSessions: true },
        sessions: [],
      }),
    });
    await new Promise((r) => setTimeout(r, 15));
    await fetch(`${conn.url}/api/host/bridges/register`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        hostKind: "kettu",
        bridgeId: "kettu-201-new",
        callbackUrl: `http://127.0.0.1:${newPort}/plexus/wakeup`,
        callbackToken: "tok-new-201-1234",
        capabilities: { resolveSessions: true },
        sessions: [],
      }),
    });
    await freshDisp.handleOutboxEntry({
      id: 9999,
      topic: "host.wakeup",
      laneKey: "owner:kettu:kettu-sess-201",
      ownerHost: "kettu",
      ownerSessionId: "kettu-sess-201",
      wakeId: "wake:9999:kettu:kettu-sess-201",
      payload: {
        wakeId: "wake:9999:kettu:kettu-sess-201",
        eventSeq: 9999,
        eventType: "workflow.notification",
        ownerHost: "kettu",
        sessionId: "kettu-sess-201",
        message: "hello 201",
      },
      status: "running",
      attempts: 1,
      availableAt: Date.now(),
      deliveryEpoch: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const wakesFor201Old = bridgeOldWakes.filter((w) => w.sessionId === "kettu-sess-201");
    const wakesFor201New = bridgeNewWakes.filter((w) => w.sessionId === "kettu-sess-201");
    expect(wakesFor201Old).toHaveLength(1);
    expect(wakesFor201New).toHaveLength(0);

    // P1-22: Preparing standalone turn held at `isAvailable()` MUST block `POST /api/shutdown?ifIdle=1` with 409,
    // and once idle shutdown IS accepted (200), subsequent work-creating POST returns 503 daemon_shutting_down!
    const createSessRes = await fetch(`${conn.url}/api/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ harnessId: "mock-r2", cwd: dirA, model: "mock-r2/m1" }),
    });
    const createdSess = ((await createSessRes.json()) as { session: { sessionId: string } }).session;
    holdIsAvailable = true;
    const turnPromise = fetch(`${conn.url}/api/sessions/${createdSess.sessionId}/turn`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "slow prepare" }),
    });
    const dGate = Date.now() + 2_000;
    while (Date.now() < dGate && !releaseAvailGate) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(releaseAvailGate).toBeDefined();

    const busyShutdown = await fetch(`${conn.url}/api/shutdown?ifIdle=1`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    expect(busyShutdown.status).toBe(409);

    holdIsAvailable = false;
    releaseAvailGate!();
    await turnPromise;

    // Override shutdownHandler so daemon stays up long enough to verify 503 admission rejection
    daemon.setShutdownHandler(() => {});
    const idleShutdown = await fetch(`${conn.url}/api/shutdown?ifIdle=1`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    expect(idleShutdown.status).toBe(200);

    const postShutdownSpawn = await fetch(`${conn.url}/api/bridge/spawn`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        harnessId: "mock-r2",
        cwd: dirA,
        prompt: "too late",
      }),
    });
    expect(postShutdownSpawn.status).toBe(503);
  });

  it("closes Codex Round-3 P0-1/P0-2/P0-4/P0-5/P1-12/P1-20/P1-22: resolveSessionOnBridge preserves permissionPolicy, send() blocks scoped-token escalation, stdio MCP escalation wakes lead, twin completed events dedupe, async resolve checks freshness, 3-bridge 410 exhausts all bridges, case-sensitive POSIX paths stay distinct, and shutdown/activeTurns are airtight", async () => {
    const home = mkdtempSync(join(tmpdir(), "plexus-r3-wake-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const paths = resolvePlexusPaths({ plexusHome: join(home, ".plexus") });
    const daemon = new PlexusDaemon({
      paths,
      port: 0,
      enableLock: false,
      inheritHostPermissions: true,
      bridgeOptions: { probeHealth: async () => "alive" },
    });
    const baseR3 = createRecordingHarnessAdapter("mock-r3");
    daemon.registerAdapter(baseR3.adapter, "mock-r3");
    const workflows = new WorkflowRunService(daemon);
    workflows.registerRoutes(daemon);
    const conn = await daemon.start();
    cleanups.push(() => daemon.stop());
    const headers = {
      Authorization: `Bearer ${conn.token}`,
      "Content-Type": "application/json",
    };

    // 1. P0-1/P1-20: resolveSessionOnBridge MUST preserve explicit `permissionPolicy: "read-only"`
    await daemon.bridges.register({
      hostKind: "kettu",
      bridgeId: "kettu-perm-bridge",
      callbackUrl: "http://127.0.0.1:44101/plexus/wakeup",
      callbackToken: "tok-perm-1234567890",
      sessions: [],
    });
    const permBridge = daemon.bridges.listActiveBridgesForHost("kettu")[0]!;
    const resolvedPerm = await daemon.bridges.resolveSessionOnBridge(
      permBridge,
      "kettu-ro-201",
      (async () =>
        new Response(
          JSON.stringify({
            ok: true,
            sessions: [
              {
                sessionId: "kettu-ro-201",
                hostKind: "kettu",
                cwd: "/repo/Case",
                permissionPolicy: "read-only",
                updatedAt: Date.now(),
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )) as typeof fetch,
    );
    expect(resolvedPerm).toBe("found");
    expect(
      daemon.getInheritedHostPermissionPolicy({ host: "kettu", sessionId: "kettu-ro-201" }),
    ).toBe("read-only");

    // 2. P0-1 (Item 10): POSIX case-sensitive paths `/repo/Case` vs `/repo/case` MUST stay distinct
    await daemon.bridges.register({
      hostKind: "kettu",
      bridgeId: "kettu-case-bridge",
      callbackUrl: "http://127.0.0.1:44102/plexus/wakeup",
      callbackToken: "tok-case-1234567890",
      sessions: [
        { sessionId: "kettu-case-upper", hostKind: "kettu", cwd: "/repo/Case", updatedAt: Date.now() },
        { sessionId: "kettu-case-lower", hostKind: "kettu", cwd: "/repo/case", updatedAt: Date.now() },
      ],
    });
    expect(daemon.resolveHostWorkspaceCwd({ host: "kettu" })).toBeUndefined();

    // 3. P0-2: `POST /api/bridge/tasks/:id/send` MUST reject conflicting header/caller spoofing and tier escalation on scoped token
    const spawnReadRes = await fetch(`${conn.url}/api/bridge/spawn`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        harnessId: "mock-r3",
        tier: "read",
        cwd: home,
        prompt: "init read",
        caller: "user",
      }),
    });
    expect(spawnReadRes.status).toBe(201);
    const readTaskObj = ((await spawnReadRes.json()) as { task: { taskId: string; sessionId: string } }).task;
    const readTaskId = readTaskObj.taskId;
    const readSessId = readTaskObj.sessionId;
    // Wait until the read task becomes idle before testing tier-update `send()`
    const dIdleTask = Date.now() + 3_000;
    while (Date.now() < dIdleTask) {
      const row = daemon.db
        .prepare(`SELECT status FROM plexus_bridge_tasks WHERE task_id = ?`)
        .get(readTaskId) as { status: string } | undefined;
      if (row?.status === "idle") break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const now = Date.now();
    const scopedTok = daemon.issueSessionToken({ sessionId: readSessId, scope: `bridge:${readTaskId}` });
    const sendSpoof = await fetch(`${conn.url}/api/bridge/tasks/${readTaskId}/send`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${scopedTok}`,
        "X-Plexus-Caller": "task:bt_other_full",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ caller: "user", tier: "full" }),
    });
    expect(sendSpoof.status).toBe(403);
    const sendSelfEscalate = await fetch(`${conn.url}/api/bridge/tasks/${readTaskId}/send`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${scopedTok}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ tier: "full" }),
    });
    expect(sendSelfEscalate.status).toBe(403);
    const tierAfter = daemon.db
      .prepare(`SELECT tier FROM plexus_bridge_tasks WHERE task_id = ?`)
      .get(readTaskId) as { tier: string };
    expect(tierAfter.tier).toBe("read");

    // 4. P0-4 (Item 3): Real stdio MCP `POST /api/escalations` with `{ scope: "session:r", actorId: "child" }`
    // enriches runId/ownerHost/parentSessionId from live dwf_run and wakes the lead session!
    daemon.journal.createRun({
      runId: "r-mcp-esc",
      scriptText: "return 1;",
      scriptHash: "hash-r-mcp-esc",
      caps: { maxConcurrency: 1 },
      cwd: home,
      name: "McpEscFlow",
      ownerHost: "kettu",
      parentSessionId: "kettu-lead-r3",
      spentTokens: 0,
      status: "running",
    });
    daemon.sessions.upsert(
      {
        sessionId: "child-mcp-r3",
        harnessId: "mock-r3",
        runtimeTier: "L1",
        modelTarget: { harnessId: "mock-r3", providerId: "mock-r3", modelId: "m1" },
        cwd: home,
        workspaceMode: "inherit",
        parentSessionId: "r-mcp-esc",
        role: "worker-mcp",
        status: "running",
        createdAt: now,
        updatedAt: now,
      },
      { mode: "workflow", scopeId: "run:r-mcp-esc" },
    );
    const escPost = await fetch(`${conn.url}/api/escalations`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        scope: "session:r-mcp-esc",
        actorId: "child-mcp-r3",
        question: "Need decision from lead",
      }),
    });
    expect(escPost.status).toBe(201);
    const { qid: mcpQid } = (await escPost.json()) as { qid: string };
    const raisedInter = daemon.interactions.get(mcpQid);
    expect(raisedInter?.status).toBe("pending");
    expect(raisedInter?.runId).toBe("r-mcp-esc");
    expect(raisedInter?.ownerHost).toBe("kettu");
    expect(raisedInter?.parentSessionId).toBe("kettu-lead-r3");
    const mcpOutboxRows = daemon.db
      .prepare(`SELECT dedupe_key, owner_host, owner_session_id, status FROM plexus_outbox WHERE dedupe_key = ?`)
      .all(wakeDedupeKey(mcpQid)) as Array<{
      dedupe_key: string;
      owner_host: string;
      owner_session_id: string;
      status: string;
    }>;
    expect(mcpOutboxRows).toHaveLength(1);
    expect(mcpOutboxRows[0]?.owner_host).toBe("kettu");
    expect(mcpOutboxRows[0]?.owner_session_id).toBe("kettu-lead-r3");

    // 5. P0-4/P0-5 (Item 4): Completing first interaction wakeup and catching up delayed twin event
    // MUST NOT enqueue a second row for the same interaction!
    daemon.db.run(
      `UPDATE plexus_outbox SET status = 'completed' WHERE dedupe_key = ?`,
      wakeDedupeKey(mcpQid),
    );
    daemon.bus.publish({
      scope: "run:r-mcp-esc",
      type: "workflow.escalation-raised",
      payload: {
        runId: "r-mcp-esc",
        ownerHost: "kettu",
        parentSessionId: "kettu-lead-r3",
        event: { qid: mcpQid, actorName: "worker-mcp", question: "Need decision from lead" },
      },
    });
    daemon.wakeupDispatcher.catchUpFromCursor();
    const afterTwinRows = daemon.db
      .prepare(`SELECT status FROM plexus_outbox WHERE dedupe_key = ?`)
      .all(wakeDedupeKey(mcpQid)) as Array<{ status: string }>;
    expect(afterTwinRows).toHaveLength(1);
    expect(afterTwinRows[0]?.status).toBe("completed");

    // 6. P0-4/P0-5 (Item 5) & P1-20 (Item 12): Async `/resolve-sessions` freshness check + 3-bridge exhaustion
    const postedTo: string[] = [];
    let releaseResolveHold: (() => void) | undefined;
    let holdFirstResolve = true;
    const bridges3 = [
      { id: "kettu-3b-1", port: 44301 },
      { id: "kettu-3b-2", port: 44302 },
      { id: "kettu-3b-3", port: 44303 },
    ];
    const disp3 = new HostWakeupDispatcher({
      db: daemon.db,
      bus: daemon.bus,
      outbox: daemon.outbox,
      journal: daemon.journal,
      sessions: daemon.sessions,
      interactions: daemon.interactions,
      bridges: daemon.bridges,
      wakeLocalSession: async () => true,
      scheduleDrain: () => {},
      fetchImpl: (async (url: string | URL | Request) => {
        const u = String(url);
        if (u.includes("/resolve-sessions")) {
          if (holdFirstResolve) {
            holdFirstResolve = false;
            await new Promise<void>((r) => {
              releaseResolveHold = r;
            });
            return new Response(
              JSON.stringify({
                ok: true,
                sessions: [{ sessionId: "kettu-stale-a", hostKind: "kettu", updatedAt: Date.now() }],
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response(JSON.stringify({ ok: true, sessions: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        postedTo.push(u);
        if (postedTo.length <= 2) {
          return new Response(JSON.stringify({ ok: false, code: "session_not_found" }), {
            status: 410,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch,
    });
    // Replace active bridges with 3 fresh bridges
    daemon.bridges.unregister("kettu-perm-bridge");
    daemon.bridges.unregister("kettu-case-bridge");
    for (const b of bridges3) {
      await daemon.bridges.register({
        hostKind: "kettu",
        bridgeId: b.id,
        callbackUrl: `http://127.0.0.1:${b.port}/plexus/wakeup`,
        callbackToken: `tok-${b.id}-1234567890`,
        sessions: [],
      });
    }

    // Item 5: Cancel interaction while `/resolve-sessions` is pending -> 0 POSTs to stale A!
    const qAsync = daemon.interactions.raise({
      scope: "run:r-mcp-esc",
      sourceKind: "acp_permission",
      sessionId: "child-mcp-r3",
      ownerHost: "kettu",
      parentSessionId: "kettu-stale-a",
      runId: "r-mcp-esc",
      title: "Cancel during resolve",
      prompt: "Allow?",
    });
    const enqAsync = daemon.outbox.enqueue({
      topic: "host.wakeup",
      laneKey: "owner:kettu:kettu-stale-a",
      dedupeKey: wakeDedupeKey(qAsync.record.interactionId),
      ownerHost: "kettu",
      ownerSessionId: "kettu-stale-a",
      runId: "r-mcp-esc",
      wakeId: "wake:async-cancel-1",
      payload: {
        wakeId: "wake:async-cancel-1",
        eventSeq: 99,
        eventType: "interaction.raised",
        ownerHost: "kettu",
        sessionId: "kettu-stale-a",
        runId: "r-mcp-esc",
        message: "perm",
        metadata: { interactionId: qAsync.record.interactionId },
      },
    });
    const claimedAsync = daemon.outbox.claimBatch(16).find((e) => e.id === enqAsync.id)!;
    expect(claimedAsync.id).toBe(enqAsync.id);
    const handleP = disp3.handleOutboxEntry(claimedAsync);
    while (!releaseResolveHold) {
      await new Promise((r) => setTimeout(r, 5));
    }
    daemon.interactions.cancel(qAsync.record.interactionId, "Cancelled during resolve");
    releaseResolveHold!();
    await handleP;
    expect(postedTo).toHaveLength(0);

    // Item 12: Three bridges all cache `kettu-tri-sess`; first two return 410, third returns 200 -> succeeds!
    for (const b of bridges3) {
      daemon.bridges.updateSessions(b.id, {
        epoch: 1,
        sessions: [{ sessionId: "kettu-tri-sess", hostKind: "kettu", updatedAt: Date.now() }],
      });
    }
    const enqTri = daemon.outbox.enqueue({
      topic: "host.wakeup",
      laneKey: "owner:kettu:kettu-tri-sess",
      ownerHost: "kettu",
      ownerSessionId: "kettu-tri-sess",
      wakeId: "wake:tri-bridge-1",
      payload: {
        wakeId: "wake:tri-bridge-1",
        eventSeq: 100,
        eventType: "workflow.notification",
        ownerHost: "kettu",
        sessionId: "kettu-tri-sess",
        message: "tri-test",
      },
    });
    const claimedTri = daemon.outbox.claimBatch(16).find((e) => e.id === enqTri.id)!;
    expect(claimedTri.id).toBe(enqTri.id);
    await disp3.handleOutboxEntry(claimedTri);
    expect(postedTo).toHaveLength(3);
    expect(new Set(postedTo).size).toBe(3);

    // 7. P1-22 (Item 17): Error during `session.updated` publish after `activeTurns.set()` cleans up `activeTurns`!
    const createSRes = await fetch(`${conn.url}/api/sessions/create`, {
      method: "POST",
      headers,
      body: JSON.stringify({ harnessId: "mock-r3", cwd: home, model: "mock-r3/m1" }),
    });
    expect(createSRes.status).toBe(201);
    const createdS = ((await createSRes.json()) as { session: { sessionId: string } }).session;
    const origPublish = daemon.bus.publish.bind(daemon.bus);
    let failSessionUpdatedOnce = true;
    daemon.bus.publish = ((ev) => {
      if (ev.type === "session.updated" && failSessionUpdatedOnce) {
        failSessionUpdatedOnce = false;
        throw new Error("SQLITE_BUSY publishing session.updated");
      }
      return origPublish(ev);
    }) as typeof daemon.bus.publish;
    const failedTurn = await fetch(`${conn.url}/api/sessions/${createdS.sessionId}/turn`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "trigger busy" }),
    });
    daemon.bus.publish = origPublish;
    expect(failedTurn.status).toBe(400);
    expect(daemon.getActiveWorkCount()).toBe(0);

    // 8. P1-22 (Item 16): Once idle shutdown accepted (200), `/api/sessions/create` MUST return 503!
    daemon.setShutdownHandler(() => {});
    const idleOk = await fetch(`${conn.url}/api/shutdown?ifIdle=1`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    expect(idleOk.status).toBe(200);
    const blockedCreate = await fetch(`${conn.url}/api/sessions/create`, {
      method: "POST",
      headers,
      body: JSON.stringify({ harnessId: "mock-r3", cwd: home, model: "mock-r3/m1" }),
    });
    expect(blockedCreate.status).toBe(503);
  });

  it("closes Codex Round-4 Items 2, 4, 6, 7, 8, 9: non-bridge scoped workflow child cannot impersonate/escalate send(), standalone session with same ID as runId stays isolated, stale re-registered bridge never receives wakeup, withSessionAdapter protects isAvailable across reload, steer rejects finished turn, and cancel/launch pending work blocks idle shutdown", async () => {
    const home = mkdtempSync(join(tmpdir(), "plexus-r4-wake-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const paths = resolvePlexusPaths({ plexusHome: join(home, ".plexus") });
    const daemon = new PlexusDaemon({
      paths,
      port: 0,
      enableLock: false,
      inheritHostPermissions: true,
      bridgeOptions: { probeHealth: async () => "alive" },
    });

    let holdCancelSession = false;
    let releaseCancelSession: (() => void) | undefined;
    let holdSteerAvail = false;
    let releaseSteerAvail: (() => void) | undefined;
    let holdTurnA = false;
    let releaseTurnA: (() => void) | undefined;
    const steeredPrompts: string[] = [];

    const baseR4 = createRecordingHarnessAdapter("mock-r4");
    const r4Adapter: HarnessAdapter = {
      ...baseR4.adapter,
      runtime: {
        ...baseR4.adapter.runtime,
        isAvailable: async () => {
          if (holdSteerAvail) {
            await new Promise<void>((r) => {
              releaseSteerAvail = r;
            });
          }
          return true;
        },
        sendTurn: async (input) => {
          if (holdTurnA && input.prompt === "turn-A") {
            await new Promise<void>((r) => {
              releaseTurnA = r;
            });
          }
          return {
            status: "completed",
            text: `reply:${input.prompt}`,
            inputTokens: 1,
            outputTokens: 1,
            totalTokens: 2,
          };
        },
        steerTurn: async (_sid, prompt) => {
          steeredPrompts.push(prompt);
        },
        cancelSession: async () => {
          if (holdCancelSession) {
            await new Promise<void>((r) => {
              releaseCancelSession = r;
            });
          }
        },
      },
    };
    daemon.registerAdapter(r4Adapter, "mock-r4");
    const workflows = new WorkflowRunService(daemon);
    workflows.registerRoutes(daemon);
    const conn = await daemon.start();
    cleanups.push(() => daemon.stop());
    const headers = {
      Authorization: `Bearer ${conn.token}`,
      "Content-Type": "application/json",
    };

    // 1. Round-4 Item 2 (INV-2): Workflow child scoped token (no bridgeTaskId) CANNOT impersonate another
    // task OR default to "user" to upgrade a bridge task's tier via `send()`!
    const spawnR4 = await fetch(`${conn.url}/api/bridge/spawn`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        harnessId: "mock-r4",
        tier: "read",
        cwd: home,
        prompt: "read task r4",
        caller: "user",
      }),
    });
    const readTaskR4 = ((await spawnR4.json()) as { task: { taskId: string } }).task;
    const dIdleR4 = Date.now() + 3_000;
    while (Date.now() < dIdleR4) {
      const st = (
        daemon.db
          .prepare(`SELECT status FROM plexus_bridge_tasks WHERE task_id = ?`)
          .get(readTaskR4.taskId) as { status: string }
      ).status;
      if (st === "idle") break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const wfChildTok = daemon.issueSessionToken({
      sessionId: "wf_child_non_bridge",
      scope: "run:dwfrun_r4_child",
    });
    const wfImpersonateTask = await fetch(`${conn.url}/api/bridge/tasks/${readTaskR4.taskId}/send`, {
      method: "POST",
      headers: { Authorization: `Bearer ${wfChildTok}`, "Content-Type": "application/json" },
      body: JSON.stringify({ caller: "task:bt_some_full", tier: "full" }),
    });
    expect(wfImpersonateTask.status).toBe(403);
    const wfOmitCaller = await fetch(`${conn.url}/api/bridge/tasks/${readTaskR4.taskId}/send`, {
      method: "POST",
      headers: { Authorization: `Bearer ${wfChildTok}`, "Content-Type": "application/json" },
      body: JSON.stringify({ tier: "full" }),
    });
    expect(wfOmitCaller.status).toBe(403);

    // 2. Round-4 Item 4: Explicit standalone session whose `sessionId` equals an existing `runId` ("r")
    // MUST NOT be linked to workflow "r" or wake its external Kettu owner!
    daemon.journal.createRun({
      runId: "r",
      name: "CollideRun",
      cwd: home,
      ownerHost: "kettu",
      parentSessionId: "kettu-collide-lead",
      scriptText: "return 1;",
      scriptHash: "hash-collide-r",
      caps: { maxConcurrency: 1 },
      spentTokens: 0,
      status: "running",
    });
    const now = Date.now();
    daemon.sessions.upsert(
      {
        sessionId: "r",
        harnessId: "mock-r4",
        runtimeTier: "L1",
        modelTarget: { harnessId: "mock-r4", providerId: "mock-r4", modelId: "m1" },
        cwd: home,
        workspaceMode: "inherit",
        status: "idle",
        createdAt: now,
        updatedAt: now,
      },
      { mode: "session", scopeId: "session:r" },
    );
    const standaloneEsc = await fetch(`${conn.url}/api/escalations`, {
      method: "POST",
      headers,
      body: JSON.stringify({ scope: "session:r", actorId: "r", question: "local ask" }),
    });
    expect(standaloneEsc.status).toBe(201);
    const { qid: standaloneQid } = (await standaloneEsc.json()) as { qid: string };
    const standaloneInter = daemon.interactions.get(standaloneQid);
    expect(standaloneInter?.status).toBe("escalated");
    expect(standaloneInter?.runId).toBeUndefined();
    const standaloneOutbox = daemon.db
      .prepare(`SELECT COUNT(*) AS c FROM plexus_outbox WHERE dedupe_key = ?`)
      .get(wakeDedupeKey(standaloneQid)) as { c: number };
    expect(standaloneOutbox.c).toBe(0);

    // 3. Round-4 Item 6: Bridge re-registered with new callbackUrl while old bridge's `/resolve-sessions`
    // is pending MUST deliver ONLY to the new callbackUrl (0 POSTs to old callbackUrl)!
    await daemon.bridges.register({
      hostKind: "kettu",
      bridgeId: "b-gen-old",
      callbackUrl: "http://127.0.0.1:44601/plexus/wakeup",
      callbackToken: "tok-b-gen-old-1234567890",
      sessions: [],
    });
    await daemon.bridges.register({
      hostKind: "kettu",
      bridgeId: "b-gen-other",
      callbackUrl: "http://127.0.0.1:44602/plexus/wakeup",
      callbackToken: "tok-b-gen-other-1234567890",
      sessions: [],
    });
    let releaseOldResolve: (() => void) | undefined;
    const wakePosts: string[] = [];
    const dispGen = new HostWakeupDispatcher({
      db: daemon.db,
      bus: daemon.bus,
      outbox: daemon.outbox,
      journal: daemon.journal,
      sessions: daemon.sessions,
      interactions: daemon.interactions,
      bridges: daemon.bridges,
      wakeLocalSession: async () => true,
      scheduleDrain: () => {},
      fetchImpl: (async (url: string | URL | Request) => {
        const u = String(url);
        if (u.includes("/resolve-sessions")) {
          if (u.includes("44601")) {
            await new Promise<void>((r) => {
              releaseOldResolve = r;
            });
            return new Response(
              JSON.stringify({
                ok: true,
                sessions: [{ sessionId: "kettu-regen-a", hostKind: "kettu", updatedAt: Date.now() }],
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response(JSON.stringify({ ok: true, sessions: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        wakePosts.push(u);
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch,
    });
    const enqGen = daemon.outbox.enqueue({
      topic: "host.wakeup",
      laneKey: "owner:kettu:kettu-regen-a",
      ownerHost: "kettu",
      ownerSessionId: "kettu-regen-a",
      wakeId: "wake:r4-bridge-regen-1",
      payload: {
        wakeId: "wake:r4-bridge-regen-1",
        eventSeq: 501,
        eventType: "workflow.notification",
        ownerHost: "kettu",
        sessionId: "kettu-regen-a",
        message: "hello regen",
      },
    });
    const claimedGen = daemon.outbox.claimBatch(16).find((e) => e.id === enqGen.id)!;
    const genDeliveryP = dispGen.handleOutboxEntry(claimedGen);
    while (!releaseOldResolve) {
      await new Promise((r) => setTimeout(r, 5));
    }
    // Re-register `b-gen-old` with a NEW callbackUrl & epoch while old resolve is suspended
    await daemon.bridges.register({
      hostKind: "kettu",
      bridgeId: "b-gen-old",
      callbackUrl: "http://127.0.0.1:44699/plexus/wakeup",
      callbackToken: "tok-b-gen-new-1234567890",
      epoch: 2,
      sessions: [{ sessionId: "kettu-regen-a", hostKind: "kettu", updatedAt: Date.now() }],
    });
    releaseOldResolve!();
    await genDeliveryP;
    expect(wakePosts).toEqual(["http://127.0.0.1:44699/plexus/wakeup"]);

    // 4. Round-4 Item 8: `steer` targeting Turn A that finishes during `isAvailable()` MUST return 409
    // and NEVER leak into queued Turn B!
    const createSteerS = await fetch(`${conn.url}/api/sessions/create`, {
      method: "POST",
      headers,
      body: JSON.stringify({ harnessId: "mock-r4", cwd: home, model: "mock-r4/m1" }),
    });
    const steerSess = ((await createSteerS.json()) as { session: { sessionId: string } }).session;
    holdTurnA = true;
    const turnAP = fetch(`${conn.url}/api/sessions/${steerSess.sessionId}/turn`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "turn-A" }),
    });
    while (!releaseTurnA) {
      await new Promise((r) => setTimeout(r, 5));
    }
    holdSteerAvail = true;
    const steerP = fetch(`${conn.url}/api/sessions/${steerSess.sessionId}/turn`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "for-A", steer: true }),
    });
    while (!releaseSteerAvail) {
      await new Promise((r) => setTimeout(r, 5));
    }
    // Finish turn A and let a subsequent turn B run before releasing steer's `isAvailable()`
    holdTurnA = false;
    releaseTurnA!();
    await turnAP;
    holdSteerAvail = false;
    releaseSteerAvail!();
    const steerResp = await steerP;
    expect(steerResp.status).toBe(409);
    expect(steeredPrompts).toEqual([]);

    // 5. Round-4 Item 9: In-flight `cancelSession()` MUST hold `getActiveWorkCount() > 0` -> `shutdown?ifIdle=1` returns 409!
    holdCancelSession = true;
    const cancelP = fetch(`${conn.url}/api/sessions/${steerSess.sessionId}/cancel`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    while (!releaseCancelSession) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const shutdownDuringCancel = await fetch(`${conn.url}/api/shutdown?ifIdle=1`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    expect(shutdownDuringCancel.status).toBe(409);
    holdCancelSession = false;
    releaseCancelSession!();
    await cancelP;
    expect(daemon.getActiveWorkCount()).toBe(0);

    // 6. Codex A9 (DELETE): In-flight `DELETE /api/sessions/:id` MUST hold `getActiveWorkCount() > 0` -> `shutdown?ifIdle=1` returns 409!
    releaseCancelSession = undefined;
    holdCancelSession = true;
    const deleteP = fetch(`${conn.url}/api/sessions/${steerSess.sessionId}`, {
      method: "DELETE",
      headers,
    });
    while (!releaseCancelSession) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(daemon.getActiveWorkCount()).toBeGreaterThan(0);
    const shutdownDuringDelete = await fetch(`${conn.url}/api/shutdown?ifIdle=1`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    expect(shutdownDuringDelete.status).toBe(409);
    holdCancelSession = false;
    releaseCancelSession!();
    const deleteRes = await deleteP;
    expect(deleteRes.status).toBe(200);
    expect(daemon.getActiveWorkCount()).toBe(0);

    // 7. Codex A4 (listOpenForRun bare-scope collision): standalone session `sessionId="r-bare", mode="session", scopeId="r-bare"`
    // coexisting with workflow `runId="r-bare"` MUST NOT be retargeted or cancelled by workflow rebind/cancel!
    const bareId = "r-bare-collision";
    daemon.journal.createRun({
      runId: bareId,
      cwd: home,
      ownerHost: "kettu",
      parentSessionId: "kettu-wf-owner-1",
      scriptText: "return 1;",
      scriptHash: "hash-r-bare",
      caps: { maxConcurrency: 1 },
      spentTokens: 0,
      status: "running",
    });
    daemon.sessions.upsert(
      {
        sessionId: bareId,
        harnessId: "mock-r4",
        runtimeTier: "L1",
        modelTarget: { harnessId: "mock-r4", providerId: "mock-r4", modelId: "m1" },
        status: "idle",
        cwd: home,
        workspaceMode: "inherit",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { mode: "session", scopeId: bareId },
    );
    const standaloneBare = daemon.interactions.upsert({
      interactionId: `int_${bareId}`,
      scope: bareId,
      sourceKind: "acp_permission",
      sessionId: bareId,
      title: "Standalone Bare Approval",
      prompt: "Allow standalone command?",
    }).record;
    expect(daemon.interactions.listOpenForRun(bareId).some((i) => i.interactionId === standaloneBare.interactionId)).toBe(false);
    daemon.interactions.retargetOpenForRun(bareId, {
      ownerHost: "kettu",
      ownerSessionId: "kettu-wf-owner-2",
    });
    expect(daemon.interactions.get(standaloneBare.interactionId)?.ownerHost).toBeUndefined();
    expect(daemon.interactions.get(standaloneBare.interactionId)?.parentSessionId).toBeUndefined();
    daemon.interactions.cancelOpenForRun(bareId, "Workflow settled");
    expect(daemon.interactions.get(standaloneBare.interactionId)?.status).toBe("pending");

    // 8. Codex A6 (post-410 backup bridge re-registration race): Bridge A returns 410, probe on Bridge B suspends,
    // Bridge B re-registers with new generation holding the session -> MUST rescan and deliver to new B instead of 410 dead-letter!
    let releaseBackupProbe: (() => void) | undefined;
    const post410Posts: string[] = [];
    const dispPost410 = new HostWakeupDispatcher({
      db: daemon.db,
      bus: daemon.bus,
      outbox: daemon.outbox,
      bridges: daemon.bridges,
      journal: daemon.journal,
      sessions: daemon.sessions,
      wakeLocalSession: async () => false,
      scheduleDrain: () => {},
      fetchImpl: (async (url: string | URL) => {
        const s = String(url);
        if (s === "http://127.0.0.1:44701/plexus/wakeup") {
          return new Response(JSON.stringify({ code: "session_not_found" }), { status: 410 });
        }
        if (s.includes(":44702/plexus/resolve-sessions")) {
          await new Promise<void>((r) => {
            releaseBackupProbe = r;
          });
          return new Response(
            JSON.stringify({ ok: true, sessions: [{ sessionId: "kettu-p410-sess", hostKind: "kettu" }] }),
            { status: 200 },
          );
        }
        if (s === "http://127.0.0.1:44799/plexus/wakeup") {
          post410Posts.push(s);
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true, sessions: [] }), { status: 200 });
      }) as typeof fetch,
    });
    cleanups.push(() => dispPost410.stop());
    // Clear prior kettu bridges so only A and B are active
    for (const existing of daemon.bridges.listActiveBridgesForHost("kettu")) {
      daemon.bridges.unregister(existing.bridgeId);
    }
    await daemon.bridges.register({
      hostKind: "kettu",
      bridgeId: "b-p410-a",
      callbackUrl: "http://127.0.0.1:44701/plexus/wakeup",
      callbackToken: "tok-p410-a-1234567890",
      sessions: [{ sessionId: "kettu-p410-sess", hostKind: "kettu", updatedAt: Date.now() }],
    });
    await daemon.bridges.register({
      hostKind: "kettu",
      bridgeId: "b-p410-b",
      callbackUrl: "http://127.0.0.1:44702/plexus/wakeup",
      callbackToken: "tok-p410-b-old-1234567890",
      epoch: 1,
      sessions: [],
    });
    const enqP410 = daemon.outbox.enqueue({
      topic: "host.wakeup",
      laneKey: "owner:kettu:kettu-p410-sess",
      ownerHost: "kettu",
      ownerSessionId: "kettu-p410-sess",
      wakeId: "wake:p410-regen:1",
      payload: {
        wakeId: "wake:p410-regen:1",
        eventSeq: 502,
        eventType: "workflow.notification",
        ownerHost: "kettu",
        sessionId: "kettu-p410-sess",
        message: "hello post410 regen",
      },
    });
    const claimedP410 = daemon.outbox.claimBatch(16).find((e) => e.id === enqP410.id)!;
    const p410Delivery = dispPost410.handleOutboxEntry(claimedP410);
    while (!releaseBackupProbe) {
      await new Promise((r) => setTimeout(r, 5));
    }
    await daemon.bridges.register({
      hostKind: "kettu",
      bridgeId: "b-p410-b",
      callbackUrl: "http://127.0.0.1:44799/plexus/wakeup",
      callbackToken: "tok-p410-b-new-1234567890",
      epoch: 2,
      sessions: [{ sessionId: "kettu-p410-sess", hostKind: "kettu", updatedAt: Date.now() }],
    });
    releaseBackupProbe!();
    await p410Delivery;
    expect(post410Posts).toEqual(["http://127.0.0.1:44799/plexus/wakeup"]);
  });
});
