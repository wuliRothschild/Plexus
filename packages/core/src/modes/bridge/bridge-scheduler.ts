import { randomUUID } from "node:crypto";
import type { BridgeTaskStatus, QueuedBridgeTurn } from "@plexus/protocol";

export interface PendingBridgeSlot {
  taskId: string;
  caller: string;
  executionGen: number;
  /** When true, slot runner accepts external `attached_native` tasks. */
  allowExternal?: boolean;
  /** When true, slot runner accepts non-cancelled durable tasks recovering from retry. */
  allowNonQueuedStatus?: boolean;
}

export interface ActiveSlotReservation {
  caller: string;
  token: string;
}

export interface DurableRetryTimerEntry {
  timer: ReturnType<typeof setTimeout>;
  expectedGen: number;
}

export interface PendingPermanentExternalSettlement {
  taskId: string;
  executionGen: number;
  queuedHead: QueuedBridgeTurn;
  code: string;
  message: string;
}

export interface PendingInitialFailureSettlement {
  taskId: string;
  sessionId: string;
  executionGen: number;
  caller: string;
  errText: string;
  summary?: string;
  worktreePath?: string;
  repoRoot?: string;
  expectedTurnsCompleted?: number;
}

export interface PendingPreemptionFailureSettlement {
  taskId: string;
  sessionId: string;
  executionGen: number;
  caller: string;
  errText: string;
  preemptedTurnNumber?: number;
  preemptedFromLastTurnSeq: number;
}

export interface PendingSteerPersistence {
  steerId: string;
  taskId: string;
  sessionId: string;
  executionGen: number;
  turnIndex: number;
  timestamp: number;
  prompt: string;
  rawPrompt: string;
  skills: string[];
  redactBusPayload: boolean;
  caller: string;
  taskName?: string;
  ackCursor?: { parentTaskId: string; childTaskId: string; eventSeq: number };
}

/**
 * Single authority for Bridge caller-slot accounting, pending FIFO slot reservations,
 * generation-bound durable queue retry timers, authoritative durable-head precedence,
 * permanent external rejection settlement retries, rolled-back initial/preemption failure
 * settlement retries, and durable post-steer persistence retries.
 */
export class BridgeTurnScheduler {
  private readonly activeSlots = new Map<string, ActiveSlotReservation>();
  private readonly pendingSlots = new Map<string, PendingBridgeSlot>();
  private readonly retryTimers = new Map<string, DurableRetryTimerEntry>();
  private readonly steerRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly permanentExternalSettlements = new Map<
    string,
    PendingPermanentExternalSettlement
  >();
  private readonly pendingInitialFailures = new Map<string, PendingInitialFailureSettlement>();
  private readonly pendingPreemptionFailures = new Map<string, PendingPreemptionFailureSettlement>();
  private readonly pendingSteerPersistences = new Map<string, PendingSteerPersistence>();

  private permanentKey(taskId: string, executionGen: number, turnId?: string): string {
    return `${taskId}:${executionGen}:${turnId ?? ""}`;
  }

  private steerKey(taskId: string, steerId: string): string {
    return `${taskId}:${steerId}`;
  }

  get activeSlotCount(): number {
    return this.activeSlots.size;
  }

  get pendingSlotCount(): number {
    return this.pendingSlots.size;
  }

  hasActiveSlot(taskId: string): boolean {
    return this.activeSlots.has(taskId);
  }

  getSlot(taskId: string): ActiveSlotReservation | undefined {
    return this.activeSlots.get(taskId);
  }

  restoreSlotIfTokenMatches(
    taskId: string,
    expectedToken: string,
    prevSlot: ActiveSlotReservation | undefined,
  ): void {
    const cur = this.activeSlots.get(taskId);
    if (cur?.token !== expectedToken) return;
    if (prevSlot) {
      this.activeSlots.set(taskId, prevSlot);
    } else {
      this.activeSlots.delete(taskId);
    }
  }

