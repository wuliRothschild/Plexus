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
 * Overlays updated `dwf_actor.resolved_model` values onto projected actor entries
 * so mid-run and offline model/runtime switches reflect immediately in both cold and live views.
 */
export function overlayActorResolvedModels(
  runState: WorkflowRunState,
  actors: ReadonlyArray<{ siteId: string; ordinal: number; resolvedModel?: string }>,
): WorkflowRunState {
  if (actors.length === 0 || runState.actors.length === 0) return runState;
  const resolvedByCoord = new Map<string, string>();
  for (const a of actors) {
    if (a.resolvedModel && a.resolvedModel.trim()) {
      resolvedByCoord.set(`${a.siteId}@${a.ordinal}`, a.resolvedModel.trim());
    }
  }
  if (resolvedByCoord.size === 0) return runState;
  let changed = false;
  const nextActors = runState.actors.map((actor) => {
    const updatedModel = resolvedByCoord.get(`${actor.siteId}@${actor.ordinal}`);
    if (updatedModel && actor.model !== updatedModel) {
      changed = true;
      return { ...actor, model: updatedModel };
    }
    return actor;
  });
  return changed ? { ...runState, actors: nextActors } : runState;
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
  return overlayActorResolvedModels(
    {
      ...projected,
      ...(subagentModel ? { subagentModel } : {}),
    },
    actors,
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
  return {
    ...nextState,
    runs: nextState.runs.map((r) => (r.runId === runId ? overlayActorResolvedModels(r, actors) : r)),
  };
}
