import {
  inputHash,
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
    public readonly code: "PredecessorNotFound" | "MissingMessageBoundary",
    message: string,
  ) {
    super(message);
    this.name = "AmendPredecessorError";
  }
}

function resolveActorTranscriptSource(
  journal: JournalStorePort,
  startRunId: string,
  actorName: string,
): { sessionId: string; fromImmediatePredecessor: boolean } | undefined {
  let cursor: string | undefined = startRunId;
  let hop = 0;
  const visited = new Set<string>();
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const matches = journal.listActors(cursor, { name: actorName, withPersona: false });
    const withSession = matches.find((a) => typeof a.sessionId === "string");
    if (withSession?.sessionId) {
      return {
        sessionId: withSession.sessionId,
        fromImmediatePredecessor: hop === 0,
      };
    }
    const run = journal.getRun(cursor);
    cursor = run?.resumedFrom;
    hop += 1;
  }
  return undefined;
}

/**
 * Reconstructs `ImportedRunCache` deterministically from a predecessor run's SQLite journal.
 * Fails loudly if a completed ask node is missing its `messageBoundary` marker.
 */
export function buildImportedCacheFromJournal(
  journal: JournalStorePort,
  predecessorRunId: string,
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
    const actorNodes = (nodesByActorKey.get(`${actor.siteId}@${actor.ordinal}`) ?? []).sort(
      (a, b) => (a.actorSeq ?? 0) - (b.actorSeq ?? 0),
    );

    const source = resolveActorTranscriptSource(journal, predecessorRunId, actor.name);
    if (!source) continue;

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
      } else if (n.status === "running" && source.fromImmediatePredecessor) {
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

    actors.set(actor.name, {
      persona: actor.persona,
      entries,
      ...(inFlight ? { inFlight } : {}),
      transcriptSourceSessionId: source.sessionId,
      ...(actor.resolvedModel ? { resolvedModel: actor.resolvedModel } : {}),
    });
  }

  return {
    importedCache: { actors, world },
    inheritedTokens: pred.spentTokens,
  };
}