  claimSlot(taskId: string, caller: string): string {
    const token = randomUUID();
    this.activeSlots.set(taskId, { caller, token });
    return token;
  }

  /**
   * Atomically transfers an active slot reservation on `taskId` to a fresh token while keeping
   * the caller's active slot count invariant, so stale G1 cleanup using the prior token cannot
   * release G2's live slot.
   */
  rotateSlotToken(taskId: string, caller: string): string | undefined {
    const existing = this.activeSlots.get(taskId);
    if (!existing) return undefined;
    const nextToken = randomUUID();
    this.activeSlots.set(taskId, { caller: existing.caller || caller, token: nextToken });
    return nextToken;
  }

  releaseSlot(taskId: string, expectedToken?: string): void {
    const cur = this.activeSlots.get(taskId);
    if (!cur) return;
    if (expectedToken !== undefined && cur.token !== expectedToken) return;
    this.activeSlots.delete(taskId);
  }

  countActiveSlotsForCaller(caller: string): number {
    let count = 0;
    for (const entry of this.activeSlots.values()) {
      if (entry.caller === caller) count += 1;
    }
    return count;
  }

  /**
   * Single caller-capacity admission gate shared across `spawn()`, `fork()`, durable retries,
   * ordinary idle external sends, and ordinary idle local sends.
   */
  reserveOrEnqueue(opts: {
    taskId: string;
    caller: string;
    executionGen: number;
    maxActivePerCaller: number;
    reservedSlotToken?: string;
    allowExternal?: boolean;
    allowNonQueuedStatus?: boolean;
  }):
    | { reserved: true; slotToken: string; reused: boolean }
    | { reserved: false; alreadyActiveOnTask?: boolean } {
    const existing = this.activeSlots.get(opts.taskId);
    if (opts.reservedSlotToken && existing?.token === opts.reservedSlotToken) {
      return { reserved: true, slotToken: opts.reservedSlotToken, reused: true };
    }
    if (existing) {
      // Another live operation already owns this task's slot — NEVER overwrite its token.
      return { reserved: false, alreadyActiveOnTask: true };
    }
    if (
      opts.maxActivePerCaller > 0 &&
      this.countActiveSlotsForCaller(opts.caller) >= opts.maxActivePerCaller
    ) {
      this.pendingSlots.set(opts.taskId, {
        taskId: opts.taskId,
        caller: opts.caller,
        executionGen: opts.executionGen,
        ...(opts.allowExternal ? { allowExternal: true } : {}),
        ...(opts.allowNonQueuedStatus ? { allowNonQueuedStatus: true } : {}),
      });
      return { reserved: false };
    }
    return { reserved: true, slotToken: this.claimSlot(opts.taskId, opts.caller), reused: false };
  }

  hasPendingSlot(taskId: string): boolean {
    return this.pendingSlots.has(taskId);
  }

  setPendingSlot(slot: PendingBridgeSlot): void {
    this.pendingSlots.set(slot.taskId, slot);
  }

  deletePendingSlot(taskId: string): void {
    this.pendingSlots.delete(taskId);
  }

  snapshotPendingSlots(): Array<[string, PendingBridgeSlot]> {
    return [...this.pendingSlots.entries()];
  }

  hasRetryTimer(taskId: string): boolean {
    return this.retryTimers.has(taskId);
  }

  getRetryTimer(taskId: string): DurableRetryTimerEntry | undefined {
    return this.retryTimers.get(taskId);
  }

  setRetryTimer(taskId: string, expectedGen: number, timer: ReturnType<typeof setTimeout>): void {
    this.retryTimers.set(taskId, { timer, expectedGen });
  }

  deleteRetryTimerIfMatch(taskId: string, timer: ReturnType<typeof setTimeout>): void {
    if (this.retryTimers.get(taskId)?.timer === timer) {
      this.retryTimers.delete(taskId);
    }
  }

