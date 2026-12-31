import type { SQLInputValue } from "node:sqlite";
import type { SessionRecord } from "@plexus/protocol";
import type { PlexusDatabase } from "../storage/database.js";
import { computeHandoffDigest } from "../storage/migrations-v017.js";

export const PROTECTED_HANDOFF_METADATA_KEYS = [
  "pendingHandoffContext",
  "pendingHandoffDigest",
  "pendingHandoffGeneration",
  "handoffFallbackOnly",
] as const;

function parseSessionMetadataJson(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? { ...(parsed as Record<string, unknown>) }
      : {};
  } catch {
    return {};
  }
}

/**
 * Persists cross-harness session metadata in `plexus_sessions` for unified inspection
 * across all connected native Agent Harness runtimes.
 */
export class SessionRegistryStore {
  constructor(private readonly db: PlexusDatabase) {}

  /**
   * Transactional upsert protecting Standalone handoff fields (`pendingHandoffContext`,
   * `pendingHandoffDigest`, `pendingHandoffGeneration`, `handoffFallbackOnly`) as store-owned:
   * on any existing row, caller-supplied values for those four keys are stripped and the DB
   * row's authoritative current values are preserved verbatim so stale snapshots can never
   * overwrite or erase a concurrently written handoff.
   */
  upsert(session: SessionRecord, opts?: { mode?: string; scopeId?: string; metadata?: Record<string, unknown> }): void {
    this.db.transaction(() => {
      const existing = this.db
        .prepare(`SELECT metadata_json FROM plexus_sessions WHERE session_id = ?`)
        .get(session.sessionId) as { metadata_json: string | null } | undefined;

      const callerMeta: Record<string, unknown> = {
        workspaceMode: session.workspaceMode,
        nativeDeepLink: session.nativeDeepLink,
        parentSessionId: session.parentSessionId,
        ...(session.bridgeTaskId ? { bridgeTaskId: session.bridgeTaskId } : {}),
        ...(opts?.metadata ?? {}),
      };

      if (existing) {
        const existingMeta = parseSessionMetadataJson(existing.metadata_json);
        for (const key of PROTECTED_HANDOFF_METADATA_KEYS) {
          delete callerMeta[key];
          if (existingMeta[key] !== undefined) {
            callerMeta[key] = existingMeta[key];
          }
        }
      } else if (typeof callerMeta.pendingHandoffContext === "string" && callerMeta.pendingHandoffContext.trim()) {
        const ctx = callerMeta.pendingHandoffContext.trim();
        callerMeta.pendingHandoffContext = ctx;
        callerMeta.pendingHandoffDigest = computeHandoffDigest(ctx);
        callerMeta.pendingHandoffGeneration =
          typeof callerMeta.pendingHandoffGeneration === "number"
            ? callerMeta.pendingHandoffGeneration
            : 1;
      }

      this.db.run(
        `INSERT INTO plexus_sessions (
          session_id, harness_id, tier, mode, scope_id, actor_name, native_session_id,
          resolved_model, status, workspace_id, cwd, metadata_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          harness_id = excluded.harness_id,
          tier = excluded.tier,
          mode = excluded.mode,
          scope_id = excluded.scope_id,
          actor_name = excluded.actor_name,
          native_session_id = COALESCE(excluded.native_session_id, plexus_sessions.native_session_id),
          resolved_model = excluded.resolved_model,
          status = excluded.status,
          workspace_id = excluded.workspace_id,
          cwd = excluded.cwd,
          metadata_json = excluded.metadata_json,
          updated_at = excluded.updated_at`,
        session.sessionId,
        session.harnessId,
        session.runtimeTier,
        opts?.mode ?? "session",
        opts?.scopeId ?? session.parentSessionId ?? session.sessionId,
        session.role ?? null,
        session.nativeSessionId ?? null,
        JSON.stringify(session.modelTarget),
        session.status,
        session.workspacePath ?? null,
        session.cwd,
        JSON.stringify(callerMeta),
        session.createdAt,
        session.updatedAt,
      );
    });
  }

