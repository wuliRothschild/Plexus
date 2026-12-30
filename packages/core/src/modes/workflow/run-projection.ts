import {
  reduceWorkflowRunsState,
  type WorkflowRunProgressEnvelope,
  type WorkflowRunsState,
  type WorkflowRunState,
} from "@plexus/workflow-engine/projections";
import type { JournalStorePort, StoredEvent } from "@plexus/workflow-engine";

export interface ProjectionEnvelopeContext {
  concurrencyCeiling?: number;
  resumedFrom?: string;
  subagentModel?: string;
  getActorSessionId?: (siteId: string, ordinal: number) => string | undefined;
  hasSession?: (sessionId: string) => boolean;
}

/**
 * Converts a durable SQLite journal event into the canonical UI progress envelope,
 * keeping `"world-run"` first-class rather than disguising it as `"world-read"`.
 */
export function toProgressEnvelope(
  runId: string,
  toolCallId: string | undefined,
  stored: StoredEvent,
  journal: JournalStorePort,
  ctx?: ProjectionEnvelopeContext,
): WorkflowRunProgressEnvelope {
  const payload = { ...stored.event } as Record<string, unknown>;
  if (stored.timeCreated !== undefined && payload.timeCreated === undefined) {
    payload.timeCreated = stored.timeCreated;
  }
  const ceiling = ctx?.concurrencyCeiling ?? 4;
  if (stored.event.type === "run-started") {
    if (payload.concurrencyCeiling === undefined) {
      payload.concurrencyCeiling = ceiling;
    }
    if (ctx?.resumedFrom && payload.resumedFrom === undefined) {
      payload.resumedFrom = ctx.resumedFrom;
    }
    if (ctx?.subagentModel && payload.subagentModel === undefined) {
      payload.subagentModel = ctx.subagentModel;
    }
  } else if (stored.event.type === "run-caps-changed") {
    if (payload.concurrencyCeiling === undefined) {
      payload.concurrencyCeiling = ceiling;
    }
  }

  const actorField = (stored.event as { actor?: { siteId: string; ordinal: number } }).actor;
  const rawActorSessionId =
    actorField && stored.event.type !== "actor-created"
      ? (ctx?.getActorSessionId?.(actorField.siteId, actorField.ordinal) ??
        journal.getActor(runId, actorField.siteId, actorField.ordinal)?.sessionId)
      : undefined;
  const actorSessionId =
    rawActorSessionId && (!ctx?.hasSession || ctx.hasSession(rawActorSessionId))
      ? rawActorSessionId
      : undefined;

  if (
    stored.event.type === "node-settled" &&
    payload.cached === true &&
    typeof payload.sourceSessionId === "string" &&
    ctx?.hasSession &&
    !ctx.hasSession(payload.sourceSessionId)
  ) {
    delete payload.sourceSessionId;
  }

  if (
    stored.event.type === "node-settled" &&
    payload.cached === true &&
    payload.stats === undefined
  ) {
    const inst = payload.instance as { siteId?: string; ordinal?: number } | undefined;
    if (inst?.siteId && typeof inst.ordinal === "number") {
      const nodeRow = journal.getNode(runId, inst.siteId, inst.ordinal, { withResult: false });
      if (nodeRow?.stats) {
        payload.stats = nodeRow.stats;
      }
    }
  }

  return {
    runId,
    ...(toolCallId ? { toolCallId } : {}),
    sequence: stored.sequence,
    eventType: stored.event.type,
    payload,
    ...(actorSessionId ? { actorSessionId } : {}),
  };
}

/**
 * Resolves the effective subagent model for a run: explicit run settings override takes precedence
 * over the initial `run-launched` event's `subagentModel`.
 */
export function resolveEffectiveSubagentModel(
  runId: string,
  journal: Pick<JournalStorePort, "listEvents"> & {
    getRunSubagentModelOverride?: (id: string) => { present: boolean; subagentModel?: string };
  },
): string | undefined {
  const ov = journal.getRunSubagentModelOverride?.(runId);
  if (ov?.present) {
    return ov.subagentModel;
  }
  const launchedEvent = journal.listEvents(runId, {
    types: ["run-launched"],
    reportItems: "all",
    limit: 1,
  })[0]?.event;
  return launchedEvent && launchedEvent.type === "run-launched"
    ? launchedEvent.subagentModel
    : undefined;
}

/**
 * Builds the canonical `siteId@ordinal -> sessionId` lookup for a run from both `dwf_actor`
 * and historical cached `node-settled.sourceSessionId` events, optionally filtering out
 * session IDs that no longer exist in `plexus_sessions`.
 */
