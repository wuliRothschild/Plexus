import type { HarnessAdapter, ModelTarget } from "@plexus/protocol";
import { describe, expect, it } from "vitest";

export interface HarnessAdapterContractFixture {
  adapter: HarnessAdapter;
  ownedTarget: ModelTarget;
  foreignTarget: ModelTarget;
  cwd: string;
  prompt?: string;
  requireNativeSessionId?: boolean;
  cleanup?: () => Promise<void> | void;
}

/**
 * Reusable contract test suite certifying any Plexus L1/L2 HarnessAdapter against:
 * 1) Capabilities declaration
 * 2) Strict Model-to-Runtime Sovereignty (`ownsModel`)
 * 3) Live session spawning (`nativeSessionId` check for L1/L2)
 * 4) Streaming `sendTurn()` events and completion outcome
 * 5) `getSessionStatus()` and `cancelSession()` lifecycle
 */
export function runHarnessAdapterContract(
  suiteName: string,
  createFixture: () => Promise<HarnessAdapterContractFixture>,
): void {
  describe(`HarnessAdapter Contract :: ${suiteName}`, () => {
    it("declares valid capabilities and reports availability", async () => {
      const fixture = await createFixture();
      try {
        const caps = await fixture.adapter.capabilities();
        expect(caps.harnessId).toBe(fixture.adapter.runtime.harnessId);
        expect(caps.tiers).toContain(fixture.adapter.runtime.tier);
        expect(caps.ownedModelPrefixes.length).toBeGreaterThan(0);

        const available = await fixture.adapter.runtime.isAvailable();
        expect(available).toBe(true);
      } finally {
        await fixture.cleanup?.();
      }
    });

    it("enforces strict Model-to-Runtime Sovereignty", async () => {
      const fixture = await createFixture();
      try {
        expect(fixture.adapter.runtime.ownsModel(fixture.ownedTarget)).toBe(true);
        expect(fixture.adapter.runtime.ownsModel(fixture.foreignTarget)).toBe(false);
      } finally {
        await fixture.cleanup?.();
      }
    });

    it("spawns session, streams turn events, queries status, and cancels cleanly", async () => {
      const fixture = await createFixture();
      try {
        const sessionId = `contract-sess-${Date.now()}`;
        const session = await fixture.adapter.runtime.spawnSession({
          sessionId,
          cwd: fixture.cwd,
          modelTarget: fixture.ownedTarget,
          role: "contract-worker",
        });

        expect(session.sessionId).toBe(sessionId);
        expect(session.harnessId).toBe(fixture.adapter.runtime.harnessId);
        expect(session.runtimeTier).toBe(fixture.adapter.runtime.tier);
        if (
          fixture.requireNativeSessionId ??
          (fixture.adapter.runtime.tier === "L1" || fixture.adapter.runtime.tier === "L2")
        ) {
          expect(session.nativeSessionId).toBeTruthy();
        }

        const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
        const outcome = await fixture.adapter.runtime.sendTurn(
          {
            sessionId,
            prompt: fixture.prompt ?? "Reply with READY and summarize your status.",
          },
          (evt) => {
            events.push(evt);
          },
        );

        expect(outcome.status).toBe("completed");
        expect(outcome.text.trim().length).toBeGreaterThan(0);
        expect(events.some((e) => e.kind === "token")).toBe(true);

        const status = await fixture.adapter.runtime.getSessionStatus(sessionId);
        expect(status).toBeDefined();
        expect(status?.sessionId).toBe(sessionId);

        await fixture.adapter.runtime.cancelSession(sessionId);
        const cancelled = await fixture.adapter.runtime.getSessionStatus(sessionId);
        expect(cancelled?.status).toBe("cancelled");
      } finally {
        await fixture.cleanup?.();
      }
    });
  });
}