  /**
   * Single-source atomic writer for Standalone `pendingHandoff*` metadata: reads current
   * `pendingHandoffGeneration` inside ONE SQLite transaction, allocates `stored + 1`, and writes
   * all four protected handoff fields atomically.
   */
  setPendingHandoffAtomic(
    sessionId: string,
    input: { context: string; fallbackOnly?: boolean; updatedAt?: number },
  ): { digest: string; generation: number } | undefined {
    const trimmed = input.context.trim();
    if (!trimmed) return undefined;
    const now = input.updatedAt ?? Date.now();
    return this.db.transaction(() => {
      const row = this.db
        .prepare(`SELECT metadata_json FROM plexus_sessions WHERE session_id = ?`)
        .get(sessionId) as { metadata_json: string | null } | undefined;
      if (!row) return undefined;
      const meta = parseSessionMetadataJson(row.metadata_json);
      const prevGen =
        typeof meta.pendingHandoffGeneration === "number" &&
        Number.isFinite(meta.pendingHandoffGeneration)
          ? Math.floor(meta.pendingHandoffGeneration)
          : 0;
      const generation = prevGen + 1;
      const digest = computeHandoffDigest(trimmed);
      meta.pendingHandoffContext = trimmed;
      meta.pendingHandoffDigest = digest;
      meta.pendingHandoffGeneration = generation;
      if (input.fallbackOnly === true) {
        meta.handoffFallbackOnly = true;
      } else {
        delete meta.handoffFallbackOnly;
      }
      this.db.run(
        `UPDATE plexus_sessions SET metadata_json = ?, updated_at = ? WHERE session_id = ?`,
        JSON.stringify(meta),
        now,
        sessionId,
      );
      return { digest, generation };
    });
  }

  /**
   * Atomically clears any pending handoff payload (`pendingHandoffContext`, `pendingHandoffDigest`,
   * `handoffFallbackOnly`) while permanently retaining `pendingHandoffGeneration` as the monotonic
   * session high-water mark (advancing it by 1 so prior in-flight generations can never match).
   */
  clearPendingHandoffAtomic(sessionId: string, updatedAt = Date.now()): boolean {
    return this.db.transaction(() => {
      const row = this.db
        .prepare(`SELECT metadata_json FROM plexus_sessions WHERE session_id = ?`)
        .get(sessionId) as { metadata_json: string | null } | undefined;
      if (!row) return false;
      const meta = parseSessionMetadataJson(row.metadata_json);
      const prevGen =
        typeof meta.pendingHandoffGeneration === "number" &&
        Number.isFinite(meta.pendingHandoffGeneration)
          ? Math.floor(meta.pendingHandoffGeneration)
          : 0;
      const hadHandoff =
        meta.pendingHandoffContext !== undefined ||
        meta.pendingHandoffDigest !== undefined ||
        meta.handoffFallbackOnly !== undefined;
      if (!hadHandoff) return false;
      delete meta.pendingHandoffContext;
      delete meta.pendingHandoffDigest;
      delete meta.handoffFallbackOnly;
      meta.pendingHandoffGeneration = prevGen + 1;
      this.db.run(
        `UPDATE plexus_sessions SET metadata_json = ?, updated_at = ? WHERE session_id = ?`,
        JSON.stringify(meta),
        updatedAt,
        sessionId,
      );
      return true;
    });
  }

  /**
   * Transactionally converts a fallback-only pending handoff (`handoffFallbackOnly === true`)
   * into a mandatory handoff (`handoffFallbackOnly = false`) when native continuity fallback
   * spawns a fresh replacement session `N1`, so a subsequent zero-output `auth` failure
   * followed by `resumeSession(N1)` still delivers the complete historical handoff!
   */
  promotePendingHandoffRequiredAtomic(
    sessionId: string,
    expectedGeneration?: number,
    updatedAt = Date.now(),
  ): boolean {
    return this.db.transaction(() => {
      const row = this.db
        .prepare(`SELECT metadata_json FROM plexus_sessions WHERE session_id = ?`)
        .get(sessionId) as { metadata_json: string | null } | undefined;
      if (!row) return false;
      const meta = parseSessionMetadataJson(row.metadata_json);
      const storedCtx =
        typeof meta.pendingHandoffContext === "string" ? meta.pendingHandoffContext.trim() : "";
      if (!storedCtx || meta.handoffFallbackOnly !== true) return false;
      const storedGen =
        typeof meta.pendingHandoffGeneration === "number" &&
        Number.isFinite(meta.pendingHandoffGeneration)
          ? Math.floor(meta.pendingHandoffGeneration)
          : 0;
      if (expectedGeneration !== undefined && storedGen !== expectedGeneration) {
        return false;
      }
      meta.handoffFallbackOnly = false;
      this.db.run(
        `UPDATE plexus_sessions SET metadata_json = ?, updated_at = ? WHERE session_id = ?`,
        JSON.stringify(meta),
        updatedAt,
        sessionId,
      );
      return true;
    });
  }

