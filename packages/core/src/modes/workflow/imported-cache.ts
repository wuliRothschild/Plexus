import {
  inputHash,
  type ActorRecord,
  type ImportedActorCandidate,
  type ImportedAskEntry,
  type ImportedInFlightAsk,
  type ImportedRunCache,
  type ImportedWorldEntry,
  type JournalStorePort,
  type NodeRecord,
} from "@plexus/workflow-engine";

export class AmendPredecessorError extends Error {
  constructor(
    public readonly code:
      | "PredecessorNotFound"
      | "MissingMessageBoundary"
      | "AlreadySuperseded",
    message: string,
  ) {
    super(message);
    this.name = "AmendPredecessorError";
  }
}

/**
 * Non-mutating preflight check verifying that all completed ask nodes on unique named actors
 * in `predecessorRunId` carry a numeric `messageBoundary`, so `amend()` can fail fast BEFORE
 * aborting a running predecessor.
 */
export function validatePredecessorMessageBoundaries(
  journal: JournalStorePort,
  predecessorRunId: string,
): void {
  const allActors = journal.listActors(predecessorRunId, { withPersona: true });
  const nameCounts = new Map<string, number>();
  for (const actor of allActors) {
    if (actor.name) {
      nameCounts.set(actor.name, (nameCounts.get(actor.name) ?? 0) + 1);
    }
  }
  const askNodes = journal.listNodes(predecessorRunId, {
    kinds: ["ask"],
    withResult: false,
  });
  const nodesByActorKey = new Map<string, NodeRecord[]>();
  for (const node of askNodes) {
    if (!node.actorSiteId || node.actorOrdinal === undefined) continue;
    const k = `${node.actorSiteId}@${node.actorOrdinal}`;
    const list = nodesByActorKey.get(k) ?? [];
    list.push(node);
    nodesByActorKey.set(k, list);
  }
  for (const actor of allActors) {
    if (!actor.name || nameCounts.get(actor.name) !== 1 || !actor.persona) continue;
    const actorNodes = (nodesByActorKey.get(`${actor.siteId}@${actor.ordinal}`) ?? []).sort(
      (a, b) => (a.actorSeq ?? 0) - (b.actorSeq ?? 0),
    );
    for (let seq = 0; seq < actorNodes.length; seq += 1) {
      const n = actorNodes[seq]!;
      if (n.actorSeq !== seq) break;
      if (n.status === "completed") {
        if (typeof n.messageBoundary !== "number") {
          throw new AmendPredecessorError(
            "MissingMessageBoundary",
            `Completed ask ${n.siteId}#${n.ordinal} on actor "${actor.name}" lacks messageBoundary`,
          );
        }
      } else {
        break;
      }
    }
  }
}

export interface ImportedSessionLookupResult {
  exists: boolean;
  resolvedModel?: string;
}

export interface BuildImportedCacheOptions {
  /**
   * Optional session registry lookup used to validate transcript session IDs recovered from
   * historical `node-settled` events when an intermediate predecessor run has been deleted,
   * and to recover pinned `resolvedModel` metadata from surviving ancestor sessions.
   */
  lookupSession?: (sessionId: string) => ImportedSessionLookupResult | undefined;
  /**
   * Optional canonical run-level `subagentModel` chosen for the successor run. When an actor has
   * no explicit `persona.model` and this model differs from the predecessor actor's resolved model,
   * completed entries remain cached while cross-model `inFlight` carry and stale `resolvedModel`
   * pinning are suppressed.
   */
  nextSubagentModel?: string;
}

interface ResolvedActorProvenance {
  sessionId?: string;
  fromImmediatePredecessor: boolean;
  resolvedModel?: string;
}