  clearRetryTimer(taskId: string, expectedGen?: number): void {
    const existing = this.retryTimers.get(taskId);
    if (!existing) return;
    if (expectedGen !== undefined && existing.expectedGen !== expectedGen) return;
    clearTimeout(existing.timer);
    this.retryTimers.delete(taskId);
  }

  /**
   * Authoritative FIFO-head precedence check shared across BOTH external and local admission paths.
   * Treats an outstanding eligible durable queue head as pending regardless of transient task status
   * (`idle` vs `queued`) or whether its retry timer just fired and cleared itself.
   */
  hasAuthoritativePendingHead(opts: {
    taskId: string;
    rowStatus: BridgeTaskStatus | string | undefined;
    queuedHead: QueuedBridgeTurn | undefined;
    isConsumingQueuedHead: boolean;
  }): boolean {
    if (this.pendingSlots.has(opts.taskId)) return true;
    if (opts.isConsumingQueuedHead) return false;
    if (this.retryTimers.has(opts.taskId)) return true;
    if (!opts.queuedHead) return false;
    if (opts.rowStatus === "failed") {
      return Boolean(opts.queuedHead.turnId?.startsWith("reply:"));
    }
    return opts.rowStatus !== "cancelled";
  }

  /**
   * Records a permanent external rejection whose SQLite terminal-failure tx rolled back so retries
   * finish committing durable failure without re-sending the rejected instruction.
   */
  recordPermanentExternalSettlement(entry: PendingPermanentExternalSettlement): void {
    this.permanentExternalSettlements.set(
      this.permanentKey(entry.taskId, entry.executionGen, entry.queuedHead.turnId),
      entry,
    );
  }

  getPermanentExternalSettlement(
    taskId: string,
    executionGen: number,
    turnId?: string,
  ): PendingPermanentExternalSettlement | undefined {
    return this.permanentExternalSettlements.get(this.permanentKey(taskId, executionGen, turnId));
  }

  clearPermanentExternalSettlement(
    taskId: string,
    executionGen: number,
    turnId?: string,
  ): void {
    this.permanentExternalSettlements.delete(this.permanentKey(taskId, executionGen, turnId));
  }

  recordPendingInitialFailure(entry: PendingInitialFailureSettlement): void {
    this.pendingInitialFailures.set(`${entry.taskId}:${entry.executionGen}`, entry);
  }

  getPendingInitialFailure(
    taskId: string,
    executionGen: number,
  ): PendingInitialFailureSettlement | undefined {
    return this.pendingInitialFailures.get(`${taskId}:${executionGen}`);
  }

  clearPendingInitialFailure(taskId: string, executionGen: number): void {
    this.pendingInitialFailures.delete(`${taskId}:${executionGen}`);
  }

  hasPendingInitialFailureForTask(taskId: string, executionGen?: number): boolean {
    if (executionGen !== undefined) {
      return this.pendingInitialFailures.has(`${taskId}:${executionGen}`);
    }
    for (const v of this.pendingInitialFailures.values()) {
      if (v.taskId === taskId) return true;
    }
    return false;
  }

  hasPermanentExternalSettlementForTask(taskId: string, executionGen?: number): boolean {
    for (const v of this.permanentExternalSettlements.values()) {
      if (v.taskId !== taskId) continue;
      if (executionGen === undefined || v.executionGen === executionGen) return true;
    }
    return false;
  }

  recordPendingPreemptionFailure(entry: PendingPreemptionFailureSettlement): void {
    this.pendingPreemptionFailures.set(`${entry.taskId}:${entry.executionGen}`, entry);
  }

  getPendingPreemptionFailure(
    taskId: string,
    executionGen: number,
  ): PendingPreemptionFailureSettlement | undefined {
    return this.pendingPreemptionFailures.get(`${taskId}:${executionGen}`);
  }

