import {
  normalizeOwnerHostKind,
  type OwnerHostKind,
  type OwnerTarget,
} from "@plexus/protocol";
import type { PlexusDatabase } from "../storage/database.js";

export interface ResolveOwnerHostInput {
  explicitHost?: string | null;
  parentSessionId?: string | null;
  isPlexusSession?: (sessionId: string) => boolean;
  lookupBridgeHost?: (sessionId: string) => OwnerHostKind | undefined;
  fallbackLegacy?: boolean;
}

function isNonHostSessionPseudoId(sessionId: string): boolean {
  return (
    sessionId.startsWith("team_") ||
    sessionId.startsWith("dwfrun_") ||
    sessionId.startsWith("run:") ||
    sessionId === "lead" ||
    sessionId === "global" ||
    sessionId === "user"
  );
}

/**
 * Single Source of Truth determining the authoritative `OwnerHostKind` for a workflow run,
 * pending approval, interaction, or wakeup envelope.
 *
 * Precedence:
 * 1. Explicit valid `owner_host` persisted or passed on the record.
 * 2. Plexus-managed session present in `plexus_sessions` -> `"plexus"`.
 * 3. Session reported by a live external bridge in `HostBridgeRegistry` -> bridge's `hostKind`.
 * 4. Legacy compatibility for pre-multi-host rows (`owner_host IS NULL`) with a real conversation ID -> `"antigravity"`.
 */
export function resolveEffectiveOwnerHost(input: ResolveOwnerHostInput): OwnerHostKind | undefined {
  const normalized = normalizeOwnerHostKind(input.explicitHost);
  if (normalized && normalized !== "unknown") {
    return normalized;
  }
  const sid = input.parentSessionId?.trim();
  if (!sid || isNonHostSessionPseudoId(sid)) {
    return undefined;
  }
  if (input.isPlexusSession?.(sid)) {
    return "plexus";
  }
  const bridged = input.lookupBridgeHost?.(sid);
  if (bridged && bridged !== "unknown") {
    return bridged;
  }
  if (input.fallbackLegacy !== false) {
    return "antigravity";
  }
  return undefined;
}

export function resolveEffectiveOwnerTarget(
  input: ResolveOwnerHostInput & { label?: string | null },
): OwnerTarget | undefined {
  const sid = input.parentSessionId?.trim();
  if (!sid || isNonHostSessionPseudoId(sid)) return undefined;
  const host = resolveEffectiveOwnerHost(input);
  if (!host) return undefined;
  const label = input.label?.trim() || undefined;
  return {
    host,
    sessionId: sid,
    ...(label ? { label } : {}),
  };
}

/**
 * One-shot idempotent 4-way backfill fixing legacy `plexus_interactions` rows where
 * workflow ACP permissions / user_inputs stored `scope_id = 'session:' || runId` or
 * `parent_session_id = runId` with `run_id IS NULL`.
 *
 * Uses safe string equality / prefix slicing (zero unescaped SQLite `LIKE 'wf_%'` bugs).
 */