function resolveActorProvenance(
  journal: JournalStorePort,
  startRunId: string,
  actor: ActorRecord,
  eventSourceSessionId: string | undefined,
  lookupSession?: (sessionId: string) => ImportedSessionLookupResult | undefined,
): ResolvedActorProvenance {
  let resolvedModel = actor.resolvedModel;

  // 1. Immediate predecessor owns a live session for this actor.
  if (typeof actor.sessionId === "string" && actor.sessionId.trim().length > 0) {
    return {
      sessionId: actor.sessionId.trim(),
      fromImmediatePredecessor: true,
      ...(resolvedModel ? { resolvedModel } : {}),
    };
  }

  // 2. Walk any surviving `resumed_from` ancestor chain to find an existing live session & pinned model.
  let sessionId: string | undefined;
  const startRun = journal.getRun(startRunId);
  let cursor: string | undefined = startRun?.resumedFrom;
  const visited = new Set<string>([startRunId]);
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const ancestorRun = journal.getRun(cursor);
    if (!ancestorRun) {
      // Intermediate predecessor was deleted; stop chain walk cleanly and rely on self-contained facts below.
      break;
    }
    const matches = journal.listActors(cursor, { name: actor.name, withPersona: false });
    if (!resolvedModel) {
      const withModel = matches.find((a) => typeof a.resolvedModel === "string" && a.resolvedModel.trim().length > 0);
      if (withModel?.resolvedModel) {
        resolvedModel = withModel.resolvedModel;
      }
    }
    if (!sessionId) {
      const withSession = matches.find((a) => typeof a.sessionId === "string" && a.sessionId.trim().length > 0);
      if (withSession?.sessionId) {
        sessionId = withSession.sessionId.trim();
        if (!resolvedModel && withSession.resolvedModel) {
          resolvedModel = withSession.resolvedModel;
        }
        break;
      }
    }
    cursor = ancestorRun.resumedFrom;
  }

  // 3. Fallback to `sourceSessionId` recorded directly on this run's own cached `node-settled` events
  //    (preserves surviving ancestor transcript links even if an intermediate run was deleted).
  if (!sessionId && eventSourceSessionId) {
    if (lookupSession) {
      const looked = lookupSession(eventSourceSessionId);
      if (looked?.exists) {
        sessionId = eventSourceSessionId;
        if (!resolvedModel && looked.resolvedModel) {
          resolvedModel = looked.resolvedModel;
        }
      }
    } else {
      sessionId = eventSourceSessionId;
    }
  }

  // 4. Even if no live ancestor transcript session remains, return provenance without sessionId
  //    so completed `entries` in this run's own journal are NEVER silently discarded.
  return {
    ...(sessionId ? { sessionId } : {}),
    fromImmediatePredecessor: false,
    ...(resolvedModel ? { resolvedModel } : {}),
  };
}

/**
 * Reconstructs `ImportedRunCache` deterministically from a predecessor run's SQLite journal.
 * Fails loudly if the target predecessor run does not exist or a completed ask node is missing
 * its `messageBoundary` marker. Completed ask entries remain fully importable even when an
 * earlier ancestor run or its transcript session was deleted.
 */
