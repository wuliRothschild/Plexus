import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseGroupMentions,
  type HarnessAdapter,
  type ResumeSessionInput,
  type SendTurnInput,
  type SessionRecord,
} from "@plexus/protocol";
import {
  GroupService,
  KanbanService,
  PlexusDaemon,
  buildCodexMcpCliArgs,
  discoverNativeHarnessSessions,
  resolvePlexusPaths,
  writeClaudeEphemeralMcpConfig,
} from "../src/index.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function createMockNativeAdapter(
  harnessId: string,
  handler: (input: SendTurnInput, resumed: ResumeSessionInput) => Promise<string>,
): {
  adapter: HarnessAdapter;
  resumeCalls: ResumeSessionInput[];
  turnCalls: SendTurnInput[];
} {
  const resumeCalls: ResumeSessionInput[] = [];
  const turnCalls: SendTurnInput[] = [];
  const liveSessions = new Map<string, { record: SessionRecord; resumed: ResumeSessionInput }>();

  const adapter: HarnessAdapter = {
    capabilities: {
      harnessId,
      displayName: harnessId,
      tier: "L1",
      supportsSpawn: true,
      supportsResume: true,
      supportsCancel: true,
      supportsSteer: false,
      supportsStreaming: true,
      supportsModelOverride: true,
      supportsMcp: true,
      supportsNativeDeepLink: false,
      supportsNativeSessionOpen: false,
    },
    runtime: {
      isAvailable: async () => true,
      spawnSession: async () => {
        throw new Error("GroupService MUST NEVER spawn hosted sessions for group members");
      },
      resumeSession: async (input) => {
        resumeCalls.push(input);
        const record: SessionRecord = {
          sessionId: input.sessionId,
          harnessId,
          runtimeTier: "L1",
          modelTarget: input.modelTarget ?? { harnessId, providerId: harnessId, modelId: "default" },
          nativeSessionId: input.nativeSessionId,
          cwd: input.cwd,
          workspaceMode: "inherit",
          status: "idle",
          parentSessionId: input.parentSessionId,
          role: input.role,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
        liveSessions.set(input.sessionId, { record, resumed: input });
        return record;
      },
      sendTurn: async (input, onEvent) => {
        turnCalls.push(input);
        const state = liveSessions.get(input.sessionId);
        if (!state) return { status: "failed", text: "", error: "Not resumed" };
        onEvent?.({ kind: "token", data: { delta: "working..." } });
        const text = await handler(input, state.resumed);
        return { status: "completed", text };
      },
      cancelSession: async (sessionId) => {
        liveSessions.delete(sessionId);
      },
      getSessionStatus: async (sessionId) => liveSessions.get(sessionId)?.record,
    },
  };
  return { adapter, resumeCalls, turnCalls };
}

describe("plexus-group protocol mentions, native discovery, MCP injection, and GroupService", () => {
  it("parses @alias, @prefix, @all/@全体, @#channel, excludes self, and refuses @#main", () => {
    const members = [
      {
        alias: "codex-1",
        harnessId: "codex",
        nativeSessionId: "c1",
        channels: ["main", "review"],
        state: "waiting" as const,
        lastReadSeq: 0,
        lastPostSeq: 0,
        joinedAt: 1,
        updatedAt: 1,
      },
      {
        alias: "codex-2",
        harnessId: "codex",
        nativeSessionId: "c2",
        channels: ["main"],
        state: "waiting" as const,
        lastReadSeq: 0,
        lastPostSeq: 0,
        joinedAt: 1,
        updatedAt: 1,
      },
      {
        alias: "dsh-1",
        harnessId: "dsh",
        nativeSessionId: "d1",
        channels: ["main", "review"],
        state: "waiting" as const,
        lastReadSeq: 0,
        lastPostSeq: 0,
        joinedAt: 1,
        updatedAt: 1,
      },
    ];
    const channels = [
      { name: "main", archived: false, createdAt: 1 },
      { name: "review", archived: false, createdAt: 1 },
    ];

    const prefixRes = parseGroupMentions("@codex 请分工核查单测", members, channels);
    expect(prefixRes.targetAliases).toEqual(["codex-1", "codex-2"]);
    expect(prefixRes.mentionAll).toBe(false);

    const allRes = parseGroupMentions("@全体 同步一下最新进展", members, channels, {
      excludeAlias: "dsh-1",
    });
    expect(allRes.mentionAll).toBe(true);
    expect(allRes.targetAliases).toEqual(["codex-1", "codex-2"]);

    const chRes = parseGroupMentions("@#review 请核查 PR", members, channels);
    expect(chRes.channelMentions).toEqual(["review"]);
    expect(chRes.targetAliases).toEqual(["codex-1", "dsh-1"]);

    const refuseMain = parseGroupMentions("@#main 不应广播", members, channels);
    expect(refuseMain.targetAliases).toEqual([]);
    expect(refuseMain.channelMentions).toEqual([]);
  });

  it("discovers native sessions read-only across Antigravity, Codex, DSH, ZCode, Kimi, and Claude without mutation", () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "plexus-native-disc-"));
    cleanups.push(() => rmSync(fakeHome, { recursive: true, force: true }));

    // 1. Antigravity conversation_summaries.db
    const agyDir = join(fakeHome, ".gemini", "antigravity");
    mkdirSync(agyDir, { recursive: true });
    const agyDb = new DatabaseSync(join(agyDir, "conversation_summaries.db"));
    agyDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        last_modified_time TEXT,
        workspace_uris TEXT,
        status TEXT,
        project_id TEXT,
        parent_conversation_id TEXT,
        killed INTEGER
      );
      INSERT INTO conversation_summaries VALUES
        ('agy-main-1', 'AGY Main Session', 'Preview text', '2026-12-15T10:00:00Z', '["file:///C:/repo/demo"]', 'CASCADE_RUN_STATUS_IDLE', 'proj-1', '', 0),
        ('agy-child-1', 'Subagent Child', '', '2026-12-15T10:01:00Z', '[]', 'CASCADE_RUN_STATUS_IDLE', 'proj-1', 'agy-main-1', 0),
        ('agy-killed-1', 'Killed Session', '', '2026-12-15T10:02:00Z', '[]', 'CASCADE_RUN_STATUS_IDLE', 'proj-1', '', 1);
    `);
    agyDb.close();

    // 2. Codex state_5.sqlite + session_index.jsonl
    const codexDir = join(fakeHome, ".codex");
    mkdirSync(codexDir, { recursive: true });
    const codexDb = new DatabaseSync(join(codexDir, "state_5.sqlite"));
    codexDb.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        title TEXT,
        cwd TEXT,
        updated_at INTEGER,
        archived INTEGER,
        model TEXT
      );
      INSERT INTO threads VALUES
        ('codex-t1', 'Codex Auth Refactor', '\\\\?\\C:\\repo\\demo', 1797000000, 0, 'gpt-5.3-codex'),
        ('codex-archived', 'Old Thread', 'C:\\repo\\demo', 1796000000, 1, 'gpt-5.3-codex');
    `);
    codexDb.close();
    writeFileSync(
      join(codexDir, "session_index.jsonl"),
      `${JSON.stringify({ id: "codex-t1", thread_name: "Codex Auth Refactor", updated_at: "2026-12-15T11:00:00Z" })}\n`,
      "utf8",
    );

    // 3. DSH workspace.json + session_projcache
    const dshStore = join(fakeHome, ".dsh", "storages");
    const dshCacheSessions = join(dshStore, "session_projcache", "sessions");
    mkdirSync(dshCacheSessions, { recursive: true });
    writeFileSync(
      join(dshStore, "workspace.json"),
      JSON.stringify({
        tables: {
          workspaces: {
            ws1: { path: "C:\\repo\\demo", sessionIds: ["dsh-s1"] },
          },
        },
      }),
      "utf8",
    );
    writeFileSync(
      join(dshCacheSessions, "dsh-s1.json"),
      JSON.stringify({
        session_id: "dsh-s1",
        title: "DSH Native Chat",
        cwd: "C:\\repo\\demo",
        updated_at: "2026-12-15T11:30:00Z",
      }),
      "utf8",
    );

    // 4. ZCode db.sqlite
    const zcodeDbDir = join(fakeHome, ".zcode", "cli", "db");
    mkdirSync(zcodeDbDir, { recursive: true });
    const zDb = new DatabaseSync(join(zcodeDbDir, "db.sqlite"));
    zDb.exec(`
      CREATE TABLE session (
        id TEXT PRIMARY KEY,
        title TEXT,
        directory TEXT,
        path TEXT,
        time_updated INTEGER,
        time_created INTEGER,
        time_deleted INTEGER,
        time_archived INTEGER,
        parent_id TEXT
      );
      INSERT INTO session VALUES
        ('zcode-s1', 'ZCode Frontend Polish', 'C:\\repo\\demo', 'C:\\repo\\demo', 1797001000000, 1797000000000, NULL, NULL, NULL),
        ('zcode-child', 'Subagent', 'C:\\repo\\demo', 'C:\\repo\\demo', 1797001000000, 1797000000000, NULL, NULL, 'zcode-s1');
    `);
    zDb.close();

    // 5. Kimi Code session_index.jsonl
    const kimiDir = join(fakeHome, ".kimi-code");
    mkdirSync(kimiDir, { recursive: true });
    writeFileSync(
      join(kimiDir, "session_index.jsonl"),
      [
        JSON.stringify({ sessionId: "kimi-1", title: "Kimi Research", workDir: "C:\\repo\\demo", deleted: false }),
        JSON.stringify({ sessionId: "kimi-del", title: "Deleted", workDir: "C:\\repo\\demo", deleted: true }),
      ].join("\n"),
      "utf8",
    );

    // 6. Claude projects/*.jsonl
    const claudeProj = join(fakeHome, ".claude", "projects", "demo-proj");
    mkdirSync(claudeProj, { recursive: true });
    writeFileSync(
      join(claudeProj, "claude-s1.jsonl"),
      `${JSON.stringify({ sessionId: "claude-s1", cwd: "C:\\repo\\demo", type: "user", message: { content: "Inspect CI pipeline" } })}\n`,
      "utf8",
    );

    const all = discoverNativeHarnessSessions({ userHomeDir: fakeHome });
    const ids = all.map((s) => `${s.harnessId}:${s.nativeSessionId}`);
    expect(ids).toContain("antigravity:agy-main-1");
    expect(ids).not.toContain("antigravity:agy-child-1");
    expect(ids).not.toContain("antigravity:agy-killed-1");
    expect(ids).toContain("codex:codex-t1");
    expect(ids).not.toContain("codex:codex-archived");
    expect(ids).toContain("dsh:dsh-s1");
    expect(ids).toContain("zcode:zcode-s1");
    expect(ids).not.toContain("zcode:zcode-child");
    expect(ids).toContain("kimi-code:kimi-1");
    expect(ids).not.toContain("kimi-code:kimi-del");
    expect(ids).toContain("claude:claude-s1");

    const codexItem = all.find((s) => s.harnessId === "codex" && s.nativeSessionId === "codex-t1")!;
    expect(codexItem.cwd).toBe("C:\\repo\\demo");

    const onlyCodex = discoverNativeHarnessSessions({ userHomeDir: fakeHome, harnessId: "codex" });
    expect(onlyCodex).toHaveLength(1);
    expect(onlyCodex[0]!.nativeSessionId).toBe("codex-t1");
  });

  it("builds ephemeral Codex -c MCP args and Claude --mcp-config files with zero persistent config mutation", () => {
    const codexArgs = buildCodexMcpCliArgs([
      {
        name: "plexus",
        command: "node",
        args: ["/opt/plexus/mcp.js"],
        env: [
          { name: "PLEXUS_URL", value: "http://127.0.0.1:4242" },
          { name: "PLEXUS_TOKEN", value: "tok_123" },
        ],
      },
    ]);
    expect(codexArgs).toContain("-c");
    expect(codexArgs.some((a) => a.startsWith("mcp_servers.plexus.command="))).toBe(true);
    expect(codexArgs.some((a) => a.startsWith("mcp_servers.plexus.args="))).toBe(true);
    expect(codexArgs.some((a) => a.startsWith("mcp_servers.plexus.env="))).toBe(true);

    const claudeTmp = mkdtempSync(join(tmpdir(), "plexus-claude-mcp-test-"));
    cleanups.push(() => rmSync(claudeTmp, { recursive: true, force: true }));
    const claudeCfg = writeClaudeEphemeralMcpConfig(
      [
        {
          name: "plexus",
          command: "node",
          args: ["/opt/plexus/mcp.js"],
          env: [{ name: "PLEXUS_URL", value: "http://127.0.0.1:4242" }],
        },
      ],
      "sess-test-1",
      claudeTmp,
    );
    expect(claudeCfg).toBeDefined();
    expect(existsSync(claudeCfg!.filePath)).toBe(true);
    const parsed = JSON.parse(readFileSync(claudeCfg!.filePath, "utf8")) as {
      mcpServers: { plexus: { command: string; args: string[]; env: Record<string, string> } };
    };
    expect(parsed.mcpServers.plexus.command).toBe("node");
    expect(parsed.mcpServers.plexus.env.PLEXUS_URL).toBe("http://127.0.0.1:4242");
    claudeCfg!.cleanup();
    expect(existsSync(claudeCfg!.filePath)).toBe(false);
  });

  it("runs full GroupService lifecycle: unrestricted native resume, 1:1 Kanban sync, dispatchCard, Tier-1 wait, Tier-2 AGY wakeup, and BotLoopGuard", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "plexus-group-svc-"));
    const repoDir = mkdtempSync(join(tmpdir(), "plexus-group-repo-"));
    cleanups.push(() => {
      rmSync(homeDir, { recursive: true, force: true });
      rmSync(repoDir, { recursive: true, force: true });
    });

    const daemon = new PlexusDaemon({
      paths: resolvePlexusPaths({ plexusHome: homeDir, cwd: repoDir }),
      port: 0,
      enableLock: false,
    });
    const kanban = new KanbanService(daemon);
    const groups = new GroupService(daemon, kanban);
    kanban.registerRoutes(daemon);
    groups.registerRoutes(daemon);

    const codexMock = createMockNativeAdapter("codex", async () => "Codex reviewed, handing to @dsh-1");
    const dshMock = createMockNativeAdapter("dsh", async () => "DSH acknowledged without re-mentioning");
    daemon.registerAdapter(codexMock.adapter, "codex");
    daemon.registerAdapter(dshMock.adapter, "dsh");

    const conn = await daemon.start();
    cleanups.push(async () => {
      await groups.dispose();
      await daemon.stop();
    });

    // Reject empty nativeSessionId strictly (never create hosted sessions).
    const grp = groups.createGroup({
      name: "Core Room",
      cwd: repoDir,
      members: [
        { harnessId: "codex", nativeSessionId: "thread-codex-1", alias: "codex-1" },
        { harnessId: "dsh", nativeSessionId: "sess-dsh-1", alias: "dsh-1" },
        { harnessId: "antigravity", nativeSessionId: "conv-agy-1", alias: "agy-1", projectId: "proj-agy" },
      ],
      loopGuard: { enabled: true, maxEvents: 2, windowSeconds: 300, cooldownSeconds: 600 },
    });

    expect(grp.boardId).toBeTruthy();
    expect(grp.members).toHaveLength(3);
    expect(() =>
      groups.addMember(grp.id, { harnessId: "codex", nativeSessionId: "" }),
    ).toThrow();

    // Verify read-only session mirror keyed on immutable memberInstanceId marks nativeUnrestricted=true and plexusOwnedNativeSession=false.
    const codexMember = grp.members.find((m) => m.alias === "codex-1")!;
    expect(codexMember.memberInstanceId).toBeTruthy();
    expect(codexMember.mirrorSessionId).toBe(`grp_${grp.id}_${codexMember.memberInstanceId}`);
    const mirrorMeta = daemon.sessions.getWithMetadata(codexMember.mirrorSessionId);
    expect(mirrorMeta?.metadata.nativeUnrestricted).toBe(true);
    expect(mirrorMeta?.metadata.plexusOwnedNativeSession).toBe(false);

    // 1:1 Kanban card creation syncs into group timeline as non-waking kanban strip.
    const card = kanban.createCard({
      boardId: grp.boardId,
      title: "Audit Auth Module",
      column: "Ready",
      acceptanceCriteria: ["Tests pass"],
    });
    const msgsAfterCard = groups.listMessages(grp.id);
    expect(msgsAfterCard.some((m) => m.fromKind === "kanban" && m.body.includes("Audit Auth Module"))).toBe(true);

    // Dispatch card to @codex-1 -> resumes with nativeUnrestricted: true (zero permission policy cap),
    // replies mentioning @dsh-1, which reactively wakes @dsh-1 with nativeUnrestricted: true!
    const dispatched = groups.dispatchCard(grp.id, { cardId: card.id, memberAlias: "codex-1" });
    expect(dispatched.dispatchedAliases).toEqual(["codex-1"]);

    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && (codexMock.turnCalls.length < 1 || dshMock.turnCalls.length < 1)) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(codexMock.resumeCalls).toHaveLength(1);
    expect(codexMock.resumeCalls[0]!.nativeUnrestricted).toBe(true);
    expect(codexMock.resumeCalls[0]!.permissionPolicy).toBeUndefined();
    expect(dshMock.resumeCalls).toHaveLength(1);
    expect(dshMock.resumeCalls[0]!.nativeUnrestricted).toBe(true);
    expect(dshMock.resumeCalls[0]!.permissionPolicy).toBeUndefined();

    // Tier 1 live MCP waiter: parked member receives message immediately without double Tier-3 delivery.
    const headBeforeWait = groups.getGroup(grp.id)!.nextSeq - 1;
    const waitPromise = groups.waitMessages(grp.id, {
      alias: "dsh-1",
      sinceSeq: headBeforeWait,
      mentionsOnly: true,
      timeoutMs: 3000,
    });
    const dshTurnsBefore = dshMock.turnCalls.length;
    groups.postMessage(grp.id, { fromKind: "user", body: "@dsh-1 live wait ping" });
    const waited = await waitPromise;
    expect(waited.timedOut).toBe(false);
    expect(waited.messages[0]!.body).toContain("live wait ping");
    await new Promise((r) => setTimeout(r, 60));
    expect(dshMock.turnCalls.length).toBe(dshTurnsBefore);

    // Tier 2 Antigravity wakeup via SSE bus event when an SSE client (Sidecar) is connected.
    const wakeEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const unsub = daemon.bus.subscribe((env) => {
      if (env.type === "group.native_wakeup") {
        wakeEvents.push({ type: env.type, payload: env.payload });
      }
    });
    cleanups.push(unsub);
    const sseAbort = new AbortController();
    const ssePromise = fetch(`${conn.url}/events?token=${encodeURIComponent(conn.token)}&afterSeq=0`, {
      signal: sseAbort.signal,
    }).catch(() => {});
    cleanups.push(() => sseAbort.abort());
    const sseDeadline = Date.now() + 2000;
    while (Date.now() < sseDeadline && daemon.activeSseClientCount === 0) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(daemon.activeSseClientCount).toBeGreaterThan(0);

    groups.postMessage(grp.id, { fromKind: "user", body: "@agy-1 check shared board" });
    expect(wakeEvents).toHaveLength(1);
    expect(wakeEvents[0]!.payload.targetConversationId).toBe("conv-agy-1");
    expect(wakeEvents[0]!.payload.projectId).toBe("proj-agy");
    sseAbort.abort();
    await ssePromise;

    // BotLoopGuard: maxEvents=2 autonomous member dispatches -> 3rd trips cooldown; human post resets!
    const g1 = groups.postMessage(grp.id, {
      fromKind: "member",
      fromAlias: "codex-1",
      body: "@dsh-1 ping 1",
    });
    expect(g1.guardState).toBe("ok");
    const g2 = groups.postMessage(grp.id, {
      fromKind: "member",
      fromAlias: "dsh-1",
      body: "@codex-1 ping 2",
    });
    expect(g2.guardState).toBe("ok");
    const g3 = groups.postMessage(grp.id, {
      fromKind: "member",
      fromAlias: "codex-1",
      body: "@dsh-1 ping 3 should trip",
    });
    expect(g3.guardState).toBe("tripped");
    expect(g3.dispatchedAliases).toEqual([]);
    expect(g3.cooldownUntil).toBeGreaterThan(Date.now());

    // Human message immediately clears cooldown.
    groups.postMessage(grp.id, { fromKind: "user", body: "human reset" });
    expect(groups.getGroup(grp.id)!.cooldownUntil).toBeUndefined();

    // Pause/resume + HTTP routes smoke check.
    const listHttp = await fetch(`${conn.url}/api/groups`, {
      headers: { Authorization: `Bearer ${conn.token}` },
    });
    expect(listHttp.status).toBe(200);
    const listBody = (await listHttp.json()) as { groups: Array<{ id: string }> };
    expect(listBody.groups.some((g) => g.id === grp.id)).toBe(true);

    const paused = await groups.pauseGroup(grp.id);
    expect(paused.paused).toBe(true);
    const resumed = groups.resumeGroup(grp.id);
    expect(resumed.paused).toBe(false);

    // Rename member via HTTP PATCH: updates alias + role, migrates mirror session preserving nativeUnrestricted=true,
    // rejects collisions (409) & reserved broadcast names (400), and routes subsequent @newAlias mentions cleanly.
    const renameConflict = await fetch(`${conn.url}/api/groups/${encodeURIComponent(grp.id)}/members/codex-1`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${conn.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ alias: "dsh-1" }),
    });
    expect(renameConflict.status).toBe(409);

    const renameReserved = await fetch(`${conn.url}/api/groups/${encodeURIComponent(grp.id)}/members/codex-1`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${conn.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ alias: "all" }),
    });
    expect(renameReserved.status).toBe(400);

    const renameOk = await fetch(`${conn.url}/api/groups/${encodeURIComponent(grp.id)}/members/codex-1`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${conn.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ alias: "architect", role: "Lead Reviewer" }),
    });
    expect(renameOk.status).toBe(200);
    const renameBody = (await renameOk.json()) as {
      group: { members: Array<{ alias: string; role?: string; mirrorSessionId: string }> };
      member: { alias: string; role?: string; mirrorSessionId: string; memberInstanceId: string };
    };
    expect(renameBody.member.alias).toBe("architect");
    expect(renameBody.member.role).toBe("Lead Reviewer");
    // Mirror session ID is strictly invariant across renames!
    expect(renameBody.member.memberInstanceId).toBe(codexMember.memberInstanceId);
    expect(renameBody.member.mirrorSessionId).toBe(codexMember.mirrorSessionId);
    expect(renameBody.group.members.some((m) => m.alias === "architect")).toBe(true);
    expect(renameBody.group.members.some((m) => m.alias === "codex-1")).toBe(false);
    const renamedMirror = daemon.sessions.getWithMetadata(codexMember.mirrorSessionId);
    expect(renamedMirror?.metadata.nativeUnrestricted).toBe(true);
    expect(renamedMirror?.metadata.plexusOwnedNativeSession).toBe(false);
    expect(renamedMirror?.metadata.groupAlias).toBe("architect");

    // Remove member via HTTP DELETE: removes from roster AND removes Plexus read-only mirror row without touching native files.
    const removeRes = await fetch(`${conn.url}/api/groups/${encodeURIComponent(grp.id)}/members/architect`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${conn.token}` },
    });
    expect(removeRes.status).toBe(200);
    const removeBody = (await removeRes.json()) as { group: { members: Array<{ alias: string }> } };
    expect(removeBody.group.members.some((m) => m.alias === "architect")).toBe(false);
    expect(daemon.sessions.get(codexMember.mirrorSessionId)).toBeUndefined();

    const deleted = await groups.deleteGroup(grp.id);
    expect(deleted).toBe(true);
    expect(groups.getGroup(grp.id)).toBeUndefined();
  });

  it("stages multimodal group attachments under PLEXUS_HOME, resolves /skills across all 3 tiers, serves attachment HTTP preview, and cascade-cleans on group delete", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "plexus-group-mm-home-"));
    const repoDir = mkdtempSync(join(tmpdir(), "plexus-group-mm-repo-"));
    cleanups.push(() => {
      rmSync(homeDir, { recursive: true, force: true });
      rmSync(repoDir, { recursive: true, force: true });
    });

    // Install a project-local skill inside repoDir so /demo-audit resolves dynamically.
    const skillDir = join(repoDir, ".agents", "skills", "demo-audit");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: demo-audit\ndescription: Audit multimodal payloads\n---\nAlways inspect attached screenshots carefully.\n",
      "utf8",
    );

    const paths = resolvePlexusPaths({ plexusHome: homeDir, cwd: repoDir });
    const daemon = new PlexusDaemon({ paths, port: 0, enableLock: false });
    const kanban = new KanbanService(daemon);
    const groups = new GroupService(daemon, kanban);
    kanban.registerRoutes(daemon);
    groups.registerRoutes(daemon);

    const codexMock = createMockNativeAdapter("codex", async () => "Reviewed image & file cleanly.");
    daemon.registerAdapter(codexMock.adapter, "codex");

    const conn = await daemon.start();
    cleanups.push(async () => {
      await groups.dispose();
      await daemon.stop();
    });

    const grp = groups.createGroup({
      name: "Multimodal Room",
      cwd: repoDir,
      members: [
        { harnessId: "codex", nativeSessionId: "thread-mm-1", alias: "codex-1" },
        { harnessId: "dsh", nativeSessionId: "sess-mm-1", alias: "dsh-1" },
        { harnessId: "antigravity", nativeSessionId: "conv-mm-agy", alias: "agy-1" },
      ],
    });

    // Minimal valid 1x1 PNG base64
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const pdfBase64 = Buffer.from("%PDF-1.4 demo", "utf8").toString("base64");

    // 1. Attachment-only message (empty body) succeeds cleanly.
    const attachOnly = groups.postMessage(grp.id, {
      fromKind: "user",
      body: "",
      images: [{ name: "shot.png", mimeType: "image/png", base64Data: pngBase64 }],
    });
    expect(attachOnly.message.images).toHaveLength(1);
    expect(attachOnly.message.images![0]!.path).toBeTruthy();
    expect(attachOnly.message.images![0]!.path!.startsWith(paths.groupAttachmentsDir)).toBe(true);
    expect(existsSync(attachOnly.message.images![0]!.path!)).toBe(true);
    expect(attachOnly.message.images![0]!.dataUrl).toContain("data:image/png;base64,");
    expect(attachOnly.message.images![0]!.attachmentUrl).toContain(`/api/groups/${grp.id}/attachments/`);

    // Authenticated attachment preview endpoint returns exact binary PNG and blocks path traversal.
    const previewRes = await fetch(
      `${conn.url}${attachOnly.message.images![0]!.attachmentUrl!}?token=${encodeURIComponent(conn.token)}`,
    );
    expect(previewRes.status).toBe(200);
    expect(previewRes.headers.get("content-type")).toBe("image/png");
    const fetchedBuf = Buffer.from(await previewRes.arrayBuffer());
    expect(fetchedBuf.equals(Buffer.from(pngBase64, "base64"))).toBe(true);

    const traversalRes = await fetch(
      `${conn.url}/api/groups/${encodeURIComponent(grp.id)}/attachments/${encodeURIComponent(attachOnly.message.id)}/${encodeURIComponent("..%2F..%2Fplexus.db")}?token=${encodeURIComponent(conn.token)}`,
    );
    expect(traversalRes.status).toBe(404);

    // 2. Tier 1 (wait), Tier 2 (AGY wakeup), and Tier 3 (Codex sendTurn) all receive multimodal attachments & /skill!
    const wakeEvents: Array<Record<string, unknown>> = [];
    const unsub = daemon.bus.subscribe((env) => {
      if (env.type === "group.native_wakeup") {
        wakeEvents.push(env.payload);
      }
    });
    cleanups.push(unsub);
    const sseAbort = new AbortController();
    const ssePromise = fetch(`${conn.url}/events?token=${encodeURIComponent(conn.token)}&afterSeq=0`, {
      signal: sseAbort.signal,
    }).catch(() => {});
    cleanups.push(() => sseAbort.abort());
    const sseDeadline = Date.now() + 2000;
    while (Date.now() < sseDeadline && daemon.activeSseClientCount === 0) {
      await new Promise((r) => setTimeout(r, 15));
    }

    const headSeq = groups.getGroup(grp.id)!.nextSeq - 1;
    const waitPromise = groups.waitMessages(grp.id, {
      alias: "dsh-1",
      sinceSeq: headSeq,
      mentionsOnly: true,
      timeoutMs: 3000,
    });

    const posted = groups.postMessage(grp.id, {
      fromKind: "user",
      body: "@全体 请结合 /demo-audit 检查这些附件",
      images: [{ name: "ui-bug.png", mimeType: "image/png", base64Data: pngBase64 }],
      files: [
        { name: "notes.txt", mimeType: "text/plain", textContent: "hello notes" },
        { name: "report.pdf", mimeType: "application/pdf", base64Data: pdfBase64 },
      ],
    });
    expect(posted.message.skills).toEqual(["demo-audit"]);
    expect(posted.message.images).toHaveLength(1);
    expect(posted.message.files).toHaveLength(2);
    expect(posted.message.files!.every((f) => f.path && existsSync(f.path))).toBe(true);

    // Verify Tier 1 waiter received structured skills, images, and files.
    const waited = await waitPromise;
    expect(waited.timedOut).toBe(false);
    expect(waited.messages[0]!.skills).toEqual(["demo-audit"]);
    expect(waited.messages[0]!.images?.[0]?.path).toBeTruthy();
    expect(waited.messages[0]!.files).toHaveLength(2);

    // Verify Tier 2 Antigravity wakeup carries staged local paths & skills (no huge base64 blob).
    expect(wakeEvents).toHaveLength(1);
    expect(wakeEvents[0]!.skills).toEqual(["demo-audit"]);
    const wakeImages = wakeEvents[0]!.images as Array<{ name?: string; path?: string; base64Data?: string }>;
    const wakeFiles = wakeEvents[0]!.files as Array<{ name?: string; path?: string }>;
    expect(wakeImages).toHaveLength(1);
    expect(wakeImages[0]!.path).toBe(posted.message.images![0]!.path);
    expect(wakeImages[0]!.base64Data).toBeUndefined();
    expect(wakeFiles).toHaveLength(2);
    expect(wakeFiles[1]!.name).toBe("report.pdf");

    // Verify Tier 3 direct adapter received injected SKILL.md, native images, and staged files.
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && codexMock.turnCalls.length < 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(codexMock.turnCalls).toHaveLength(1);
    const turnInput = codexMock.turnCalls[0]!;
    expect(turnInput.prompt).toContain("Always inspect attached screenshots carefully.");
    expect(turnInput.skills).toEqual(["demo-audit"]);
    expect(turnInput.images).toHaveLength(1);
    expect(turnInput.images![0]!.base64Data).toBe(pngBase64);
    expect(turnInput.files).toHaveLength(2);
    expect(turnInput.files![0]!.textContent).toBe("hello notes");
    expect(turnInput.files![0]!.path).toBeTruthy();
    expect(turnInput.files![1]!.path).toBeTruthy();

    // Verify SQLite reload round-trip preserves skills, images, and files cleanly.
    const reloaded = groups.listMessages(grp.id).find((m) => m.id === posted.message.id);
    expect(reloaded?.skills).toEqual(["demo-audit"]);
    expect(reloaded?.images?.[0]?.path).toBe(posted.message.images![0]!.path);
    expect(reloaded?.files).toHaveLength(2);

    sseAbort.abort();
    await ssePromise;

    // 3. Cascade cleanup: deleting the group removes `<PLEXUS_HOME>/group-attachments/<groupId>/`.
    const stagedImgPath = posted.message.images![0]!.path!;
    expect(existsSync(stagedImgPath)).toBe(true);
    expect(await groups.deleteGroup(grp.id)).toBe(true);
    expect(existsSync(stagedImgPath)).toBe(false);
    expect(existsSync(join(paths.groupAttachmentsDir, grp.id))).toBe(false);
  });
});