function buildValidatedActorSessionMap(
  actors: ReadonlyArray<{ siteId: string; ordinal: number; sessionId?: string }>,
  events: readonly StoredEvent[],
  hasSession?: (sessionId: string) => boolean,
): Map<string, string> {
  const sessionMap = new Map<string, string>();
  const isValid = (sid: string | undefined): sid is string =>
    Boolean(sid && sid.trim() && (!hasSession || hasSession(sid.trim())));

  for (const ev of events) {
    if (ev.event.type !== "node-settled") continue;
    const raw = ev.event as unknown as {
      cached?: unknown;
      sourceSessionId?: unknown;
      actor?: { siteId?: unknown; ordinal?: unknown };
    };
    if (
      raw.cached === true &&
      typeof raw.sourceSessionId === "string" &&
      typeof raw.actor?.siteId === "string" &&
      typeof raw.actor.ordinal === "number" &&
      isValid(raw.sourceSessionId)
    ) {
      sessionMap.set(`${raw.actor.siteId}@${raw.actor.ordinal}`, raw.sourceSessionId.trim());
    }
  }

  // Persisted `dwf_actor.session_id` takes precedence (live run session or transferred inherited session).
  for (const a of actors) {
    if (isValid(a.sessionId)) {
      sessionMap.set(`${a.siteId}@${a.ordinal}`, a.sessionId.trim());
    }
  }
  return sessionMap;
}

/**
 * Overlays updated `dwf_actor.resolved_model` and validated `sessionId` values onto projected
 * actor entries so mid-run, offline switches, and resumed/imported runs stay complete without
 * exposing dangling session links.
 */
export function overlayActorResolvedModels(
  runState: WorkflowRunState,
  actors: ReadonlyArray<{ siteId: string; ordinal: number; resolvedModel?: string; sessionId?: string }>,
  nodes?: ReadonlyArray<{ siteId: string; ordinal: number; stats?: { turns?: number; toolCalls?: number } }>,
  opts?: {
    sessionMap?: ReadonlyMap<string, string>;
    hasSession?: (sessionId: string) => boolean;
  },
): WorkflowRunState {
  let nextState = runState;
  const hasSession = opts?.hasSession;
  if (runState.actors.length > 0) {
    const resolvedByCoord = new Map<string, { model?: string; sessionId?: string }>();
    for (const a of actors) {
      const key = `${a.siteId}@${a.ordinal}`;
      const model = a.resolvedModel?.trim() || undefined;
      const rawSession = a.sessionId?.trim() || opts?.sessionMap?.get(key) || undefined;
      const sessionId = rawSession && (!hasSession || hasSession(rawSession)) ? rawSession : undefined;
      if (model || sessionId) {
        resolvedByCoord.set(key, { model, sessionId });
      }
    }
    if (opts?.sessionMap) {
      for (const [key, sid] of opts.sessionMap) {
        const existing = resolvedByCoord.get(key);
        if (!existing?.sessionId && (!hasSession || hasSession(sid))) {
          resolvedByCoord.set(key, { ...(existing ?? {}), sessionId: sid });
        }
      }
    }
    if (resolvedByCoord.size > 0 || hasSession) {
      let actorsChanged = false;
      const nextActors = runState.actors.map((actor) => {
        const patch = resolvedByCoord.get(`${actor.siteId}@${actor.ordinal}`);
        const nextModel = patch?.model ?? actor.model;
        const currentValidSession =
          actor.sessionId && (!hasSession || hasSession(actor.sessionId))
            ? actor.sessionId
            : undefined;
        const nextSession = currentValidSession ?? patch?.sessionId;
        if (nextModel !== actor.model || nextSession !== actor.sessionId) {
          actorsChanged = true;
          return {
            siteId: actor.siteId,
            ordinal: actor.ordinal,
            ...(actor.name !== undefined ? { name: actor.name } : {}),
            ...(nextSession !== undefined ? { sessionId: nextSession } : {}),
            ...(actor.phaseName !== undefined ? { phaseName: actor.phaseName } : {}),
            ...(nextModel !== undefined ? { model: nextModel } : {}),
            status: actor.status,
          };
        }
        return actor;
      });
      if (actorsChanged) {
        nextState = { ...nextState, actors: nextActors };
      }
    }
  }

  if (nodes && nodes.length > 0 && nextState.nodes.length > 0) {
    const statsByCoord = new Map<string, { turns?: number; toolCalls?: number }>();
    for (const n of nodes) {
      if (n.stats && (n.stats.turns !== undefined || n.stats.toolCalls !== undefined)) {
        statsByCoord.set(`${n.siteId}@${n.ordinal}`, n.stats);
      }
    }
    if (statsByCoord.size > 0) {
      let nodesChanged = false;
      const nextNodes = nextState.nodes.map((node) => {
        if (node.turn !== undefined && node.toolCalls !== undefined) return node;
        const stats = statsByCoord.get(`${node.siteId}@${node.ordinal}`);
        if (!stats) return node;
        const nextTurn =
          node.turn ?? (typeof stats.turns === "number" && stats.turns > 0 ? stats.turns : undefined);
        const nextTools =
          node.toolCalls ??
          (typeof stats.toolCalls === "number" && stats.toolCalls >= 0 ? stats.toolCalls : undefined);
        if (nextTurn !== node.turn || nextTools !== node.toolCalls) {
          nodesChanged = true;
          return {
            ...node,
            ...(nextTurn !== undefined ? { turn: nextTurn } : {}),
            ...(nextTools !== undefined ? { toolCalls: nextTools } : {}),
          };
        }
        return node;
      });
      if (nodesChanged) {
        nextState = { ...nextState, nodes: nextNodes };
      }
    }
  }

  return nextState;
}

