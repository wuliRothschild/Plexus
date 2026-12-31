import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  detectProviderErrorBannerInText,
  normalizeTurnOutcome,
  type HarnessAdapter,
  type SessionRecord,
  type TurnOutcome,
} from "@plexus/protocol";
import { resolvePlexusPaths } from "../src/config/paths.js";
import { HostBridgeRegistry } from "../src/daemon/host-bridge-registry.js";
import { PlexusDaemon } from "../src/daemon/server.js";
import { GroupService } from "../src/modes/group/group-service.js";
import { KanbanService } from "../src/modes/kanban/kanban-service.js";
import {
  WORKFLOW_CHECKPOINT_HEADER,
  buildActorCheckpointSeed,
} from "../src/modes/workflow/checkpoint-seed.js";
import { WorkflowRunService } from "../src/modes/workflow/run-service.js";
import { tryMigrateLegacyAntigravityOwnedSession } from "../src/runtime/harness-session-isolation.js";
import {
  discoverNativeHarnessSessionsDetailed,
  readHostSessionPreview,
} from "../src/runtime/native-session-discovery.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("v0.1.6 Session Picker Discovery, Bridge Dedup, Workflow session_not_found Recovery & Tail Quota Banner Invariant", () => {
  it("deduplicates dead bridges via PID & 3-state health probe, excludes internal sessions from /api/host/sessions, discovers Kettu/Hermes read-only with on-demand preview, and enforces scoped visibility before q", async () => {
    const root = makeTempDir("plexus-v016-discovery-");
    const kettuDir = join(root, "KettuState");
    const hermesDir = join(root, "HermesHome");
    const codexDir = join(root, "CodexHome");
    mkdirSync(join(kettuDir, "state"), { recursive: true });
    mkdirSync(hermesDir, { recursive: true });
    mkdirSync(join(codexDir, "sessions"), { recursive: true });

    // 1. Seed read-only Kettu sessions.json, projects.json, and threads.db
    const longKettuTitle = "Kettu Deep Session " + "X".repeat(320);
    writeFileSync(
      join(kettuDir, "state", "projects.json"),
      JSON.stringify({
        projects: [
          { path: join(root, "ProjA"), name: "Project Alpha" },
          { path: join(root, "ProjB"), name: "Secret Beta" },
        ],
      }),
      "utf8",
    );
    writeFileSync(
      join(kettuDir, "state", "sessions.json"),
      JSON.stringify({
        sessions: [
          {
            id: "kettu-live-1",
            title: longKettuTitle,
            cwd: join(root, "ProjA"),
            model: "gpt-6.3-astra",
            permissionPolicy: { mode: "auto" },
            updatedAt: Date.now() - 10_000,
          },
          {
            id: "kettu-secret-2",
            title: "Confidential Secret Beta Roadmap",
            cwd: join(root, "ProjB"),
            updatedAt: Date.now() - 5_000,
          },
          {
            id: "kettu-archived-3",
            title: "Archived Old Session",
            cwd: join(root, "ProjA"),
            archivedAt: Date.now() - 1_000,
            updatedAt: Date.now() - 2_000,
          },
        ],
      }),
      "utf8",
    );
    const kettuDb = new DatabaseSync(join(kettuDir, "state", "threads.db"));
    kettuDb.exec(`
      CREATE TABLE entries (
        session_id TEXT,
        kind TEXT,
        pos INTEGER,
        json TEXT
      );
      CREATE INDEX entries_by_kind ON entries(session_id, kind, pos);
    `);
    kettuDb
      .prepare(`INSERT INTO entries (session_id, kind, pos, json) VALUES (?, ?, ?, ?)`)
      .run(
        "kettu-live-1",
        "user",
        1,
        JSON.stringify({ content: "First prompt from Kettu threads.db" }),
      );
    kettuDb
      .prepare(`INSERT INTO entries (session_id, kind, pos, json) VALUES (?, ?, ?, ?)`)
      .run(
        "kettu-live-1",
        "agent",
        2,
        JSON.stringify({ markdown: "Latest markdown reply from Kettu" }),
      );
    kettuDb.close();

    // 2. Seed read-only Hermes state.db (`sessions` table)
    const hermesDb = new DatabaseSync(join(hermesDir, "state.db"));
    hermesDb.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT,
        model TEXT,
        started_at REAL,
        ended_at REAL,
        message_count INTEGER
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT,
        role TEXT,
        content TEXT
      );
    `);
    hermesDb
      .prepare(
        `INSERT INTO sessions (id, title, model, started_at, ended_at, message_count) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run("hermes-s1", "Hermes Architecture Audit", "hermes-4", 1_700_000_000, 1_700_000_500, 4);
    hermesDb
      .prepare(`INSERT INTO messages (session_id, role, content) VALUES (?, ?, ?)`)
      .run("hermes-s1", "user", "Audit Hermes session");
    hermesDb
      .prepare(`INSERT INTO messages (session_id, role, content) VALUES (?, ?, ?)`)
      .run("hermes-s1", "assistant", "Hermes audit complete");
    hermesDb.close();

    const prevEnv = {
      KETTU_STATE_DIR: process.env.KETTU_STATE_DIR,
      HERMES_HOME: process.env.HERMES_HOME,
    };
    process.env.KETTU_STATE_DIR = join(kettuDir, "state");
    process.env.HERMES_HOME = hermesDir;
    cleanups.push(() => {
      if (prevEnv.KETTU_STATE_DIR === undefined) delete process.env.KETTU_STATE_DIR;
      else process.env.KETTU_STATE_DIR = prevEnv.KETTU_STATE_DIR;
      if (prevEnv.HERMES_HOME === undefined) delete process.env.HERMES_HOME;
      else process.env.HERMES_HOME = prevEnv.HERMES_HOME;
    });

    // 3. Direct unit check of HostBridgeRegistry 3-state health probe + dead PID pruning
    let probeOutcome: "alive" | "dead" | "transient" = "transient";
    const alivePids = new Set<number>([1001, 1002]);
    const registry = new HostBridgeRegistry({
      probeHealth: async () => probeOutcome,
      isPidAlive: (pid) => alivePids.has(pid),
    });
    await registry.register({
      hostKind: "antigravity",
      bridgeId: "agy-b1",
      callbackUrl: "http://127.0.0.1:45101/wakeup",
      callbackToken: "tok-agy-1-12345678",
      pid: 1001,
      sessions: [{ hostKind: "antigravity", sessionId: "agy-s1", title: "AGY 1", updatedAt: Date.now() }],
    });
    // Transient probe failure does NOT evict sibling
    await registry.register({
      hostKind: "antigravity",
      bridgeId: "agy-b2",
      callbackUrl: "http://127.0.0.1:45102/wakeup",
      callbackToken: "tok-agy-2-12345678",
      pid: 1002,
      sessions: [{ hostKind: "antigravity", sessionId: "agy-s2", title: "AGY 2", updatedAt: Date.now() }],
    });
    expect(registry.listBridges()).toHaveLength(2);
    // Dead PID immediately prunes agy-b1
    alivePids.delete(1001);
    expect(registry.listBridges().map((b) => b.bridgeId)).toEqual(["agy-b2"]);
    // Dead probe evicts dead sibling on new registration
    probeOutcome = "dead";
    await registry.register({
      hostKind: "antigravity",
      bridgeId: "agy-b3",
      callbackUrl: "http://127.0.0.1:45103/wakeup",
      callbackToken: "tok-agy-3-12345678",
      pid: 1002,
      sessions: [],
    });
    expect(registry.listBridges().map((b) => b.bridgeId)).toEqual(["agy-b3"]);

    // 4. Verify detailed discovery & on-demand preview directly
    const detailed = discoverNativeHarnessSessionsDetailed({
      unbounded: true,
      includeKettu: true,
    });
    const kettuLive = detailed.sessions.find((s) => s.nativeSessionId === "kettu-live-1");
    expect(kettuLive).toBeDefined();
    expect(kettuLive!.title.length).toBeGreaterThan(200);
    expect(detailed.sessions.some((s) => s.nativeSessionId === "kettu-archived-3")).toBe(false);
    expect(detailed.sessions.some((s) => s.harnessId === "hermes" && s.nativeSessionId === "hermes-s1")).toBe(true);

    const kettuPreview = readHostSessionPreview({ hostKind: "kettu", sessionId: "kettu-live-1" });
    expect(kettuPreview.firstPrompt).toBe("First prompt from Kettu threads.db");
    expect(kettuPreview.lastReplyPreview).toBe("Latest markdown reply from Kettu");
    expect(kettuPreview.turnCount).toBe(1);

    // 5. Full daemon HTTP checks: standalone filter, preview endpoint, and scoped child visibility before `q`
    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
    const daemon = new PlexusDaemon({ paths, port: 0, enableLock: false });
    const kanban = new KanbanService(daemon);
    const groups = new GroupService(daemon, kanban);
    groups.registerRoutes(daemon);
    cleanups.push(() => daemon.stop());
    const conn = await daemon.start();

    const now = Date.now();
    // Seed one internal workflow session (must NOT appear) and one standalone session (MUST appear)
    daemon.sessions.upsert(
      {
        sessionId: "wf_internal_1",
        harnessId: "codex",
        runtimeTier: "L1",
        modelTarget: { harnessId: "codex", providerId: "codex", modelId: "gpt-5" },
        cwd: join(root, "ProjA"),
        workspaceMode: "inherit",
        status: "idle",
        parentSessionId: "dwfrun_1",
        title: "Internal Workflow Actor",
        createdAt: now,
        updatedAt: now,
      },
      { mode: "workflow", scopeId: "run:dwfrun_1" },
    );
    daemon.sessions.upsert(
      {
        sessionId: "standalone_chat_1",
        harnessId: "codex",
        runtimeTier: "L1",
        modelTarget: { harnessId: "codex", providerId: "codex", modelId: "gpt-5" },
        cwd: join(root, "ProjA"),
        workspaceMode: "inherit",
        status: "idle",
        title: "Standalone Interactive Session",
        createdAt: now,
        updatedAt: now,
      },
      { mode: "session", scopeId: "global" },
    );

    // Full daemon caller sees standalone session + Kettu + Hermes, NEVER internal workflow session
    const hostRes = await fetch(`${conn.url}/api/host/sessions?includeNative=1`, {
      headers: { Authorization: `Bearer ${conn.token}` },
    });
    expect(hostRes.status).toBe(200);
    const hostJson = (await hostRes.json()) as {
      sessions: Array<{ hostKind: string; sessionId: string; title?: string }>;
      countsByHost: Record<string, number>;
    };
    expect(hostJson.sessions.some((s) => s.sessionId === "wf_internal_1")).toBe(false);
    expect(hostJson.sessions.some((s) => s.sessionId === "standalone_chat_1")).toBe(true);
    expect(hostJson.sessions.some((s) => s.hostKind === "kettu" && s.sessionId === "kettu-live-1")).toBe(true);
    expect(hostJson.sessions.some((s) => s.hostKind === "kettu" && s.sessionId === "kettu-archived-3")).toBe(false);

    // Preview endpoint succeeds for main daemon token
    const prevOk = await fetch(
      `${conn.url}/api/host/sessions/preview?hostKind=kettu&sessionId=kettu-live-1`,
      { headers: { Authorization: `Bearer ${conn.token}` } },
    );
    expect(prevOk.status).toBe(200);
    expect(await prevOk.json()).toMatchObject({
      hostKind: "kettu",
      sessionId: "kettu-live-1",
      firstPrompt: "First prompt from Kettu threads.db",
    });

    // Seed a cross-project private session in ProjB with private transcript content (G2-01)
    daemon.sessions.upsert(
      {
        sessionId: "secret_proj_b_sess",
        harnessId: "codex",
        runtimeTier: "L1",
        modelTarget: { harnessId: "codex", providerId: "codex", modelId: "gpt-5" },
        cwd: join(root, "ProjB"),
        workspaceMode: "inherit",
        status: "idle",
        role: "Secret ProjB Chat",
        createdAt: now,
        updatedAt: now,
      },
      { mode: "session", scopeId: "global" },
    );
    // Append with DEFAULT bus publishing (no `{ publish: false }`) so G2-R2-01 verifies
    // `/api/bus/events` and SSE `/events` (replay + live) enforce cross-project isolation!
    daemon.transcripts.append(
      {
        sessionId: "secret_proj_b_sess",
        turnIndex: 0,
        timestamp: now,
        kind: "user_message",
        text: "Top-secret ProjB body",
      },
      { scopeId: "global" },
    );

    // Scoped child token restricted to ProjA CANNOT search ProjB secret title, gets 403 on
    // preview AND legacy /api/sessions* endpoints (G2-01), and sees 0 hostMeta counts (P2-03)!
    const scopedToken = daemon.issueSessionToken({
      sessionId: "standalone_chat_1",
      scope: "bridge:bt_child",
    });
    const scopedHostRes = await fetch(
      `${conn.url}/api/host/sessions?includeNative=1&q=Confidential`,
      { headers: { Authorization: `Bearer ${scopedToken}` } },
    );
    expect(scopedHostRes.status).toBe(200);
    const scopedHostJson = (await scopedHostRes.json()) as {
      sessions: unknown[];
      total: number;
      hostMeta: Record<string, { count: number; truncated: boolean }>;
    };
    expect(scopedHostJson.sessions).toHaveLength(0);
    expect(scopedHostJson.total).toBe(0);
    for (const meta of Object.values(scopedHostJson.hostMeta)) {
      expect(meta.count).toBe(0);
    }

    const scopedGroupRes = await fetch(
      `${conn.url}/api/groups/native-sessions?q=Confidential`,
      { headers: { Authorization: `Bearer ${scopedToken}` } },
    );
    expect(scopedGroupRes.status).toBe(200);
    const scopedGroupJson = (await scopedGroupRes.json()) as { sessions: unknown[] };
    expect(scopedGroupJson.sessions).toHaveLength(0);

    const scopedPreviewRes = await fetch(
      `${conn.url}/api/host/sessions/preview?hostKind=kettu&sessionId=kettu-live-1`,
      { headers: { Authorization: `Bearer ${scopedToken}` } },
    );
    expect(scopedPreviewRes.status).toBe(403);

    // G2-01: Scoped token on legacy /api/sessions and /api/sessions/:id/transcript|branch|duplicate
    const scopedSessionsRes = await fetch(`${conn.url}/api/sessions?scopeId=global`, {
      headers: { Authorization: `Bearer ${scopedToken}` },
    });
    expect(scopedSessionsRes.status).toBe(200);
    const scopedSessionsJson = (await scopedSessionsRes.json()) as {
      sessions: Array<{ sessionId: string }>;
    };
    expect(scopedSessionsJson.sessions.map((s) => s.sessionId)).toEqual(["standalone_chat_1"]);

    const scopedTranscriptDeny = await fetch(
      `${conn.url}/api/sessions/secret_proj_b_sess/transcript`,
      { headers: { Authorization: `Bearer ${scopedToken}` } },
    );
    expect(scopedTranscriptDeny.status).toBe(403);

    const scopedBranchDeny = await fetch(`${conn.url}/api/sessions/secret_proj_b_sess/branch`, {
      method: "POST",
      headers: { Authorization: `Bearer ${scopedToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(scopedBranchDeny.status).toBe(403);

    const scopedDuplicateDeny = await fetch(
      `${conn.url}/api/sessions/secret_proj_b_sess/duplicate`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${scopedToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      },
    );
    expect(scopedDuplicateDeny.status).toBe(403);

    // Master token preserves full access to /api/sessions, /transcript, /api/bus/events, and SSE
    const masterTranscriptOk = await fetch(
      `${conn.url}/api/sessions/secret_proj_b_sess/transcript`,
      { headers: { Authorization: `Bearer ${conn.token}` } },
    );
    expect(masterTranscriptOk.status).toBe(200);
    const masterTranscriptJson = (await masterTranscriptOk.json()) as {
      entries: Array<{ text?: string }>;
    };
    expect(masterTranscriptJson.entries.some((e) => e.text === "Top-secret ProjB body")).toBe(true);

    // G2-R2-01: Scoped token MUST NOT read ProjB transcript via `/api/bus/events` or SSE `/events` (replay + live)!
    const scopedBusRes = await fetch(`${conn.url}/api/bus/events?afterSeq=0`, {
      headers: { Authorization: `Bearer ${scopedToken}` },
    });
    expect(scopedBusRes.status).toBe(200);
    const scopedBusRaw = await scopedBusRes.text();
    expect(scopedBusRaw).not.toContain("Top-secret ProjB body");
    expect(scopedBusRaw).not.toContain("secret_proj_b_sess");

    const masterBusRes = await fetch(`${conn.url}/api/bus/events?afterSeq=0`, {
      headers: { Authorization: `Bearer ${conn.token}` },
    });
    expect(masterBusRes.status).toBe(200);
    expect(await masterBusRes.text()).toContain("Top-secret ProjB body");

    // SSE replay + live push check with scoped token vs master token
    const readSseWindow = async (bearer: string, triggerLive?: () => void): Promise<string> => {
      const ac = new AbortController();
      const sseRes = await fetch(`${conn.url}/events?afterSeq=0`, {
        headers: { Authorization: `Bearer ${bearer}` },
        signal: ac.signal,
      });
      expect(sseRes.status).toBe(200);
      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      const timer = setTimeout(() => ac.abort(), 250);
      if (triggerLive) {
        setTimeout(triggerLive, 40);
      }
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
        }
      } catch {
        // Expected abort at end of read window.
      } finally {
        clearTimeout(timer);
        try {
          reader.releaseLock();
        } catch {
          // Ignore lock release error.
        }
      }
      return buf;
    };

    const scopedSseOutput = await readSseWindow(scopedToken, () => {
      daemon.transcripts.append(
        {
          sessionId: "secret_proj_b_sess",
          turnIndex: 1,
          timestamp: Date.now(),
          kind: "user_message",
          text: "Live-secret ProjB SSE line",
        },
        { scopeId: "global" },
      );
    });
    expect(scopedSseOutput).not.toContain("Top-secret ProjB body");
    expect(scopedSseOutput).not.toContain("Live-secret ProjB SSE line");
    expect(scopedSseOutput).not.toContain("secret_proj_b_sess");

    const masterSseOutput = await readSseWindow(conn.token);
    expect(masterSseOutput).toContain("Top-secret ProjB body");
    expect(masterSseOutput).toContain("Live-secret ProjB SSE line");
  });

  it("auto-recovers unsettled actor with dead native_session_id (zero deadlock), protects settled history via explicit checkpoint reset + stopToken replay guard, and catches multi-turn tail quota banners", async () => {
    const root = makeTempDir("plexus-v016-wf-recovery-");
    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
    const daemon = new PlexusDaemon({ paths, port: 0, enableLock: false });
    cleanups.push(() => daemon.stop());

    let nativeSeq = 0;
    const liveNativeIds = new Set<string>();
    const resumeAttempts: string[] = [];
    const seenPromptsByStep: Array<{ step: string; prompt: string }> = [];
    let failStep2Mode: "none" | "rate_limit" | "session_not_found" | "tail_quota_banner" = "none";

    const adapter: HarnessAdapter = {
      capabilities: async () => ({
        harnessId: "mock-rec",
        displayName: "Mock Recovery",
        runtimeTier: "L1",
        ownedModelPrefixes: ["mock-rec"],
        available: true,
        supportsResume: true,
        supportsCancellation: true,
        supportsStreaming: true,
      }),
      staticDescriptor: () => ({
        harnessId: "mock-rec",
        enabled: true,
        ownedModelPrefixes: ["mock-rec"],
        ownsModel: (t) => t.harnessId === "mock-rec" || t.providerId === "mock-rec",
      }),
      runtime: {
        harnessId: "mock-rec",
        tier: "L1",
        isAvailable: async () => true,
        ownsModel: (t) => t.harnessId === "mock-rec" || t.providerId === "mock-rec",
        spawnSession: async (input) => {
          const nid = `nat_${++nativeSeq}`;
          liveNativeIds.add(nid);
          const now = Date.now();
          return {
            sessionId: input.sessionId ?? `s_${nativeSeq}`,
            nativeSessionId: nid,
            harnessId: "mock-rec",
            runtimeTier: "L1",
            modelTarget: input.modelTarget,
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "idle",
            parentSessionId: input.parentSessionId,
            role: input.role,
            createdAt: now,
            updatedAt: now,
          };
        },
        resumeSession: async (input) => {
          resumeAttempts.push(input.nativeSessionId);
          if (!liveNativeIds.has(input.nativeSessionId)) {
            throw new Error(`Session not found: ${input.nativeSessionId}`);
          }
          if (failStep2Mode === "rate_limit") {
            throw new Error("429 Too Many Requests: rate limited");
          }
          const now = Date.now();
          return {
            sessionId: input.sessionId,
            nativeSessionId: input.nativeSessionId,
            harnessId: "mock-rec",
            runtimeTier: "L1",
            modelTarget: input.modelTarget,
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "idle",
            parentSessionId: input.parentSessionId,
            role: input.role,
            createdAt: now,
            updatedAt: now,
          };
        },
        sendTurn: async (input, onEvent): Promise<TurnOutcome> => {
          const stepMatches = [...input.prompt.matchAll(/STEP:([A-Z0-9_]+)/g)];
          const step = stepMatches.at(-1)?.[1] ?? "OTHER";
          seenPromptsByStep.push({ step, prompt: input.prompt });
          if (step === "STEP_TAIL_QUOTA" && failStep2Mode === "tail_quota_banner") {
            // Simulate 3 tool calls followed by a trailing Antigravity quota banner!
            onEvent({ kind: "tool_start", data: { toolName: "read_file", target: "a.ts" } });
            onEvent({ kind: "tool_end", data: { toolName: "read_file" } });
            onEvent({ kind: "tool_start", data: { toolName: "grep", target: "b.ts" } });
            onEvent({ kind: "tool_end", data: { toolName: "grep" } });
            return {
              status: "completed",
              text:
                "Finished scanning 87 tool calls across workspace.\n\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h41m26s.",
              usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
            };
          }
          if (step === "STEP_2" && failStep2Mode === "session_not_found") {
            return {
              status: "failed",
              text: "",
              error: "Session not found: dead-mid-run",
            };
          }
          if (step === "STEP_2" && failStep2Mode === "rate_limit") {
            return {
              status: "failed",
              text: "",
              error: "429 Too Many Requests: quota exhausted",
            };
          }
          return {
            status: "completed",
            text: `OK:${step}`,
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          };
        },
        cancelSession: async () => {},
        terminateSession: async () => {},
      },
    };

    daemon.registerAdapter(adapter, "mock-rec");
    const workflows = new WorkflowRunService(daemon);
    workflows.registerRoutes(daemon);
    const conn = await daemon.start();
    const authHeaders = {
      Authorization: `Bearer ${conn.token}`,
      "Content-Type": "application/json",
    };

    // -------------------------------------------------------------------------
    // Regression 1 (dwfrun_ab4fdf52 Issue 1): 0 settled asks + cancelled/failed ask#0 + dead nativeSessionId
    // -------------------------------------------------------------------------
    failStep2Mode = "rate_limit";
    const r0 = await workflows.launch({
      cwd: root,
      name: "Unsettled Dead Native Repro",
      confirmed: true,
      subagentModel: "mock-rec/m1",
      enableCheckpoints: false,
      scriptText: `
        const a = agent("unsettled-worker");
        return await a.ask("STEP:STEP_2");
      `,
    });
    expect((await r0.settled).status).toBe("stopped");
    const r0Sess = daemon.sessions.list({ scopeId: `run:${r0.runId}` })[0]!;
    const deadNid0 = r0Sess.nativeSessionId!;
    // Simulate external native deletion / overlay switch: deadNid0 no longer exists!
    liveNativeIds.delete(deadNid0);
    failStep2Mode = "none";

    const resumed0 = await workflows.resume(r0.runId);
    expect(resumed0.ok).toBe(true);
    if (!resumed0.ok) throw new Error(resumed0.message);
    const settled0 = await resumed0.handle.settled;
    expect(settled0.status).toBe("completed");
    if (settled0.status === "completed") {
      expect(settled0.artifact).toBe("OK:STEP_2");
    }
    const r0SessAfter = daemon.sessions.get(r0Sess.sessionId)!;
    expect(r0SessAfter.nativeSessionId).toBeTruthy();
    expect(r0SessAfter.nativeSessionId).not.toBe(deadNid0);
    expect(
      daemon.transcripts
        .list(r0Sess.sessionId)
        .some((e) => e.kind === "system_notice" && e.code === "session_reset_stale_native"),
    ).toBe(true);

    // -------------------------------------------------------------------------
    // Regression 2: Settled history actor -> rate_limit preserves nativeSessionId;
    // permanent session_not_found pauses with stopToken -> explicit checkpoint reset -> consumes & applies
    // -------------------------------------------------------------------------
    failStep2Mode = "rate_limit";
    const r1 = await workflows.launch({
      cwd: root,
      name: "Settled History Checkpoint Recovery",
      confirmed: true,
      subagentModel: "mock-rec/m1",
      enableCheckpoints: false,
      scriptText: `
        const a = agent("settled-worker");
        const first = await a.ask("STEP:STEP_1");
        const second = await a.ask("STEP:STEP_2");
        return { first, second };
      `,
    });
    expect((await r1.settled).status).toBe("stopped");
    const r1Sess = daemon.sessions.list({ scopeId: `run:${r1.runId}` })[0]!;
    const originalNid1 = r1Sess.nativeSessionId!;
    // Transient rate_limit during resume MUST keep originalNid1 untouched!
    const r1RetryRate = await workflows.resume(r1.runId);
    expect(r1RetryRate.ok).toBe(true);
    if (r1RetryRate.ok) {
      const s = await r1RetryRate.handle.settled;
      expect(s.status).toBe("stopped");
    }
    expect(daemon.sessions.get(r1Sess.sessionId)?.nativeSessionId).toBe(originalNid1);

    // Now delete originalNid1 externally -> resume MUST stop with ProviderStop(kind: "session_not_found")
    liveNativeIds.delete(originalNid1);
    failStep2Mode = "none";
    const r1DeadResume = await workflows.resume(r1.runId);
    expect(r1DeadResume.ok).toBe(true);
    if (r1DeadResume.ok) {
      const s = await r1DeadResume.handle.settled;
      expect(s.status).toBe("stopped");
    }

    const r1Record = daemon.journal.getRun(r1.runId)!;
    const stop = r1Record.failure?.providerStop;
    expect(stop?.kind).toBe("session_not_found");
    expect(stop?.stopToken).toBeTruthy();
    expect(stop?.nativeSessionId).toBe(originalNid1);
    expect(stop?.sessionId).toBe(r1Sess.sessionId);
    const actorRec = daemon.journal.listActors(r1.runId, { withPersona: false })[0]!;

    // Wrong stopToken -> 409
    const badTokRes = await fetch(
      `${conn.url}/api/workflows/${encodeURIComponent(r1.runId)}/actors/${encodeURIComponent(actorRec.siteId)}/${actorRec.ordinal}/reset-session`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ expectedStopToken: "wrong-token" }),
      },
    );
    expect(badTokRes.status).toBe(409);

    // Scoped child caller -> 403
    const childTok = daemon.issueSessionToken({
      sessionId: r1Sess.sessionId,
      scope: `run:${r1.runId}`,
    });
    const forbiddenRes = await fetch(
      `${conn.url}/api/workflows/${encodeURIComponent(r1.runId)}/actors/${encodeURIComponent(actorRec.siteId)}/${actorRec.ordinal}/reset-session`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${childTok}`, "Content-Type": "application/json" },
        body: JSON.stringify({ expectedStopToken: stop!.stopToken }),
      },
    );
    expect(forbiddenRes.status).toBe(403);

    // Valid reset-session with autoResume=false -> sets providerStop.consumedAt symmetrically and blocks replay even if logical session row is deleted!
    seenPromptsByStep.length = 0;
    const resetAuthRes = await fetch(
      `${conn.url}/api/workflows/${encodeURIComponent(r1.runId)}/actors/${encodeURIComponent(actorRec.siteId)}/${actorRec.ordinal}/reset-session`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          expectedStopToken: stop!.stopToken,
          expectedNativeSessionId: originalNid1,
          autoResume: false,
        }),
      },
    );
    expect(resetAuthRes.status).toBe(200);
    const resetJson = (await resetAuthRes.json()) as {
      ok: boolean;
      resumed: boolean;
      totalSettledAsks: number;
      partialTranscript: boolean;
      projection?: { providerStop?: { consumedAt?: number } };
    };
    expect(resetJson.ok).toBe(true);
    expect(resetJson.resumed).toBe(false);
    expect(resetJson.totalSettledAsks).toBe(1);
    expect(resetJson.partialTranscript).toBe(false);
    expect(resetJson.projection?.providerStop?.consumedAt).toBeTypeOf("number");
    expect(workflows.projectColdRunState(r1.runId)?.providerStop?.consumedAt).toBe(
      resetJson.projection?.providerStop?.consumedAt,
    );
    // G2-05: Immediately after reset-session(autoResume: false), native_session_id MUST be SQL NULL!
    expect(daemon.sessions.get(r1Sess.sessionId)?.nativeSessionId).toBeUndefined();
    const rawNativeRow = daemon.db
      .prepare(`SELECT native_session_id FROM plexus_sessions WHERE session_id = ?`)
      .get(r1Sess.sessionId) as { native_session_id: string | null } | undefined;
    expect(rawNativeRow?.native_session_id).toBeNull();

    // Replaying the exact same stopToken MUST return 409 stop_token_already_consumed!
    const replayRes = await fetch(
      `${conn.url}/api/workflows/${encodeURIComponent(r1.runId)}/actors/${encodeURIComponent(actorRec.siteId)}/${actorRec.ordinal}/reset-session`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          expectedStopToken: stop!.stopToken,
          autoResume: false,
        }),
      },
    );
    expect(replayRes.status).toBe(409);
    expect(await replayRes.json()).toMatchObject({ code: "stop_token_already_consumed" });

    // Now resume -> injects checkpoint seed, consumes seed on first completed turn, and completes run!
    const resumedAfterReset = await workflows.resume(r1.runId);
    expect(resumedAfterReset.ok).toBe(true);
    if (!resumedAfterReset.ok) throw new Error(resumedAfterReset.message);
    await resumedAfterReset.handle.settled;
    const finalR1 = daemon.journal.getRun(r1.runId)!;
    expect(finalR1.status).toBe("completed");
    expect(finalR1.result).toEqual({ first: "OK:STEP_1", second: "OK:STEP_2" });

    // Checkpoint prompt was injected on STEP_2 and consumed with paired session-reset-authorized / applied events
    const step2Prompt = seenPromptsByStep.find((p) => p.step === "STEP_2")?.prompt ?? "";
    expect(step2Prompt).toContain("[Workflow Checkpoint Restored — Rebuilt Native Session]");
    expect(step2Prompt).toContain("OK:STEP_1");
    expect(daemon.sessions.getWithMetadata(r1Sess.sessionId)?.metadata.pendingCheckpointSeed).toBeUndefined();
    const resetEvents = daemon.journal.listEvents(r1.runId, {
      types: ["session-reset-authorized", "session-reset-applied"],
      reportItems: "all",
    });
    expect(resetEvents.map((e) => e.event.type)).toEqual([
      "session-reset-authorized",
      "session-reset-applied",
    ]);

    // -------------------------------------------------------------------------
    // Regression 3 (Issue 2): Multi-turn tool-call turn ending with tail quota banner -> ProviderStop (NEVER ok!)
    // -------------------------------------------------------------------------
    failStep2Mode = "tail_quota_banner";
    let downstreamExecuted = false;
    const r2 = await workflows.launch({
      cwd: root,
      name: "Multi-Turn Tail Quota Banner Repro",
      confirmed: true,
      subagentModel: "mock-rec/m1",
      enableCheckpoints: false,
      scriptText: `
        const a = agent("heavy-worker");
        const r1 = await a.ask("STEP:STEP_TAIL_QUOTA");
        const b = agent("downstream-worker");
        const r2 = await b.ask("STEP:DOWNSTREAM_" + String(r1).slice(0, 8));
        return { r1, r2 };
      `,
    });
    const r2Settled = await r2.settled;
    expect(r2Settled.status).toBe("stopped");
    const r2Record = daemon.journal.getRun(r2.runId)!;
    expect(r2Record.stopReason).toBe("provider");
    expect(r2Record.failure?.providerStop?.kind).toBe("quota");
    downstreamExecuted = seenPromptsByStep.some((p) => p.step.startsWith("DOWNSTREAM_"));
    expect(downstreamExecuted).toBe(false);

    // -------------------------------------------------------------------------
    // Regression 4: HostPull completeJob normalizes completed+banner and failed+text BEFORE DB persistence
    // -------------------------------------------------------------------------
    const turnPromise = daemon.hostPull.enqueueTurn({
      sessionId: "hp_sess_1",
      harnessId: "codex",
      prompt: "run analysis",
      cwd: root,
    });
    const pendingJobs = daemon.hostPull.listJobs({ harnessId: "codex", status: "pending" });
    expect(pendingJobs).toHaveLength(1);
    const job1 = pendingJobs[0]!;
    daemon.hostPull.claimJob(job1.jobId, "worker_1");
    const completedBanner = daemon.hostPull.completeJob(job1.jobId, {
      status: "completed",
      text: "Long report...\n\n⚠ Individual quota reached. Please upgrade your subscription.",
    });
    const resolvedTurn = await turnPromise;
    expect(completedBanner.status).toBe("failed");
    expect(completedBanner.error).toContain("Individual quota reached");
    expect(resolvedTurn.status).toBe("failed");
    expect(resolvedTurn.errorClass).toBe("usage_limit");
    expect(normalizeTurnOutcome({ status: "failed", text: "⚠ Individual quota reached." }).errorClass).toBe(
      "usage_limit",
    );

    // G2-03 & G2-R2-03: All explicit content-block tail banners & structured upstream error envelopes
    // MUST normalize to failed + content_blocked + structuredResult=undefined BEFORE SQLite persistence,
    // while valid JSON business fields (e.g. `{"content_blocked":false,"answer":"ok"}`) and generic
    // diagnostics (`Error: disk capacity below 10%.`) MUST remain non-blocking!
    expect(detectProviderErrorBannerInText("Error: disk capacity below 10%.")).toBeUndefined();
    const benignJson1 = normalizeTurnOutcome({
      status: "completed",
      text: '{"content_blocked":false,"answer":"ok"}',
      structuredResult: { content_blocked: false, answer: "ok" },
    });
    expect(benignJson1.status).toBe("completed");
    expect(benignJson1.structuredResult).toEqual({ content_blocked: false, answer: "ok" });

    const benignJson2 = normalizeTurnOutcome({
      status: "completed",
      text: '{"input_blocked":false,"output_blocked":false}',
      structuredResult: { input_blocked: false, output_blocked: false },
    });
    expect(benignJson2.status).toBe("completed");
    expect(benignJson2.structuredResult).toEqual({ input_blocked: false, output_blocked: false });

    const upstreamErrJson = normalizeTurnOutcome({
      status: "completed",
      text: '{"error":{"code":"content_blocked","message":"Blocked by safety filter"}}',
      structuredResult: { error: { code: "content_blocked" } },
    });
    expect(upstreamErrJson.status).toBe("failed");
    expect(upstreamErrJson.errorClass).toBe("content_blocked");
    expect(upstreamErrJson.structuredResult).toBeUndefined();

    // G2-R3-01: Hard-quota machine error codes inside structured JSON envelopes & standalone
    // multi-line trailing JSON error objects MUST also fail and leave SQLite structured_result_json NULL!
    const structuredErrorPayloads: Array<{
      label: string;
      text: string;
      expectedClass: string;
      expectedRetryable?: boolean;
    }> = [
      {
        label: "quota_exceeded_json",
        text: '{"error":{"code":"quota_exceeded"}}',
        expectedClass: "usage_limit",
        expectedRetryable: false,
      },
      {
        label: "quota_exhausted_json",
        text: '{"error":{"code":"quota_exhausted"}}',
        expectedClass: "usage_limit",
        expectedRetryable: false,
      },
      {
        label: "billing_hard_limit_reached_json",
        text: '{"error":{"type":"billing_hard_limit_reached"}}',
        expectedClass: "usage_limit",
        expectedRetryable: false,
      },
      {
        label: "rate_limit_exceeded_json",
        text: '{"error":{"code":"rate_limit_exceeded"}}',
        expectedClass: "usage_limit",
        expectedRetryable: true,
      },
      {
        label: "hyphen_rate_limit_exceeded_json",
        text: '{"error":{"code":"rate-limit-exceeded"}}',
        expectedClass: "usage_limit",
        expectedRetryable: true,
      },
      {
        label: "hyphen_content_blocked_json",
        text: '{"error":{"code":"content-blocked"}}',
        expectedClass: "content_blocked",
      },
      {
        label: "numeric_429_resource_exhausted_json",
        text: '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}',
        expectedClass: "usage_limit",
        expectedRetryable: true,
      },
      {
        label: "numeric_429_with_cancelled_false_sibling_json",
        text: '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED"},"cancelled":false}',
        expectedClass: "usage_limit",
        expectedRetryable: true,
      },
      {
        label: "string_error_rate_limit_exceeded_json",
        text: '{"error":"rate-limit-exceeded"}',
        expectedClass: "usage_limit",
        expectedRetryable: true,
      },
      {
        label: "code_permission_denied_json",
        text: '{"error":{"code":"PERMISSION_DENIED"}}',
        expectedClass: "auth",
      },
      {
        label: "numeric_402_hard_quota_json",
        text: '{"error":{"code":402}}',
        expectedClass: "usage_limit",
        expectedRetryable: false,
      },
      {
        label: "flat_error_429_json",
        text: '{"ok":false,"type":"error","code":429,"message":"Slow down."}',
        expectedClass: "usage_limit",
        expectedRetryable: true,
      },
      {
        label: "flat_error_401_json",
        text: '{"ok":false,"type":"error","code":401,"message":"Rejected."}',
        expectedClass: "auth",
        expectedRetryable: false,
      },
      {
        label: "flat_error_503_json",
        text: '{"ok":false,"type":"error","code":503,"message":"Retry later."}',
        expectedClass: "transient",
        expectedRetryable: true,
      },
      {
        label: "flat_error_429_with_string_error_json",
        text: '{"ok":false,"type":"error","code":429,"error":"Slow down."}',
        expectedClass: "usage_limit",
        expectedRetryable: true,
      },
      {
        label: "flat_error_401_with_string_error_json",
        text: '{"ok":false,"type":"error","code":401,"error":"Rejected."}',
        expectedClass: "auth",
        expectedRetryable: false,
      },
      {
        label: "flat_error_503_with_string_error_json",
        text: '{"ok":false,"type":"error","code":503,"error":"Retry later."}',
        expectedClass: "transient",
        expectedRetryable: true,
      },
      {
        label: "string_error_http_429_json",
        text: '{"error":"HTTP 429: Retry later."}',
        expectedClass: "usage_limit",
        expectedRetryable: true,
      },
      {
        label: "multiline_tail_numeric_429_resource_exhausted_json",
        text: '{"ok":true}\n{\n  "error":{"code":429,"status":"RESOURCE_EXHAUSTED"}\n}',
        expectedClass: "usage_limit",
        expectedRetryable: true,
      },
      {
        label: "invalid_api_key_json",
        text: '{"error":{"code":"invalid_api_key"}}',
        expectedClass: "auth",
      },
      {
        label: "multiline_tail_content_blocked_json",
        text: '{"ok":true}\n{\n  "error":{"code":"content_blocked"}\n}',
        expectedClass: "content_blocked",
      },
      // G3-01: Compact, standard 7-line pretty-printed, trailing pretty-printed, and >800-char
      // structured upstream error JSON envelopes MUST all normalize to failed & clear SQLite cache.
      {
        label: "g3_01_compact_429_json",
        text: JSON.stringify({
          error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Slow down." },
        }),
        expectedClass: "usage_limit",
        expectedRetryable: true,
      },
      {
        label: "g3_01_pretty_7_line_429_json",
        text: JSON.stringify(
          { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Slow down." } },
          null,
          2,
        ),
        expectedClass: "usage_limit",
        expectedRetryable: true,
      },
      {
        label: "g3_01_trailing_pretty_7_line_429_json",
        text:
          '{"ok":true}\n' +
          JSON.stringify(
            {
              error: {
                code: 429,
                status: "RESOURCE_EXHAUSTED",
                message: 'Slow down with "}" brace inside string.',
              },
            },
            null,
            2,
          ),
        expectedClass: "usage_limit",
        expectedRetryable: true,
      },
      {
        label: "g3_01_over_800_chars_pretty_429_json",
        text: JSON.stringify(
          {
            error: {
              code: 429,
              status: "RESOURCE_EXHAUSTED",
              message: "Rate limit exceeded. " + "detail ".repeat(140),
            },
          },
          null,
          2,
        ),
        expectedClass: "usage_limit",
        expectedRetryable: true,
      },
      // G3-R2-01: Single-pass reverse balanced-brace extraction MUST handle 127, 128, 129, and
      // 600+ nested objects inside `error.details[]` identically standalone AND trailing after prose!
      ...[127, 128, 129, 600].flatMap((detailCount) => {
        const payloadJson = JSON.stringify(
          {
            error: {
              code: 429,
              status: "RESOURCE_EXHAUSTED",
              message: 'Slow down with \\"}\\" escaped quotes and trailing \\\\',
              details: Array.from({ length: detailCount }, (_, index) => ({ index })),
            },
          },
          null,
          2,
        );
        return [
          {
            label: `g3_r2_01_standalone_${detailCount}_details_429_json`,
            text: payloadJson,
            expectedClass: "usage_limit",
            expectedRetryable: true,
          },
          {
            label: `g3_r2_01_trailing_${detailCount}_details_429_json`,
            text: `{"ok":true}\n${payloadJson}`,
            expectedClass: "usage_limit",
            expectedRetryable: true,
          },
        ];
      }),
    ];
    // Generic non-provider error strings, fenced error examples & benign pretty JSON MUST remain completed (G2-R4-01 / G2-R5-02 / G2-R6-02 / G3-01 / G3-R2-01)
    const benign130DetailsObj = {
      type: "report",
      insufficient_quota: false,
      details: Array.from({ length: 130 }, (_, index) => ({ index })),
      answer: "ok",
    };
    const fenced130ErrorJson = JSON.stringify(
      {
        error: {
          code: 429,
          status: "RESOURCE_EXHAUSTED",
          message: "Slow down.",
          details: Array.from({ length: 130 }, (_, index) => ({ index })),
        },
      },
      null,
      2,
    );
    for (const [benignText, benignStruct] of [
      ['{"error":"disk capacity below 10%"}', { error: "disk capacity below 10%" }],
      ['{"error":"disk capacity below 500 MB"}', { error: "disk capacity below 500 MB" }],
      ['{"error":"disk capacity below 402 MB"}', { error: "disk capacity below 402 MB" }],
      [
        '{"error":"Expected 402 records but received 400"}',
        { error: "Expected 402 records but received 400" },
      ],
      ['{"ok":true,"count":429}', { ok: true, count: 429 }],
      [
        '{"type":"report","insufficient_quota":false,"answer":"ok"}',
        { type: "report", insufficient_quota: false, answer: "ok" },
      ],
      [
        '{"type":"report","example":"HTTP 402 Payment Required","answer":"ok"}',
        { type: "report", example: "HTTP 402 Payment Required", answer: "ok" },
      ],
      [
        JSON.stringify(
          { type: "report", insufficient_quota: false, items: [1, 2, 3], answer: "ok" },
          null,
          2,
        ),
        { type: "report", insufficient_quota: false, items: [1, 2, 3], answer: "ok" },
      ],
      [`{"ok":true}\n${JSON.stringify(benign130DetailsObj, null, 2)}`, benign130DetailsObj],
      [
        'Example error format:\n```json\n' +
          JSON.stringify(
            { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Slow down." } },
            null,
            2,
          ) +
          "\n```",
        { documented: true },
      ],
      [`Fenced 130-item error example:\n\`\`\`json\n${fenced130ErrorJson}\n\`\`\``, { documented: true }],
    ] as const) {
      const benignOutcome = normalizeTurnOutcome({
        status: "completed",
        text: benignText,
        structuredResult: benignStruct,
      });
      expect(benignOutcome.status).toBe("completed");
      expect(benignOutcome.structuredResult).toEqual(benignStruct);
    }
    for (let i = 0; i < structuredErrorPayloads.length; i += 1) {
      const sample = structuredErrorPayloads[i]!;
      const errTurnP = daemon.hostPull.enqueueTurn({
        sessionId: `hp_json_err_${i}`,
        harnessId: "codex",
        prompt: `structured check ${sample.label}`,
        cwd: root,
      });
      const job = daemon.hostPull.listJobs({ harnessId: "codex", status: "pending" })[0]!;
      daemon.hostPull.claimJob(job.jobId, "worker_json_err");
      const completed = daemon.hostPull.completeJob(job.jobId, {
        status: "completed",
        text: sample.text,
        structuredResult: { ok: true },
      });
      const resolved = await errTurnP;
      expect(completed.status).toBe("failed");
      expect(resolved.status).toBe("failed");
      expect(resolved.errorClass).toBe(sample.expectedClass);
      if (sample.expectedRetryable !== undefined) {
        expect(resolved.runtimeError?.retryable).toBe(sample.expectedRetryable);
      }
      expect(resolved.structuredResult).toBeUndefined();
      const dbRow = daemon.db
        .prepare(`SELECT status, structured_result_json FROM plexus_worker_jobs WHERE job_id = ?`)
        .get(job.jobId) as { status: string; structured_result_json: string | null } | undefined;
      expect(dbRow?.status).toBe("failed");
      expect(dbRow?.structured_result_json).toBeNull();
    }

    const contentBlockBanners = [
      "⚠ content_blocked",
      "⚠ moderation_blocked",
      "⚠ input_blocked",
      "⚠ safety_block",
      "⚠ Content policy violation",
    ];
    for (let i = 0; i < contentBlockBanners.length; i += 1) {
      const banner = contentBlockBanners[i]!;
      const cbTurnP = daemon.hostPull.enqueueTurn({
        sessionId: `hp_cb_${i}`,
        harnessId: "codex",
        prompt: "structured check",
        cwd: root,
      });
      const job = daemon.hostPull.listJobs({ harnessId: "codex", status: "pending" })[0]!;
      daemon.hostPull.claimJob(job.jobId, "worker_cb");
      const completed = daemon.hostPull.completeJob(job.jobId, {
        status: "completed",
        text: `{"ok":true}\n${banner}`,
        structuredResult: { ok: true },
      });
      const resolved = await cbTurnP;
      expect(completed.status).toBe("failed");
      expect(resolved.status).toBe("failed");
      expect(resolved.errorClass).toBe("content_blocked");
      expect(resolved.structuredResult).toBeUndefined();
      const dbJobRow = daemon.db
        .prepare(`SELECT status, structured_result_json FROM plexus_worker_jobs WHERE job_id = ?`)
        .get(job.jobId) as { status: string; structured_result_json: string | null } | undefined;
      expect(dbJobRow?.status).toBe("failed");
      expect(dbJobRow?.structured_result_json).toBeNull();
    }
  });

  it("verifies zero-based transcript provenance integrity across pruneExpired/rekeySession and migrates legacy Antigravity WAL DB read-only via SQLite Online Backup", async () => {
    const root = makeTempDir("plexus-v016-prov-mig-");
    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
    const daemon = new PlexusDaemon({ paths, port: 0, enableLock: false });
    cleanups.push(() => daemon.stop());

    // 1. Zero-based transcript prefix verification & pruneExpired protection
    const sid = "sess_prov_1";
    daemon.transcripts.append(
      { sessionId: sid, turnIndex: 0, timestamp: 1_000, kind: "user_message", text: "Turn 0 Q" },
      { publish: false },
    );
    daemon.transcripts.append(
      { sessionId: sid, turnIndex: 0, timestamp: 1_001, kind: "text", text: "Turn 0 A" },
      { publish: false },
    );
    daemon.transcripts.append(
      { sessionId: sid, turnIndex: 0, timestamp: 1_002, kind: "turn_status", status: "completed" },
      { publish: false },
    );
    const intact1 = daemon.transcripts.verifyTranscriptPrefixIntegrity(sid, 2);
    expect(intact1.prefixAnchorIntact).toBe(true);
    expect(intact1.exactPrefixBoundaryMatches).toBe(true);
    expect(intact1.expectedTurns).toBe(1);

    // Adding turn 1 makes boundary=2 prefix intact (for slicing [0, 1)) but NOT exact for in-place resume!
    daemon.transcripts.append(
      { sessionId: sid, turnIndex: 1, timestamp: 2_000, kind: "user_message", text: "Turn 1 P2" },
      { publish: false },
    );
    daemon.transcripts.append(
      { sessionId: sid, turnIndex: 1, timestamp: 2_001, kind: "turn_status", status: "completed" },
      { publish: false },
    );
    const diverged = daemon.transcripts.verifyTranscriptPrefixIntegrity(sid, 2);
    expect(diverged.prefixAnchorIntact).toBe(true);
    expect(diverged.exactPrefixBoundaryMatches).toBe(false);

    // rekeySession preserves provenance metadata cleanly
    daemon.transcripts.rekeySession(sid, "sess_prov_rekeyed");
    expect(daemon.transcripts.verifyTranscriptPrefixIntegrity("sess_prov_rekeyed", 4).exactPrefixBoundaryMatches).toBe(true);
    expect(daemon.transcripts.getTranscriptMeta(sid)).toBeUndefined();

    // pruneExpired marks pruned_at so pruned history can never masquerade as intact prefix
    daemon.transcripts.pruneExpired({ maxAgeDays: 1, maxRows: 1000, now: 100_000_000_000 });
    const afterPrune = daemon.transcripts.verifyTranscriptPrefixIntegrity("sess_prov_rekeyed", 4);
    expect(afterPrune.prefixAnchorIntact).toBe(false);
    expect(afterPrune.meta?.prunedAt).toBeDefined();
    expect(daemon.transcripts.nextTurnIndex("sess_prov_rekeyed")).toBeGreaterThanOrEqual(2);

    // 2. Antigravity SQLite Online Backup migration (WAL source untouched, target verified & idempotent)
    const fakeHome = join(root, "fake-home");
    const stateDir = join(root, "harness-state");
    const srcConvDir = join(fakeHome, ".gemini", "antigravity", "conversations");
    const srcBrainDir = join(fakeHome, ".gemini", "antigravity", "brain", "conv-wal-1");
    mkdirSync(srcConvDir, { recursive: true });
    mkdirSync(srcBrainDir, { recursive: true });
    const srcDbPath = join(srcConvDir, "conv-wal-1.db");
    const srcDb = new DatabaseSync(srcDbPath);
    srcDb.exec(`PRAGMA journal_mode = WAL; CREATE TABLE steps (id INTEGER PRIMARY KEY, body TEXT);`);
    srcDb.prepare(`INSERT INTO steps (body) VALUES (?)`).run("persisted-in-wal");
    // Keep WAL file active while backing up via official sqliteBackup API!
    writeFileSync(join(srcBrainDir, "note.txt"), "brain-data", "utf8");

    const mig1 = await tryMigrateLegacyAntigravityOwnedSession({
      nativeSessionId: "conv-wal-1",
      plexusOwnedNativeSession: true,
      harnessStateDir: stateDir,
      userHomeDir: fakeHome,
    });
    srcDb.close();

    expect(mig1.migrated).toBe(true);
    // Source files strictly untouched (read-only copy!)
    expect(existsSync(srcDbPath)).toBe(true);
    expect(readFileSync(join(srcBrainDir, "note.txt"), "utf8")).toBe("brain-data");

    // Verify migrated DB has WAL data cleanly committed & passes integrity check
    const dstDbPath = join(
      stateDir,
      "antigravity",
      "gemini",
      "antigravity-plexus",
      "conversations",
      "conv-wal-1.db",
    );
    expect(existsSync(dstDbPath)).toBe(true);
    const dstDb = new DatabaseSync(dstDbPath, { readOnly: true });
    const row = dstDb.prepare(`SELECT body FROM steps`).get() as { body: string } | undefined;
    dstDb.close();
    expect(row?.body).toBe("persisted-in-wal");

    // Second call is idempotent no-op
    const mig2 = await tryMigrateLegacyAntigravityOwnedSession({
      nativeSessionId: "conv-wal-1",
      plexusOwnedNativeSession: true,
      harnessStateDir: stateDir,
      userHomeDir: fakeHome,
    });
    expect(mig2.migrated).toBe(false);
    expect(mig2.alreadyComplete).toBe(true);

    // 3. G2-02: Pre-existing target DB & WAL without `.done` marker MUST NOT be deleted or overwritten!
    const srcDb2Path = join(srcConvDir, "conv-existing-1.db");
    const srcDb2 = new DatabaseSync(srcDb2Path);
    srcDb2.exec(`CREATE TABLE steps (body TEXT); INSERT INTO steps VALUES ('old-source-data');`);
    srcDb2.close();
    const dstDb2Path = join(
      stateDir,
      "antigravity",
      "gemini",
      "antigravity-plexus",
      "conversations",
      "conv-existing-1.db",
    );
    const dstDb2 = new DatabaseSync(dstDb2Path);
    dstDb2.exec(`CREATE TABLE steps (body TEXT); INSERT INTO steps VALUES ('newer-existing-target');`);
    dstDb2.close();
    const dstWal2Path = `${dstDb2Path}-wal`;
    writeFileSync(dstWal2Path, "preserve-existing-wal-bytes", "utf8");

    const migExisting = await tryMigrateLegacyAntigravityOwnedSession({
      nativeSessionId: "conv-existing-1",
      plexusOwnedNativeSession: true,
      harnessStateDir: stateDir,
      userHomeDir: fakeHome,
    });
    expect(migExisting.migrated).toBe(false);
    expect(migExisting.reason).toBe("existing_target_present_without_marker");
    expect(existsSync(dstDb2Path)).toBe(true);
    expect(readFileSync(dstWal2Path, "utf8")).toBe("preserve-existing-wal-bytes");
    const checkExistingDb = new DatabaseSync(dstDb2Path, { readOnly: true });
    const existingRow = checkExistingDb.prepare(`SELECT body FROM steps`).get() as { body: string };
    checkExistingDb.close();
    expect(existingRow.body).toBe("newer-existing-target");

    // 4. G2-02: Marker write failure rolls back ONLY newly published DB and leaves source untouched!
    const srcDb3Path = join(srcConvDir, "conv-marker-fail-1.db");
    const srcDb3 = new DatabaseSync(srcDb3Path);
    srcDb3.exec(`CREATE TABLE steps (body TEXT); INSERT INTO steps VALUES ('source-intact');`);
    srcDb3.close();
    const blockingMarkerDir = join(
      stateDir,
      "antigravity",
      "gemini",
      "antigravity-plexus",
      ".plexus-migrated",
      "conv-marker-fail-1.done",
    );
    mkdirSync(blockingMarkerDir, { recursive: true });
    const migFail = await tryMigrateLegacyAntigravityOwnedSession({
      nativeSessionId: "conv-marker-fail-1",
      plexusOwnedNativeSession: true,
      harnessStateDir: stateDir,
      userHomeDir: fakeHome,
    });
    expect(migFail.migrated).toBe(false);
    const rolledBackDbPath = join(
      stateDir,
      "antigravity",
      "gemini",
      "antigravity-plexus",
      "conversations",
      "conv-marker-fail-1.db",
    );
    expect(existsSync(rolledBackDbPath)).toBe(false);
    expect(existsSync(srcDb3Path)).toBe(true);

    // 5. G2-R2-02: Symlink / Windows junction on isolated target dir pointing to user source dir
    //    MUST fail BEFORE ensureAntigravityIsolatedOverlay writes ANY directory or auth file!
    const symRoot = makeTempDir("plexus-v016-agy-junction-");
    const symHome = join(symRoot, "home");
    const symState = join(symRoot, "state");
    const userAgyDir = join(symHome, ".gemini", "antigravity");
    const userCliDir = join(symHome, ".gemini", "antigravity-cli");
    mkdirSync(join(userAgyDir, "conversations"), { recursive: true });
    mkdirSync(userCliDir, { recursive: true });
    writeFileSync(join(userAgyDir, "settings.json"), '{"origin":"user-original"}', "utf8");
    writeFileSync(join(userCliDir, "settings.json"), '{"origin":"cli-different"}', "utf8");
    writeFileSync(join(userCliDir, "antigravity-oauth-token"), "oauth-from-cli", "utf8");
    const symSrcDb = new DatabaseSync(join(userAgyDir, "conversations", "conv-sym-1.db"));
    symSrcDb.exec(`CREATE TABLE steps (body TEXT); INSERT INTO steps VALUES ('sym-source');`);
    symSrcDb.close();

    const symGeminiParent = join(symState, "antigravity", "gemini");
    mkdirSync(symGeminiParent, { recursive: true });
    const junctionPath = join(symGeminiParent, "antigravity-plexus");
    symlinkSync(userAgyDir, junctionPath, process.platform === "win32" ? "junction" : "dir");
    cleanups.push(() => {
      try {
        unlinkSync(junctionPath);
      } catch {
        // Ignore cleanup if already removed.
      }
    });

    const userFilesBefore = readdirSync(userAgyDir).sort();
    const migJunction = await tryMigrateLegacyAntigravityOwnedSession({
      nativeSessionId: "conv-sym-1",
      plexusOwnedNativeSession: true,
      harnessStateDir: symState,
      userHomeDir: symHome,
    });
    expect(migJunction.migrated).toBe(false);
    // ZERO writes may have occurred into the user's source directory (no brain/, no oauth token, settings untouched)!
    expect(readdirSync(userAgyDir).sort()).toEqual(userFilesBefore);
    expect(readFileSync(join(userAgyDir, "settings.json"), "utf8")).toBe('{"origin":"user-original"}');
    expect(existsSync(join(userAgyDir, "brain"))).toBe(false);
    expect(existsSync(join(userAgyDir, "antigravity-oauth-token"))).toBe(false);
  });

  it("closes G2-06/G2-07/G2-09/G2-10: cancelled unsettled auto-clear, ACP dynamic resume-unsupported, in-flight sendTurn Antigravity migration, budget-honest 12-ask checkpoints, and deferred seed consumption on schema reject", async () => {
    const root = makeTempDir("plexus-v016-g2-regressions-");
    const fakeHome = join(root, "fake-home");
    const stateDir = join(root, "harness-state");
    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
    paths.harnessStateDir = stateDir;
    const daemon = new PlexusDaemon({ paths, port: 0, enableLock: false });
    cleanups.push(() => daemon.stop());

    // -------------------------------------------------------------------------
    // G2-09: 12 settled asks × 2,900 chars -> ALL 12 markers delivered inside <= 24,000 chars
    // -------------------------------------------------------------------------
    const ckptRunId = "dwfrun_ckpt_12";
    daemon.journal.createRun({
      runId: ckptRunId,
      name: "12-Ask Budget Test",
      scriptHash: "hash_12",
      scriptText: "// budget",
      caps: { maxConcurrency: 4 },
      spentTokens: 0,
      status: "stopped",
      cwd: root,
    });
    daemon.journal.putActor({
      runId: ckptRunId,
      siteId: "worker",
      ordinal: 0,
      name: "worker",
      persona: { name: "worker", system: "work" },
      sessionId: "sess_ckpt_12",
      resolvedModel: "mock/m1",
    });
    for (let i = 0; i < 12; i += 1) {
      const marker = `MARKER_ASK_${String(i).padStart(2, "0")}`;
      daemon.journal.putNode({
        runId: ckptRunId,
        siteId: `ask#${i}`,
        ordinal: i,
        kind: "ask",
        status: "completed",
        actorSiteId: "worker",
        actorOrdinal: 0,
        actorSeq: i,
        inputHash: `ih_${i}`,
        result: `${marker} ` + "D".repeat(2_850),
      });
      daemon.transcripts.append(
        {
          sessionId: "sess_ckpt_12",
          turnIndex: i,
          timestamp: 1_000 + i * 10,
          kind: "user_message",
          text: `Prompt ${marker} ` + "P".repeat(1_500),
        },
        { publish: false },
      );
    }
    const built12 = buildActorCheckpointSeed({
      journal: daemon.journal,
      transcripts: daemon.transcripts,
      runId: ckptRunId,
      actor: { siteId: "worker", ordinal: 0 },
      actorName: "worker",
      sourceSessionId: "sess_ckpt_12",
      allowTranscriptSlice: true,
      maxTurnIndexExclusive: 12,
    });
    expect(built12.ok).toBe(true);
    if (!built12.ok) throw new Error("expected ok checkpoint");
    expect(built12.seed.seedText.length).toBeLessThanOrEqual(24_000);
    expect(built12.seed.resultDigestCount).toBe(12);
    for (let i = 0; i < 12; i += 1) {
      const marker = `MARKER_ASK_${String(i).padStart(2, "0")}`;
      expect(built12.seed.seedText).toContain(marker);
    }

    // G2-R2-06: Single settled ask whose user prompt exceeds MAX_TURN_TEXT_CHARS (2,400) MUST NOT
    // count as verbatim or report `partialTranscript: false`, while remaining a valid partial seed!
    const truncRunId = "dwfrun_ckpt_trunc_1";
    daemon.journal.createRun({
      runId: truncRunId,
      name: "Truncated Prompt Honesty Test",
      scriptHash: "hash_trunc_1",
      scriptText: "// trunc",
      caps: { maxConcurrency: 4 },
      spentTokens: 0,
      status: "stopped",
      cwd: root,
    });
    daemon.journal.putActor({
      runId: truncRunId,
      siteId: "worker",
      ordinal: 0,
      name: "worker",
      persona: { name: "worker", system: "work" },
      sessionId: "sess_ckpt_trunc_1",
      resolvedModel: "mock/m1",
    });
    daemon.journal.putNode({
      runId: truncRunId,
      siteId: "ask#0",
      ordinal: 0,
      kind: "ask",
      status: "completed",
      actorSiteId: "worker",
      actorOrdinal: 0,
      actorSeq: 0,
      inputHash: "ih_trunc_0",
      messageBoundary: 2,
      result: "short-result",
    });
    daemon.transcripts.append(
      {
        sessionId: "sess_ckpt_trunc_1",
        turnIndex: 0,
        timestamp: 2_000,
        kind: "user_message",
        text: "L".repeat(3_000),
      },
      { publish: false },
    );
    daemon.transcripts.append(
      {
        sessionId: "sess_ckpt_trunc_1",
        turnIndex: 0,
        timestamp: 2_001,
        kind: "text",
        text: "short-reply",
      },
      { publish: false },
    );
    const builtTrunc = buildActorCheckpointSeed({
      journal: daemon.journal,
      transcripts: daemon.transcripts,
      runId: truncRunId,
      actor: { siteId: "worker", ordinal: 0 },
      actorName: "worker",
      sourceSessionId: "sess_ckpt_trunc_1",
      allowTranscriptSlice: true,
      maxTurnIndexExclusive: 1,
    });
    expect(builtTrunc.ok).toBe(true);
    if (!builtTrunc.ok) throw new Error("expected valid partial checkpoint");
    expect(builtTrunc.seed.resultDigestCount).toBe(1);
    expect(builtTrunc.seed.verbatimPromptCount).toBe(0);
    expect(builtTrunc.seed.partialTranscript).toBe(true);

    // -------------------------------------------------------------------------
    // G2-06: (a) Unsettled cancelled session auto-clears even if runtime would accept old ID;
    //        (b) Unsettled dynamic ACP resume-unsupported auto-clears;
    //        (c) Settled dynamic ACP resume-unsupported stops as session_not_found (NEVER model_unavailable).
    // -------------------------------------------------------------------------
    let g206ResumeCalls = 0;
    let g206SpawnCalls = 0;
    let g206Mode: "accept_resume" | "acp_no_resume" = "accept_resume";
    const g206Adapter: HarnessAdapter = {
      capabilities: async () => ({
        harnessId: "mock-g206",
        displayName: "Mock G206",
        tiers: ["L1"],
        nativeRuntimeAvailable: true,
        nativeUiPushAvailable: false,
        supportsNativeDeepLink: false,
        ownedModelPrefixes: ["mock-g206"],
      }),
      staticDescriptor: () => ({
        harnessId: "mock-g206",
        displayName: "Mock G206",
        enabled: true,
        ownedModelPrefixes: ["mock-g206"],
        ownsModel: (t) => t.harnessId === "mock-g206" || t.providerId === "mock-g206",
      }),
      runtime: {
        harnessId: "mock-g206",
        tier: "L1",
        isAvailable: async () => true,
        ownsModel: (t) => t.harnessId === "mock-g206" || t.providerId === "mock-g206",
        spawnSession: async (input) => {
          g206SpawnCalls += 1;
          return {
            sessionId: input.sessionId,
            harnessId: "mock-g206",
            runtimeTier: "L1",
            modelTarget: input.modelTarget,
            nativeSessionId: `g206-nat-${g206SpawnCalls}`,
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "idle",
            parentSessionId: input.parentSessionId,
            role: input.role,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
        },
        resumeSession: async (input) => {
          g206ResumeCalls += 1;
          if (g206Mode === "acp_no_resume") {
            throw new Error(
              `ACP harness "mock-g206" advertises neither session/resume nor session/load capability`,
            );
          }
          return {
            sessionId: input.sessionId,
            harnessId: "mock-g206",
            runtimeTier: "L1",
            modelTarget: input.modelTarget ?? {
              harnessId: "mock-g206",
              providerId: "mock-g206",
              modelId: "m1",
            },
            nativeSessionId: input.nativeSessionId,
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "idle",
            parentSessionId: input.parentSessionId,
            role: input.role,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
        },
        sendTurn: async (input) => ({
          status: "completed",
          text: `DONE:${input.prompt.slice(-12)}`,
        }),
        cancelSession: async () => {},
        getSessionStatus: async () => undefined,
      },
    };
    daemon.registerAdapter(g206Adapter, "mock-g206");

    // G2-07 + G2-10 Antigravity mock adapter:
    // - Lazy resumeSession succeeds without reading disk
    // - sendTurn fails via rejection or failed TurnOutcome with "Session not found" until legacy DB migrated
    const origUserProfile = process.env.USERPROFILE;
    const origHome = process.env.HOME;
    process.env.USERPROFILE = fakeHome;
    process.env.HOME = fakeHome;
    cleanups.push(() => {
      if (origUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = origUserProfile;
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
    });

    const agyMigratedTargetPath = (nid: string) =>
      join(stateDir, "antigravity", "gemini", "antigravity-plexus", "conversations", `${nid}.db`);
    let agySpawnSeq = 0;
    let agyInFlightFailMode: "none" | "reject" | "failed_outcome" = "none";
    let typedPhaseActive = false;
    let typedPhaseAttempt = 0;
    const agyObservedPrompts: string[] = [];

    const agyMockAdapter: HarnessAdapter = {
      capabilities: async () => ({
        harnessId: "antigravity",
        displayName: "Antigravity Mock",
        tiers: ["L1"],
        nativeRuntimeAvailable: true,
        nativeUiPushAvailable: false,
        supportsNativeDeepLink: false,
        ownedModelPrefixes: ["antigravity"],
      }),
      staticDescriptor: () => ({
        harnessId: "antigravity",
        displayName: "Antigravity Mock",
        enabled: true,
        ownedModelPrefixes: ["antigravity"],
        ownsModel: (t) => t.harnessId === "antigravity" || t.providerId === "antigravity",
      }),
      runtime: {
        harnessId: "antigravity",
        tier: "L1",
        isAvailable: async () => true,
        ownsModel: (t) => t.harnessId === "antigravity" || t.providerId === "antigravity",
        spawnSession: async (input) => {
          agySpawnSeq += 1;
          return {
            sessionId: input.sessionId,
            harnessId: "antigravity",
            runtimeTier: "L1",
            modelTarget: input.modelTarget,
            nativeSessionId: `agy-nat-${agySpawnSeq}`,
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "idle",
            parentSessionId: input.parentSessionId,
            role: input.role,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
        },
        resumeSession: async (input) => ({
          sessionId: input.sessionId,
          harnessId: "antigravity",
          runtimeTier: "L1",
          modelTarget: input.modelTarget ?? {
            harnessId: "antigravity",
            providerId: "antigravity",
            modelId: "gemini-3",
          },
          nativeSessionId: input.nativeSessionId,
          cwd: input.cwd,
          workspaceMode: "inherit",
          status: "idle",
          parentSessionId: input.parentSessionId,
          role: input.role,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }),
        sendTurn: async (input) => {
          agyObservedPrompts.push(input.prompt);
          const sess = daemon.sessions.get(input.sessionId);
          const nid = sess?.nativeSessionId ?? "";
          if (
            input.prompt.includes("INFLIGHT_MIGRATE") &&
            agyInFlightFailMode !== "none" &&
            !existsSync(agyMigratedTargetPath(nid))
          ) {
            if (agyInFlightFailMode === "reject") {
              throw new Error(`Session not found: ${nid}`);
            }
            return {
              status: "failed",
              text: "",
              error: `Session not found: ${nid}`,
            };
          }
          if (input.prompt.includes("TYPED_REJECT_THEN_DROP") || typedPhaseActive) {
            typedPhaseActive = true;
            typedPhaseAttempt += 1;
            if (typedPhaseAttempt === 1) {
              // Return invalid schema -> engine replies verdict.kind === "reject"
              return { status: "completed", text: JSON.stringify({ wrongField: 123 }) };
            }
            if (typedPhaseAttempt === 2) {
              // Simulate runtime dying on the schema-repair turn BEFORE acceptance!
              return { status: "failed", text: "", error: `Session not found: ${nid}` };
            }
            typedPhaseActive = false;
            return { status: "completed", text: JSON.stringify({ answer: "accepted-after-retry" }) };
          }
          return { status: "completed", text: `AGY_OK:${nid}` };
        },
        cancelSession: async () => {},
        getSessionStatus: async () => undefined,
      },
    };
    daemon.registerAdapter(agyMockAdapter, "antigravity");

    const workflows = new WorkflowRunService(daemon);
    workflows.registerRoutes(daemon);
    await daemon.start();

    // (a) G2-06: Cancelled unsettled actor auto-clears without calling resumeSession even if runtime would accept!
    const runCancelled = await workflows.launch({
      cwd: root,
      name: "G2-06 Cancelled Unsettled",
      confirmed: true,
      subagentModel: "mock-g206/m1",
      enableCheckpoints: false,
      scriptText: `const w = agent("w"); return await w.ask("STEP_A");`,
    });
    await runCancelled.settled;
    const cancelSess = daemon.sessions.list({ scopeId: `run:${runCancelled.runId}` })[0]!;
    // Rewind to stopped with 0 completed asks and session status="cancelled"
    daemon.db.run(`DELETE FROM dwf_node WHERE run_id = ? AND kind = 'ask'`, runCancelled.runId);
    daemon.journal.updateRunStatus(runCancelled.runId, "stopped", { stopReason: "user" });
    daemon.sessions.updateStatus(cancelSess.sessionId, "cancelled");
    g206ResumeCalls = 0;
    const oldNativeId = cancelSess.nativeSessionId!;
    const resCancelled = await workflows.resume(runCancelled.runId);
    expect(resCancelled.ok).toBe(true);
    if (!resCancelled.ok) throw new Error(resCancelled.message);
    await resCancelled.handle.settled;
    expect(g206ResumeCalls).toBe(0);
    expect(daemon.sessions.get(cancelSess.sessionId)?.nativeSessionId).not.toBe(oldNativeId);

    // (b) G2-06: Unsettled waiting actor hitting ACP dynamic resume-unsupported auto-clears & completes!
    g206Mode = "acp_no_resume";
    daemon.db.run(`DELETE FROM dwf_node WHERE run_id = ? AND kind = 'ask'`, runCancelled.runId);
    daemon.journal.updateRunStatus(runCancelled.runId, "stopped", { stopReason: "provider" });
    daemon.sessions.updateStatus(cancelSess.sessionId, "waiting");
    const resUnsettledAcp = await workflows.resume(runCancelled.runId);
    expect(resUnsettledAcp.ok).toBe(true);
    if (!resUnsettledAcp.ok) throw new Error(resUnsettledAcp.message);
    const settledUnsettledAcp = await resUnsettledAcp.handle.settled;
    expect(settledUnsettledAcp.status).toBe("completed");

    // (c) G2-06: Settled actor hitting ACP dynamic resume-unsupported pauses as session_not_found (NEVER model_unavailable)
    const runSettledAcp = await workflows.launch({
      cwd: root,
      name: "G2-06 Settled ACP No Resume",
      confirmed: true,
      subagentModel: "mock-g206/m1",
      enableCheckpoints: false,
      scriptText: `
        const w = agent("w");
        const a = await w.ask("S1");
        const b = await w.ask("S2");
        return { a, b };
      `,
    });
    await runSettledAcp.settled;
    // Remove S2 node so S1 is settled and S2 must resume the actor
    daemon.db.run(
      `DELETE FROM dwf_node WHERE run_id = ? AND kind = 'ask' AND actor_seq = 1`,
      runSettledAcp.runId,
    );
    daemon.journal.updateRunStatus(runSettledAcp.runId, "stopped", { stopReason: "provider" });
    const resSettledAcp = await workflows.resume(runSettledAcp.runId);
    expect(resSettledAcp.ok).toBe(true);
    if (!resSettledAcp.ok) throw new Error(resSettledAcp.message);
    const settledAcpStop = await resSettledAcp.handle.settled;
    expect(settledAcpStop.status).toBe("stopped");
    expect(daemon.journal.getRun(runSettledAcp.runId)?.failure?.providerStop?.kind).toBe(
      "session_not_found",
    );

    // (d) G2-07: In-flight sendTurn session_not_found (both rejection & failed outcome) on settled
    //     Antigravity actor triggers lossless legacy migration & single bounded retry!
    for (const failMode of ["reject", "failed_outcome"] as const) {
      agyInFlightFailMode = "none";
      const runMig = await workflows.launch({
        cwd: root,
        name: `G2-07 InFlight ${failMode}`,
        confirmed: true,
        subagentModel: "antigravity/gemini-3",
        enableCheckpoints: false,
        scriptText: `
          const w = agent("agy-w");
          const s1 = await w.ask("STEP_ONE");
          const s2 = await w.ask("INFLIGHT_MIGRATE");
          return { s1, s2 };
        `,
      });
      await runMig.settled;
      const agySess = daemon.sessions.list({ scopeId: `run:${runMig.runId}` })[0]!;
      const legacyNid = agySess.nativeSessionId!;
      // Place legacy Antigravity DB ONLY in ~/.gemini/antigravity/conversations (not yet isolated)
      const legConvDir = join(fakeHome, ".gemini", "antigravity", "conversations");
      mkdirSync(legConvDir, { recursive: true });
      const legDb = new DatabaseSync(join(legConvDir, `${legacyNid}.db`));
      legDb.exec(`CREATE TABLE steps (body TEXT); INSERT INTO steps VALUES ('migrated-${failMode}');`);
      legDb.close();

      // Rewind to before s2 so s1 is settled history, then resume with lazy resumeSession + failing sendTurn
      daemon.db.run(
        `DELETE FROM dwf_node WHERE run_id = ? AND kind = 'ask' AND actor_seq = 1`,
        runMig.runId,
      );
      daemon.journal.updateRunStatus(runMig.runId, "stopped", { stopReason: "provider" });
      agyInFlightFailMode = failMode;
      const resumedMig = await workflows.resume(runMig.runId);
      expect(resumedMig.ok).toBe(true);
      if (!resumedMig.ok) throw new Error(resumedMig.message);
      const settledMig = await resumedMig.handle.settled;
      expect(settledMig.status).toBe("completed");
      expect(existsSync(agyMigratedTargetPath(legacyNid))).toBe(true);
    }

    // (e) G2-10: Pending checkpoint seed MUST NOT be consumed on schema `reject` before `accept`!
    agyInFlightFailMode = "none";
    typedPhaseActive = false;
    typedPhaseAttempt = 3; // Let initial launch settle r2 cleanly on first pass before rewinding!
    const runTyped = await workflows.launch({
      cwd: root,
      name: "G2-10 Deferred Seed Consumption",
      confirmed: true,
      subagentModel: "antigravity/gemini-3",
      enableCheckpoints: false,
      scriptText: `
        const w = agent("typed-w");
        const r1 = await w.ask("INIT_STEP");
        const r2 = await w.ask<{ answer: string }>("TYPED_REJECT_THEN_DROP");
        return { r1, r2 };
      `,
    });
    await runTyped.settled;
    const typedSess = daemon.sessions.list({ scopeId: `run:${runTyped.runId}` })[0]!;
    const typedActor = daemon.journal.listActors(runTyped.runId, { withPersona: false })[0]!;
    // Rewind to before r2, attach an authorized pendingCheckpointSeed + session-reset-authorized
    daemon.db.run(
      `DELETE FROM dwf_node WHERE run_id = ? AND kind = 'ask' AND actor_seq = 1`,
      runTyped.runId,
    );
    daemon.journal.updateRunStatus(runTyped.runId, "stopped", { stopReason: "provider" });
    const seedBuilt = buildActorCheckpointSeed({
      journal: daemon.journal,
      runId: runTyped.runId,
      actor: { siteId: typedActor.siteId, ordinal: typedActor.ordinal },
      actorName: typedActor.name,
      stopToken: "tok-g210",
    });
    expect(seedBuilt.ok).toBe(true);
    if (!seedBuilt.ok) throw new Error("expected seed");
    daemon.sessions.clearNativeSession(typedSess.sessionId);
    const metaBefore = daemon.sessions.getWithMetadata(typedSess.sessionId)!;
    daemon.sessions.upsert(
      { ...metaBefore.session, nativeSessionId: undefined, status: "idle" },
      {
        mode: metaBefore.mode,
        scopeId: metaBefore.scopeId,
        metadata: {
          ...metaBefore.metadata,
          pendingCheckpointSeed: seedBuilt.seed,
        },
      },
    );
    daemon.journal.appendEvent(runTyped.runId, {
      type: "session-reset-authorized",
      actor: { siteId: typedActor.siteId, ordinal: typedActor.ordinal },
      sessionId: typedSess.sessionId,
      stopToken: "tok-g210",
      checkpointDigest: seedBuilt.seed.checkpointDigest,
    });

    // Resume: attempt 1 -> schema reject (seed MUST stay persisted!), attempt 2 -> session_not_found
    // (rebuilds cleanly keeping pendingCheckpointSeed and re-injects!), attempt 3 -> accept -> consumes seed!
    typedPhaseActive = false;
    typedPhaseAttempt = 0;
    agyObservedPrompts.length = 0;
    const resumedTyped = await workflows.resume(runTyped.runId);
    expect(resumedTyped.ok).toBe(true);
    if (!resumedTyped.ok) throw new Error(resumedTyped.message);
    const settledTyped = await resumedTyped.handle.settled;
    expect(settledTyped.status).toBe("completed");
    // Prompt 1 (initial) and Prompt 3 (after rebuild on session_not_found) BOTH received checkpoint!
    expect(agyObservedPrompts.length).toBeGreaterThanOrEqual(3);
    expect(agyObservedPrompts[0]).toContain("[Workflow Checkpoint Restored — Rebuilt Native Session]");
    expect(agyObservedPrompts[1]).not.toContain("[Workflow Checkpoint Restored — Rebuilt Native Session]");
    expect(agyObservedPrompts[2]).toContain("[Workflow Checkpoint Restored — Rebuilt Native Session]");
    // After accept: seed cleared & paired session-reset-applied emitted exactly once!
    expect(
      daemon.sessions.getWithMetadata(typedSess.sessionId)?.metadata.pendingCheckpointSeed,
    ).toBeUndefined();
    const g210Events = daemon.journal.listEvents(runTyped.runId, {
      types: ["session-reset-authorized", "session-reset-applied"],
      reportItems: "all",
    });
    expect(g210Events.map((e) => e.event.type)).toEqual([
      "session-reset-authorized",
      "session-reset-applied",
    ]);
  });

  it("closes G2-R2-04/05/07 & G2-R2-N02: preserves ask across 2 consecutive bridge recoveries, preserves real spawn error kinds on rebuild, blocks checkpoint consumption on ValidationFailed/ResultNotSubmitted/header-collision, and slices same-actor divergent suffix on cross-harness amend", async () => {
    const root = makeTempDir("plexus-v016-g2-r2-");
    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
    const daemon = new PlexusDaemon({
      paths,
      port: 0,
      enableLock: false,
      inheritHostPermissions: true,
    });
    cleanups.push(() => daemon.stop());

    // -------------------------------------------------------------------------
    // G2-R2-04: Bridge task under Kettu `ask` lead survives TWO consecutive transient recoveries
    //           retaining `permissionPolicy === "ask"` and persisted `bridgePermissionPolicy === "ask"`.
    // -------------------------------------------------------------------------
    const recordedPolicies: Array<string | undefined> = [];
    let crashCountdown = 2;
    let bridgeSessionAlive = false;
    const crashyAdapter: HarnessAdapter = {
      capabilities: async () => ({
        harnessId: "mock-ask-rec",
        displayName: "Mock Ask Recovery",
        tiers: ["L1"],
        nativeRuntimeAvailable: true,
        nativeUiPushAvailable: false,
        supportsNativeDeepLink: false,
        ownedModelPrefixes: ["mock-ask-rec"],
      }),
      staticDescriptor: () => ({
        harnessId: "mock-ask-rec",
        displayName: "Mock Ask Recovery",
        enabled: true,
        ownedModelPrefixes: ["mock-ask-rec"],
        ownsModel: (t) => t.harnessId === "mock-ask-rec" || t.providerId === "mock-ask-rec",
      }),
      runtime: {
        harnessId: "mock-ask-rec",
        tier: "L1",
        isAvailable: async () => true,
        ownsModel: (t) => t.harnessId === "mock-ask-rec" || t.providerId === "mock-ask-rec",
        spawnSession: async (input) => {
          recordedPolicies.push(input.permissionPolicy);
          bridgeSessionAlive = true;
          return {
            sessionId: input.sessionId,
            harnessId: "mock-ask-rec",
            runtimeTier: "L1",
            modelTarget: input.modelTarget,
            nativeSessionId: `ask-nat-${recordedPolicies.length}`,
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "idle",
            parentSessionId: input.parentSessionId,
            role: input.role,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
        },
        resumeSession: async (input) => {
          recordedPolicies.push(input.permissionPolicy);
          bridgeSessionAlive = true;
          return {
            sessionId: input.sessionId,
            harnessId: "mock-ask-rec",
            runtimeTier: "L1",
            modelTarget: input.modelTarget ?? {
              harnessId: "mock-ask-rec",
              providerId: "mock-ask-rec",
              modelId: "m1",
            },
            nativeSessionId: input.nativeSessionId,
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "idle",
            parentSessionId: input.parentSessionId,
            role: input.role,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
        },
        sendTurn: async () => {
          if (crashCountdown > 0) {
            crashCountdown -= 1;
            bridgeSessionAlive = false;
            return {
              status: "failed",
              text: "",
              error: "Connection error: read ECONNRESET",
            };
          }
          return { status: "completed", text: "recovered-after-2-crashes" };
        },
        cancelSession: async () => {},
        getSessionStatus: async (sid) =>
          bridgeSessionAlive ? daemon.sessions.get(sid) : undefined,
      },
    };
    daemon.registerAdapter(crashyAdapter, "mock-ask-rec");

    // -------------------------------------------------------------------------
    // G2-R2-05 & G2-R2-07 & G2-R2-N02 workflow adapters
    // -------------------------------------------------------------------------
    let rebuildSpawnFailure: string | undefined;
    let armRebuildSpawnFailureAfterMissing = false;
    let triggerInFlightMissing = false;
    let wfTurnBehavior: "ok" | "always_invalid_json" | "always_prose" | "empty_on_p1" = "ok";
    const wfCapturedPrompts: string[] = [];
    let wfSpawnCounter = 0;
    let wfSendTurnCounter = 0;

    const wfDiagAdapter: HarnessAdapter = {
      capabilities: async () => ({
        harnessId: "mock-diag",
        displayName: "Mock Diag",
        tiers: ["L1"],
        nativeRuntimeAvailable: true,
        nativeUiPushAvailable: false,
        supportsNativeDeepLink: false,
        ownedModelPrefixes: ["mock-diag"],
      }),
      staticDescriptor: () => ({
        harnessId: "mock-diag",
        displayName: "Mock Diag",
        enabled: true,
        ownedModelPrefixes: ["mock-diag"],
        ownsModel: (t) => t.harnessId === "mock-diag" || t.providerId === "mock-diag",
      }),
      runtime: {
        harnessId: "mock-diag",
        tier: "L1",
        isAvailable: async () => true,
        ownsModel: (t) => t.harnessId === "mock-diag" || t.providerId === "mock-diag",
        spawnSession: async (input) => {
          wfSpawnCounter += 1;
          if (rebuildSpawnFailure && !armRebuildSpawnFailureAfterMissing) {
            const msg = rebuildSpawnFailure;
            rebuildSpawnFailure = undefined;
            if (msg === "__ABORT_ERROR__") {
              const abortErr = new Error("adapter request aborted internally");
              abortErr.name = "AbortError";
              throw abortErr;
            }
            throw new Error(msg);
          }
          return {
            sessionId: input.sessionId,
            harnessId: "mock-diag",
            runtimeTier: "L1",
            modelTarget: input.modelTarget,
            nativeSessionId: `diag-nat-${wfSpawnCounter}`,
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "idle",
            parentSessionId: input.parentSessionId,
            role: input.role,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
        },
        resumeSession: async (input) => ({
          sessionId: input.sessionId,
          harnessId: "mock-diag",
          runtimeTier: "L1",
          modelTarget: input.modelTarget ?? {
            harnessId: "mock-diag",
            providerId: "mock-diag",
            modelId: "m1",
          },
          nativeSessionId: input.nativeSessionId,
          cwd: input.cwd,
          workspaceMode: "inherit",
          status: "idle",
          parentSessionId: input.parentSessionId,
          role: input.role,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }),
        sendTurn: async (input) => {
          wfSendTurnCounter += 1;
          wfCapturedPrompts.push(input.prompt);
          if (triggerInFlightMissing) {
            triggerInFlightMissing = false;
            // Disarm gate so ONLY the post-missing rebuild `spawnSession()` throws `rebuildSpawnFailure`!
            armRebuildSpawnFailureAfterMissing = false;
            return { status: "failed", text: "", error: "Session not found: diag-dead" };
          }
          if (wfTurnBehavior === "always_invalid_json") {
            return { status: "completed", text: JSON.stringify({ wrong: true }) };
          }
          if (wfTurnBehavior === "always_prose") {
            return { status: "completed", text: "plain prose without json payload" };
          }
          if (wfTurnBehavior === "empty_on_p1" && input.prompt.includes("LONG_TRUNC_P1_MARKER")) {
            return { status: "completed", text: "" };
          }
          if (input.prompt.includes("NEED_TYPED_OK")) {
            return { status: "completed", text: JSON.stringify({ answer: "ok" }) };
          }
          return { status: "completed", text: `DIAG_OK:${input.prompt.slice(-16)}` };
        },
        cancelSession: async () => {},
        getSessionStatus: async () => undefined,
      },
    };
    daemon.registerAdapter(wfDiagAdapter, "mock-diag");

    const altPrompts: string[] = [];
    const altCapturedSeeds: Array<Record<string, unknown> | undefined> = [];
    const altAdapter: HarnessAdapter = {
      capabilities: async () => ({
        harnessId: "mock-alt",
        displayName: "Mock Alt",
        tiers: ["L1"],
        nativeRuntimeAvailable: true,
        nativeUiPushAvailable: false,
        supportsNativeDeepLink: false,
        ownedModelPrefixes: ["mock-alt"],
      }),
      staticDescriptor: () => ({
        harnessId: "mock-alt",
        displayName: "Mock Alt",
        enabled: true,
        ownedModelPrefixes: ["mock-alt"],
        ownsModel: (t) => t.harnessId === "mock-alt" || t.providerId === "mock-alt",
      }),
      runtime: {
        harnessId: "mock-alt",
        tier: "L1",
        isAvailable: async () => true,
        ownsModel: (t) => t.harnessId === "mock-alt" || t.providerId === "mock-alt",
        spawnSession: async (input) => ({
          sessionId: input.sessionId,
          harnessId: "mock-alt",
          runtimeTier: "L1",
          modelTarget: input.modelTarget,
          nativeSessionId: `alt-nat-${Date.now()}`,
          cwd: input.cwd,
          workspaceMode: "inherit",
          status: "idle",
          parentSessionId: input.parentSessionId,
          role: input.role,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }),
        sendTurn: async (input) => {
          altPrompts.push(input.prompt);
          altCapturedSeeds.push(
            daemon.sessions.getWithMetadata(input.sessionId)?.metadata.pendingCheckpointSeed as
              | Record<string, unknown>
              | undefined,
          );
          return { status: "completed", text: "ALT_NEW_P2_DONE" };
        },
        cancelSession: async () => {},
        getSessionStatus: async () => undefined,
      },
    };
    daemon.registerAdapter(altAdapter, "mock-alt");

    const workflows = new WorkflowRunService(daemon);
    workflows.registerRoutes(daemon);
    const conn = await daemon.start();

    // Register a Kettu lead session with `permissionPolicy: "ask"` and execute a bridged run
    daemon.bridges.register({
      hostKind: "kettu",
      bridgeId: "kettu-ask-rec-bridge",
      callbackUrl: "http://127.0.0.1:19999/cb",
      callbackToken: "token-ask-rec-1234567890",
      sessions: [
        {
          hostKind: "kettu",
          sessionId: "kettu-lead-ask",
          title: "Kettu Ask Lead",
          cwd: root,
          permissionPolicy: "ask",
          updatedAt: Date.now(),
        },
      ],
    });
    const runAskRes = await fetch(`${conn.url}/api/bridge/run`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${conn.token}`,
        "Content-Type": "application/json",
        "X-Plexus-Caller-Host": "kettu",
        "X-Plexus-Caller": "kettu:kettu-lead-ask",
      },
      body: JSON.stringify({
        harnessId: "mock-ask-rec",
        name: "ask-double-crash",
        prompt: "run with ask policy across 2 crashes",
        caller: "kettu:kettu-lead-ask",
      }),
    });
    expect(runAskRes.status).toBe(200);
    const runAskJson = (await runAskRes.json()) as {
      task: { sessionId: string; status: string; lastResult?: string };
    };
    expect(runAskJson.task.status).toBe("idle");
    expect(runAskJson.task.lastResult).toBe("recovered-after-2-crashes");
    // Initial spawn + 1st crash recovery + 2nd crash recovery = 3 calls, ALL strictly `"ask"`!
    expect(recordedPolicies).toEqual(["ask", "ask", "ask"]);
    expect(
      daemon.sessions.getWithMetadata(runAskJson.task.sessionId)?.metadata.bridgePermissionPolicy,
    ).toBe("ask");

    // -------------------------------------------------------------------------
    // G2-R2-05 & G2-R3-02: Initial spawn succeeds (spawn #1) -> in-flight sendTurn returns
    //   session_not_found (sendTurn #1) -> rebuild spawn (spawn #2) throws auth / 429 /
    //   ECONNRESET / adapter self-AbortError! Verify ALL 3 stages ran, zero dangling live asks,
    //   true provider error kind preserved, zero bogus session_not_found stopToken, and
    //   pendingCheckpointSeed intact!
    // -------------------------------------------------------------------------
    for (const [spawnErrText, expectedKind, expectedReason] of [
      ["401 Unauthorized: authentication required", "auth", "auth"],
      ["429 Too Many Requests: rate limit exceeded", "quota", "usage_limit"],
      ["Connection error: read ECONNRESET", "other", "transient"],
      ["__ABORT_ERROR__", "other", "transient"],
    ] as const) {
      const spawnsBefore = wfSpawnCounter;
      const turnsBefore = wfSendTurnCounter;
      triggerInFlightMissing = true;
      armRebuildSpawnFailureAfterMissing = true;
      rebuildSpawnFailure = spawnErrText;
      const runSpawnErr = await workflows.launch({
        cwd: root,
        name: `G2-R3-02 Rebuild ${expectedReason}`,
        confirmed: true,
        subagentModel: "mock-diag/m1",
        enableCheckpoints: false,
        scriptText: `const w = agent("w"); return await w.ask("STEP_1");`,
      });
      const settledErr = await runSpawnErr.settled;
      expect(settledErr.status).toBe("stopped");
      // Strictly verify all 3 phases executed: initial spawn (#1) -> in-flight sendTurn -> rebuild spawn (#2)
      expect(wfSpawnCounter - spawnsBefore).toBe(2);
      expect(wfSendTurnCounter - turnsBefore).toBe(1);
      const stopMeta = daemon.journal.getRun(runSpawnErr.runId)?.failure?.providerStop;
      expect(stopMeta?.kind).toBe(expectedKind);
      expect(stopMeta?.reason).toBe(expectedReason);
      expect(stopMeta?.stopToken).toBeUndefined();
    }

    // Same G2-R2-05 & G2-R3-02 check when actor holds an unconsumed pendingCheckpointSeed:
    // test BOTH `401 Unauthorized` AND adapter self-`AbortError` during post-missing rebuild!
    for (const [seedErrMsg, expectedSeedKind, expectedSeedReason] of [
      ["401 Unauthorized: authentication required", "auth", "auth"],
      ["__ABORT_ERROR__", "other", "transient"],
    ] as const) {
      triggerInFlightMissing = false;
      armRebuildSpawnFailureAfterMissing = false;
      rebuildSpawnFailure = undefined;
      const runSeedSpawnErr = await workflows.launch({
        cwd: root,
        name: `G2-R3-02 PendingSeed Rebuild ${expectedSeedReason}`,
        confirmed: true,
        subagentModel: "mock-diag/m1",
        enableCheckpoints: false,
        scriptText: `
          const w = agent("w");
          const a = await w.ask("STEP_1");
          const b = await w.ask("STEP_2");
          return { a, b };
        `,
      });
      await runSeedSpawnErr.settled;
      const seedErrSess = daemon.sessions.list({ scopeId: `run:${runSeedSpawnErr.runId}` })[0]!;
      const seedErrActor = daemon.journal.listActors(runSeedSpawnErr.runId, { withPersona: false })[0]!;
      daemon.db.run(
        `DELETE FROM dwf_node WHERE run_id = ? AND kind = 'ask' AND actor_seq = 1`,
        runSeedSpawnErr.runId,
      );
      daemon.journal.updateRunStatus(runSeedSpawnErr.runId, "stopped", { stopReason: "provider" });
      const seedForErr = buildActorCheckpointSeed({
        journal: daemon.journal,
        runId: runSeedSpawnErr.runId,
        actor: { siteId: seedErrActor.siteId, ordinal: seedErrActor.ordinal },
        actorName: seedErrActor.name,
        stopToken: `tok-g2r302-${expectedSeedReason}`,
      });
      expect(seedForErr.ok).toBe(true);
      if (!seedForErr.ok) throw new Error("expected seed");
      const m0 = daemon.sessions.getWithMetadata(seedErrSess.sessionId)!;
      daemon.sessions.upsert(m0.session, {
        mode: m0.mode,
        scopeId: m0.scopeId,
        metadata: { ...m0.metadata, pendingCheckpointSeed: seedForErr.seed },
      });
      daemon.journal.appendEvent(runSeedSpawnErr.runId, {
        type: "session-reset-authorized",
        actor: { siteId: seedErrActor.siteId, ordinal: seedErrActor.ordinal },
        sessionId: seedErrSess.sessionId,
        stopToken: `tok-g2r302-${expectedSeedReason}`,
        checkpointDigest: seedForErr.seed.checkpointDigest,
      });
      const spawnsBeforeSeed = wfSpawnCounter;
      const turnsBeforeSeed = wfSendTurnCounter;
      triggerInFlightMissing = true;
      armRebuildSpawnFailureAfterMissing = true;
      rebuildSpawnFailure = seedErrMsg;
      const resSeedErr = await workflows.resume(runSeedSpawnErr.runId);
      expect(resSeedErr.ok).toBe(true);
      if (!resSeedErr.ok) throw new Error(resSeedErr.message);
      const settledSeedErr = await resSeedErr.handle.settled;
      expect(settledSeedErr.status).toBe("stopped");
      // Resume uses resumeSession (0 spawns) -> sendTurn returns session_not_found -> rebuild spawn throws (1 spawn)
      expect(wfSendTurnCounter - turnsBeforeSeed).toBe(1);
      expect(wfSpawnCounter - spawnsBeforeSeed).toBe(1);
      const stopSeedErr = daemon.journal.getRun(runSeedSpawnErr.runId)?.failure?.providerStop;
      expect(stopSeedErr?.kind).toBe(expectedSeedKind);
      expect(stopSeedErr?.reason).toBe(expectedSeedReason);
      expect(stopSeedErr?.stopToken).toBeUndefined();
      // Pending checkpoint seed MUST remain intact across rebuild failure!
      expect(
        daemon.sessions.getWithMetadata(seedErrSess.sessionId)?.metadata.pendingCheckpointSeed,
      ).toBeDefined();
    }

    // -------------------------------------------------------------------------
    // G2-R2-07: ValidationFailed & ResultNotSubmitted (via cancelAsk) MUST NOT consume
    //           pendingCheckpointSeed or append session-reset-applied; and a task prompt
    //           starting with WORKFLOW_CHECKPOINT_HEADER MUST still receive seedText prepended!
    // -------------------------------------------------------------------------
    for (const [mode, label] of [
      ["always_invalid_json", "ValidationFailed"],
      ["always_prose", "ResultNotSubmitted"],
    ] as const) {
      wfTurnBehavior = "ok";
      triggerInFlightMissing = false;
      rebuildSpawnFailure = undefined;
      const runFail = await workflows.launch({
        cwd: root,
        name: `G2-R2-07 ${label}`,
        confirmed: true,
        subagentModel: "mock-diag/m1",
        enableCheckpoints: false,
        scriptText: `
          const w = agent("tw");
          const a = await w.ask("INIT_1");
          const b = await w.ask<{ answer: string }>(${JSON.stringify(
            `${WORKFLOW_CHECKPOINT_HEADER} NEED_TYPED_OK`,
          )});
          return { a, b };
        `,
      });
      await runFail.settled;
      const fSess = daemon.sessions.list({ scopeId: `run:${runFail.runId}` })[0]!;
      const fActor = daemon.journal.listActors(runFail.runId, { withPersona: false })[0]!;
      daemon.db.run(
        `DELETE FROM dwf_node WHERE run_id = ? AND kind = 'ask' AND actor_seq = 1`,
        runFail.runId,
      );
      daemon.journal.updateRunStatus(runFail.runId, "stopped", { stopReason: "provider" });
      const fSeed = buildActorCheckpointSeed({
        journal: daemon.journal,
        runId: runFail.runId,
        actor: { siteId: fActor.siteId, ordinal: fActor.ordinal },
        actorName: fActor.name,
        stopToken: `tok-${label}`,
      });
      expect(fSeed.ok).toBe(true);
      if (!fSeed.ok) throw new Error("expected seed");
      daemon.sessions.clearNativeSession(fSess.sessionId);
      const fMeta = daemon.sessions.getWithMetadata(fSess.sessionId)!;
      daemon.sessions.upsert(
        { ...fMeta.session, nativeSessionId: undefined, status: "idle" },
        {
          mode: fMeta.mode,
          scopeId: fMeta.scopeId,
          metadata: { ...fMeta.metadata, pendingCheckpointSeed: fSeed.seed },
        },
      );
      daemon.journal.appendEvent(runFail.runId, {
        type: "session-reset-authorized",
        actor: { siteId: fActor.siteId, ordinal: fActor.ordinal },
        sessionId: fSess.sessionId,
        stopToken: `tok-${label}`,
        checkpointDigest: fSeed.seed.checkpointDigest,
      });

      wfCapturedPrompts.length = 0;
      wfTurnBehavior = mode;
      const resFail = await workflows.resume(runFail.runId);
      expect(resFail.ok).toBe(true);
      if (!resFail.ok) throw new Error(resFail.message);
      const settledFail = await resFail.handle.settled;
      expect(settledFail.status).toBe("errored");

      // Header-collision fix: even though task prompt starts with WORKFLOW_CHECKPOINT_HEADER,
      // the full `seedText` (with `Settled Ask Results`) MUST still have been prepended!
      expect(wfCapturedPrompts[0]).toContain("## Settled Ask Results");
      expect(wfCapturedPrompts[0]).toContain("Current Task:");

      // Crucial G2-R2-07 invariant: `dwf_node` failed -> pendingCheckpointSeed MUST remain
      // persisted and ZERO `session-reset-applied` events may be appended!
      const failedNode = daemon.journal
        .listNodes(runFail.runId, { kinds: ["ask"], withResult: false })
        .find((n) => n.actorSeq === 1);
      expect(failedNode?.status).toBe("failed");
      expect(
        daemon.sessions.getWithMetadata(fSess.sessionId)?.metadata.pendingCheckpointSeed,
      ).toBeDefined();
      const evTypes = daemon.journal
        .listEvents(runFail.runId, {
          types: ["session-reset-authorized", "session-reset-applied"],
          reportItems: "all",
        })
        .map((e) => e.event.type);
      expect(evTypes).toEqual(["session-reset-authorized"]);
    }

    // -------------------------------------------------------------------------
    // G2-R2-N02: Same-actor divergent suffix on cross-harness amend — predecessor completes
    //            BOTH STEP:P1 (turn 0) and STEP:OLD_P2_SECRET (turn 1); amended run consumes
    //            only P1 and executes STEP:NEW_P2 on `mock-alt` -> ZERO OLD_P2_SECRET leakage!
    // -------------------------------------------------------------------------
    wfTurnBehavior = "ok";
    altPrompts.length = 0;
    const predRun = await workflows.launch({
      cwd: root,
      name: "G2-R2-N02 Same-Actor Pred",
      confirmed: true,
      subagentModel: "mock-diag/m1",
      enableCheckpoints: false,
      scriptText: `
        const a = agent("same-actor", { model: model("mock-diag/m1") });
        const p1 = await a.ask("STEP:P1_KEEP");
        const p2 = await a.ask("STEP:OLD_P2_SECRET");
        return { p1, p2 };
      `,
    });
    const predSettled = await predRun.settled;
    expect(predSettled.status).toBe("completed");

    const amendedRun = await workflows.amend(
      predRun.runId,
      `
        const a = agent("same-actor", { model: model("mock-alt/m2") });
        const p1 = await a.ask("STEP:P1_KEEP");
        const p2 = await a.ask("STEP:NEW_P2_CLEAN");
        return { p1, p2 };
      `,
      { name: "G2-R2-N02 Same-Actor Amended" },
    );
    const amendedSettled = await amendedRun.settled;
    expect(amendedSettled.status).toBe("completed");
    expect(altPrompts).toHaveLength(1);
    expect(altPrompts[0]).toContain("STEP:P1_KEEP");
    expect(altPrompts[0]).not.toContain("OLD_P2_SECRET");

    const amendedSess = daemon.sessions.list({ scopeId: `run:${amendedRun.runId}` })[0]!;
    const amendedTranscript = daemon.transcripts.list(amendedSess.sessionId);
    const txJoined = JSON.stringify(amendedTranscript);
    expect(txJoined).toContain("STEP:P1_KEEP");
    expect(txJoined).not.toContain("OLD_P2_SECRET");

    // -------------------------------------------------------------------------
    // G2-R3-03: Cross-harness same-actor amend where P1 has a >2,400-char prompt (truncated ->
    //           verbatimPromptCount === 0) AND legitimately settles with empty string result
    //           (resultDigestCount === 0, partialTranscript === true, deliveredTurnCount === 1).
    //           A1 MUST honor `built.hasPayload` and deliver P1's prefix marker to the new harness
    //           without re-running P1 or leaking old P2!
    // -------------------------------------------------------------------------
    wfTurnBehavior = "empty_on_p1";
    altPrompts.length = 0;
    altCapturedSeeds.length = 0;
    const longP1Prompt = `LONG_TRUNC_P1_MARKER ` + "Q".repeat(2_800);
    const predEmptyP1 = await workflows.launch({
      cwd: root,
      name: "G2-R3-03 Empty-Result Truncated-P1 Pred",
      confirmed: true,
      subagentModel: "mock-diag/m1",
      enableCheckpoints: false,
      scriptText: `
        const a = agent("trunc-actor", { model: model("mock-diag/m1") });
        const p1 = await a.ask(${JSON.stringify(longP1Prompt)});
        const p2 = await a.ask("OLD_P2_DIVERGENT_SECRET");
        return { p1, p2 };
      `,
    });
    const predEmptySettled = await predEmptyP1.settled;
    expect(predEmptySettled.status).toBe("completed");
    const predEmptyP1Node = daemon.journal
      .listNodes(predEmptyP1.runId, { kinds: ["ask"], withResult: true })
      .find((n) => n.actorSeq === 0);
    expect(predEmptyP1Node?.result).toBe("");

    const p1TurnsBeforeAmend = wfSendTurnCounter;
    const amendedEmptyP1 = await workflows.amend(
      predEmptyP1.runId,
      `
        const a = agent("trunc-actor", { model: model("mock-alt/m2") });
        const p1 = await a.ask(${JSON.stringify(longP1Prompt)});
        const p2 = await a.ask("NEW_P2_AFTER_TRUNC_P1");
        return { p1, p2 };
      `,
      { name: "G2-R3-03 Empty-Result Truncated-P1 Amended" },
    );
    const amendedEmptySettled = await amendedEmptyP1.settled;
    expect(amendedEmptySettled.status).toBe("completed");
    // P1 hit cache (zero diag turns), P2 ran on mock-alt and received the live A1 partial checkpoint!
    expect(wfSendTurnCounter).toBe(p1TurnsBeforeAmend);
    expect(altPrompts).toHaveLength(1);
    expect(altPrompts[0]).toContain("LONG_TRUNC_P1_MARKER");
    expect(altPrompts[0]).toContain("NEW_P2_AFTER_TRUNC_P1");
    expect(altPrompts[0]).not.toContain("OLD_P2_DIVERGENT_SECRET");
    // Assert exact live A1 PendingCheckpointSeed captured during sendTurn before consumption:
    const liveA1Seed = altCapturedSeeds[0];
    expect(liveA1Seed).toBeDefined();
    expect(liveA1Seed?.resultDigestCount).toBe(0);
    expect(liveA1Seed?.verbatimPromptCount).toBe(0);
    expect(liveA1Seed?.deliveredTurnCount).toBe(1);
    expect(liveA1Seed?.partialTranscript).toBe(true);
    // And verify the live seed was cleanly consumed once P2 completed:
    const amendedEmptySess = daemon.sessions.list({ scopeId: `run:${amendedEmptyP1.runId}` })[0]!;
    expect(
      daemon.sessions.getWithMetadata(amendedEmptySess.sessionId)?.metadata.pendingCheckpointSeed,
    ).toBeUndefined();
  }, 45_000);
});