  /**
   * Single-source atomic CAS consumer for Standalone `pendingHandoff*` metadata: clears
   * `pendingHandoffContext`, `pendingHandoffDigest`, and `handoffFallbackOnly` ONLY when stored
   * digest, stored generation, AND runtime instance verification all match simultaneously,
   * while permanently retaining `pendingHandoffGeneration` as a non-resetting monotonic high-water mark.
   */
  consumePendingHandoffIfMatching(
    sessionId: string,
    input: {
      expectedDigest: string;
      expectedGeneration: number;
      verifyRuntimeInstance: () => boolean;
      updatedAt?: number;
    },
  ): boolean {
    const now = input.updatedAt ?? Date.now();
    return this.db.transaction(() => {
      const row = this.db
        .prepare(`SELECT metadata_json FROM plexus_sessions WHERE session_id = ?`)
        .get(sessionId) as { metadata_json: string | null } | undefined;
      if (!row) return false;
      const meta = parseSessionMetadataJson(row.metadata_json);
      const storedCtx =
        typeof meta.pendingHandoffContext === "string" ? meta.pendingHandoffContext.trim() : "";
      if (!storedCtx) return false;
      const storedDigest =
        typeof meta.pendingHandoffDigest === "string" && meta.pendingHandoffDigest.length > 0
          ? meta.pendingHandoffDigest
          : computeHandoffDigest(storedCtx);
      const storedGen =
        typeof meta.pendingHandoffGeneration === "number" &&
        Number.isFinite(meta.pendingHandoffGeneration)
          ? Math.floor(meta.pendingHandoffGeneration)
          : 0;
      if (storedDigest !== input.expectedDigest || storedGen !== input.expectedGeneration) {
        return false;
      }
      if (!input.verifyRuntimeInstance()) {
        return false;
      }
      delete meta.pendingHandoffContext;
      delete meta.pendingHandoffDigest;
      delete meta.handoffFallbackOnly;
      // Retain pendingHandoffGeneration permanently as strictly monotonic high-water mark.
      meta.pendingHandoffGeneration = storedGen;
      this.db.run(
        `UPDATE plexus_sessions SET metadata_json = ?, updated_at = ? WHERE session_id = ?`,
        JSON.stringify(meta),
        now,
        sessionId,
      );
      return true;
    });
  }

  /**
   * Synchronously persists a late-bound `nativeSessionId` (e.g. Claude `system.init` or ACP
   * validated rebuild `N3`), also mirroring onto a Workflow logical row when this session is
   * its active physical runtime alias (`activeRuntimeSessionId === sessionId`).
   */
  bindNativeSessionId(sessionId: string, nativeSessionId: string, updatedAt = Date.now()): boolean {
    const trimmed = nativeSessionId.trim();
    if (!trimmed) return false;
    return this.db.transaction(() => {
      const row = this.db
        .prepare(`SELECT metadata_json FROM plexus_sessions WHERE session_id = ?`)
        .get(sessionId) as { metadata_json: string | null } | undefined;
      if (!row) return false;
      this.db.run(
        `UPDATE plexus_sessions SET native_session_id = ?, updated_at = ? WHERE session_id = ?`,
        trimmed,
        updatedAt,
        sessionId,
      );
      const meta = parseSessionMetadataJson(row.metadata_json);
      const logicalSessionId =
        typeof meta.logicalSessionId === "string" ? meta.logicalSessionId.trim() : "";
      if (logicalSessionId && logicalSessionId !== sessionId) {
        const logicalRow = this.db
          .prepare(`SELECT metadata_json FROM plexus_sessions WHERE session_id = ?`)
          .get(logicalSessionId) as { metadata_json: string | null } | undefined;
        if (logicalRow) {
          const logicalMeta = parseSessionMetadataJson(logicalRow.metadata_json);
          if (logicalMeta.activeRuntimeSessionId === sessionId) {
            this.db.run(
              `UPDATE plexus_sessions SET native_session_id = ?, updated_at = ? WHERE session_id = ?`,
              trimmed,
              updatedAt,
              logicalSessionId,
            );
          }
        }
      }
      return true;
    });
  }

