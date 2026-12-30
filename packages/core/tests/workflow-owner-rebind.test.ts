import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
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
  StaticAdapterDescriptor,
  TurnOutcome,
} from "@plexus/protocol";
import { PlexusDaemon, resolvePlexusPaths, WorkflowRunService } from "../src/index.js";
import { holeInteractionId } from "../src/bus/interactions.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function createSimpleWorkflowAdapter(harnessId = "mock-rebind"): HarnessAdapter {
  const sessions = new Map<string, SessionRecord>();
  const ownsModel = (target: ModelTarget) =>
    target.harnessId === harnessId || target.providerId === harnessId;
  const descriptor: StaticAdapterDescriptor = {
    harnessId,
    displayName: "Mock Rebind",
    enabled: true,
    ownedModelPrefixes: [harnessId],
    ownsModel,
  };
  return {
    staticDescriptor: () => descriptor,
    async capabilities(): Promise<AdapterCapabilities> {
      return {
        harnessId,
        displayName: "Mock Rebind",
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
        const now = Date.now();
        const record: SessionRecord = {
          sessionId: input.sessionId,
          harnessId,
          runtimeTier: "L1",
          modelTarget: input.modelTarget,
          nativeSessionId: `nat_${input.sessionId}`,
          cwd: input.cwd,
          workspaceMode: "inherit",
          status: "idle",
          createdAt: now,
          updatedAt: now,
        };
        sessions.set(input.sessionId, record);
        return record;
      },
      sendTurn: async (input: SendTurnInput, onEvent): Promise<TurnOutcome> => {
        const payload = JSON.stringify({ ok: true });
        onEvent?.({ kind: "token", data: { text: payload } });
        return {
          status: "completed",
          text: payload,
          inputTokens: 8,
          outputTokens: 4,
          totalTokens: 12,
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
}

async function createReceiver(onPayload: (body: Record<string, unknown>) => void): Promise<string> {
  const srv = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      try {
        onPayload(
          JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>,
        );
      } catch {
        // ignore
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const { port } = srv.address() as AddressInfo;
  cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
  return `http://127.0.0.1:${port}/plexus/wakeup`;
}

describe("v0.1.6 Hot Workflow Owner Rebinding & Single-Flight Pending Approvals", () => {
  it("atomically rebinds running workflow across all 5 surfaces, enforces version/terminal 409, and respects silent vs notifyNewOwner", async () => {
    const root = mkdtempSync(join(tmpdir(), "plexus-rebind-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
    const daemon = new PlexusDaemon({ paths, enableLock: false });
    cleanups.push(() => daemon.stop());
    daemon.registerAdapter(createSimpleWorkflowAdapter("mock-rebind"), "mock-rebind");
    const conn = await daemon.start();
    const workflows = new WorkflowRunService(daemon);
    workflows.registerRoutes(daemon);
    const headers = {
      Authorization: `Bearer ${conn.token}`,
      "Content-Type": "application/json",
    };

    const agyWakes: Array<Record<string, unknown>> = [];
    const kettuWakes: Array<Record<string, unknown>> = [];
    const agyUrl = await createReceiver((b) => agyWakes.push(b));
    const kettuUrl = await createReceiver((b) => kettuWakes.push(b));

    await fetch(`${conn.url}/api/host/bridges/register`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        hostKind: "antigravity",
        bridgeId: "agy-rb",
        callbackUrl: agyUrl,
        callbackToken: "agy-tok-rebind-01",
      }),
    });
    await fetch(`${conn.url}/api/host/bridges/register`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        hostKind: "kettu",
        bridgeId: "kettu-rb",
        callbackUrl: kettuUrl,
        callbackToken: "kettu-tok-rebind-01",
      }),
    });

    // Launch a run that immediately blocks on a hole owned by Antigravity
    const scriptText = `
      const decision = await hole<string>("approval", "Approve deployment?");
      return { decision };
    `;
    const launchRes = await fetch(`${conn.url}/api/workflows/launch`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "RebindFlow",
        cwd: root,
        scriptText,
        confirmed: true,
        ownerHost: "antigravity",
        parentSessionId: "agy-old-1",
        ownerLabel: "AGY Old",
        subagentModel: "mock-rebind/m1",
      }),
    });
    expect(launchRes.status).toBe(202);
    const { runId } = (await launchRes.json()) as { runId: string };

    // Wait until hole is waiting
    const dHole = Date.now() + 5_000;
    let holeSiteId: string | undefined;
    while (Date.now() < dHole) {
      const state = workflows.getLiveRunState(runId);
      const waiting = state?.holes?.find((h) => h.state === "waiting");
      if (waiting) {
        holeSiteId = waiting.siteId;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(holeSiteId).toBeDefined();

    // Open an interaction attached to this run (currently owned by antigravity)
    const raisedInter = daemon.interactions.raise({
      scope: `run:${runId}`,
      sourceKind: "workflow_hole",
      sessionId: "agy-old-1",
      title: "Pick deploy window",
      prompt: "Choose window",
      options: [{ value: "now", label: "Now" }],
      runId,
      ownerHost: "antigravity",
      parentSessionId: "agy-old-1",
    });
    const interId = raisedInter.record.interactionId;

    // Queue a pending outbox row for this run (far future availableAt so it stays pending before rebind)
    const queued = daemon.outbox.enqueue({
      topic: "host.wakeup",
      laneKey: "owner:antigravity:agy-old-1",
      ownerHost: "antigravity",
      ownerSessionId: "agy-old-1",
      runId,
      wakeId: `wake:999:antigravity:agy-old-1`,
      availableAt: Date.now() + 60_000,
      payload: {
        wakeId: `wake:999:antigravity:agy-old-1`,
        eventSeq: 999,
        eventType: "workflow.notification",
        ownerHost: "antigravity",
        sessionId: "agy-old-1",
        runId,
        message: "Pending old wakeup",
      },
    });
    expect(queued.enqueued).toBe(true);

    // 1. Silent hot rebind (notifyNewOwner: false, replayPending: false) -> updates all 5 surfaces with ZERO handoff wake
    const silentRebind = await fetch(`${conn.url}/api/workflows/${runId}/owner`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        ownerHost: "kettu",
        ownerSessionId: "kettu-new-1",
        ownerLabel: "Kettu New 1",
        expectedOwnerVersion: 1,
        notifyNewOwner: false,
        replayPending: false,
      }),
    });
    expect(silentRebind.status).toBe(200);
    const silentJson = (await silentRebind.json()) as {
      ok: boolean;
      owner: { host: string; sessionId: string; ownerVersion: number };
      handoffSent: boolean;
      retargetedInteractionCount: number;
      retargetedOutboxCount: number;
    };
    expect(silentJson.ok).toBe(true);
    expect(silentJson.owner.host).toBe("kettu");
    expect(silentJson.owner.sessionId).toBe("kettu-new-1");
    expect(silentJson.owner.ownerVersion).toBe(2);
    expect(silentJson.handoffSent).toBe(false);
    expect(silentJson.retargetedInteractionCount).toBeGreaterThanOrEqual(1);
    expect(silentJson.retargetedOutboxCount).toBeGreaterThanOrEqual(1);

    // Verify all 5 surfaces updated:
    const runRow = daemon.journal.getRun(runId)!;
    expect(runRow.ownerHost).toBe("kettu");
    expect(runRow.parentSessionId).toBe("kettu-new-1");
    expect(runRow.ownerVersion).toBe(2);

    const updatedInter = daemon.interactions.get(interId)!;
    expect(updatedInter.ownerHost).toBe("kettu");
    expect(updatedInter.parentSessionId).toBe("kettu-new-1");

    const events = daemon.journal.listEvents(runId, { types: "all", reportItems: "all" });
    expect(events.some((e) => (e.event as { type?: string }).type === "run-owner-changed")).toBe(
      true,
    );

    // Wait briefly for retargeted outbox entry to drain to kettu-new-1, and ensure NO handoff message was sent
    const dDrain = Date.now() + 3_000;
    while (Date.now() < dDrain && kettuWakes.length < 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(kettuWakes.some((w) => w.sessionId === "kettu-new-1")).toBe(true);
    expect(
      kettuWakes.some((w) => String(w.message ?? "").includes("<workflow-owner-handoff")),
    ).toBe(false);

    // 2. Stale expectedOwnerVersion -> 409 conflict
    const staleRes = await fetch(`${conn.url}/api/workflows/${runId}/owner`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        ownerHost: "kettu",
        ownerSessionId: "kettu-new-2",
        expectedOwnerVersion: 1,
      }),
    });
    expect(staleRes.status).toBe(409);

    // 3. Rebind with notifyNewOwner: true -> sends <workflow-owner-handoff> to kettu-new-2 ONLY
    const kettuCountBefore = kettuWakes.length;
    const agyCountBefore = agyWakes.length;
    const notifyRebind = await fetch(`${conn.url}/api/workflows/${runId}/owner`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        ownerHost: "kettu",
        ownerSessionId: "kettu-new-2",
        ownerLabel: "Kettu New 2",
        expectedOwnerVersion: 2,
        notifyNewOwner: true,
        replayPending: false,
      }),
    });
    expect(notifyRebind.status).toBe(200);
    const dHandoff = Date.now() + 3_000;
    while (Date.now() < dHandoff && kettuWakes.length <= kettuCountBefore) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const handoffWake = kettuWakes.slice(kettuCountBefore).find((w) =>
      String(w.message ?? "").includes("<workflow-owner-handoff"),
    );
    expect(handoffWake).toBeDefined();
    expect(handoffWake?.sessionId).toBe("kettu-new-2");
    expect(agyWakes.length).toBe(agyCountBefore);

    // 4. Fill hole so run completes -> settled wakeup MUST go to kettu-new-2, then rebind on completed run returns 409
    const fillRes = await fetch(
      `${conn.url}/api/workflows/${runId}/holes/${encodeURIComponent(holeSiteId!)}/fill`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ body: 'return "ship-it";' }),
      },
    );
    expect(fillRes.status).toBe(200);
    const dDone = Date.now() + 5_000;
    while (Date.now() < dDone && daemon.journal.getRun(runId)?.status !== "completed") {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(daemon.journal.getRun(runId)?.status).toBe("completed");

    const dSettled = Date.now() + 3_000;
    while (
      Date.now() < dSettled &&
      !kettuWakes.some(
        (w) =>
          w.sessionId === "kettu-new-2" && String(w.message ?? "").includes("<workflow-result"),
      )
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(
      kettuWakes.some(
        (w) =>
          w.sessionId === "kettu-new-2" && String(w.message ?? "").includes("<workflow-result"),
      ),
    ).toBe(true);

    const terminalRebind = await fetch(`${conn.url}/api/workflows/${runId}/owner`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ ownerHost: "kettu", ownerSessionId: "kettu-new-3" }),
    });
    expect(terminalRebind.status).toBe(409);
  });

  it("scopes pending approval replacement by (ownerHost, parentSessionId), supports pre-approval owner rebind, and restores pending on launch failure", async () => {
    const root = mkdtempSync(join(tmpdir(), "plexus-approval-sf-"));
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

    // Prepare approval for Kettu session A
    const prepA = await fetch(`${conn.url}/api/workflows/prepare`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "KettuFlowA",
        cwd: root,
        scriptText: "return 1;",
        ownerHost: "kettu",
        parentSessionId: "kettu-a",
      }),
    });
    expect(prepA.status).toBe(200);
    const aJson = (await prepA.json()) as { approvalId: string };

    // Prepare approval for Antigravity session B -> MUST NOT replace Kettu session A's approval!
    const prepB = await fetch(`${conn.url}/api/workflows/prepare`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "AgyFlowB",
        cwd: root,
        scriptText: "return 2;",
        ownerHost: "antigravity",
        parentSessionId: "agy-b",
      }),
    });
    expect(prepB.status).toBe(200);
    const bJson = (await prepB.json()) as { approvalId: string };

    const listPending = await fetch(`${conn.url}/api/workflows/pending-approvals`, { headers });
    const pendingItems = ((await listPending.json()) as { approvals: Array<{ approvalId: string }> })
      .approvals;
    expect(pendingItems.map((i) => i.approvalId)).toContain(aJson.approvalId);
    expect(pendingItems.map((i) => i.approvalId)).toContain(bJson.approvalId);

    // Independent pre-approval owner rebind via PATCH /api/workflows/pending-approvals/:id/owner
    const patchOwner = await fetch(
      `${conn.url}/api/workflows/pending-approvals/${aJson.approvalId}/owner`,
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          ownerHost: "kettu",
          ownerSessionId: "kettu-a-rebound",
          ownerLabel: "Rebound Lead",
        }),
      },
    );
    expect(patchOwner.status).toBe(200);
    const updatedRow = workflows.getPendingApproval(aJson.approvalId)!;
    expect(updatedRow.ownerHost).toBe("kettu");
    expect(updatedRow.parentSessionId).toBe("kettu-a-rebound");
    expect(updatedRow.ownerLabel).toBe("Rebound Lead");

    // Register a temporary adapter, prepare cleanly, then mark it unavailable before approve so launch fails -> MUST restore status='pending'
    let tempAvailable = true;
    const baseTemp = createSimpleWorkflowAdapter("temp-disappear");
    const toggleAdapter: HarnessAdapter = {
      ...baseTemp,
      runtime: {
        ...baseTemp.runtime,
        isAvailable: async () => tempAvailable,
      },
    };
    daemon.registerAdapter(toggleAdapter, "temp-disappear");
    const prepFail = await fetch(`${conn.url}/api/workflows/prepare`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "FailLaunchFlow",
        cwd: root,
        scriptText: `const a = agent("X", { model: model("temp-disappear/m1") }); return await a.ask("hi");`,
        ownerHost: "kettu",
        parentSessionId: "kettu-fail",
      }),
    });
    expect(prepFail.status).toBe(200);
    const failJson = (await prepFail.json()) as { approvalId: string };
    tempAvailable = false;

    const approveFail = await fetch(
      `${conn.url}/api/workflows/pending-approvals/${failJson.approvalId}/approve`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({}),
      },
    );
    expect(approveFail.status).toBeGreaterThanOrEqual(400);
    expect(workflows.getPendingApproval(failJson.approvalId)?.status).toBe("pending");
  });

  it("closes Codex P1-11/P1-12/P1-14/P1-15/P1-16: approval body-before-claim, reject race, strict owner tuple replacement, >200-run boot hole reconciliation, answered hole 409, and deleteRun outbox cancellation", async () => {
    const root = mkdtempSync(join(tmpdir(), "plexus-p1-wf-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
    const daemon = new PlexusDaemon({ paths, enableLock: false });
    cleanups.push(() => daemon.stop());
    daemon.registerAdapter(createSimpleWorkflowAdapter("mock-rebind"), "mock-rebind");
    const conn = await daemon.start();
    const workflows = new WorkflowRunService(daemon);
    workflows.registerRoutes(daemon);
    const headers = {
      Authorization: `Bearer ${conn.token}`,
      "Content-Type": "application/json",
    };

    // P1-12: Strict (ownerHost, parentSessionId) tuple matching on pending approval replacement
    const sameScript = "return 42;";
    const kAppr = (await (
      await fetch(`${conn.url}/api/workflows/prepare`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "Same",
          cwd: root,
          scriptText: sameScript,
          ownerHost: "kettu",
          parentSessionId: "kettu-1",
        }),
      })
    ).json()) as { approvalId: string };
    const aAppr = (await (
      await fetch(`${conn.url}/api/workflows/prepare`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "Same",
          cwd: root,
          scriptText: sameScript,
          ownerHost: "antigravity",
          parentSessionId: "agy-1",
        }),
      })
    ).json()) as { approvalId: string };
    // Unscoped/default owner prepare MUST NOT replace either kettu-1 or agy-1
    const uAppr = (await (
      await fetch(`${conn.url}/api/workflows/prepare`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "Same",
          cwd: root,
          scriptText: sameScript,
        }),
      })
    ).json()) as { approvalId: string };
    const allApprIds = workflows.listPendingApprovals().map((a) => a.approvalId);
    expect(allApprIds).toContain(kAppr.approvalId);
    expect(allApprIds).toContain(aAppr.approvalId);
    expect(allApprIds).toContain(uAppr.approvalId);

    // P1-11: Bad JSON on /approve returns 400 BEFORE claiming launching, so valid approve still succeeds
    const badJsonApprove = await fetch(
      `${conn.url}/api/workflows/pending-approvals/${kAppr.approvalId}/approve`,
      {
        method: "POST",
        headers,
        body: "{bad-json",
      },
    );
    expect(badJsonApprove.status).toBe(400);
    expect(workflows.getPendingApproval(kAppr.approvalId)?.status).toBe("pending");

    const okApprove = await fetch(
      `${conn.url}/api/workflows/pending-approvals/${kAppr.approvalId}/approve`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({}),
      },
    );
    expect(okApprove.status).toBe(202);

    // Subsequent reject on already-approved ID returns 404 and emits ZERO approved:false events
    const lateReject = await fetch(
      `${conn.url}/api/workflows/pending-approvals/${kAppr.approvalId}/reject`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ reason: "too late" }),
      },
    );
    expect(lateReject.status).toBe(404);
    const conflictResolved = daemon.bus
      .list({ limit: 200 })
      .filter(
        (e) =>
          e.type === "workflow.approval_resolved" &&
          (e.payload as { approvalId?: string; approved?: boolean }).approvalId ===
            kAppr.approvalId &&
          (e.payload as { approved?: boolean }).approved === false,
      );
    expect(conflictResolved).toHaveLength(0);

    // P1-15: Answered hole returns 409 on duplicate decision without publishing conflicting event
    const holeRunRes = await fetch(`${conn.url}/api/workflows/launch`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "HoleDupFlow",
        cwd: root,
        scriptText: `const d = await hole<string>("gate", "Pick A or B?"); return d;`,
        confirmed: true,
        ownerHost: "kettu",
        parentSessionId: "kettu-hole-1",
      }),
    });
    expect(holeRunRes.status).toBe(202);
    const { runId: holeRunId } = (await holeRunRes.json()) as { runId: string };
    const dWait = Date.now() + 4_000;
    let siteId: string | undefined;
    while (Date.now() < dWait) {
      const h = workflows.getLiveRunState(holeRunId)?.holes?.find((x) => x.state === "waiting");
      if (h) {
        siteId = h.siteId;
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(siteId).toBeDefined();

    const firstDec = await fetch(
      `${conn.url}/api/workflows/${holeRunId}/holes/${encodeURIComponent(siteId!)}/decision`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ decision: "Choice A" }),
      },
    );
    expect(firstDec.status).toBe(200);

    const secondDec = await fetch(
      `${conn.url}/api/workflows/${holeRunId}/holes/${encodeURIComponent(siteId!)}/decision`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ decision: "Choice B" }),
      },
    );
    expect(secondDec.status).toBe(409);
    const conflictingHoleEvents = daemon.bus
      .list({ limit: 200 })
      .filter(
        (e) =>
          e.type === "workflow.hole_decision" &&
          (e.payload as { decision?: string }).decision === "Choice B",
      );
    expect(conflictingHoleEvents).toHaveLength(0);

    // P1-16: Deleting a run atomically cancels pending Outbox wakeups for that run
    const queuedWake = daemon.outbox.enqueue({
      topic: "host.wakeup",
      laneKey: "owner:kettu:kettu-hole-1",
      ownerHost: "kettu",
      ownerSessionId: "kettu-hole-1",
      runId: holeRunId,
      wakeId: `wake:del:${holeRunId}`,
      availableAt: Date.now() + 60_000,
      payload: { runId: holeRunId, ownerHost: "kettu", sessionId: "kettu-hole-1", message: "hi" },
    });
    expect(queuedWake.enqueued).toBe(true);
    const delRes = await fetch(`${conn.url}/api/workflows/${holeRunId}`, {
      method: "DELETE",
      headers,
    });
    expect(delRes.status).toBe(200);
    const outboxAfterDel = daemon.db
      .prepare(`SELECT status FROM plexus_outbox WHERE id = ?`)
      .get(queuedWake.id) as { status: string };
    expect(outboxAfterDel.status).toBe("cancelled");

    // P1-14: Boot hole reconciliation beyond 200 runs never cancels run #205's valid Kettu waiting hole and preserves ownerHost
    const oldestRes = await fetch(`${conn.url}/api/workflows/launch`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "OldestWaitingHole",
        cwd: root,
        scriptText: `const d = await hole<string>("deep-hole", "Decide 205"); return d;`,
        confirmed: true,
        ownerHost: "kettu",
        parentSessionId: "kettu-old-205",
      }),
    });
    expect(oldestRes.status).toBe(202);
    const { runId: oldestRunId } = (await oldestRes.json()) as { runId: string };
    const dOldHole = Date.now() + 4_000;
    let oldestSiteId: string | undefined;
    while (Date.now() < dOldHole) {
      const h = workflows.getLiveRunState(oldestRunId)?.holes?.find((x) => x.state === "waiting");
      if (h) {
        oldestSiteId = h.siteId;
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(oldestSiteId).toBeDefined();
    // Backdate oldestRunId, delete its interaction to simulate boot reconstruction, and insert 205 newer runs
    const oldHoleIntId = holeInteractionId(oldestRunId, oldestSiteId!);
    daemon.db.run(`DELETE FROM plexus_interactions WHERE interaction_id = ?`, oldHoleIntId);
    daemon.db.run(
      `UPDATE dwf_run SET created_at = 1000, updated_at = 1000 WHERE run_id = ?`,
      oldestRunId,
    );
    for (let i = 1; i <= 205; i++) {
      const rid = `dwfrun_pad_${i}`;
      daemon.journal.createRun({
        runId: rid,
        name: `Pad ${i}`,
        cwd: root,
        scriptText: "return 1;",
        scriptHash: `hp-${i}`,
        caps: { maxConcurrency: 1 },
        spentTokens: 0,
        status: "running",
      });
      daemon.journal.updateRunStatus(rid, "completed", { reason: "ok" });
    }
    // Run boot reconciliation directly
    (workflows as unknown as { reconcileOpenHoleInteractions: () => void }).reconcileOpenHoleInteractions();
    const reconstructed = daemon.interactions.get(oldHoleIntId);
    expect(reconstructed).toBeDefined();
    expect(reconstructed?.status).toBe("pending");
    expect(reconstructed?.ownerHost).toBe("kettu");
    expect(reconstructed?.parentSessionId).toBe("kettu-old-205");
  });

  it("closes Codex P0-8 & P0-9: amend pre-stop messageBoundary check + single-successor CAS, resume post-CAS owner re-read & full node rollback", async () => {
    const root = mkdtempSync(join(tmpdir(), "plexus-p08-p09-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
    const daemon = new PlexusDaemon({ paths, enableLock: false });
    cleanups.push(() => daemon.stop());
    daemon.registerAdapter(createSimpleWorkflowAdapter("mock-rebind"), "mock-rebind");
    const conn = await daemon.start();
    const workflows = new WorkflowRunService(daemon);
    workflows.registerRoutes(daemon);

    // P0-8A: Predecessor running with a completed ask missing messageBoundary -> amend fails BEFORE stopping predecessor
    const runMissingBoundary = "dwfrun_p08_missing_boundary";
    daemon.journal.createRun({
      runId: runMissingBoundary,
      name: "LivePred",
      cwd: root,
      ownerHost: "kettu",
      parentSessionId: "kettu-p08",
      scriptText: `const a = agent("W", { model: model("mock-rebind/m1") }); return await a.ask("hi");`,
      scriptHash: "hp08",
      caps: { maxConcurrency: 2 },
      spentTokens: 0,
      status: "running",
    });
    daemon.journal.putActor({
      runId: runMissingBoundary,
      siteId: "actor#1",
      ordinal: 1,
      name: "W",
      persona: { name: "W", model: "mock-rebind/m1" },
      sessionId: "sess_p08_1",
      resolvedModel: "mock-rebind/m1",
    });
    // Completed ask node with actor_seq = 0 and message_boundary = NULL
    daemon.db.run(
      `INSERT INTO dwf_node (
        run_id, site_id, ordinal, kind, status, input_hash, result_json, actor_site_id, actor_ordinal, actor_seq, message_boundary, created_at, updated_at
      ) VALUES (?, 'ask#1', 1, 'ask', 'completed', 'ih1', '{"ok":true}', 'actor#1', 1, 0, NULL, ?, ?)`,
      runMissingBoundary,
      Date.now(),
      Date.now(),
    );
    await expect(workflows.amend(runMissingBoundary, "return 2;")).rejects.toThrow(
      /messageBoundary/i,
    );
    // Predecessor must still be running (NOT stopped before validation failed!)
    expect(daemon.journal.getRun(runMissingBoundary)?.status).toBe("running");

    // P0-8B: Concurrent double amend on same stopped predecessor -> single successor only, second fails with AlreadySuperseded / in-flight error
    const runSingleSucc = "dwfrun_p08_single_succ";
    daemon.journal.createRun({
      runId: runSingleSucc,
      name: "StoppedPred",
      cwd: root,
      ownerHost: "kettu",
      parentSessionId: "kettu-p08",
      scriptText: "return 1;",
      scriptHash: "hp08s",
      caps: { maxConcurrency: 2 },
      spentTokens: 0,
      status: "running",
    });
    daemon.journal.updateRunStatus(runSingleSucc, "stopped", { reason: "user" });

    const [a1, a2] = await Promise.allSettled([
      workflows.amend(runSingleSucc, "return 'succ-1';"),
      workflows.amend(runSingleSucc, "return 'succ-2';"),
    ]);
    const fulfilled = [a1, a2].filter((r) => r.status === "fulfilled");
    const rejected = [a1, a2].filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const winningRunId = (fulfilled[0] as PromiseFulfilledResult<{ runId: string }>).value.runId;
    expect(daemon.journal.getRun(runSingleSucc)?.supersededBy).toBe(winningRunId);
    // A subsequent amend after first completed MUST also fail with AlreadySuperseded
    await expect(workflows.amend(runSingleSucc, "return 'succ-3';")).rejects.toThrow(
      /already superseded/i,
    );
    expect(daemon.journal.getRun(runSingleSucc)?.supersededBy).toBe(winningRunId);

    // P0-9B: Resume startup failure restores BOTH dwf_run AND reopened recoverable dwf_node rows atomically
    const runRollback = "dwfrun_p09_rollback";
    const now = Date.now();
    daemon.journal.createRun({
      runId: runRollback,
      name: "RollbackRun",
      cwd: root,
      ownerHost: "kettu",
      parentSessionId: "kettu-p09-old",
      scriptText: "return 1;",
      scriptHash: "hp09",
      caps: { maxConcurrency: 2 },
      spentTokens: 0,
      status: "running",
    });
    daemon.journal.updateRunStatus(runRollback, "errored", { reason: "DriverError" });
    const origErrorJson = JSON.stringify({
      code: "ResultNotSubmitted",
      message: "failed to construct executor: plan model not specified",
    });
    daemon.db.run(
      `INSERT INTO dwf_node (
        run_id, site_id, ordinal, kind, status, input_hash, error_json, created_at, updated_at
      ) VALUES (?, 'ask#1', 1, 'ask', 'failed', 'ih9', ?, ?, ?)`,
      runRollback,
      origErrorJson,
      now,
      now,
    );
    const snapshot = daemon.journal.claimRunForResumeCas(runRollback, [
      { siteId: "ask#1", ordinal: 1 },
    ]);
    expect(snapshot).toBeDefined();
    expect(snapshot?.reopenedNodes).toHaveLength(1);
    const midNode = daemon.db
      .prepare(`SELECT status, error_json FROM dwf_node WHERE run_id = ? AND site_id = 'ask#1'`)
      .get(runRollback) as { status: string; error_json: string | null };
    expect(midNode.status).toBe("running");
    expect(midNode.error_json).toBeNull();

    // Restore snapshot -> node status & original error_json MUST be restored
    daemon.journal.restoreRunSnapshot(runRollback, snapshot!);
    const restoredRun = daemon.journal.getRun(runRollback)!;
    expect(restoredRun.status).toBe("errored");
    const restoredNode = daemon.db
      .prepare(`SELECT status, error_json FROM dwf_node WHERE run_id = ? AND site_id = 'ask#1'`)
      .get(runRollback) as { status: string; error_json: string | null };
    expect(restoredNode.status).toBe("failed");
    expect(restoredNode.error_json).toBe(origErrorJson);

    // P0-9A: Rebind occurring during resume() async preflight MUST be observed by executeRun (not stale pre-rebind owner)
    const runRace = "dwfrun_p09_owner_race";
    const racePrepared = await workflows.prepare({ cwd: root, scriptText: "return 'ok';" });
    daemon.journal.createRun({
      runId: runRace,
      name: "OwnerRaceRun",
      cwd: root,
      ownerHost: "antigravity",
      parentSessionId: "agy-old-race",
      scriptText: "return 'ok';",
      scriptHash: racePrepared.scriptHash,
      caps: { maxConcurrency: 2 },
      spentTokens: 0,
      status: "running",
    });
    daemon.journal.updateRunStatus(runRace, "stopped", { reason: "user" });

    let observedOwnerHost: string | undefined;
    let observedParentSessionId: string | undefined;
    const origHotReload = daemon.maybeHotReloadHarnesses.bind(daemon);
    daemon.maybeHotReloadHarnesses = async () => {
      const rb = workflows.rebindOwner(runRace, {
        ownerHost: "kettu",
        ownerSessionId: "kettu-new-race",
        expectedOwnerVersion: 1,
        notifyNewOwner: false,
        replayPending: false,
      });
      expect(rb.ok).toBe(true);
      return origHotReload();
    };
    const origExecute = (
      workflows as unknown as {
        executeRun: (opts: {
          ownerHost?: string;
          parentSessionId?: string;
          runId: string;
        }) => Promise<{ runId: string }>;
      }
    ).executeRun.bind(workflows);
    (
      workflows as unknown as {
        executeRun: (opts: {
          ownerHost?: string;
          parentSessionId?: string;
          runId: string;
        }) => Promise<{ runId: string }>;
      }
    ).executeRun = async (opts) => {
      observedOwnerHost = opts.ownerHost;
      observedParentSessionId = opts.parentSessionId;
      return origExecute(opts);
    };

    const resumeOutcome = await workflows.resume(runRace);
    expect(resumeOutcome.ok).toBe(true);
    expect(observedOwnerHost).toBe("kettu");
    expect(observedParentSessionId).toBe("kettu-new-race");
  });

  it("closes Codex Round-2 P0-8/P0-9/P1-11/P1-14/P1-15/P1-16: atomic amend rollback on run-started error, resume rollback on post-CAS getRun error, post-launch approval delete BUSY, boot-cancelled hole reopen on resume, nonexistent hole 404, and atomic deleteRun failure", async () => {
    const root = mkdtempSync(join(tmpdir(), "plexus-r2-wf-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
    const daemon = new PlexusDaemon({ paths, enableLock: false });
    cleanups.push(() => daemon.stop());
    daemon.registerAdapter(createSimpleWorkflowAdapter("mock-rebind"), "mock-rebind");
    const conn = await daemon.start();
    const workflows = new WorkflowRunService(daemon);
    workflows.registerRoutes(daemon);
    const headers = {
      Authorization: `Bearer ${conn.token}`,
      "Content-Type": "application/json",
    };

    // P0-8: Failure during `appendEvent(run-started)` inside amend() rolls back EVERYTHING
    const predId = "dwfrun_r2_atomic_pred";
    daemon.journal.createRun({
      runId: predId,
      name: "AtomicPred",
      cwd: root,
      ownerHost: "kettu",
      parentSessionId: "kettu-atom",
      scriptText: "return 1;",
      scriptHash: "hatom",
      caps: { maxConcurrency: 2 },
      spentTokens: 0,
      status: "running",
    });
    daemon.journal.updateRunStatus(predId, "stopped", { reason: "user" });
    const predInter = daemon.interactions.raise({
      scope: `run:${predId}`,
      sourceKind: "workflow_hole",
      sessionId: predId,
      runId: predId,
      ownerHost: "kettu",
      parentSessionId: "kettu-atom",
      title: "Pred Hole",
      prompt: "Still waiting",
    });
    const predOutbox = daemon.outbox.enqueue({
      topic: "host.wakeup",
      laneKey: "owner:kettu:kettu-atom",
      ownerHost: "kettu",
      ownerSessionId: "kettu-atom",
      runId: predId,
      wakeId: `wake:atom:${predId}`,
      availableAt: Date.now() + 60_000,
      payload: { runId: predId, ownerHost: "kettu", sessionId: "kettu-atom", message: "pending" },
    });

    let failRunStartedOnce = true;
    const origAppendEvent = daemon.journal.appendEvent.bind(daemon.journal);
    daemon.journal.appendEvent = ((rid, ev) => {
      if (failRunStartedOnce && rid !== predId && ev.type === "run-started") {
        failRunStartedOnce = false;
        throw new Error("SQLITE_BUSY on run-started");
      }
      return origAppendEvent(rid, ev);
    }) as typeof daemon.journal.appendEvent;

    await expect(workflows.amend(predId, "return 2;")).rejects.toThrow(/SQLITE_BUSY on run-started/);
    // Predecessor MUST remain unsuperseded, open interaction pending, outbox pending, and zero orphan successor run!
    expect(daemon.journal.getRun(predId)?.supersededBy).toBeUndefined();
    expect(daemon.interactions.get(predInter.record.interactionId)?.status).toBe("pending");
    expect(
      (
        daemon.db
          .prepare(`SELECT status FROM plexus_outbox WHERE id = ?`)
          .get(predOutbox.id) as { status: string }
      ).status,
    ).toBe("pending");
    const successorRows = daemon.db
      .prepare(`SELECT run_id FROM dwf_run WHERE resumed_from = ?`)
      .all(predId);
    expect(successorRows).toHaveLength(0);

    // P0-9: Failure on post-CAS `journal.getRun(runId)` during resume() restores full snapshot (never stranded running)
    const resumeErrId = "dwfrun_r2_resume_getrun_err";
    const prepOk = await workflows.prepare({ cwd: root, scriptText: "return 7;" });
    daemon.journal.createRun({
      runId: resumeErrId,
      name: "ResumeBusy",
      cwd: root,
      ownerHost: "kettu",
      parentSessionId: "kettu-res-busy",
      scriptText: "return 7;",
      scriptHash: prepOk.scriptHash,
      caps: { maxConcurrency: 2 },
      spentTokens: 0,
      status: "running",
    });
    daemon.journal.updateRunStatus(resumeErrId, "stopped", { reason: "user" });

    let getRunCallsAfterCas = 0;
    const origClaim = daemon.journal.claimRunForResumeCas.bind(daemon.journal);
    let casDone = false;
    daemon.journal.claimRunForResumeCas = ((rid, coords) => {
      const snap = origClaim(rid, coords);
      if (rid === resumeErrId && snap) casDone = true;
      return snap;
    }) as typeof daemon.journal.claimRunForResumeCas;
    const origGetRun = daemon.journal.getRun.bind(daemon.journal);
    daemon.journal.getRun = ((rid) => {
      if (rid === resumeErrId && casDone && getRunCallsAfterCas === 0) {
        getRunCallsAfterCas += 1;
        throw new Error("SQLITE_BUSY post-CAS getRun");
      }
      return origGetRun(rid);
    }) as typeof daemon.journal.getRun;

    await expect(workflows.resume(resumeErrId)).rejects.toThrow(/SQLITE_BUSY post-CAS getRun/);
    expect(daemon.journal.getRun(resumeErrId)?.status).toBe("stopped");
    daemon.journal.claimRunForResumeCas = origClaim;
    daemon.journal.getRun = origGetRun;

    // P1-11: SQLITE_BUSY on deletePendingApproval AFTER launch succeeds still returns 202 and NEVER reverts to pending
    const prepAppr = await fetch(`${conn.url}/api/workflows/prepare`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "PostLaunchDeleteBusy",
        cwd: root,
        scriptText: "return 99;",
        ownerHost: "kettu",
        parentSessionId: "kettu-appr-busy",
      }),
    });
    const { approvalId: busyApprId } = (await prepAppr.json()) as { approvalId: string };
    let failDelOnce = true;
    const origDeleteAppr = workflows.deletePendingApproval.bind(workflows);
    workflows.deletePendingApproval = ((id, opts) => {
      if (id === busyApprId && failDelOnce) {
        failDelOnce = false;
        throw new Error("SQLITE_BUSY deleting approval");
      }
      return origDeleteAppr(id, opts);
    }) as typeof workflows.deletePendingApproval;

    const apprResp1 = await fetch(
      `${conn.url}/api/workflows/pending-approvals/${busyApprId}/approve`,
      { method: "POST", headers, body: JSON.stringify({}) },
    );
    expect(apprResp1.status).toBe(202);
    // Retrying approve immediately MUST NOT launch a second run (status stays launching -> 409 or already deleted -> 404)
    const apprResp2 = await fetch(
      `${conn.url}/api/workflows/pending-approvals/${busyApprId}/approve`,
      { method: "POST", headers, body: JSON.stringify({}) },
    );
    expect([404, 409]).toContain(apprResp2.status);
    workflows.deletePendingApproval = origDeleteAppr;

    // P1-14 + P1-15: Boot-cancelled hole reopens cleanly when resumed & re-reached; nonexistent hole returns 404
    const holeBootRes = await fetch(`${conn.url}/api/workflows/launch`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "HoleReopenFlow",
        cwd: root,
        scriptText: `const d = await hole<string>("reopen-gate", "Confirm?"); return d;`,
        confirmed: true,
        ownerHost: "kettu",
        parentSessionId: "kettu-reopen-1",
      }),
    });
    const { runId: reopenRunId } = (await holeBootRes.json()) as { runId: string };
    let reopenSiteId: string | undefined;
    const dWaitH = Date.now() + 4_000;
    while (Date.now() < dWaitH) {
      const h = workflows.getLiveRunState(reopenRunId)?.holes?.find((x) => x.state === "waiting");
      if (h) {
        reopenSiteId = h.siteId;
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(reopenSiteId).toBeDefined();

    // P1-15: Nonexistent hole site MUST return 404 (never 200 or publish workflow.hole_decision)
    const bogusDec = await fetch(
      `${conn.url}/api/workflows/${reopenRunId}/holes/hole-does-not-exist/decision`,
      { method: "POST", headers, body: JSON.stringify({ decision: "bad" }) },
    );
    expect(bogusDec.status).toBe(404);

    // Simulate boot cancel of the hole interaction, then stop & resume so engine re-reaches same hole site
    await workflows.stop(reopenRunId, "interrupted", { source: "test:boot" });
    const hIntId = holeInteractionId(reopenRunId, reopenSiteId!);
    daemon.interactions.cancel(hIntId, "Boot orphan cancel");
    expect(daemon.interactions.get(hIntId)?.status).toBe("cancelled");

    const resumedHole = await workflows.resume(reopenRunId);
    expect(resumedHole.ok).toBe(true);
    const dReopen = Date.now() + 4_000;
    while (Date.now() < dReopen && daemon.interactions.get(hIntId)?.status !== "pending") {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(daemon.interactions.get(hIntId)?.status).toBe("pending");
    const reopenDec = await fetch(
      `${conn.url}/api/workflows/${reopenRunId}/holes/${encodeURIComponent(reopenSiteId!)}/decision`,
      { method: "POST", headers, body: JSON.stringify({ decision: "Proceed after resume" }) },
    );
    expect(reopenDec.status).toBe(200);

    // P1-16: Failure inside journal.deleteRun() rolls back interaction & Outbox cancellation cleanly
    const origDelRun = daemon.journal.deleteRun.bind(daemon.journal);
    daemon.journal.deleteRun = ((rid) => {
      if (rid === predId) throw new Error("SQLITE_BUSY on deleteRun");
      return origDelRun(rid);
    }) as typeof daemon.journal.deleteRun;
    await expect(workflows.deleteRun(predId)).rejects.toThrow(/SQLITE_BUSY on deleteRun/);
    daemon.journal.deleteRun = origDelRun;

    expect(daemon.journal.getRun(predId)).toBeDefined();
    expect(daemon.interactions.get(predInter.record.interactionId)?.status).toBe("pending");
    expect(
      (
        daemon.db
          .prepare(`SELECT status FROM plexus_outbox WHERE id = ?`)
          .get(predOutbox.id) as { status: string }
      ).status,
    ).toBe("pending");
  });

  it("closes Codex Round-3 P0-8/P0-9/P1-11/P1-12/P1-16: isolates post-commit progress/started BUSY, preserves case-sensitive POSIX approvals, rolls back failed prepare replacement, reconciles stale launching approvals, and resolves waiters on deleteRun()", async () => {
    const root = mkdtempSync(join(tmpdir(), "plexus-r3-wf-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
    const daemon = new PlexusDaemon({
      paths,
      port: 0,
      enableLock: false,
      inheritHostPermissions: true,
    });
    cleanups.push(() => daemon.stop());
    daemon.registerAdapter(createSimpleWorkflowAdapter("mock-rebind"), "mock-rebind");
    const conn = await daemon.start();
    const workflows = new WorkflowRunService(daemon);
    workflows.registerRoutes(daemon);
    const headers = {
      Authorization: `Bearer ${conn.token}`,
      "Content-Type": "application/json",
    };

    // 1. P1-12 (Item 10): Case-sensitive POSIX paths `/repo/Case` vs `/repo/case` MUST NOT cross-replace
    workflows.savePendingApproval({
      approvalId: "appr_case_upper",
      scriptText: "return 1;",
      scriptHash: "hash-same-case",
      cwd: "/repo/Case",
      ownerHost: "kettu",
      parentSessionId: "kettu-case-1",
      status: "pending",
      phaseNames: [],
      modelBindings: {},
      declaredArtifacts: [],
      worldRunCommands: [],
      createdAt: Date.now(),
    });
    workflows.savePendingApproval({
      approvalId: "appr_case_lower",
      scriptText: "return 1;",
      scriptHash: "hash-same-case",
      cwd: "/repo/case",
      ownerHost: "kettu",
      parentSessionId: "kettu-case-1",
      status: "pending",
      phaseNames: [],
      modelBindings: {},
      declaredArtifacts: [],
      worldRunCommands: [],
      createdAt: Date.now(),
    });
    const matchedUpper = workflows.findReplaceablePendingApprovals({
      scriptHash: "hash-same-case",
      cwd: "/repo/Case",
      ownerHost: "kettu",
      parentSessionId: "kettu-case-1",
    });
    expect(matchedUpper.map((a) => a.approvalId)).toEqual(["appr_case_upper"]);

    // 2. P1-11/P1-12 (Item 13A): Failed INSERT during atomic prepare replacement rolls back and keeps old draft!
    const origSaveAppr = workflows.savePendingApproval.bind(workflows);
    workflows.savePendingApproval = (() => {
      throw new Error("SQLITE_BUSY inserting replacement draft");
    }) as typeof workflows.savePendingApproval;
    expect(() =>
      workflows.replacePendingApprovalsAtomically(matchedUpper, {
        ...matchedUpper[0]!,
        approvalId: "appr_case_replacement",
      }),
    ).toThrow(/SQLITE_BUSY/);
    workflows.savePendingApproval = origSaveAppr;
    expect(workflows.getPendingApproval("appr_case_upper")?.status).toBe("pending");

    // 3. P0-8 / P1-11 (Items 7 & 8): SQLITE_BUSY on post-commit `workflow.progress`, `workflow.graph`,
    // or `workflow.notification(started)` MUST NOT hang startup, return 400, or reopen approval for double-launch!
    const prepBusBusy = await fetch(`${conn.url}/api/workflows/prepare`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "PostCommitBusBusy",
        cwd: root,
        scriptText: "return 77;",
        ownerHost: "kettu",
        parentSessionId: "kettu-post-busy",
      }),
    });
    const { approvalId: postBusyApprId } = (await prepBusBusy.json()) as { approvalId: string };
    const origBusPub = daemon.bus.publish.bind(daemon.bus);
    let failProgressOnce = true;
    let failStartedOnce = true;
    daemon.bus.publish = ((ev) => {
      if (ev.type === "workflow.progress" && failProgressOnce) {
        failProgressOnce = false;
        throw new Error("SQLITE_BUSY on workflow.progress");
      }
      if (
        ev.type === "workflow.notification" &&
        ev.payload?.kind === "started" &&
        failStartedOnce
      ) {
        failStartedOnce = false;
        throw new Error("SQLITE_BUSY on workflow.notification(started)");
      }
      return origBusPub(ev);
    }) as typeof daemon.bus.publish;

    const apprOk = await fetch(
      `${conn.url}/api/workflows/pending-approvals/${postBusyApprId}/approve`,
      { method: "POST", headers, body: JSON.stringify({}) },
    );
    daemon.bus.publish = origBusPub;
    expect(apprOk.status).toBe(202);
    const { runId: postBusyRunId } = (await apprOk.json()) as { runId: string };
    // Approval MUST be consumed (not reverted to pending); retrying approve MUST NOT create a second run
    const apprRetry = await fetch(
      `${conn.url}/api/workflows/pending-approvals/${postBusyApprId}/approve`,
      { method: "POST", headers, body: JSON.stringify({}) },
    );
    expect([404, 409]).toContain(apprRetry.status);

    // Wait for run completion and confirm activeRuns has ZERO leaked entry
    const dSettled = Date.now() + 4_000;
    while (
      Date.now() < dSettled &&
      (daemon.journal.getRun(postBusyRunId)?.status !== "completed" ||
        daemon.getActiveWorkCount() > 0)
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(daemon.journal.getRun(postBusyRunId)?.status).toBe("completed");
    expect(daemon.getActiveWorkCount()).toBe(0);

    // 4. P1-11 (Item 13B / Round-4 Item 1): Boot reconciliation uses exact durable `launchedRunId`:
    // cleans stale `launching` approval whose bound run exists (even after rebind/cwd override),
    // and restores unlaunched `launching` approval back to `pending` even if an older same-script run exists!
    const launchedRun = daemon.journal.getRun(postBusyRunId)!;
    workflows.savePendingApproval({
      approvalId: "appr_stale_launched",
      scriptText: launchedRun.scriptText,
      scriptHash: launchedRun.scriptHash,
      cwd: "/other/overridden-cwd",
      ownerHost: "kettu",
      parentSessionId: "kettu-old-before-rebind",
      status: "launching",
      launchedRunId: postBusyRunId,
      phaseNames: [],
      modelBindings: {},
      declaredArtifacts: [],
      worldRunCommands: [],
      createdAt: Date.now() - 10_000,
    });
    workflows.savePendingApproval({
      approvalId: "appr_stale_unlaunched",
      scriptText: launchedRun.scriptText,
      scriptHash: launchedRun.scriptHash,
      cwd: root,
      ownerHost: "kettu",
      parentSessionId: "kettu-post-busy",
      status: "launching",
      launchedRunId: "dwfrun_never_created_r4",
      phaseNames: [],
      modelBindings: {},
      declaredArtifacts: [],
      worldRunCommands: [],
      createdAt: Date.now(),
    });
    expect(workflows.reconcileStaleLaunchingApprovalsOnBoot()).toBe(2);
    expect(workflows.getPendingApproval("appr_stale_launched")).toBeUndefined();
    expect(workflows.getPendingApproval("appr_stale_unlaunched")?.status).toBe("pending");
    expect(workflows.getPendingApproval("appr_stale_unlaunched")?.launchedRunId).toBeUndefined();

    // 5. P1-16 (Item 14): `deleteRun()` cancels pending `acp_permission` BEFORE physical deletion
    // so live `waitForDecision()` waiters settle immediately with `cancelled`!
    const delWaitRunId = "dwfrun_del_waiter_r3";
    daemon.journal.createRun({
      runId: delWaitRunId,
      scriptText: "return 1;",
      scriptHash: "hash-del-waiter",
      caps: { maxConcurrency: 1 },
      cwd: root,
      ownerHost: "kettu",
      parentSessionId: "kettu-del-waiter",
      spentTokens: 0,
      status: "running",
    });
    daemon.journal.updateRunStatus(delWaitRunId, "stopped", { reason: "user" });
    const permInter = daemon.interactions.raise({
      scope: `run:${delWaitRunId}`,
      sourceKind: "acp_permission",
      sessionId: "sess-del-waiter",
      ownerHost: "kettu",
      parentSessionId: "kettu-del-waiter",
      runId: delWaitRunId,
      title: "Run cmd?",
      prompt: "Allow?",
    });
    const waiterP = daemon.interactions.waitForDecision(permInter.record.interactionId);
    expect(await workflows.deleteRun(delWaitRunId)).toBe(true);
    const settledDecision = await waiterP;
    expect(settledDecision.outcome).toBe("cancelled");
    expect(daemon.interactions.get(permInter.record.interactionId)).toBeUndefined();

    // 6. Round-4 Item 3 (INV-1): Pending approval prepared on full-auto A, rebound to read-only B,
    // MUST launch with B's live `read-only` permission (and vice versa B -> A launches with `full-auto`)!
    await daemon.bridges.register({
      hostKind: "kettu",
      bridgeId: "kettu-r4-perm-bridge",
      callbackUrl: "http://127.0.0.1:44991/plexus/wakeup",
      callbackToken: "tok-r4-perm-1234567890",
      sessions: [
        {
          sessionId: "kettu-r4-full",
          hostKind: "kettu",
          cwd: root,
          permissionPolicy: "full-auto",
          updatedAt: Date.now(),
        },
        {
          sessionId: "kettu-r4-ro",
          hostKind: "kettu",
          cwd: root,
          permissionPolicy: "read-only",
          updatedAt: Date.now(),
        },
      ],
    });
    const prepRebind = await fetch(`${conn.url}/api/workflows/prepare`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "RebindPermFlow",
        cwd: root,
        scriptText: "return 1;",
        ownerHost: "kettu",
        parentSessionId: "kettu-r4-full",
      }),
    });
    const { approvalId: rebindApprId } = (await prepRebind.json()) as { approvalId: string };
    expect(workflows.getPendingApproval(rebindApprId)?.permissionPolicy).toBe("full-auto");
    expect(workflows.getPendingApproval(rebindApprId)?.permissionPolicyExplicit).toBe(false);

    const patchOwner = await fetch(
      `${conn.url}/api/workflows/pending-approvals/${rebindApprId}/owner`,
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({ ownerHost: "kettu", ownerSessionId: "kettu-r4-ro" }),
      },
    );
    expect(patchOwner.status).toBe(200);
    expect(workflows.getPendingApproval(rebindApprId)?.permissionPolicy).toBe("read-only");

    let capturedExecPolicy: string | undefined;
    const origLaunch = workflows.launch.bind(workflows);
    workflows.launch = (async (input) => {
      capturedExecPolicy =
        input.permissionPolicy ??
        daemon.getInheritedHostPermissionPolicy({
          ...(input.ownerHost ? { host: input.ownerHost } : {}),
          ...(input.parentSessionId ? { sessionId: input.parentSessionId } : {}),
        });
      return origLaunch(input);
    }) as typeof workflows.launch;
    const approveRebound = await fetch(
      `${conn.url}/api/workflows/pending-approvals/${rebindApprId}/approve`,
      { method: "POST", headers, body: JSON.stringify({}) },
    );
    workflows.launch = origLaunch;
    expect(approveRebound.status).toBe(202);
    expect(capturedExecPolicy).toBe("read-only");

    // 7. Round-4 Item 5: Hole Nudge & Cancel-then-Re-reach MUST enqueue fresh Outbox wakeups
    // even after first `workflow.hole-reached` completed (dedupeCompleted is ONLY for broker_escalation)!
    const holeNudgeRunId = "dwfrun_r4_hole_nudge";
    daemon.journal.createRun({
      runId: holeNudgeRunId,
      name: "HoleNudgeR4",
      cwd: root,
      ownerHost: "kettu",
      parentSessionId: "kettu-r4-full",
      scriptText: "return 1;",
      scriptHash: "hash-hole-nudge-r4",
      caps: { maxConcurrency: 1 },
      spentTokens: 0,
      status: "running",
    });
    const holeIntId = holeInteractionId(holeNudgeRunId, "s1");
    daemon.interactions.upsert({
      interactionId: holeIntId,
      scope: `run:${holeNudgeRunId}`,
      sourceKind: "workflow_hole",
      sessionId: holeNudgeRunId,
      ownerHost: "kettu",
      parentSessionId: "kettu-r4-full",
      runId: holeNudgeRunId,
      holeSiteId: "s1",
      title: "Gate s1",
      prompt: "Decide?",
    });
    daemon.bus.publish({
      scope: `run:${holeNudgeRunId}`,
      type: "workflow.hole-reached",
      payload: {
        runId: holeNudgeRunId,
        ownerHost: "kettu",
        parentSessionId: "kettu-r4-full",
        event: { type: "hole-reached", instance: { siteId: "s1" }, name: "Gate s1" },
      },
    });
    const countOutboxForHole = () =>
      (
        daemon.db
          .prepare(`SELECT COUNT(*) AS c FROM plexus_outbox WHERE run_id = ?`)
          .get(holeNudgeRunId) as { c: number }
      ).c;
    expect(countOutboxForHole()).toBe(1);
    // Simulate first delivery completing
    daemon.db.run(
      `UPDATE plexus_outbox SET status = 'completed' WHERE run_id = ?`,
      holeNudgeRunId,
    );
    // Explicit Nudge publishes a second `workflow.hole-reached` -> MUST enqueue a 2nd outbox row!
    daemon.bus.publish({
      scope: `run:${holeNudgeRunId}`,
      type: "workflow.hole-reached",
      payload: {
        runId: holeNudgeRunId,
        ownerHost: "kettu",
        parentSessionId: "kettu-r4-full",
        nudge: true,
        event: { type: "hole-reached", instance: { siteId: "s1" }, name: "Gate s1" },
      },
    });
    expect(countOutboxForHole()).toBe(2);
    // Cancel interaction, mark 2nd completed, reopen via upsert(reopenIfCancelled), re-reach -> 3rd outbox row!
    daemon.interactions.cancel(holeIntId, "Boot cancel");
    daemon.db.run(
      `UPDATE plexus_outbox SET status = 'completed' WHERE run_id = ? AND status = 'pending'`,
      holeNudgeRunId,
    );
    daemon.interactions.upsert({
      interactionId: holeIntId,
      scope: `run:${holeNudgeRunId}`,
      sourceKind: "workflow_hole",
      sessionId: holeNudgeRunId,
      ownerHost: "kettu",
      parentSessionId: "kettu-r4-full",
      runId: holeNudgeRunId,
      holeSiteId: "s1",
      title: "Gate s1",
      prompt: "Decide again?",
      reopenIfCancelled: true,
    });
    daemon.bus.publish({
      scope: `run:${holeNudgeRunId}`,
      type: "workflow.hole-reached",
      payload: {
        runId: holeNudgeRunId,
        ownerHost: "kettu",
        parentSessionId: "kettu-r4-full",
        event: { type: "hole-reached", instance: { siteId: "s1" }, name: "Gate s1" },
      },
    });
    expect(countOutboxForHole()).toBe(3);

    // 4. Codex A9 (duplicate runId launch): Launching a duplicate `runId` while run R is already active
    // MUST return 409 and MUST NOT delete R's active control record (`stop(R)` remains true & activeWorkCount >= 1).
    const dupRunId = "dwfrun_dup_guard_test";
    const holdScript = `const a = agent("DupWorker"); const out = await a.ask("hold"); return out;`;
    const firstLaunchRes = await fetch(`${conn.url}/api/workflows/launch`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${conn.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        runId: dupRunId,
        scriptText: holdScript,
        cwd: root,
        ownerHost: "kettu",
        parentSessionId: "kettu-r4-full",
        confirmed: true,
      }),
    });
    expect(firstLaunchRes.status).toBe(202);
    expect(daemon.getActiveWorkCount()).toBeGreaterThanOrEqual(1);

    const dupLaunchRes = await fetch(`${conn.url}/api/workflows/launch`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${conn.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        runId: dupRunId,
        scriptText: holdScript,
        cwd: root,
        ownerHost: "kettu",
        parentSessionId: "kettu-r4-full",
        confirmed: true,
      }),
    });
    expect(dupLaunchRes.status).toBe(409);
    expect(daemon.getActiveWorkCount()).toBeGreaterThanOrEqual(1);
    const stopped = await workflows.stop(dupRunId, "user");
    expect(stopped).toBe(true);
  });
});