export function buildImportedCacheFromJournal(
  journal: JournalStorePort,
  predecessorRunId: string,
  opts?: BuildImportedCacheOptions,
): { importedCache: ImportedRunCache; inheritedTokens: number } {
  const pred = journal.getRun(predecessorRunId);
  if (!pred) {
    throw new AmendPredecessorError(
      "PredecessorNotFound",
      `Predecessor run "${predecessorRunId}" not found for amend`,
    );
  }

  const allActors = journal.listActors(predecessorRunId, { withPersona: true });
  const nodes = journal.listNodes(predecessorRunId, { kinds: "all", withResult: true });

  // Recover cached `sourceSessionId` provenance from this run's own durable `node-settled` events
  // in a single scan so deleting an intermediate predecessor never severs surviving ancestor links.
  const eventSourceSessionByActor = new Map<string, string>();
  for (const stored of journal.listEvents(predecessorRunId, {
    types: ["node-settled"],
    reportItems: "all",
  })) {
    const ev = stored.event;
    if (
      ev.type === "node-settled" &&
      ev.cached === true &&
      ev.actor &&
      typeof ev.sourceSessionId === "string" &&
      ev.sourceSessionId.trim().length > 0
    ) {
      eventSourceSessionByActor.set(`${ev.actor.siteId}@${ev.actor.ordinal}`, ev.sourceSessionId.trim());
    }
  }

  // Group nodes by (actorSiteId, actorOrdinal).
  const nodesByActorKey = new Map<string, NodeRecord[]>();
  const world = new Map<string, ImportedWorldEntry[]>();

  for (const node of nodes) {
    if (node.kind === "ask" && node.actorSiteId && node.actorOrdinal !== undefined) {
      const k = `${node.actorSiteId}@${node.actorOrdinal}`;
      const list = nodesByActorKey.get(k) ?? [];
      list.push(node);
      nodesByActorKey.set(k, list);
      continue;
    }
    if ((node.kind === "world-read" || node.kind === "world-run") && node.status === "completed") {
      const hashKey = node.input ? inputHash(node.input) : node.inputHash;
      const queue = world.get(hashKey) ?? [];
      queue.push({
        inputHash: node.inputHash,
        kind: node.kind,
        result: node.result,
      });
      world.set(hashKey, queue);
    }
  }

  // Only unique non-empty named actors are eligible for amend-resume matching.
  const nameCounts = new Map<string, number>();
  for (const actor of allActors) {
    if (actor.name) {
      nameCounts.set(actor.name, (nameCounts.get(actor.name) ?? 0) + 1);
    }
  }

  const actors = new Map<string, ImportedActorCandidate>();
  for (const actor of allActors) {
    if (!actor.name || nameCounts.get(actor.name) !== 1 || !actor.persona) continue;
    const actorKey = `${actor.siteId}@${actor.ordinal}`;
    const actorNodes = (nodesByActorKey.get(actorKey) ?? []).sort(
      (a, b) => (a.actorSeq ?? 0) - (b.actorSeq ?? 0),
    );

    const provenance = resolveActorProvenance(
      journal,
      predecessorRunId,
      actor,
      eventSourceSessionByActor.get(actorKey),
      opts?.lookupSession,
    );

    const nextSubagentModel = opts?.nextSubagentModel?.trim() || undefined;
    const runLevelModelChanged =
      !actor.persona.model &&
      nextSubagentModel !== undefined &&
      provenance.resolvedModel !== undefined &&
      provenance.resolvedModel.trim() !== nextSubagentModel;

    const entries: ImportedAskEntry[] = [];
    let inFlight: ImportedInFlightAsk | undefined;

    for (let seq = 0; seq < actorNodes.length; seq += 1) {
      const n = actorNodes[seq]!;
      if (n.actorSeq !== seq) break;
      if (n.status === "completed") {
        if (typeof n.messageBoundary !== "number") {
          throw new AmendPredecessorError(
            "MissingMessageBoundary",
            `Cannot amend run "${predecessorRunId}": ask node ${n.siteId}@${n.ordinal} lacks messageBoundary`,
          );
        }
        entries.push({
          inputHash: n.inputHash,
          result: n.result,
          ...(n.stats ? { stats: n.stats } : {}),
          messageBoundary: n.messageBoundary,
        });
      } else if (
        n.status === "running" &&
        !runLevelModelChanged &&
        provenance.fromImmediatePredecessor &&
        provenance.sessionId
      ) {
        const prevBoundary = entries.length > 0 ? entries[entries.length - 1]!.messageBoundary : 0;
        inFlight = {
          inputHash: n.inputHash,
          messageBoundary: prevBoundary,
        };
        break;
      } else {
        break;
      }
    }

    if (entries.length === 0 && inFlight === undefined) continue;

    actors.set(actor.name, {
      persona: actor.persona,
      entries,
      ...(inFlight ? { inFlight } : {}),
      ...(provenance.sessionId ? { transcriptSourceSessionId: provenance.sessionId } : {}),
      ...(!runLevelModelChanged && provenance.resolvedModel
        ? { resolvedModel: provenance.resolvedModel }
        : {}),
    });
  }

  return {
    importedCache: { actors, world },
    inheritedTokens: pred.spentTokens,
  };
}
