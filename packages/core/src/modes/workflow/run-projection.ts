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
  const actorSessionId =
    actorField && stored.event.type !== "actor-created"
      ? (ctx?.getActorSessionId?.(actorField.siteId, actorField.ordinal) ??
        journal.getActor(runId, actorField.siteId, actorField.ordinal)?.sessionId)
      : undefined;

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
 * Overlays updated `dwf_actor.resolved_model` and persisted `sessionId` values onto projected
 * actor entries so mid-run, offline switches, and resumed/imported runs stay complete.
 */
export function overlayActorResolvedModels(
  runState: WorkflowRunState,
  actors: ReadonlyArray<{ siteId: string; ordinal: number; resolvedModel?: string; sessionId?: string }>,
  nodes?: ReadonlyArray<{ siteId: string; ordinal: number; stats?: { turns?: number; toolCalls?: number } }>,
): WorkflowRunState {
  let nextState = runState;
  if (actors.length > 0 && runState.actors.length > 0) {
    const resolvedByCoord = new Map<string, { model?: string; sessionId?: string }>();
    for (const a of actors) {
      const model = a.resolvedModel?.trim() || undefined;
      const sessionId = a.sessionId?.trim() || undefined;
      if (model || sessionId) {
        resolvedByCoord.set(`${a.siteId}@${a.ordinal}`, { model, sessionId });
      }
    }
    if (resolvedByCoord.size > 0) {
      let actorsChanged = false;
      const nextActors = runState.actors.map((actor) => {
        const patch = resolvedByCoord.get(`${actor.siteId}@${actor.ordinal}`);
        if (!patch) return actor;
        const nextModel = patch.model ?? actor.model;
        const nextSession = actor.sessionId ?? patch.sessionId;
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
): WorkflowRunState | undefined {
  const run = journal.getRun(runId);
  if (!run) return undefined;
  const subagentModel = resolveEffectiveSubagentModel(runId, journal);
  const events = journal.listEvents(runId, { types: "all", reportItems: "all" });
  const actors = journal.listActors(runId, { withPersona: false });
  const sessionMap = new Map<string, string>();
  for (const a of actors) {
    if (a.sessionId) {
      sessionMap.set(`${a.siteId}@${a.ordinal}`, a.sessionId);
    }
  }

  let state: WorkflowRunsState = { revision: 0, runs: [] };
  for (const ev of events) {
    const env = toProgressEnvelope(runId, run.toolCallId, ev, journal, {
      concurrencyCeiling: defaultConcurrency,
      resumedFrom: run.resumedFrom,
      subagentModel,
      getActorSessionId: (siteId, ordinal) => sessionMap.get(`${siteId}@${ordinal}`),
    });
    const next = reduceWorkflowRunsState(state, env);
    if (next) state = next;
  }

  const projected = state.runs.find((r) => r.runId === runId);
  if (!projected) return undefined;
  const persistedNodes = journal.listNodes(runId, { kinds: ["ask"], withResult: false });
  return overlayActorResolvedModels(
    {
      ...projected,
      ...(projected.status === "stopped" && !projected.stopSource && run.stopSource
        ? { stopSource: run.stopSource }
        : {}),
      ...(subagentModel ? { subagentModel } : {}),
    },
    actors,
    persistedNodes,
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
): WorkflowRunsState {
  const run = journal.getRun(runId);
  if (!run) return currentState;
  const events = journal.listEvents(runId, { types: "all", reportItems: "all" });
  if (events.length === 0) return currentState;

  const subagentModel = resolveEffectiveSubagentModel(runId, journal);
  const actors = journal.listActors(runId, { withPersona: false });
  const sessionMap = new Map<string, string>();
  for (const a of actors) {
    if (a.sessionId) {
      sessionMap.set(`${a.siteId}@${a.ordinal}`, a.sessionId);
    }
  }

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
    });
    const reduced = reduceWorkflowRunsState(nextState, env);
    if (reduced) nextState = reduced;
  }
  const persistedNodes = journal.listNodes(runId, { kinds: ["ask"], withResult: false });
  return {
    ...nextState,
    runs: nextState.runs.map((r) =>
      r.runId === runId ? overlayActorResolvedModels(r, actors, persistedNodes) : r,
    ),
  };
}