export function backfillLegacyInteractionOwnership(db: PlexusDatabase): number {
  const migrationKey = "migration_legacy_interaction_ownership_v1";
  if (db.getMeta(migrationKey) === "done") return 0;

  return db.transaction(() => {
    if (db.getMeta(migrationKey) === "done") return 0;
    let fixed = 0;

    const rows = db
      .prepare(
        `SELECT interaction_id, scope_id, session_id, owner_host, parent_session_id, run_id, meta_json
         FROM plexus_interactions
         WHERE owner_host IS NULL OR run_id IS NULL OR parent_session_id = run_id`,
      )
      .all() as Array<{
      interaction_id: string;
      scope_id: string;
      session_id: string;
      owner_host: string | null;
      parent_session_id: string | null;
      run_id: string | null;
      meta_json: string | null;
    }>;

    const getRunStmt = db.prepare(
      `SELECT run_id, owner_host, parent_session_id FROM dwf_run WHERE run_id = ?`,
    );
    const getSessStmt = db.prepare(
      `SELECT session_id, mode, scope_id FROM plexus_sessions WHERE session_id = ?`,
    );

    for (const row of rows) {
      let resolvedRunId = row.run_id?.trim() || undefined;
      if (!resolvedRunId && row.meta_json) {
        try {
          const parsed = JSON.parse(row.meta_json) as { runId?: unknown };
          if (typeof parsed.runId === "string" && parsed.runId.trim()) {
            resolvedRunId = parsed.runId.trim();
          }
        } catch {
          // Ignore malformed meta_json.
        }
      }

      // Lineage 1: scope_id === 'run:<runId>' or 'session:<runId>' where <runId> exists in dwf_run.
      if (!resolvedRunId) {
        const candidate = row.scope_id.startsWith("run:")
          ? row.scope_id.slice(4)
          : row.scope_id.startsWith("session:")
            ? row.scope_id.slice(8)
            : row.parent_session_id?.trim() || "";
        if (candidate) {
          const runRow = getRunStmt.get(candidate) as
            | { run_id: string; owner_host: string | null; parent_session_id: string | null }
            | undefined;
          if (runRow) {
            resolvedRunId = runRow.run_id;
          }
        }
      }

      // Lineage 2: workflow child session stored in plexus_sessions with mode='workflow' and scope_id='run:<runId>'.
      if (!resolvedRunId && row.session_id) {
        const sessRow = getSessStmt.get(row.session_id) as
          | { session_id: string; mode: string; scope_id: string }
          | undefined;
        if (sessRow?.mode === "workflow" && sessRow.scope_id.startsWith("run:")) {
          resolvedRunId = sessRow.scope_id.slice(4);
        }
      }

      let nextParent = row.parent_session_id?.trim() || undefined;
      let nextOwnerHost = normalizeOwnerHostKind(row.owner_host);

      // Lineage 3: resolve authoritative owner from linked dwf_run.
      if (resolvedRunId) {
        const runRow = getRunStmt.get(resolvedRunId) as
          | { run_id: string; owner_host: string | null; parent_session_id: string | null }
          | undefined;
        if (runRow) {
          if (!nextParent || nextParent === resolvedRunId || nextParent === `run:${resolvedRunId}`) {
            nextParent = runRow.parent_session_id?.trim() || undefined;
          }
          if (!nextOwnerHost) {
            nextOwnerHost = resolveEffectiveOwnerHost({
              explicitHost: runRow.owner_host,
              parentSessionId: nextParent,
              isPlexusSession: (sid) => Boolean(getSessStmt.get(sid)),
              fallbackLegacy: true,
            });
          }
        } else if (nextParent === resolvedRunId) {
          // Lineage 4: orphaned pseudo-parent referencing a deleted run -> tombstone cleanly instead of misrouting to Antigravity.
          nextParent = undefined;
          nextOwnerHost = "unknown";
        }
      } else if (!nextOwnerHost && nextParent) {
        nextOwnerHost = resolveEffectiveOwnerHost({
          parentSessionId: nextParent,
          isPlexusSession: (sid) => Boolean(getSessStmt.get(sid)),
          fallbackLegacy: true,
        });
      }

      const nextScope =
        resolvedRunId && row.scope_id === `session:${resolvedRunId}`
          ? `run:${resolvedRunId}`
          : row.scope_id;

      if (
        nextScope !== row.scope_id ||
        (resolvedRunId ?? null) !== row.run_id ||
        (nextParent ?? null) !== row.parent_session_id ||
        (nextOwnerHost ?? null) !== row.owner_host
      ) {
        db.run(
          `UPDATE plexus_interactions
           SET scope_id = ?, run_id = ?, parent_session_id = ?, owner_host = ?
           WHERE interaction_id = ?`,
          nextScope,
          resolvedRunId ?? null,
          nextParent ?? null,
          nextOwnerHost ?? null,
          row.interaction_id,
        );
        fixed += 1;
      }
    }

    db.setMeta(migrationKey, "done");
    return fixed;
  });
}
