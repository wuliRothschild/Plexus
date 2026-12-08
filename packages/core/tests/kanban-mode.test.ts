import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  AdapterCapabilities,
  HarnessAdapter,
  ModelTarget,
  SendTurnInput,
  SessionRecord,
  SpawnSessionInput,
} from "@plexus/protocol";
import { resolvePlexusPaths } from "../src/config/paths.js";
import { PlexusDaemon } from "../src/daemon/index.js";
import {
  DependencyBlockedError,
  KanbanService,
  LeaseConflictError,
  WipLimitExceededError,
} from "../src/modes/kanban/index.js";

const tempDirs: string[] = [];
const daemons: PlexusDaemon[] = [];

async function setupKanbanEnv() {
  const dir = mkdtempSync(join(tmpdir(), "plexus-kanban-"));
  tempDirs.push(dir);
  const paths = resolvePlexusPaths({ env: { PLEXUS_HOME: dir } });
  const daemon = new PlexusDaemon({ paths, port: 0, enableLock: false });
  daemons.push(daemon);
  await daemon.start();
  const kanban = new KanbanService(daemon);
  kanban.registerRoutes(daemon);
  return { dir, daemon, kanban };
}

afterEach(async () => {
  while (daemons.length > 0) {
    await daemons.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("KanbanService (Kanban/Swarm mode)", () => {
  it("enforces dependency gates, WIP limits, atomic lease claims, and TTL expiry recovery", async () => {
    const { dir, kanban } = await setupKanbanEnv();
    const board = kanban.createBoard({
      name: "Sprint 1",
      cwd: dir,
      wipLimits: { "In Progress": 1, Review: 2 },
      policy: { readOnlyCoordinator: true, requireReviewGateBeforeDone: true },
    });

    expect(kanban.getCoordinatorDisallowedTools(board.id)).toContain("write_file");

    const c1 = kanban.createCard({
      boardId: board.id,
      title: "Build core API",
      column: "Ready",
      priority: "high",
    });
    const c2 = kanban.createCard({
      boardId: board.id,
      title: "Write integration tests",
      column: "Ready",
      dependsOn: [c1.id],
    });
    const c3 = kanban.createCard({
      boardId: board.id,
      title: "Parallel docs",
      column: "Ready",
    });

    // Dependency gating prevents claiming or moving c2 before c1 is Done.
    expect(() =>
      kanban.claimCard({ cardId: c2.id, workerSessionId: "worker-b" }),
    ).toThrow(DependencyBlockedError);

    // Worker A acquires atomic lease on c1; Worker B fails on conflict.
    const t0 = 10_000;
    const claimed = kanban.claimCard({
      cardId: c1.id,
      workerSessionId: "worker-a",
      ttlMs: 1_000,
      now: t0,
    });
    expect(claimed.card.column).toBe("In Progress");
    expect(() =>
      kanban.claimCard({ cardId: c1.id, workerSessionId: "worker-b", now: t0 + 200 }),
    ).toThrow(LeaseConflictError);

    // WIP limit ("In Progress": 1) blocks c3 while c1 is In Progress.
    expect(() =>
      kanban.claimCard({ cardId: c3.id, workerSessionId: "worker-b", now: t0 + 200 }),
    ).toThrow(WipLimitExceededError);

    // Expired lease reclaims c1 back to Ready.
    const reclaimed = kanban.reclaimExpiredLeases(board.id, t0 + 1_500);
    expect(reclaimed).toEqual([c1.id]);
    expect(kanban.getCard(c1.id)?.column).toBe("Ready");
    expect(kanban.getLease(c1.id)).toBeUndefined();

    // Re-claim c1, move to Review then Done, unblocking c2.
    const reClaim = kanban.claimCard({
      cardId: c1.id,
      workerSessionId: "worker-a",
      now: t0 + 2_000,
    });
    expect(() => kanban.moveCard(c1.id, "Done")).toThrow(/Review/);
    kanban.releaseLease(c1.id, {
      leaseToken: reClaim.lease.leaseToken,
      targetColumn: "Review",
      summary: "Implemented",
    });
    kanban.moveCard(c1.id, "Done");

    const claimC2 = kanban.claimCard({
      cardId: c2.id,
      workerSessionId: "worker-b",
      now: t0 + 3_000,
    });
    expect(claimC2.card.column).toBe("In Progress");
  });

  it("routes @mention dispatches to registered adapters and enforces read-only coordinator tools", async () => {
    const { dir, daemon, kanban } = await setupKanbanEnv();
    const capturedSpawnTools: string[][] = [];

    const mockAdapter: HarnessAdapter = {
      async capabilities(): Promise<AdapterCapabilities> {
        return {
          harnessId: "dsh",
          displayName: "DeepSeek Harness",
          tiers: ["L1"],
          nativeRuntimeAvailable: true,
          nativeUiPushAvailable: false,
          supportsNativeDeepLink: false,
          ownedModelPrefixes: ["openai"],
        };
      },
      runtime: {
        harnessId: "dsh",
        tier: "L1",
        isAvailable: async () => true,
        ownsModel: (target: ModelTarget) => target.providerId === "openai",
        spawnSession: async (input: SpawnSessionInput): Promise<SessionRecord> => {
          capturedSpawnTools.push([...(input.disallowedTools ?? [])]);
          return {
            sessionId: input.sessionId,
            harnessId: "dsh",
            runtimeTier: "L1",
            modelTarget: input.modelTarget,
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "running",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
        },
        sendTurn: async (_input: SendTurnInput) => ({ status: "completed", text: "Ack" }),
        cancelSession: async () => {},
        getSessionStatus: async () => undefined,
      },
    };
    daemon.registerAdapter(mockAdapter, "dsh");

    const board = kanban.createBoard({
      name: "Swarm Board",
      cwd: dir,
      policy: { readOnlyCoordinator: true },
    });

    const dispatched = await kanban.dispatchMention({
      boardId: board.id,
      fromSessionId: "human",
      message: "Please triage @coordinator and verify @reviewer",
      targetModels: {
        coordinator: "openai/gpt-5",
        reviewer: "openai/gpt-5",
      },
    });

    expect(dispatched.event.mentions).toEqual(["coordinator", "reviewer"]);
    expect(capturedSpawnTools).toHaveLength(2);
    expect(capturedSpawnTools[0]).toContain("write_file");
    expect(capturedSpawnTools[1]).toEqual([]);
  });
});