/**
 * Rebuilds a single run's canonical UI projection strictly from SQLite journal events.
 */
export function projectColdRunState(
  runId: string,
  journal: JournalStorePort & {
    getRunSubagentModelOverride?: (id: string) => { present: boolean; subagentModel?: string };
  },
  defaultConcurrency = 4,
  opts?: { hasSession?: (sessionId: string) => boolean },
): WorkflowRunState | undefined {
  const run = journal.getRun(runId);
  if (!run) return undefined;
  const subagentModel = resolveEffectiveSubagentModel(runId, journal);
  const events = journal.listEvents(runId, { types: "all", reportItems: "all" });
  const actors = journal.listActors(runId, { withPersona: false });
  const sessionMap = buildValidatedActorSessionMap(actors, events, opts?.hasSession);

  let state: WorkflowRunsState = { revision: 0, runs: [] };
  for (const ev of events) {
    const env = toProgressEnvelope(runId, run.toolCallId, ev, journal, {
      concurrencyCeiling: defaultConcurrency,
      resumedFrom: run.resumedFrom,
      subagentModel,
      getActorSessionId: (siteId, ordinal) => sessionMap.get(`${siteId}@${ordinal}`),
      ...(opts?.hasSession ? { hasSession: opts.hasSession } : {}),
    });
    const next = reduceWorkflowRunsState(state, env);
    if (next) state = next;
  }

  const projected = state.runs.find((r) => r.runId === runId);
  if (!projected) return undefined;
  const persistedNodes = journal.listNodes(runId, { kinds: ["ask"], withResult: false });
  const authoritativeProviderStop =
    projected.status === "stopped" &&
    projected.stopReason === "provider" &&
    run.failure?.providerStop
      ? run.failure.providerStop
      : undefined;
  return overlayActorResolvedModels(
    {
      ...projected,
      ...(projected.status === "stopped" && !projected.stopSource && run.stopSource
        ? { stopSource: run.stopSource }
        : {}),
      ...(authoritativeProviderStop ? { providerStop: authoritativeProviderStop } : {}),
      ...(subagentModel ? { subagentModel } : {}),
    },
    actors,
    persistedNodes,
    {
      sessionMap,
      ...(opts?.hasSession ? { hasSession: opts.hasSession } : {}),
    },
  );
}

/**
 * Seeds `liveProjectionState` with all historical SQLite events for `runId` before resuming or
 * launching execution, ensuring artifacts, reports, nodes, and actors never vanish after daemon restarts.
 */
export function seedLiveProjectionFromJournal(
  currentState: WorkflowRunsState,
  runId: string,
  journal: JournalStorePort & {
    getRunSubagentModelOverride?: (id: string) => { present: boolean; subagentModel?: string };
  },
  defaultConcurrency = 4,
  opts?: { hasSession?: (sessionId: string) => boolean },
): WorkflowRunsState {
  const run = journal.getRun(runId);
  if (!run) return currentState;
  const events = journal.listEvents(runId, { types: "all", reportItems: "all" });
  if (events.length === 0) return currentState;

  const subagentModel = resolveEffectiveSubagentModel(runId, journal);
  const actors = journal.listActors(runId, { withPersona: false });
  const sessionMap = buildValidatedActorSessionMap(actors, events, opts?.hasSession);

  let nextState: WorkflowRunsState = {
    revision: currentState.revision,
    runs: currentState.runs.filter((r) => r.runId !== runId),
  };

  for (const ev of events) {
    const env = toProgressEnvelope(runId, run.toolCallId, ev, journal, {
      concurrencyCeiling: defaultConcurrency,
      resumedFrom: run.resumedFrom,
      subagentModel,
      getActorSessionId: (siteId, ordinal) => sessionMap.get(`${siteId}@${ordinal}`),
      ...(opts?.hasSession ? { hasSession: opts.hasSession } : {}),
    });
    const reduced = reduceWorkflowRunsState(nextState, env);
    if (reduced) nextState = reduced;
  }
  const persistedNodes = journal.listNodes(runId, { kinds: ["ask"], withResult: false });
  const authoritativeProviderStop =
    run.status === "stopped" && run.stopReason === "provider" && run.failure?.providerStop
      ? run.failure.providerStop
      : undefined;
  return {
    ...nextState,
    runs: nextState.runs.map((r) =>
      r.runId === runId
        ? overlayActorResolvedModels(
            {
              ...r,
              ...(r.status === "stopped" &&
              r.stopReason === "provider" &&
              authoritativeProviderStop
                ? { providerStop: authoritativeProviderStop }
                : {}),
            },
            actors,
            persistedNodes,
            {
              sessionMap,
              ...(opts?.hasSession ? { hasSession: opts.hasSession } : {}),
            },
          )
        : r,
    ),
  };
}