  clearPendingPreemptionFailure(taskId: string, executionGen: number): void {
    this.pendingPreemptionFailures.delete(`${taskId}:${executionGen}`);
  }

  hasPendingPreemptionFailureForTask(taskId: string, executionGen?: number): boolean {
    if (executionGen !== undefined) {
      return this.pendingPreemptionFailures.has(`${taskId}:${executionGen}`);
    }
    for (const v of this.pendingPreemptionFailures.values()) {
      if (v.taskId === taskId) return true;
    }
    return false;
  }

  recordPendingSteerPersistence(entry: PendingSteerPersistence): void {
    this.pendingSteerPersistences.set(this.steerKey(entry.taskId, entry.steerId), entry);
  }

  listPendingSteerPersistencesForTask(taskId: string): PendingSteerPersistence[] {
    const out: PendingSteerPersistence[] = [];
    for (const v of this.pendingSteerPersistences.values()) {
      if (v.taskId === taskId) out.push(v);
    }
    return out;
  }

  clearPendingSteerPersistence(taskId: string, steerId: string): void {
    this.pendingSteerPersistences.delete(this.steerKey(taskId, steerId));
  }

  hasPendingSteerPersistenceForTask(taskId: string): boolean {
    for (const v of this.pendingSteerPersistences.values()) {
      if (v.taskId === taskId) return true;
    }
    return false;
  }

  getSteerRetryTimer(taskId: string): ReturnType<typeof setTimeout> | undefined {
    return this.steerRetryTimers.get(taskId);
  }

  setSteerRetryTimer(taskId: string, timer: ReturnType<typeof setTimeout>): void {
    this.steerRetryTimers.set(taskId, timer);
  }

  deleteSteerRetryTimerIfMatch(taskId: string, timer: ReturnType<typeof setTimeout>): void {
    if (this.steerRetryTimers.get(taskId) === timer) {
      this.steerRetryTimers.delete(taskId);
    }
  }

  clearSteerRetryTimer(taskId: string): void {
    const existing = this.steerRetryTimers.get(taskId);
    if (!existing) return;
    clearTimeout(existing);
    this.steerRetryTimers.delete(taskId);
  }

  /**
   * Clears mutable execution-state obligations on `stop()` or `detach()` while preserving
   * `pendingSteerPersistences` and `steerRetryTimers`, because already-accepted driver steers
   * are confirmed historical audit obligations that must still be recorded.
   */
  clearExecutionStateForTask(taskId: string): void {
    this.clearRetryTimer(taskId);
    this.pendingSlots.delete(taskId);
    this.activeSlots.delete(taskId);
    for (const [k, v] of this.permanentExternalSettlements.entries()) {
      if (v.taskId === taskId) {
        this.permanentExternalSettlements.delete(k);
      }
    }
    for (const [k, v] of this.pendingInitialFailures.entries()) {
      if (v.taskId === taskId) {
        this.pendingInitialFailures.delete(k);
      }
    }
    for (const [k, v] of this.pendingPreemptionFailures.entries()) {
      if (v.taskId === taskId) {
        this.pendingPreemptionFailures.delete(k);
      }
    }
  }

  clearTask(taskId: string): void {
    this.clearExecutionStateForTask(taskId);
    this.clearSteerRetryTimer(taskId);
    for (const [k, v] of this.pendingSteerPersistences.entries()) {
      if (v.taskId === taskId) {
        this.pendingSteerPersistences.delete(k);
      }
    }
  }

  clearAll(): void {
    for (const entry of this.retryTimers.values()) clearTimeout(entry.timer);
    this.retryTimers.clear();
    for (const timer of this.steerRetryTimers.values()) clearTimeout(timer);
    this.steerRetryTimers.clear();
    this.pendingSlots.clear();
    this.activeSlots.clear();
    this.permanentExternalSettlements.clear();
    this.pendingInitialFailures.clear();
    this.pendingPreemptionFailures.clear();
    this.pendingSteerPersistences.clear();
  }
}