  get(sessionId: string): SessionRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT session_id, harness_id, tier, mode, scope_id, actor_name, native_session_id,
                resolved_model, status, workspace_id, cwd, metadata_json, created_at, updated_at
         FROM plexus_sessions WHERE session_id = ?`,
      )
      .get(sessionId) as RawSessionRow | undefined;
    return row ? decodeSessionRow(row) : undefined;
  }

  list(opts: { scopeId?: string; status?: string; limit?: number } = {}): SessionRecord[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (opts.scopeId) {
      clauses.push("scope_id = ?");
      params.push(opts.scopeId);
    }
    if (opts.status) {
      clauses.push("status = ?");
      params.push(opts.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limitSql = opts.limit ? " LIMIT ?" : "";
    if (opts.limit) params.push(opts.limit);

    const rows = this.db
      .prepare(
        `SELECT session_id, harness_id, tier, mode, scope_id, actor_name, native_session_id,
                resolved_model, status, workspace_id, cwd, metadata_json, created_at, updated_at
         FROM plexus_sessions ${where} ORDER BY updated_at DESC${limitSql}`,
      )
      .all(...params) as unknown as RawSessionRow[];

    return rows.map(decodeSessionRow);
  }

  /**
   * Converges any `plexus_sessions` rows stranded in `status = 'running'` after a daemon
   * crash, restart, or abnormal stream drop back to `cancelled` so the UI never displays
   * phantom running sessions with no live in-memory turn.
   */
  recoverStaleRunningSessions(
    now = Date.now(),
    opts?: { excludeSessionIds?: ReadonlySet<string> },
  ): Array<{ session: SessionRecord; scopeId: string }> {
    const staleRows = this.db
      .prepare(
        `SELECT session_id, harness_id, tier, mode, scope_id, actor_name, native_session_id,
                resolved_model, status, workspace_id, cwd, metadata_json, created_at, updated_at
         FROM plexus_sessions WHERE status = 'running'`,
      )
      .all() as unknown as RawSessionRow[];
    if (staleRows.length === 0) return [];
    const exclude = opts?.excludeSessionIds;
    const updateStmt = this.db.prepare(
      `UPDATE plexus_sessions SET status = 'cancelled', updated_at = ? WHERE session_id = ? AND status = 'running'`,
    );
    const recovered: Array<{ session: SessionRecord; scopeId: string }> = [];
    for (const row of staleRows) {
      if (exclude?.has(row.session_id)) continue;
      updateStmt.run(now, row.session_id);
      const updated = decodeSessionRow({ ...row, status: "cancelled", updated_at: now });
      recovered.push({
        session: updated,
        scopeId: row.scope_id ?? updated.parentSessionId ?? updated.sessionId,
      });
    }
    return recovered;
  }

  updateStatus(
    sessionId: string,
    status: SessionRecord["status"],
    updatedAt = Date.now(),
  ): void {
    this.db.run(
      `UPDATE plexus_sessions SET status = ?, updated_at = ? WHERE session_id = ?`,
      status,
      updatedAt,
      sessionId,
    );
  }

  rename(sessionId: string, role: string, updatedAt = Date.now()): SessionRecord | undefined {
    const trimmed = role.trim();
    if (!trimmed) return undefined;
    const existing = this.get(sessionId);
    if (!existing) return undefined;
    this.db.run(
      `UPDATE plexus_sessions SET actor_name = ?, updated_at = ? WHERE session_id = ?`,
      trimmed,
      updatedAt,
      sessionId,
    );
    return this.get(sessionId);
  }

  delete(sessionId: string): boolean {
    const existing = this.db
      .prepare(`SELECT 1 FROM plexus_sessions WHERE session_id = ?`)
      .get(sessionId);
    if (!existing) return false;
    this.db.run(`DELETE FROM plexus_sessions WHERE session_id = ?`, sessionId);
    return true;
  }

  clearNativeSession(sessionId: string): void {
    const row = this.db
      .prepare(`SELECT metadata_json FROM plexus_sessions WHERE session_id = ?`)
      .get(sessionId) as { metadata_json: string | null } | undefined;
    if (!row) return;
    let meta: Record<string, unknown> = {};
    if (row.metadata_json) {
      try {
        const parsed = JSON.parse(row.metadata_json) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          meta = { ...(parsed as Record<string, unknown>) };
        }
      } catch {
        meta = {};
      }
    }
    meta.plexusOwnedNativeSession = false;
    this.db.run(
      `UPDATE plexus_sessions
       SET native_session_id = NULL, metadata_json = ?, updated_at = ?
       WHERE session_id = ?`,
      JSON.stringify(meta),
      Date.now(),
      sessionId,
    );
  }

  getWithMetadata(sessionId: string): {
    session: SessionRecord;
    scopeId: string;
    mode: string;
    metadata: Record<string, unknown>;
  } | undefined {
    const row = this.db
      .prepare(
        `SELECT session_id, harness_id, tier, mode, scope_id, actor_name, native_session_id,
                resolved_model, status, workspace_id, cwd, metadata_json, created_at, updated_at
         FROM plexus_sessions WHERE session_id = ?`,
      )
      .get(sessionId) as (RawSessionRow & { mode: string; scope_id: string }) | undefined;
    if (!row) return undefined;
    let metadata: Record<string, unknown> = {};
    if (row.metadata_json) {
      try {
        const parsed = JSON.parse(row.metadata_json) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          metadata = parsed as Record<string, unknown>;
        }
      } catch {
        metadata = {};
      }
    }
    return {
      session: decodeSessionRow(row),
      scopeId: row.scope_id,
      mode: row.mode,
      metadata,
    };
  }
}

interface RawSessionRow {
  session_id: string;
  harness_id: string;
  tier: SessionRecord["runtimeTier"];
  mode?: string | null;
  scope_id?: string | null;
  actor_name: string | null;
  native_session_id: string | null;
  resolved_model: string | null;
  status: SessionRecord["status"];
  workspace_id: string | null;
  cwd: string | null;
  metadata_json: string | null;
  created_at: number;
  updated_at: number;
}

function decodeSessionRow(row: RawSessionRow): SessionRecord {
  const meta = row.metadata_json
    ? (JSON.parse(row.metadata_json) as {
        workspaceMode?: "inherit" | "share" | "branch";
        nativeDeepLink?: string;
        parentSessionId?: string;
        bridgeTaskId?: string;
      })
    : {};
  const modelTarget = row.resolved_model
    ? (JSON.parse(row.resolved_model) as SessionRecord["modelTarget"])
    : {
        harnessId: row.harness_id as SessionRecord["harnessId"],
        providerId: "default",
        modelId: "default",
      };
  return {
    sessionId: row.session_id,
    harnessId: row.harness_id as SessionRecord["harnessId"],
    runtimeTier: row.tier,
    modelTarget,
    ...(row.native_session_id ? { nativeSessionId: row.native_session_id } : {}),
    ...(meta.nativeDeepLink ? { nativeDeepLink: meta.nativeDeepLink } : {}),
    cwd: row.cwd ?? ".",
    workspaceMode: meta.workspaceMode ?? "inherit",
    ...(row.workspace_id ? { workspacePath: row.workspace_id } : {}),
    status: row.status,
    ...(row.mode ? { mode: row.mode } : {}),
    ...(row.scope_id ? { scopeId: row.scope_id } : {}),
    ...(meta.parentSessionId ? { parentSessionId: meta.parentSessionId } : {}),
    ...(typeof meta.bridgeTaskId === "string" && meta.bridgeTaskId.trim()
      ? { bridgeTaskId: meta.bridgeTaskId.trim() }
      : {}),
    ...(row.actor_name ? { role: row.actor_name } : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}
