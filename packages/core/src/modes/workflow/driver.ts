import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
import {
  buildContextHandoff,
  classifyRuntimeError,
  extractStructuredJson,
  isPausableProviderErrorKind,
  isSessionResumeUnsupportedError,
  normalizeTurnOutcome,
  parseModelRef,
  renderContextHandoffPrompt,
  resolveProviderModelConfig,
  type TurnOutcome,
  type HandoffMessage,
  type HandoffPolicy,
  type HarnessAdapter,
  type HarnessId,
  type InteractionOption,
  type ModelTarget,
  type OwnerHostKind,
  type PermissionPolicy,
  type RuntimeErrorKind,
  type SessionRecord,
  type StaticAdapterDescriptor,
} from "@plexus/protocol";
import type {
  ActorRef,
  ActorSessionSeed,
  ArtifactPublishRequest,
  ArtifactVersionRecord,
  AskMessage,
  AskStats,
  InstanceRef,
  JournalStorePort,
  PersonaSpec,
  RunEvent,
  SessionRef,
  SubmitVerdict,
  WorkflowDriver,
  WorkflowReportSink,
  WorldReadOp,
} from "@plexus/workflow-engine";
import { refToString, WorkflowError } from "@plexus/workflow-engine";
import type { EventBus } from "../../bus/event-bus.js";
import type { MessageBroker } from "../../bus/message-broker.js";
import type { ProviderRegistryStore } from "../../config/providers.js";
import type { SessionRegistryStore } from "../../daemon/session-store.js";
import type { SessionTranscriptStore } from "../../daemon/session-transcript-store.js";
import type { ModelGateway } from "../../gateway/model-gateway.js";
import type { ResourcePoolRegistry } from "../../kernel/semaphore.js";
import type { SessionLaneRegistry } from "../../kernel/session-lane.js";
import type { OutboxStore } from "../../storage/outbox.js";
import type { SqliteJournalStore } from "../../storage/sqlite-journal-store.js";
import { tryMigrateLegacyAntigravityOwnedSession } from "../../runtime/harness-session-isolation.js";
import {
  requiresFreshRuntimeProcessAfterError,
  requiresImmediateProcessTeardownAfterError,
} from "../../runtime/turn-recovery.js";
import { resolveOutcomeTotalTokens } from "../../runtime/usage.js";
import { recordTurnRuntimeEvent } from "../../runtime/turn-utils.js";
import { TOPIC_GIT_CHECKPOINT } from "../../workspace/git-checkpoint.js";
import type { TurnRollbackManager } from "../../workspace/turn-rollback.js";
import {
  buildActorCheckpointSeed,
  isPendingCheckpointSeed,
  mergePreservedLogicalSessionMetadata,
  type PendingCheckpointSeed,
} from "./checkpoint-seed.js";
import {
  WORKFLOW_ESCALATION_BUDGET_EXHAUSTED_PROMPT,
  WORKFLOW_MAX_ESCALATIONS_PER_ASK,
  WORKFLOW_NUDGE_PROMPT,
  buildWorkflowActorIdentityPrompt,
  formatSubmitViolationsPrompt,
} from "./prompts.js";
import { formatInjectedSkillsSection, resolveWorkflowSkills } from "./skills-resolver.js";
import { assertInsideWorkspace, WorkspaceWorldBridge } from "./world.js";

const WORKFLOW_RESUMED_HEADER = "[Workflow Resumed — Original Native Session Restored]";
const WORKFLOW_COMPACT_RETRY_PROMPT =
  "[Retry] The previous prompt produced no response due to an interruption or provider error. Continue directly from the pending task instructions above without repeating completed work.";

const DEFAULT_DISALLOWED_TOOLS: readonly string[] = [
  "CreateWorkflow",
  "StopWorkflow",
  "ResumeWorkflow",
  "AmendWorkflow",
  "plexus_workflow",
  "plexus_team",
];

export interface WorkflowDriverOptions {
  runId: string;
  cwd: string;
  runName?: string;
  ownerHost?: OwnerHostKind;
  ownerLabel?: string;
  parentSessionId?: string;
  journal: SqliteJournalStore;
  sink: WorkflowReportSink;
  bus: EventBus;
  broker: MessageBroker;
  sessions: SessionRegistryStore;
  transcripts?: SessionTranscriptStore;
  turnRollback?: TurnRollbackManager;
  providers: ProviderRegistryStore;
  gateway?: ModelGateway;
  adapters: readonly HarnessAdapter[];
  pools?: ResourcePoolRegistry;
  lanes?: SessionLaneRegistry;
  outbox?: OutboxStore;
  parentModel?: string;
  subagentModel?: string;
  getSubagentModel?: () => string | undefined;
  modelBindings?: Record<string, string>;
  defaultModel?: string;
  fallbackModels?: readonly string[];
  enableCheckpoints?: boolean;
  permissionPolicy?: PermissionPolicy;
  getHandoffPolicy?: () => HandoffPolicy;
  disallowedTools?: readonly string[];
  harnessStateDir?: string;
  runInTransaction?: <T>(fn: () => T) => T;
  onEmitEvent?: (event: RunEvent) => void;
}

interface PendingActorModelSwitch {
  adapter: HarnessAdapter;
  target: ModelTarget;
  canonicalModel: string;
  cleanupOwnedNativeArtifacts?: (
    harnessId: string,
    nativeSessionId: string | undefined,
    plexusOwned: boolean,
  ) => string[];
}

interface AskAttemptState {
  instance: InstanceRef;
  session: SessionRef;
  actor: ActorRef;
  message: AskMessage;
  abortController: AbortController;
  verdictWaiter?: (verdict: SubmitVerdict | { kind: "cancelled" }) => void;
  pendingModelSwitch?: PendingActorModelSwitch;
  pausedOnProvider?: {
    errKind: RuntimeErrorKind;
    error: string;
    stopErr: WorkflowError;
  };
  activeEscalationQid?: string;
  retriedSessionNotFound?: boolean;
  mutated?: boolean;
  settled?: boolean;
}

function waitForAbortSignal(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

function parseCanonicalModelString(
  raw: string,
  knownHarnesses: ReadonlySet<string> = new Set(),
  providers?: ProviderRegistryStore,
): {
  explicitHarness?: HarnessId;
  providerId: string;
  modelId: string;
  effort?: string;
  rawCanonical: string;
} {
  const parsed = parseModelRef(raw, {
    knownHarnessIds: [...knownHarnesses],
    knownProviderIds: providers?.list().map((p) => p.id),
  });
  return {
    ...(parsed.harnessId ? { explicitHarness: parsed.harnessId as HarnessId } : {}),
    providerId: parsed.providerId,
    modelId: parsed.modelId,
    ...(parsed.effort ? { effort: parsed.effort } : {}),
    rawCanonical: parsed.canonical,
  };
}

function toProviderStopReason(
  kind: RuntimeErrorKind,
):
  | "auth"
  | "invalid_request"
  | "not_configured"
  | "model_unavailable"
  | "quota"
  | "session_not_found"
  | "other" {
  switch (kind) {
    case "usage_limit":
      return "quota";
    case "auth":
      return "auth";
    case "unavailable":
      return "model_unavailable";
    case "invalid_request":
      return "invalid_request";
    case "session_not_found":
      return "session_not_found";
    default:
      return "other";
  }
}

export function findProviderProfileByAlias(
  providers: ProviderRegistryStore,
  providerId: string,
): ReturnType<ProviderRegistryStore["get"]> {
  const trimmed = providerId.trim();
  if (!trimmed) return undefined;
  const direct = providers.get(trimmed);
  if (direct) return direct;

  const normalize = (id: string): string => {
    const s = id.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    if (s === "kimi" || s === "kimi-code") return "kimi-code";
    if (s === "minimax" || s === "minimax-mplan") return "minimax";
    return s;
  };
  const targetNorm = normalize(trimmed);
  return providers.list().find((p) => normalize(p.id) === targetNorm);
}

export function validateModelReasoningSupport(input: {
  rawModel: string;
  providers: ProviderRegistryStore;
  knownHarnessIds?: ReadonlySet<string>;
}):
  | { valid: true }
  | { valid: false; message: string; requestedEffort: string; supportedLevels: string[] } {
  const parsed = parseCanonicalModelString(
    input.rawModel,
    input.knownHarnessIds ?? new Set(),
    input.providers,
  );
  if (!parsed.effort || parsed.effort === "off") {
    return { valid: true };
  }
  const profile = findProviderProfileByAlias(input.providers, parsed.providerId);
  if (!profile) {
    return { valid: true };
  }
  const modelEntry = profile.models?.find(
    (m) => m.id === parsed.modelId || `${profile.id}/${m.id}` === parsed.modelId,
  );
  if (!modelEntry) {
    return { valid: true };
  }
  const supported = (modelEntry.reasoningLevels ?? [])
    .map((lvl) => lvl.trim().toLowerCase())
    .filter(Boolean);
  if (supported.length > 0 && supported.includes(parsed.effort)) {
    return { valid: true };
  }
  const message =
    supported.length > 0
      ? `Model "${parsed.providerId}/${parsed.modelId}" does not support reasoning effort "$${parsed.effort}". Supported levels: ${supported.join(", ")}.`
      : `Model "${parsed.providerId}/${parsed.modelId}" has no configured reasoningLevels for "$${parsed.effort}". Declare reasoningEfforts/reasoningLevels or omit "$${parsed.effort}".`;
  return {
    valid: false,
    message,
    requestedEffort: parsed.effort,
    supportedLevels: supported,
  };
}

function getStaticDescriptorForAdapter(adapter: HarnessAdapter): StaticAdapterDescriptor {
  if (adapter.staticDescriptor) {
    return adapter.staticDescriptor();
  }
  const harnessId = adapter.runtime.harnessId;
  return {
    harnessId,
    enabled: true,
    ownedModelPrefixes: [harnessId],
    ownsModel: (target) => adapter.runtime.ownsModel(target),
  };
}

/**
 * Pure synchronous, zero-I/O, zero-probe model resolution used by `resume()` / `amend()`
 * preflight to validate syntax, registered owning adapters, and `$effort` reasoning levels
 * without calling `adapter.capabilities()` or `adapter.runtime.isAvailable()`.
 */
export function resolveOwningAdapterStatic(input: {
  candidateModel?: string;
  adapters: readonly HarnessAdapter[];
  providers: ProviderRegistryStore;
  pinnedModel?: string;
}): {
  adapter: HarnessAdapter;
  target: ModelTarget;
  canonicalModel: string;
} {
  const raw = input.candidateModel?.trim();
  if (!raw) {
    throw new WorkflowError("ProviderStop", "No model resolved for workflow subagent", {
      providerStop: {
        kind: "model_unavailable",
        reason: "model_unavailable",
      },
    });
  }

  const adapterDescs = input.adapters.map((adapter) => ({
    adapter,
    desc: getStaticDescriptorForAdapter(adapter),
  }));
  const knownHarnessIds = new Set<string>(adapterDescs.map((a) => a.desc.harnessId));

  const parsed = parseCanonicalModelString(raw, knownHarnessIds, input.providers);
  const reasoningCheck = validateModelReasoningSupport({
    rawModel: raw,
    providers: input.providers,
    knownHarnessIds,
  });
  if (!reasoningCheck.valid) {
    throw new WorkflowError("ProviderStop", reasoningCheck.message, {
      providerStop: {
        kind: "model_unavailable",
        reason: "model_unavailable",
        providerId: parsed.providerId,
        modelId: parsed.modelId,
      },
    });
  }

  const providerProfile = findProviderProfileByAlias(input.providers, parsed.providerId);
  const resolvedModel = resolveProviderModelConfig(providerProfile, parsed.modelId);
  const resolvedThinking: ModelTarget["thinking"] | undefined =
    parsed.effort === "off"
      ? { mode: "none" }
      : parsed.effort
        ? { mode: "effort", effort: parsed.effort }
        : providerProfile?.thinking;

  let matchedAdapter: HarnessAdapter | undefined;
  let candidateTarget: ModelTarget | undefined;

  const buildCandidateTarget = (capsHarnessId: HarnessId): ModelTarget => ({
    harnessId: capsHarnessId,
    providerId: parsed.providerId,
    modelId: parsed.modelId,
    ...(resolvedThinking ? { thinking: resolvedThinking } : {}),
    ...(resolvedModel?.maxOutputTokens !== undefined
      ? { maxOutputTokens: resolvedModel.maxOutputTokens }
      : {}),
    ...(resolvedModel?.contextWindow !== undefined
      ? { contextWindow: resolvedModel.contextWindow }
      : {}),
    ...(resolvedModel ? { vision: resolvedModel.vision } : {}),
    ...(resolvedModel ? { inputModalities: resolvedModel.inputModalities } : {}),
    ...(resolvedModel ? { capabilities: resolvedModel.capabilities } : {}),
  });

  if (parsed.explicitHarness !== undefined) {
    const explicitEntry = adapterDescs.find(({ desc }) => desc.harnessId === parsed.explicitHarness);
    if (explicitEntry) {
      const target = buildCandidateTarget(explicitEntry.desc.harnessId);
      if (explicitEntry.desc.ownsModel(target)) {
        matchedAdapter = explicitEntry.adapter;
        candidateTarget = target;
      } else {
        throw new WorkflowError(
          "ProviderStop",
          `Owning adapter "${explicitEntry.desc.harnessId}" rejected model "${raw}"`,
          {
            providerStop: {
              kind: "model_unavailable",
              reason: "model_unavailable",
              providerId: parsed.providerId,
              modelId: parsed.modelId,
            },
          },
        );
      }
    }
  } else {
    for (const { adapter, desc } of adapterDescs) {
      const ownsPrefix = desc.ownedModelPrefixes.some((prefix) => {
        const normalized = prefix.replace(/\/+$/, "");
        return (
          Boolean(normalized) &&
          (raw === normalized || raw.startsWith(`${normalized}/`) || parsed.providerId === normalized)
        );
      });
      if (ownsPrefix) {
        const target = buildCandidateTarget(desc.harnessId);
        if (desc.ownsModel(target)) {
          matchedAdapter = adapter;
          candidateTarget = target;
          break;
        }
        throw new WorkflowError(
          "ProviderStop",
          `Owning adapter "${desc.harnessId}" rejected model "${raw}"`,
          {
            providerStop: {
              kind: "model_unavailable",
              reason: "model_unavailable",
              providerId: parsed.providerId,
              modelId: parsed.modelId,
            },
          },
        );
      }
    }
  }

  if (!matchedAdapter) {
    if (parsed.explicitHarness !== undefined) {
      throw new WorkflowError(
        "ProviderStop",
        `No registered runtime adapter owns model "${raw}". Configure an Agent Harness in Models & Runtimes.`,
        {
          providerStop: {
            kind: "model_unavailable",
            reason: "model_unavailable",
            providerId: parsed.providerId,
            modelId: parsed.modelId,
          },
        },
      );
    }
    for (const { adapter, desc } of adapterDescs) {
      const probeTarget: ModelTarget = {
        ...buildCandidateTarget(desc.harnessId),
      };
      if (desc.ownsModel(probeTarget)) {
        matchedAdapter = adapter;
        candidateTarget = probeTarget;
        break;
      }
    }
  }

  if (!matchedAdapter || !candidateTarget) {
    throw new WorkflowError(
      "ProviderStop",
      `No registered runtime adapter owns model "${raw}". Configure an Agent Harness in Models & Runtimes.`,
      {
        providerStop: {
          kind: "model_unavailable",
          reason: "model_unavailable",
          providerId: parsed.providerId,
          modelId: parsed.modelId,
        },
      },
    );
  }

  const effortTag = parsed.effort ? `$${parsed.effort}` : "";
  const canonicalModel = `${candidateTarget.harnessId}:${candidateTarget.providerId}/${candidateTarget.modelId}${effortTag}`;
  if (input.pinnedModel) {
    const normalizedPin = input.pinnedModel.includes(":")
      ? input.pinnedModel
      : `${candidateTarget.harnessId}:${input.pinnedModel}`;
    if (normalizedPin !== canonicalModel && input.pinnedModel !== raw) {
      throw new WorkflowError(
        "ProviderStop",
        `Model pin mismatch on resume: expected "${input.pinnedModel}", got "${canonicalModel}"`,
        {
          providerStop: {
            kind: "model_unavailable",
            reason: "model_unavailable",
            providerId: parsed.providerId,
            modelId: parsed.modelId,
          },
        },
      );
    }
  }

  return { adapter: matchedAdapter, target: candidateTarget, canonicalModel };
}

export async function resolveOwningAdapterAndTarget(input: {
  candidateModel?: string;
  adapters: readonly HarnessAdapter[];
  providers: ProviderRegistryStore;
  pinnedModel?: string;
}): Promise<{
  adapter: HarnessAdapter;
  target: ModelTarget;
  canonicalModel: string;
}> {
  // Single source of truth: resolve owning adapter synchronously via staticDescriptor() without
  // probing unrelated adapters, then verify live availability strictly on the matched adapter.
  const resolved = resolveOwningAdapterStatic(input);
  const available = await resolved.adapter.runtime.isAvailable();
  if (!available) {
    throw new WorkflowError(
      "ProviderStop",
      `Runtime adapter "${resolved.adapter.runtime.harnessId}" for model "${input.candidateModel?.trim() ?? resolved.canonicalModel}" is currently unavailable`,
      {
        providerStop: {
          kind: "model_unavailable",
          reason: "model_unavailable",
          providerId: resolved.target.providerId,
          modelId: resolved.target.modelId,
        },
      },
    );
  }
  return resolved;
}

/**
 * Plexus implementation of {@link WorkflowDriver} enforcing model-to-runtime
 * sovereignty across registered external Agent Harnesses, repair<=3 / nudge<=1,
 * escalate pause/resume, live EventBus push, and messageBoundary capture.
 */
interface DriverSessionEntry {
  adapter: HarnessAdapter;
  actor: ActorRef;
  actorName?: string;
  actorSystemPrompt: string;
  actorSkills?: string[];
  seed?: ActorSessionSeed;
  canonicalModel: string;
  resolvedTarget: ModelTarget;
  runtimeSessionId: string;
  triedModels: Set<string>;
  recentMessages: HandoffMessage[];
  messageCount: number;
  completedTurns: number;
  resumedNativeSession?: boolean;
  runtimeGeneration: number;
  fullPromptSentInRuntimeGen?: number;
  needsRuntimeReacquire?: boolean;
  pendingIdleSwitchPromise?: Promise<void>;
}

export class PlexusWorkflowDriver implements WorkflowDriver {
  readonly journal: JournalStorePort;
  private readonly worldBridge: WorkspaceWorldBridge;
  private readonly sessionAdapters = new Map<string, DriverSessionEntry>();
  private readonly activeAsks = new Map<string, AskAttemptState>();
  private readonly sessionHistoryCounts = new Map<string, number>();
  private pendingEnsures = 0;
  private providerDrainTimer: ReturnType<typeof setTimeout> | undefined;
  private disposing = false;
  private currentOwnerHost?: OwnerHostKind;
  private currentParentSessionId?: string;
  private currentOwnerLabel?: string;

  constructor(private readonly opts: WorkflowDriverOptions) {
    this.journal = opts.journal;
    this.worldBridge = new WorkspaceWorldBridge(opts.cwd);
    this.currentOwnerHost = opts.ownerHost;
    this.currentParentSessionId = opts.parentSessionId;
    this.currentOwnerLabel = opts.ownerLabel;
  }

  /** Hot-updates live owning host/session after `rebindOwner()` commits so subsequent events & escalations route to the new lead. */
  setOwner(owner: { host: OwnerHostKind; sessionId: string; label?: string }): void {
    this.currentOwnerHost = owner.host;
    this.currentParentSessionId = owner.sessionId;
    this.currentOwnerLabel = owner.label;
  }

  private hasOtherActiveWork(exclude?: AskAttemptState): boolean {
    if (this.pendingEnsures > 0) return true;
    for (const attempt of this.activeAsks.values()) {
      if (attempt !== exclude && !attempt.settled && !attempt.pausedOnProvider) {
        return true;
      }
    }
    return false;
  }

  private dismissActiveEscalation(state: AskAttemptState, reason: string): void {
    const qid = state.activeEscalationQid;
    if (!qid) return;
    state.activeEscalationQid = undefined;
    try {
      this.opts.broker.cancelEscalation(qid, reason);
    } catch {
      // Ignore already-resolved escalation.
    }
    this.emit({ type: "escalation-resolved", qid, answer: reason });
  }

  private drainAllPausedToStopRun(stopErr: WorkflowError, exclude?: AskAttemptState): void {
    if (this.providerDrainTimer) {
      clearTimeout(this.providerDrainTimer);
      this.providerDrainTimer = undefined;
    }
    for (const attempt of this.activeAsks.values()) {
      if (attempt !== exclude && attempt.pausedOnProvider) {
        attempt.pausedOnProvider = undefined;
        attempt.settled = true;
        attempt.abortController.abort();
        this.dismissActiveEscalation(
          attempt,
          "All sibling tasks finished; workflow paused on provider error",
        );
      }
    }
    this.opts.sink.stopRun(stopErr);
  }

  private scheduleProviderDrainCheck(delayMs = 250): void {
    if (this.disposing) return;
    const paused = [...this.activeAsks.values()].filter(
      (attempt) => !attempt.settled && attempt.pausedOnProvider,
    );
    if (paused.length === 0 || this.hasOtherActiveWork()) {
      if (this.providerDrainTimer) {
        clearTimeout(this.providerDrainTimer);
        this.providerDrainTimer = undefined;
      }
      return;
    }
    if (this.providerDrainTimer) {
      clearTimeout(this.providerDrainTimer);
    }
    this.providerDrainTimer = setTimeout(() => {
      this.providerDrainTimer = undefined;
      if (this.disposing || this.hasOtherActiveWork()) return;
      const first = [...this.activeAsks.values()].find(
        (attempt) => !attempt.settled && attempt.pausedOnProvider,
      );
      if (!first?.pausedOnProvider) return;
      this.drainAllPausedToStopRun(first.pausedOnProvider.stopErr);
    }, delayMs);
    this.providerDrainTimer.unref?.();
  }

  emit(event: RunEvent): void {
    this.opts.onEmitEvent?.(event);
    this.opts.bus.publish({
      scope: `run:${this.opts.runId}`,
      type: `workflow.${event.type}`,
      payload: {
        runId: this.opts.runId,
        ...(this.opts.runName ? { runName: this.opts.runName } : {}),
        ...(this.currentOwnerHost ? { ownerHost: this.currentOwnerHost } : {}),
        ...(this.currentParentSessionId ? { parentSessionId: this.currentParentSessionId } : {}),
        ...(event.type === "hole-reached" ? { siteId: event.instance.siteId } : {}),
        event,
      },
    });
  }

  /**
   * Resolves the effective model candidate and fail-loud pin for a subagent session:
   * 1. `ownActorPin` (`dwf_actor.resolved_model` already persisted on THIS run: crash-resume or explicit `switchActorModel`)
   * 2. Explicit `persona.model` from THIS run's script (via `modelBindings`)
   * 3. Explicit run-level `subagentModel` (launch / amend / live settings override)
   * 4. Inherited `seed.resolvedModel` pin from predecessor lineage (ONLY when none of 1–3 are set)
   * 5. Parent / default session model fallback
   */
  private resolveActorModelSelection(
    persona: PersonaSpec,
    ownActorPin: string | undefined,
    seedPin: string | undefined,
  ): { candidate: string | undefined; pinnedModel: string | undefined } {
    const explicitPersonaModel = persona.model
      ? (this.opts.modelBindings?.[persona.model] ?? persona.model)
      : undefined;
    const explicitRunSubagentModel = this.opts.getSubagentModel
      ? this.opts.getSubagentModel()
      : this.opts.subagentModel;
    const inheritedSeedPin =
      !ownActorPin && !explicitPersonaModel && !explicitRunSubagentModel ? seedPin : undefined;

    const pinnedModel = ownActorPin ?? inheritedSeedPin;
    const candidate =
      ownActorPin ??
      explicitPersonaModel ??
      explicitRunSubagentModel ??
      inheritedSeedPin ??
      this.opts.parentModel ??
      this.opts.defaultModel;
    return { candidate, pinnedModel };
  }

  /**
   * Single source of truth for whether an actor has settled history that must be preserved.
   * Counts ONLY journal `completed` asks for `(actor.siteId, actor.ordinal)` plus valid
   * predecessor `ActorSessionSeed.messageCount > 0`. Cancelled/failed/running asks never count.
   */
  private inspectActorSettledHistory(
    actor: ActorRef,
    seed?: ActorSessionSeed,
  ): {
    hasSettledHistory: boolean;
    settledAskCount: number;
    seededMessageCount: number;
    consumedBoundary?: number;
  } {
    const settledAsks = this.opts.journal
      .listNodes(this.opts.runId, { kinds: ["ask"], withResult: false })
      .filter(
        (n) =>
          n.actorSiteId === actor.siteId &&
          n.actorOrdinal === actor.ordinal &&
          n.status === "completed",
      );
    const settledAskCount = settledAsks.length;
    const seededMessageCount =
      seed && Number.isSafeInteger(seed.messageCount) && seed.messageCount > 0
        ? seed.messageCount
        : 0;

    let consumedBoundary: number | undefined = seededMessageCount > 0 ? seededMessageCount : undefined;
    for (const node of settledAsks) {
      if (
        typeof node.messageBoundary === "number" &&
        Number.isSafeInteger(node.messageBoundary) &&
        node.messageBoundary > 0
      ) {
        consumedBoundary =
          consumedBoundary === undefined
            ? node.messageBoundary
            : Math.max(consumedBoundary, node.messageBoundary);
      }
    }

    return {
      hasSettledHistory: settledAskCount > 0 || seededMessageCount > 0,
      settledAskCount,
      seededMessageCount,
      ...(consumedBoundary !== undefined ? { consumedBoundary } : {}),
    };
  }

  private makeSessionNotFoundStop(
    actor: ActorRef,
    actorName: string | undefined,
    canonicalModel: string,
    modelId: string | undefined,
    message: string,
    opts?: { sessionId?: string; nativeSessionId?: string; rawMessage?: string },
  ): WorkflowError {
    return new WorkflowError("ProviderStop", message, {
      providerStop: {
        kind: "session_not_found",
        reason: "session_not_found",
        providerId: canonicalModel,
        ...(modelId ? { modelId } : {}),
        subagent: refToString(actor),
        ...(actorName ? { subagentName: actorName } : {}),
        ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
        ...(opts?.nativeSessionId ? { nativeSessionId: opts.nativeSessionId } : {}),
        stopToken: randomUUID(),
        ...(opts?.rawMessage ? { rawMessage: opts.rawMessage.slice(0, 600) } : {}),
      },
    });
  }

  private appendStaleNativeResetNotice(
    sessionId: string,
    previousNativeSessionId: string | undefined,
    reason: string,
    turnIndex?: number,
  ): void {
    this.opts.transcripts?.append(
      {
        sessionId,
        ...(turnIndex !== undefined ? { turnIndex } : {}),
        timestamp: Date.now(),
        kind: "system_notice",
        code: "session_reset_stale_native",
        message: previousNativeSessionId
          ? `Cleared stale native session "${previousNativeSessionId}" (${reason}) and spawned a fresh runtime session.`
          : `Spawned a fresh runtime session after stale native state (${reason}).`,
        metadata: {
          reason,
          ...(previousNativeSessionId ? { previousNativeSessionId } : {}),
        },
      },
      { scopeId: `run:${this.opts.runId}` },
    );
  }

  /**
   * Unified actor runtime session acquisition state machine shared by BOTH
   * `createActorSession()` and `rebuildActorRuntimeSession()`, enforcing States 1–4
   * and Sources A1/A2/A3/B without dual-path drift.
   */
  private async acquireActorRuntimeSession(params: {
    actor: ActorRef;
    actorName?: string;
    actorSystemPrompt: string;
    adapter: HarnessAdapter;
    target: ModelTarget;
    canonicalModel: string;
    seed?: ActorSessionSeed;
    mode: "create" | "rebuild";
    explicitSessionId?: string;
    forceResetStaleWhenUnsettled?: boolean;
    inFlightSessionNotFound?: boolean;
    turnIndex?: number;
  }): Promise<{
    spawned: SessionRecord;
    resumedNativeSession: boolean;
    extraMetadata?: Record<string, unknown>;
    plexusOwnedNativeSession: boolean;
  }> {
    const {
      actor,
      actorName,
      actorSystemPrompt,
      adapter,
      target,
      canonicalModel,
      seed,
      explicitSessionId,
    } = params;
    const effectivePermission =
      this.opts.permissionPolicy === "full-auto" ? "workspace-exec" : "workspace-write";
    const actorRecord = this.opts.journal.getActor(this.opts.runId, actor.siteId, actor.ordinal);
    const existingDriverSession = this.opts.journal.getDriverSession(
      this.opts.runId,
      actor.siteId,
      actor.ordinal,
    );
    const pendingAuth = this.opts.journal.getPendingActorResetAuthorization(
      this.opts.runId,
      actor.siteId,
      actor.ordinal,
    );
    const freshRunSessionId = `wf_${this.opts.runId}_${actor.siteId.replace(/[^a-zA-Z0-9_-]/g, "_")}_${actor.ordinal}`;
    const candidateSessionId =
      explicitSessionId ??
      pendingAuth?.sessionId ??
      existingDriverSession?.sessionId ??
      actorRecord?.sessionId ??
      freshRunSessionId;

    const isOwnDriverSession = Boolean(
      existingDriverSession ||
        (actorRecord?.sessionId && actorRecord.sessionId.startsWith(`wf_${this.opts.runId}_`)),
    );
    const persistedWithMeta = this.opts.sessions.getWithMetadata(candidateSessionId);
    const persistedSession = persistedWithMeta?.session;
    const persistedMeta = persistedWithMeta?.metadata;
    const pendingSeed = isPendingCheckpointSeed(persistedMeta?.pendingCheckpointSeed)
      ? persistedMeta.pendingCheckpointSeed
      : undefined;
    const history = this.inspectActorSettledHistory(actor, seed);

    const spawnFresh = async (sessionId: string): Promise<SessionRecord> =>
      adapter.runtime.spawnSession({
        sessionId,
        cwd: this.opts.cwd,
        modelTarget: target,
        systemPrompt: actorSystemPrompt,
        permission: effectivePermission,
        ...(this.opts.permissionPolicy ? { permissionPolicy: this.opts.permissionPolicy } : {}),
        disallowedTools: [...DEFAULT_DISALLOWED_TOOLS, ...(this.opts.disallowedTools ?? [])],
        parentSessionId: this.opts.runId,
        role: actorName,
      });

    const tryResume = async (
      sessionId: string,
      session: SessionRecord,
      meta: Record<string, unknown> | undefined,
    ): Promise<
      | { ok: true; spawned: SessionRecord }
      | { ok: false; kind: RuntimeErrorKind; message: string; code?: string }
    > => {
      if (!session.nativeSessionId) {
        return {
          ok: false,
          kind: "session_not_found",
          message: `Persisted session "${sessionId}" has no nativeSessionId`,
        };
      }
      if (!adapter.runtime.resumeSession) {
        return {
          ok: false,
          kind: "session_not_found",
          code: "session_resume_unsupported",
          message: `Harness "${adapter.runtime.harnessId}" does not support resuming persisted native session "${session.nativeSessionId}"`,
        };
      }
      const isAntigravityHarness =
        adapter.runtime.harnessId === "antigravity" ||
        adapter.runtime.harnessId.startsWith("antigravity-");
      const isPlexusOwned = meta?.plexusOwnedNativeSession === true;
      const nativeIsolatedOnly = isAntigravityHarness && isPlexusOwned;
      const callResume = () =>
        adapter.runtime.resumeSession!({
          sessionId,
          nativeSessionId: session.nativeSessionId!,
          cwd: this.opts.cwd,
          modelTarget: target,
          permission: effectivePermission,
          ...(this.opts.permissionPolicy ? { permissionPolicy: this.opts.permissionPolicy } : {}),
          parentSessionId: this.opts.runId,
          role: actorName,
          ...(nativeIsolatedOnly ? { nativeIsolatedOnly: true } : {}),
        });

      // When triggered by an in-flight `sendTurn()` `session_not_found`, a lazy adapter's
      // `resumeSession()` may not inspect disk until the next turn. Attempt eligible
      // Antigravity legacy migration FIRST; if no new migration occurs, do not re-enter
      // with a known-dead handle.
      if (params.inFlightSessionNotFound) {
        if (nativeIsolatedOnly && this.opts.harnessStateDir) {
          const migrated = await tryMigrateLegacyAntigravityOwnedSession({
            nativeSessionId: session.nativeSessionId,
            plexusOwnedNativeSession: true,
            harnessStateDir: this.opts.harnessStateDir,
            harnessId: adapter.runtime.harnessId,
          });
          if (migrated.migrated) {
            try {
              const retried = await callResume();
              return {
                ok: true,
                spawned: {
                  ...retried,
                  nativeSessionId: retried.nativeSessionId ?? session.nativeSessionId,
                  createdAt: session.createdAt,
                },
              };
            } catch (retryErr) {
              const retryClassified = classifyRuntimeError(retryErr);
              return {
                ok: false,
                kind: retryClassified.kind,
                message: retryClassified.message,
                ...(retryClassified.code ? { code: retryClassified.code } : {}),
              };
            }
          }
        }
        return {
          ok: false,
          kind: "session_not_found",
          message: `In-flight turn reported missing native session "${session.nativeSessionId}" on "${adapter.runtime.harnessId}" and no lossless legacy migration was available`,
        };
      }

      try {
        const resumed = await callResume();
        return {
          ok: true,
          spawned: {
            ...resumed,
            nativeSessionId: resumed.nativeSessionId ?? session.nativeSessionId,
            createdAt: session.createdAt,
          },
        };
      } catch (resumeErr) {
        const classified = classifyRuntimeError(resumeErr);
        const resumeUnsupported = isSessionResumeUnsupportedError(resumeErr);
        if (
          classified.kind === "session_not_found" &&
          !resumeUnsupported &&
          nativeIsolatedOnly &&
          this.opts.harnessStateDir
        ) {
          const migrated = await tryMigrateLegacyAntigravityOwnedSession({
            nativeSessionId: session.nativeSessionId,
            plexusOwnedNativeSession: true,
            harnessStateDir: this.opts.harnessStateDir,
            harnessId: adapter.runtime.harnessId,
          });
          if (migrated.migrated) {
            try {
              const retried = await callResume();
              return {
                ok: true,
                spawned: {
                  ...retried,
                  nativeSessionId: retried.nativeSessionId ?? session.nativeSessionId,
                  createdAt: session.createdAt,
                },
              };
            } catch (retryErr) {
              const retryClassified = classifyRuntimeError(retryErr);
              return {
                ok: false,
                kind: retryClassified.kind,
                message: retryClassified.message,
                ...(retryClassified.code ? { code: retryClassified.code } : {}),
              };
            }
          }
        }
        return {
          ok: false,
          kind: classified.kind,
          message: classified.message,
          ...(resumeUnsupported
            ? { code: "session_resume_unsupported" }
            : classified.code
              ? { code: classified.code }
              : {}),
        };
      }
    };

    const makeTransientStop = (
      kind: RuntimeErrorKind,
      message: string,
      sessionId: string,
      nativeSessionId?: string,
    ): WorkflowError => {
      const normalizedKind: RuntimeErrorKind = kind === "fatal" ? "unavailable" : kind;
      return new WorkflowError("ProviderStop", message, {
        providerStop: {
          kind: toProviderStopReason(normalizedKind),
          reason: normalizedKind,
          providerId: canonicalModel,
          modelId: target.modelId,
          subagent: refToString(actor),
          ...(actorName ? { subagentName: actorName } : {}),
          sessionId,
          ...(nativeSessionId ? { nativeSessionId } : {}),
          rawMessage: message.slice(0, 600),
        },
      });
    };

    // Priority 0 (R7-02 / R8-02): A durable `session-reset-authorized` event that has NOT yet
    // been paired with `session-reset-applied` overrides automatic A1/A2/A3 initialization.
    // If its logical session or matching checkpoint seed was deleted/corrupted, fail loud with
    // `session_not_found` instead of silently bypassing explicit checkpoint recovery.
    if (pendingAuth) {
      const seedMatchesAuth = Boolean(
        persistedSession &&
          pendingSeed &&
          pendingSeed.checkpointDigest === pendingAuth.checkpointDigest &&
          (!pendingSeed.stopToken || pendingSeed.stopToken === pendingAuth.stopToken),
      );
      if (!seedMatchesAuth) {
        throw this.makeSessionNotFoundStop(
          actor,
          actorName,
          canonicalModel,
          target.modelId,
          `Authorized checkpoint reset for actor "${actorName ?? actor.siteId}" is missing its logical session or checkpoint seed (expected session "${pendingAuth.sessionId}"). Re-authorize checkpoint reset to continue.`,
          {
            sessionId: pendingAuth.sessionId,
            nativeSessionId: persistedSession?.nativeSessionId,
          },
        );
      }
    }

    // State 1 & State 2: Authorized `pendingCheckpointSeed` present on `persistedSession`.
    if (persistedSession && pendingSeed) {
      if (!persistedSession.nativeSessionId) {
        const spawned = await spawnFresh(candidateSessionId);
        return {
          spawned,
          resumedNativeSession: false,
          plexusOwnedNativeSession: true,
          extraMetadata: { pendingCheckpointSeed: pendingSeed },
        };
      }
      if (
        params.inFlightSessionNotFound === true ||
        persistedSession.harnessId !== adapter.runtime.harnessId
      ) {
        this.opts.sessions.clearNativeSession(candidateSessionId);
        this.appendStaleNativeResetNotice(
          candidateSessionId,
          persistedSession.nativeSessionId,
          params.inFlightSessionNotFound === true
            ? "pending_checkpoint_inflight_native_missing"
            : "pending_checkpoint_harness_changed",
          params.turnIndex,
        );
        const spawned = await spawnFresh(candidateSessionId);
        return {
          spawned,
          resumedNativeSession: false,
          plexusOwnedNativeSession: true,
          extraMetadata: { pendingCheckpointSeed: pendingSeed },
        };
      }
      const res = await tryResume(candidateSessionId, persistedSession, persistedMeta);
      if (res.ok) {
        return {
          spawned: res.spawned,
          resumedNativeSession: true,
          plexusOwnedNativeSession: persistedMeta?.plexusOwnedNativeSession === true,
          extraMetadata: { pendingCheckpointSeed: pendingSeed },
        };
      }
      if (res.kind === "session_not_found") {
        // Checkpoint has not been consumed yet, so re-spawning loses zero new work.
        this.opts.sessions.clearNativeSession(candidateSessionId);
        this.appendStaleNativeResetNotice(
          candidateSessionId,
          persistedSession.nativeSessionId,
          "pending_checkpoint_native_missing",
          params.turnIndex,
        );
        const spawned = await spawnFresh(candidateSessionId);
        return {
          spawned,
          resumedNativeSession: false,
          plexusOwnedNativeSession: true,
          extraMetadata: { pendingCheckpointSeed: pendingSeed },
        };
      }
      throw makeTransientStop(
        res.kind,
        `Failed to resume native session "${persistedSession.nativeSessionId}" on "${adapter.runtime.harnessId}": ${res.message}. Original session preserved.`,
        candidateSessionId,
        persistedSession.nativeSessionId,
      );
    }

    // State 3: No settled history (`!history.hasSettledHistory`) — auto-clear stale
    // `cancelled`/`failed` sessions, harness changes, forced resets, or missing resume
    // capability; for paused (`waiting`/`idle`) sessions try lossless resume first and
    // auto-clear cleanly on `session_not_found` / dynamic `session_resume_unsupported`.
    if (!history.hasSettledHistory) {
      if (persistedSession?.nativeSessionId) {
        const shouldAutoClear =
          params.forceResetStaleWhenUnsettled === true ||
          params.inFlightSessionNotFound === true ||
          persistedSession.status === "cancelled" ||
          persistedSession.status === "failed" ||
          persistedSession.harnessId !== adapter.runtime.harnessId ||
          !adapter.runtime.resumeSession;
        if (shouldAutoClear) {
          this.opts.sessions.clearNativeSession(candidateSessionId);
          this.appendStaleNativeResetNotice(
            candidateSessionId,
            persistedSession.nativeSessionId,
            params.forceResetStaleWhenUnsettled || params.inFlightSessionNotFound
              ? "session_not_found"
              : persistedSession.status === "cancelled"
                ? "cancelled_unsettled"
                : persistedSession.status === "failed"
                  ? "failed_unsettled"
                  : persistedSession.harnessId !== adapter.runtime.harnessId
                    ? "harness_changed"
                    : "resume_unsupported",
            params.turnIndex,
          );
          const spawned = await spawnFresh(candidateSessionId);
          return {
            spawned,
            resumedNativeSession: false,
            plexusOwnedNativeSession: true,
          };
        }
        const res = await tryResume(candidateSessionId, persistedSession, persistedMeta);
        if (res.ok) {
          return {
            spawned: res.spawned,
            resumedNativeSession: true,
            plexusOwnedNativeSession: persistedMeta?.plexusOwnedNativeSession === true,
          };
        }
        if (res.kind === "session_not_found") {
          this.opts.sessions.clearNativeSession(candidateSessionId);
          this.appendStaleNativeResetNotice(
            candidateSessionId,
            persistedSession.nativeSessionId,
            res.code === "session_resume_unsupported" ? "resume_unsupported" : "session_not_found",
            params.turnIndex,
          );
          const spawned = await spawnFresh(candidateSessionId);
          return {
            spawned,
            resumedNativeSession: false,
            plexusOwnedNativeSession: true,
          };
        }
        throw makeTransientStop(
          res.kind,
          `Failed to resume native session "${persistedSession.nativeSessionId}" on "${adapter.runtime.harnessId}": ${res.message}. Original session preserved.`,
          candidateSessionId,
          persistedSession.nativeSessionId,
        );
      }
      const spawned = await spawnFresh(candidateSessionId);
      return {
        spawned,
        resumedNativeSession: false,
        plexusOwnedNativeSession: true,
      };
    }

    // State 4: Actor HAS settled history (`history.hasSettledHistory === true`).
    if (!isOwnDriverSession) {
      // Source A1: Amend-resume with active predecessor seed and no own/transferred session yet.
      // Per WorkflowDriver contract, idempotently copy the strictly bounded predecessor prefix
      // `[0, expectedTurns)` into `freshRunSessionId`, attempt exact native fork when same-harness
      // & exact-prefix-matched, and otherwise attach a bounded recovery checkpoint seed so the
      // new harness's first prompt genuinely inherits the settled prefix without suffix leakage.
      if (!persistedSession && seed !== undefined) {
        const integrity = this.opts.transcripts?.verifyTranscriptPrefixIntegrity(
          seed.sourceSessionId,
          seed.messageCount,
        );
        if (
          this.opts.transcripts &&
          integrity?.prefixAnchorIntact &&
          integrity.expectedTurns !== undefined &&
          integrity.expectedTurns > 0 &&
          this.opts.transcripts.list(freshRunSessionId, { limit: 1 }).length === 0
        ) {
          this.opts.transcripts.copyTranscript(seed.sourceSessionId, freshRunSessionId, {
            upToTurnIndex: integrity.expectedTurns - 1,
            scopeId: `run:${this.opts.runId}`,
            publish: false,
          });
        }

        const sourceSession = this.opts.sessions.get(seed.sourceSessionId);
        const canTryNativeFork = Boolean(
          sourceSession &&
            sourceSession.harnessId === adapter.runtime.harnessId &&
            sourceSession.nativeSessionId &&
            integrity?.exactPrefixBoundaryMatches &&
            adapter.runtime.forkSession,
        );
        if (canTryNativeFork && sourceSession?.nativeSessionId && adapter.runtime.forkSession) {
          try {
            const forked = await adapter.runtime.forkSession({
              sourceSessionId: seed.sourceSessionId,
              sourceNativeSessionId: sourceSession.nativeSessionId,
              newSessionId: freshRunSessionId,
              cwd: this.opts.cwd,
              modelTarget: target,
              permission: effectivePermission,
              ...(this.opts.permissionPolicy ? { permissionPolicy: this.opts.permissionPolicy } : {}),
              parentSessionId: this.opts.runId,
              role: actorName,
            });
            return {
              spawned: forked,
              resumedNativeSession: true,
              plexusOwnedNativeSession: true,
            };
          } catch {
            // Fall through cleanly to bounded recovery checkpoint seed + fresh spawn.
          }
        }

        const built = buildActorCheckpointSeed({
          journal: this.opts.journal,
          transcripts: this.opts.transcripts,
          runId: this.opts.runId,
          actor,
          actorName,
          sourceSessionId: seed.sourceSessionId,
          allowTranscriptSlice: Boolean(integrity?.prefixAnchorIntact),
          maxTurnIndexExclusive: integrity?.expectedTurns,
        });
        if (!built.ok) {
          throw this.makeSessionNotFoundStop(
            actor,
            actorName,
            canonicalModel,
            target.modelId,
            `Actor "${actorName ?? actor.siteId}" has ${built.totalSettledAsks} settled ask(s) from predecessor seed "${seed.sourceSessionId}", but zero result digests and zero verified transcript turns are available to seed the new session.`,
            { sessionId: freshRunSessionId },
          );
        }
        const spawned = await spawnFresh(freshRunSessionId);
        return {
          spawned,
          resumedNativeSession: false,
          plexusOwnedNativeSession: true,
          ...(built.hasPayload ? { extraMetadata: { pendingCheckpointSeed: built.seed } } : {}),
        };
      }

      // Source A2: Settled history exists, no persisted session, and predecessor seed absent
      // (e.g., predecessor deleted without transferring session). Build bounded partial checkpoint.
      if (!persistedSession && seed === undefined) {
        const built = buildActorCheckpointSeed({
          journal: this.opts.journal,
          runId: this.opts.runId,
          actor,
          actorName,
          allowTranscriptSlice: false,
        });
        if (!built.ok) {
          throw this.makeSessionNotFoundStop(
            actor,
            actorName,
            canonicalModel,
            target.modelId,
            `Actor "${actorName ?? actor.siteId}" has ${built.totalSettledAsks} settled ask(s), but its original session was removed and no checkpoint evidence is available.`,
            { sessionId: freshRunSessionId },
          );
        }
        const spawned = await spawnFresh(freshRunSessionId);
        return {
          spawned,
          resumedNativeSession: false,
          plexusOwnedNativeSession: true,
          extraMetadata: { pendingCheckpointSeed: built.seed },
        };
      }

      // Source A3: Inherited / transferred `persistedSession` without an own `dwf_driver_session`.
      if (persistedSession) {
        const isCrossRun = persistedWithMeta?.scopeId !== `run:${this.opts.runId}`;
        const isCrossHarness = persistedSession.harnessId !== adapter.runtime.harnessId;
        const integrity = this.opts.transcripts?.verifyTranscriptPrefixIntegrity(
          persistedSession.sessionId,
          history.consumedBoundary,
        );
        const canInPlaceResume =
          !isCrossRun && !isCrossHarness && Boolean(integrity?.exactPrefixBoundaryMatches);

        if (!canInPlaceResume) {
          // NEVER mutate or overwrite an inherited/cross-run/cross-harness/divergent-suffix session!
          const targetSessionId =
            freshRunSessionId !== persistedSession.sessionId
              ? freshRunSessionId
              : `${freshRunSessionId}_ckpt`;
          const built = buildActorCheckpointSeed({
            journal: this.opts.journal,
            transcripts: this.opts.transcripts,
            runId: this.opts.runId,
            actor,
            actorName,
            sourceSessionId: persistedSession.sessionId,
            allowTranscriptSlice: Boolean(integrity?.prefixAnchorIntact),
            maxTurnIndexExclusive: integrity?.expectedTurns,
          });
          if (!built.ok) {
            throw this.makeSessionNotFoundStop(
              actor,
              actorName,
              canonicalModel,
              target.modelId,
              `Inherited session "${persistedSession.sessionId}" for actor "${actorName ?? actor.siteId}" cannot be resumed in-place and has no recoverable checkpoint evidence.`,
              {
                sessionId: persistedSession.sessionId,
                nativeSessionId: persistedSession.nativeSessionId,
              },
            );
          }
          const spawned = await spawnFresh(targetSessionId);
          return {
            spawned,
            resumedNativeSession: false,
            plexusOwnedNativeSession: true,
            extraMetadata: {
              pendingCheckpointSeed: built.seed,
              ...(typeof persistedMeta?.actorSiteId === "string"
                ? {
                    inheritedFromActorSiteId:
                      (persistedMeta.inheritedFromActorSiteId as string | undefined) ??
                      persistedMeta.actorSiteId,
                  }
                : {}),
              ...(typeof persistedMeta?.actorOrdinal === "number"
                ? {
                    inheritedFromActorOrdinal:
                      (persistedMeta.inheritedFromActorOrdinal as number | undefined) ??
                      persistedMeta.actorOrdinal,
                  }
                : {}),
            },
          };
        }

        // Sole-owner, same-harness, exact zero-based prefix match: safe to resume in-place!
        if (!persistedSession.nativeSessionId) {
          throw this.makeSessionNotFoundStop(
            actor,
            actorName,
            canonicalModel,
            target.modelId,
            `Inherited session "${persistedSession.sessionId}" for actor "${actorName ?? actor.siteId}" has no nativeSessionId. Reset actor session to rebuild from checkpoint.`,
            { sessionId: persistedSession.sessionId },
          );
        }
        const res = await tryResume(persistedSession.sessionId, persistedSession, persistedMeta);
        if (res.ok) {
          return {
            spawned: res.spawned,
            resumedNativeSession: true,
            plexusOwnedNativeSession: persistedMeta?.plexusOwnedNativeSession === true,
            extraMetadata: {
              ...(typeof persistedMeta?.actorSiteId === "string" &&
              persistedMeta.actorSiteId !== actor.siteId
                ? {
                    inheritedFromActorSiteId:
                      (persistedMeta.inheritedFromActorSiteId as string | undefined) ??
                      persistedMeta.actorSiteId,
                  }
                : {}),
              ...(typeof persistedMeta?.actorOrdinal === "number" &&
              persistedMeta.actorOrdinal !== actor.ordinal
                ? {
                    inheritedFromActorOrdinal:
                      (persistedMeta.inheritedFromActorOrdinal as number | undefined) ??
                      persistedMeta.actorOrdinal,
                  }
                : {}),
            },
          };
        }
        if (res.kind === "session_not_found") {
          throw this.makeSessionNotFoundStop(
            actor,
            actorName,
            canonicalModel,
            target.modelId,
            `Inherited native session "${persistedSession.nativeSessionId}" for actor "${actorName ?? actor.siteId}" no longer exists on "${adapter.runtime.harnessId}". Reset actor session to rebuild from checkpoint.`,
            {
              sessionId: persistedSession.sessionId,
              nativeSessionId: persistedSession.nativeSessionId,
              rawMessage: res.message,
            },
          );
        }
        throw makeTransientStop(
          res.kind,
          `Failed to resume inherited native session "${persistedSession.nativeSessionId}" on "${adapter.runtime.harnessId}": ${res.message}. Original session preserved.`,
          persistedSession.sessionId,
          persistedSession.nativeSessionId,
        );
      }
    }

    // Source B: This run's own driver session with settled history.
    if (
      !persistedSession ||
      !persistedSession.nativeSessionId ||
      persistedSession.harnessId !== adapter.runtime.harnessId ||
      !adapter.runtime.resumeSession
    ) {
      throw this.makeSessionNotFoundStop(
        actor,
        actorName,
        canonicalModel,
        target.modelId,
        `Native session for actor "${actorName ?? actor.siteId}" is missing or cannot be resumed on "${adapter.runtime.harnessId}". Reset actor session to rebuild from checkpoint.`,
        {
          sessionId: candidateSessionId,
          nativeSessionId: persistedSession?.nativeSessionId,
        },
      );
    }

    const res = await tryResume(candidateSessionId, persistedSession, persistedMeta);
    if (res.ok) {
      return {
        spawned: res.spawned,
        resumedNativeSession: true,
        plexusOwnedNativeSession: persistedMeta?.plexusOwnedNativeSession === true,
      };
    }
    if (res.kind === "session_not_found") {
      throw this.makeSessionNotFoundStop(
        actor,
        actorName,
        canonicalModel,
        target.modelId,
        `Native session "${persistedSession.nativeSessionId}" for actor "${actorName ?? actor.siteId}" no longer exists on "${adapter.runtime.harnessId}". Reset actor session to rebuild from checkpoint.`,
        {
          sessionId: candidateSessionId,
          nativeSessionId: persistedSession.nativeSessionId,
          rawMessage: res.message,
        },
      );
    }
    throw makeTransientStop(
      res.kind,
      `Failed to resume native session "${persistedSession.nativeSessionId}" on "${adapter.runtime.harnessId}": ${res.message}. Original session preserved.`,
      candidateSessionId,
      persistedSession.nativeSessionId,
    );
  }

  async createActorSession(
    actor: ActorRef,
    persona: PersonaSpec,
    seed?: ActorSessionSeed,
  ): Promise<SessionRef> {
    if (this.disposing) {
      throw new WorkflowError(
        "Interrupted",
        `Workflow driver disposed before initializing actor "${actor.siteId}@${actor.ordinal}"`,
      );
    }
    this.pendingEnsures += 1;
    try {
      const actorRecord = this.opts.journal.getActor(this.opts.runId, actor.siteId, actor.ordinal);
      const { candidate, pinnedModel } = this.resolveActorModelSelection(
        persona,
        actorRecord?.resolvedModel,
        seed?.resolvedModel,
      );

      const actorName = persona.name ?? actorRecord?.name;
      const resolvedSkills =
        persona.skills && persona.skills.length > 0
          ? resolveWorkflowSkills(persona.skills, this.opts.cwd)
          : [];
      const actorSystemPrompt = buildWorkflowActorIdentityPrompt({
        name: actorName,
        persona: persona.system,
        ...(resolvedSkills.length > 0
          ? { skillsSection: formatInjectedSkillsSection(resolvedSkills) }
          : {}),
      });

      let adapter: HarnessAdapter;
      let target: ModelTarget;
      let canonicalModel: string;
      let spawned: SessionRecord;
      let resumedNativeSession = false;
      let extraMetadata: Record<string, unknown> | undefined;
      let plexusOwnedNativeSession = true;
      try {
        const resolved = await resolveOwningAdapterAndTarget({
          candidateModel: candidate,
          adapters: this.opts.adapters,
          providers: this.opts.providers,
          pinnedModel,
        });
        adapter = resolved.adapter;
        target = resolved.target;
        canonicalModel = resolved.canonicalModel;

        if (this.disposing) {
          throw new WorkflowError(
            "Interrupted",
            `Workflow driver disposed before starting actor "${actor.siteId}@${actor.ordinal}"`,
          );
        }

        const acquired = await this.acquireActorRuntimeSession({
          actor,
          actorName,
          actorSystemPrompt,
          adapter,
          target,
          canonicalModel,
          seed,
          mode: "create",
        });
        spawned = acquired.spawned;
        resumedNativeSession = acquired.resumedNativeSession;
        extraMetadata = acquired.extraMetadata;
        plexusOwnedNativeSession = acquired.plexusOwnedNativeSession;

        if (this.disposing) {
          if (adapter.runtime.terminateSession) {
            await Promise.resolve(adapter.runtime.terminateSession(spawned.sessionId)).catch(() => {});
          }
          throw new WorkflowError(
            "Interrupted",
            `Workflow driver disposed while starting session "${spawned.sessionId}"`,
          );
        }
      } catch (err) {
        if (this.disposing) {
          throw err instanceof WorkflowError
            ? err
            : new WorkflowError(
                "Interrupted",
                err instanceof Error ? err.message : String(err),
              );
        }
        if (err instanceof WorkflowError && err.code === "ProviderStop") {
          this.opts.sink.stopRun(err);
          throw err;
        }
        const classified = classifyRuntimeError(err);
        if (classified.kind === "session_not_found") {
          const stopErr = this.makeSessionNotFoundStop(
            actor,
            actorName,
            candidate ?? "unknown",
            undefined,
            classified.message,
            { rawMessage: classified.message },
          );
          this.opts.sink.stopRun(stopErr);
          throw stopErr;
        }
        if (isPausableProviderErrorKind(classified.kind)) {
          const stopErr = new WorkflowError("ProviderStop", classified.message, {
            providerStop: {
              kind: toProviderStopReason(classified.kind),
              reason: classified.kind,
              ...(candidate ? { providerId: candidate } : {}),
            },
          });
          this.opts.sink.stopRun(stopErr);
          throw stopErr;
        }
        throw err;
      }

      const existingCount = this.sessionHistoryCounts.get(spawned.sessionId) ?? 0;
      const seededCount = seed && existingCount === 0 ? seed.messageCount : existingCount;
      this.sessionHistoryCounts.set(spawned.sessionId, seededCount);
      this.sessionAdapters.set(spawned.sessionId, {
        adapter,
        actor,
        actorName,
        actorSystemPrompt,
        actorSkills: resolvedSkills.map((s) => s.name),
        ...(seed ? { seed } : {}),
        canonicalModel,
        resolvedTarget: target,
        runtimeSessionId: spawned.sessionId,
        triedModels: new Set([canonicalModel]),
        recentMessages: [],
        messageCount: seededCount,
        completedTurns: 0,
        resumedNativeSession,
        runtimeGeneration: 0,
        fullPromptSentInRuntimeGen: undefined,
      });

      this.opts.journal.upsertDriverSession({
        runId: this.opts.runId,
        siteId: actor.siteId,
        ordinal: actor.ordinal,
        sessionId: spawned.sessionId,
        harnessId: adapter.runtime.harnessId,
        resolvedModel: canonicalModel,
        status: spawned.status,
        updatedAt: Date.now(),
      });

      const prevMeta = this.opts.sessions.getWithMetadata(spawned.sessionId)?.metadata;
      const mergedMeta = mergePreservedLogicalSessionMetadata(prevMeta, {
        actorSiteId: actor.siteId,
        actorOrdinal: actor.ordinal,
        plexusOwnedNativeSession,
        ...(seed ? { seedSourceSessionId: seed.sourceSessionId, seedMessageCount: seed.messageCount } : {}),
        ...(extraMetadata ?? {}),
      });

      this.opts.sessions.upsert(spawned, {
        mode: "workflow",
        scopeId: `run:${this.opts.runId}`,
        metadata: mergedMeta,
      });
      this.opts.bus.publish({
        scope: `run:${this.opts.runId}`,
        type: "session.updated",
        senderId: spawned.sessionId,
        payload: { session: spawned },
      });

      return { id: spawned.sessionId };
    } finally {
      this.pendingEnsures = Math.max(0, this.pendingEnsures - 1);
      this.scheduleProviderDrainCheck();
    }
  }

  startAsk(session: SessionRef, instance: InstanceRef, message: AskMessage): void {
    const info = this.sessionAdapters.get(session.id);
    if (!info) {
      this.opts.sink.askFailed(
        instance,
        new WorkflowError("DriverError", `Missing runtime session ${session.id}`),
      );
      return;
    }

    // Backfill resolvedModel onto dwf_actor now that scheduler.ensureSession wrote sessionId.
    const existingActor = this.opts.journal.getActor(
      this.opts.runId,
      info.actor.siteId,
      info.actor.ordinal,
    );
    if (existingActor && existingActor.resolvedModel !== info.canonicalModel) {
      this.opts.journal.putActor({
        ...existingActor,
        resolvedModel: info.canonicalModel,
      });
    }

    const key = refToString(instance);
    const abortController = new AbortController();
    const state: AskAttemptState = {
      instance,
      session,
      actor: info.actor,
      message,
      abortController,
    };
    this.activeAsks.set(key, state);

    void this.driveAskLoop(state, info).finally(() => {
      if (this.activeAsks.get(key) === state) {
        this.activeAsks.delete(key);
      }
      this.scheduleProviderDrainCheck();
    });
  }

  respondToSubmit(instance: InstanceRef, verdict: SubmitVerdict): void {
    const state = this.activeAsks.get(refToString(instance));
    if (!state) return;
    if (verdict.kind === "accept") {
      state.settled = true;
    }
    if (state.verdictWaiter) {
      const resolve = state.verdictWaiter;
      state.verdictWaiter = undefined;
      resolve(verdict);
    }
  }

  cancelAsk(instance: InstanceRef): void {
    const key = refToString(instance);
    const state = this.activeAsks.get(key);
    if (!state) return;
    state.settled = true;
    state.pausedOnProvider = undefined;
    this.dismissActiveEscalation(state, "Ask cancelled");
    state.abortController.abort();
    if (state.verdictWaiter) {
      const resolve = state.verdictWaiter;
      state.verdictWaiter = undefined;
      resolve({ kind: "cancelled" });
    }
    const info = this.sessionAdapters.get(state.session.id);
    if (info) {
      void info.adapter.runtime.cancelSession(info.runtimeSessionId).catch(() => {});
    }
    this.scheduleProviderDrainCheck();
  }

  /**
   * Cancels an active workflow actor's in-flight ask atomically across logical session `S`,
   * physical runtime alias `R`, `dwf_driver_session`, and adapter runtime.
   */
  async cancelActorActiveAsk(actorCoord: {
    siteId: string;
    ordinal: number;
    alreadyCancelledInEngine?: boolean;
  }): Promise<{ ok: boolean; handled: boolean; cancelledActiveAsk: boolean; sessionId?: string }> {
    let matchedSessionId: string | undefined;
    for (const [sessionId, info] of this.sessionAdapters.entries()) {
      if (info.actor.siteId === actorCoord.siteId && info.actor.ordinal === actorCoord.ordinal) {
        matchedSessionId = sessionId;
        break;
      }
    }

    let activeAttempt: AskAttemptState | undefined;
    for (const attempt of this.activeAsks.values()) {
      if (
        !attempt.settled &&
        attempt.actor.siteId === actorCoord.siteId &&
        attempt.actor.ordinal === actorCoord.ordinal
      ) {
        activeAttempt = attempt;
        matchedSessionId = attempt.session.id;
        break;
      }
    }

    const info = matchedSessionId ? this.sessionAdapters.get(matchedSessionId) : undefined;
    if (activeAttempt) {
      this.cancelAsk(activeAttempt.instance);
    }
    if (info) {
      await info.adapter.runtime.cancelSession(info.runtimeSessionId).catch(() => {});
      if (info.runtimeSessionId !== matchedSessionId && this.opts.sessions.get(info.runtimeSessionId)) {
        this.opts.sessions.updateStatus(info.runtimeSessionId, "cancelled");
      }
    }
    if (matchedSessionId) {
      const driverRow = this.opts.journal.getDriverSession(
        this.opts.runId,
        actorCoord.siteId,
        actorCoord.ordinal,
      );
      if (driverRow) {
        this.opts.journal.upsertDriverSession({
          ...driverRow,
          status: "cancelled",
          updatedAt: Date.now(),
        });
      }
      if (this.opts.sessions.get(matchedSessionId)) {
        this.setSessionStatus(matchedSessionId, "cancelled");
      }
    }
    return {
      ok: true,
      handled: Boolean(activeAttempt || matchedSessionId || actorCoord.alreadyCancelledInEngine),
      cancelledActiveAsk: Boolean(activeAttempt || actorCoord.alreadyCancelledInEngine),
      ...(matchedSessionId ? { sessionId: matchedSessionId } : {}),
    };
  }

  private async spawnActorFreshRuntime(
    sessionId: string,
    info: DriverSessionEntry,
    next: { adapter: HarnessAdapter; target: ModelTarget; canonicalModel: string },
  ): Promise<SessionRecord> {
    const effectivePermission =
      this.opts.permissionPolicy === "full-auto" ? "workspace-exec" : "workspace-write";
    return await next.adapter.runtime.spawnSession({
      sessionId,
      cwd: this.opts.cwd,
      modelTarget: next.target,
      systemPrompt: info.actorSystemPrompt,
      permission: effectivePermission,
      ...(this.opts.permissionPolicy ? { permissionPolicy: this.opts.permissionPolicy } : {}),
      disallowedTools: [...DEFAULT_DISALLOWED_TOOLS, ...(this.opts.disallowedTools ?? [])],
      parentSessionId: this.opts.runId,
      role: info.actorName,
    });
  }

  /**
   * Switches a workflow actor's runtime & model cleanly. If an ask is currently in-flight for
   * `(actorCoord.siteId, actorCoord.ordinal)`, cancels the old turn, rolls back touched files,
   * cleans Plexus-owned native session state, spawns on the new model, and seamlessly restarts
   * that ask inside `driveAskLoop` with zero skipped nodes.
   * For an idle actor with a live session entry, spawns the target runtime BEFORE committing
   * journal/session updates so spawn failures never desynchronize journal from runtime.
   */
  async switchActorRuntime(
    actorCoord: { siteId: string; ordinal: number },
    next: { adapter: HarnessAdapter; target: ModelTarget; canonicalModel: string },
    hooks?: {
      cleanupOwnedNativeArtifacts?: PendingActorModelSwitch["cleanupOwnedNativeArtifacts"];
    },
  ): Promise<{ switchedActiveAsk: boolean; sessionId?: string; journalUpdated: boolean }> {
    let matchedSessionId: string | undefined;
    for (const [sessionId, info] of this.sessionAdapters.entries()) {
      if (info.actor.siteId === actorCoord.siteId && info.actor.ordinal === actorCoord.ordinal) {
        matchedSessionId = sessionId;
        break;
      }
    }

    let activeAttempt: AskAttemptState | undefined;
    for (const attempt of this.activeAsks.values()) {
      if (
        !attempt.settled &&
        attempt.actor.siteId === actorCoord.siteId &&
        attempt.actor.ordinal === actorCoord.ordinal
      ) {
        activeAttempt = attempt;
        matchedSessionId = attempt.session.id;
        break;
      }
    }

    if (activeAttempt) {
      activeAttempt.pausedOnProvider = undefined;
      if (this.providerDrainTimer) {
        clearTimeout(this.providerDrainTimer);
        this.providerDrainTimer = undefined;
      }
      activeAttempt.pendingModelSwitch = {
        adapter: next.adapter,
        target: next.target,
        canonicalModel: next.canonicalModel,
        cleanupOwnedNativeArtifacts: hooks?.cleanupOwnedNativeArtifacts,
      };
      // Commit journal actor/driver target immediately so any concurrent auto-fallback sees manual switch C in CAS.
      const commitManualTarget = () => {
        const actorRow = this.opts.journal.getActor(
          this.opts.runId,
          actorCoord.siteId,
          actorCoord.ordinal,
        );
        if (actorRow) {
          this.opts.journal.putActor({
            ...actorRow,
            resolvedModel: next.canonicalModel,
          });
        }
        const driverRow = this.opts.journal.getDriverSession(
          this.opts.runId,
          actorCoord.siteId,
          actorCoord.ordinal,
        );
        if (driverRow) {
          this.opts.journal.upsertDriverSession({
            ...driverRow,
            harnessId: next.adapter.runtime.harnessId,
            resolvedModel: next.canonicalModel,
            updatedAt: Date.now(),
          });
        }
      };
      if (this.opts.runInTransaction) {
        this.opts.runInTransaction(commitManualTarget);
      } else {
        commitManualTarget();
      }
      // Clear any pending escalation & flip actor/node immediately into running/working state.
      this.dismissActiveEscalation(activeAttempt, "Model/runtime switched");
      this.opts.sink.askExecuting(activeAttempt.instance);
      this.setSessionStatus(activeAttempt.session.id, "running");
      activeAttempt.abortController.abort();
      if (activeAttempt.verdictWaiter) {
        const resolve = activeAttempt.verdictWaiter;
        activeAttempt.verdictWaiter = undefined;
        resolve({ kind: "nudge" });
      }
      const info = this.sessionAdapters.get(activeAttempt.session.id);
      if (info) {
        await info.adapter.runtime.cancelSession(info.runtimeSessionId).catch(() => {});
      }
      return { switchedActiveAsk: true, sessionId: activeAttempt.session.id, journalUpdated: true };
    }

    if (matchedSessionId) {
      const info = this.sessionAdapters.get(matchedSessionId);
      if (info) {
        while (info.pendingIdleSwitchPromise) {
          await info.pendingIdleSwitchPromise.catch(() => {});
        }
        const idleSwitchTask = (async () => {
          const prevCanonical = info.canonicalModel;
          const prevHarnessId = info.adapter.runtime.harnessId;
          const prevRuntimeSessionId = info.runtimeSessionId;
          const sessionMeta = this.opts.sessions.getWithMetadata(matchedSessionId);

          if (info.adapter.runtime.terminateSession) {
            await Promise.resolve(info.adapter.runtime.terminateSession(prevRuntimeSessionId)).catch(
              () => {},
            );
          }
          // Mark reacquire needed WITHOUT yet clearing A's nativeSessionId or artifacts so
          // a failed spawn on B leaves A's history and journal completely intact.
          info.needsRuntimeReacquire = true;

          const spawned = await this.spawnActorFreshRuntime(matchedSessionId, info, next);
          if (this.disposing) {
            if (next.adapter.runtime.terminateSession) {
              await Promise.resolve(next.adapter.runtime.terminateSession(spawned.sessionId)).catch(
                () => {},
              );
            }
            throw new WorkflowError(
              "Interrupted",
              `Workflow driver disposed while switching idle actor "${matchedSessionId}"`,
            );
          }

          hooks?.cleanupOwnedNativeArtifacts?.(
            prevHarnessId,
            sessionMeta?.session.nativeSessionId,
            sessionMeta?.metadata.plexusOwnedNativeSession === true,
          );

          const existingSeed = isPendingCheckpointSeed(sessionMeta?.metadata.pendingCheckpointSeed)
            ? sessionMeta.metadata.pendingCheckpointSeed
            : undefined;
          let nextCheckpointSeed: PendingCheckpointSeed | undefined = existingSeed;
          if (!nextCheckpointSeed) {
            const settled = this.inspectActorSettledHistory(info.actor, info.seed);
            if (settled.hasSettledHistory) {
              const built = buildActorCheckpointSeed({
                journal: this.opts.journal,
                transcripts: this.opts.transcripts,
                runId: this.opts.runId,
                actor: info.actor,
                actorName: info.actorName,
                sourceSessionId: matchedSessionId,
                allowTranscriptSlice: true,
              });
              if (built.ok && built.hasPayload) {
                nextCheckpointSeed = built.seed;
              }
            }
          }

          const now = Date.now();
          const idleSpawned: SessionRecord = {
            ...spawned,
            status: "idle",
            updatedAt: now,
          };
          const mergedMeta = mergePreservedLogicalSessionMetadata(sessionMeta?.metadata, {
            actorSiteId: info.actor.siteId,
            actorOrdinal: info.actor.ordinal,
            plexusOwnedNativeSession: true,
            switchedFromModel: prevCanonical,
            ...(nextCheckpointSeed ? { pendingCheckpointSeed: nextCheckpointSeed } : {}),
          });
          delete mergedMeta.activeRuntimeSessionId;

          const commitIdleSwitch = () => {
            this.opts.sessions.clearNativeSession(matchedSessionId);
            this.opts.sessions.upsert(idleSpawned, {
              mode: "workflow",
              scopeId: `run:${this.opts.runId}`,
              metadata: mergedMeta,
            });
            this.opts.journal.upsertDriverSession({
              runId: this.opts.runId,
              siteId: info.actor.siteId,
              ordinal: info.actor.ordinal,
              sessionId: matchedSessionId,
              harnessId: next.adapter.runtime.harnessId,
              resolvedModel: next.canonicalModel,
              status: "idle",
              updatedAt: now,
            });
            const actorRow = this.opts.journal.getActor(
              this.opts.runId,
              info.actor.siteId,
              info.actor.ordinal,
            );
            if (actorRow) {
              this.opts.journal.putActor({
                ...actorRow,
                resolvedModel: next.canonicalModel,
              });
            }
          };
          if (this.opts.runInTransaction) {
            this.opts.runInTransaction(commitIdleSwitch);
          } else {
            commitIdleSwitch();
          }

          info.adapter = next.adapter;
          info.runtimeSessionId = spawned.sessionId;
          info.canonicalModel = next.canonicalModel;
          info.resolvedTarget = next.target;
          info.resumedNativeSession = false;
          info.needsRuntimeReacquire = false;
          info.completedTurns = 0;
          info.runtimeGeneration += 1;
          info.fullPromptSentInRuntimeGen = undefined;
          info.triedModels.add(next.canonicalModel);
          this.opts.turnRollback?.registerAlias(spawned.sessionId, matchedSessionId);

          this.opts.transcripts?.append(
            {
              sessionId: matchedSessionId,
              timestamp: now,
              kind: "system_notice",
              code: "model_switched",
              message: `Switched actor model/runtime: ${prevCanonical} -> ${next.canonicalModel}`,
              metadata: {
                fromModel: prevCanonical,
                toModel: next.canonicalModel,
                idleSwitch: true,
                checkpointSeeded: Boolean(nextCheckpointSeed),
              },
            },
            { scopeId: `run:${this.opts.runId}` },
          );
          this.opts.bus.publish({
            scope: `run:${this.opts.runId}`,
            type: "session.updated",
            senderId: matchedSessionId,
            payload: { session: idleSpawned },
          });
        })();
        info.pendingIdleSwitchPromise = idleSwitchTask;
        try {
          await idleSwitchTask;
        } finally {
          if (info.pendingIdleSwitchPromise === idleSwitchTask) {
            info.pendingIdleSwitchPromise = undefined;
          }
        }
        return { switchedActiveAsk: false, sessionId: matchedSessionId, journalUpdated: true };
      }
    }

    return {
      switchedActiveAsk: false,
      ...(matchedSessionId ? { sessionId: matchedSessionId } : {}),
      journalUpdated: false,
    };
  }

  private async performActorModelSwitch(
    state: AskAttemptState,
    info: DriverSessionEntry,
    activeTurnIndex: number,
  ): Promise<void> {
    const req = state.pendingModelSwitch;
    if (!req) return;
    state.pendingModelSwitch = undefined;

    const prevCanonical = info.canonicalModel;
    const prevHarnessId = info.adapter.runtime.harnessId;
    const prevMeta = this.opts.sessions.getWithMetadata(state.session.id);

    if (info.adapter.runtime.terminateSession) {
      await Promise.resolve(info.adapter.runtime.terminateSession(info.runtimeSessionId)).catch(
        () => {},
      );
    }

    const rollback = await this.opts.turnRollback?.rollbackTurn(state.session.id);
    const prunedRows = this.opts.transcripts?.deleteByTurn(state.session.id, activeTurnIndex) ?? 0;

    req.cleanupOwnedNativeArtifacts?.(
      prevHarnessId,
      prevMeta?.session.nativeSessionId,
      prevMeta?.metadata.plexusOwnedNativeSession === true,
    );
    this.opts.sessions.clearNativeSession(state.session.id);

    const spawned = await this.spawnActorFreshRuntime(state.session.id, info, req);
    if (this.disposing || state.settled) {
      if (req.adapter.runtime.terminateSession) {
        await Promise.resolve(req.adapter.runtime.terminateSession(spawned.sessionId)).catch(
          () => {},
        );
      }
      return;
    }

    const existingSeed = isPendingCheckpointSeed(prevMeta?.metadata.pendingCheckpointSeed)
      ? prevMeta.metadata.pendingCheckpointSeed
      : undefined;
    let nextCheckpointSeed: PendingCheckpointSeed | undefined = existingSeed;
    if (!nextCheckpointSeed) {
      const settled = this.inspectActorSettledHistory(info.actor, info.seed);
      if (settled.hasSettledHistory) {
        const built = buildActorCheckpointSeed({
          journal: this.opts.journal,
          transcripts: this.opts.transcripts,
          runId: this.opts.runId,
          actor: info.actor,
          actorName: info.actorName,
          sourceSessionId: state.session.id,
          allowTranscriptSlice: true,
        });
        if (built.ok && built.hasPayload) {
          nextCheckpointSeed = built.seed;
        }
      }
    }

    info.adapter = req.adapter;
    info.runtimeSessionId = spawned.sessionId;
    info.canonicalModel = req.canonicalModel;
    info.resolvedTarget = req.target;
    info.resumedNativeSession = false;
    info.needsRuntimeReacquire = false;
    info.completedTurns = 0;
    info.runtimeGeneration += 1;
    info.fullPromptSentInRuntimeGen = undefined;
    info.triedModels.add(req.canonicalModel);
    this.opts.turnRollback?.registerAlias(spawned.sessionId, state.session.id);

    const activeSpawned: SessionRecord = {
      ...spawned,
      status: "running",
      updatedAt: Date.now(),
    };
    const mergedMeta = mergePreservedLogicalSessionMetadata(prevMeta?.metadata, {
      actorSiteId: info.actor.siteId,
      actorOrdinal: info.actor.ordinal,
      plexusOwnedNativeSession: true,
      switchedFromModel: prevCanonical,
      ...(nextCheckpointSeed ? { pendingCheckpointSeed: nextCheckpointSeed } : {}),
    });
    delete mergedMeta.activeRuntimeSessionId;

    this.opts.sessions.upsert(activeSpawned, {
      mode: "workflow",
      scopeId: `run:${this.opts.runId}`,
      metadata: mergedMeta,
    });
    this.opts.journal.upsertDriverSession({
      runId: this.opts.runId,
      siteId: info.actor.siteId,
      ordinal: info.actor.ordinal,
      sessionId: activeSpawned.sessionId,
      harnessId: req.adapter.runtime.harnessId,
      resolvedModel: req.canonicalModel,
      status: activeSpawned.status,
      updatedAt: Date.now(),
    });
    const actorRow = this.opts.journal.getActor(this.opts.runId, info.actor.siteId, info.actor.ordinal);
    if (actorRow) {
      this.opts.journal.putActor({
        ...actorRow,
        resolvedModel: req.canonicalModel,
      });
    }

    const touchedTotal =
      (rollback?.restoredFiles.length ?? 0) + (rollback?.deletedFiles.length ?? 0);
    const rollbackNote =
      touchedTotal > 0 ? ` (rolled back ${touchedTotal} touched file${touchedTotal === 1 ? "" : "s"})` : "";
    this.opts.transcripts?.append(
      {
        sessionId: state.session.id,
        timestamp: Date.now(),
        kind: "system_notice",
        code: "model_switched",
        message: `Switched actor model/runtime: ${prevCanonical} -> ${req.canonicalModel}${rollbackNote}`,
        metadata: {
          fromModel: prevCanonical,
          toModel: req.canonicalModel,
          restoredFiles: rollback?.restoredFiles.length ?? 0,
          deletedFiles: rollback?.deletedFiles.length ?? 0,
          prunedTranscriptRows: prunedRows,
        },
      },
      { scopeId: `run:${this.opts.runId}` },
    );
    this.opts.bus.publish({
      scope: `run:${this.opts.runId}`,
      type: "session.updated",
      senderId: state.session.id,
      payload: { session: activeSpawned },
    });

    state.abortController = new AbortController();
  }

  /**
   * Tears down a crippled underlying runtime process and rebuilds it via the unified
   * `acquireActorRuntimeSession()` state machine, preserving settled history invariants
   * and unconsumed checkpoint seeds identically to `createActorSession()`.
   */
  private async rebuildActorRuntimeSession(
    state: AskAttemptState,
    info: DriverSessionEntry,
    activeTurnIndex: number,
    reason: string,
  ): Promise<void> {
    if (info.adapter.runtime.terminateSession) {
      if (requiresImmediateProcessTeardownAfterError(reason as RuntimeErrorKind)) {
        await Promise.resolve(info.adapter.runtime.terminateSession(info.runtimeSessionId));
      } else {
        await Promise.resolve(info.adapter.runtime.terminateSession(info.runtimeSessionId)).catch(
          () => {},
        );
      }
    }

    const acquired = await this.acquireActorRuntimeSession({
      actor: info.actor,
      actorName: info.actorName,
      actorSystemPrompt: info.actorSystemPrompt,
      adapter: info.adapter,
      target: info.resolvedTarget,
      canonicalModel: info.canonicalModel,
      seed: info.seed,
      mode: "rebuild",
      explicitSessionId: state.session.id,
      forceResetStaleWhenUnsettled: reason === "session_not_found",
      inFlightSessionNotFound: reason === "session_not_found",
      turnIndex: activeTurnIndex,
    });
    const rebuilt = acquired.spawned;
    const resumedNative = acquired.resumedNativeSession;

    if (this.disposing || state.settled) {
      if (info.adapter.runtime.terminateSession) {
        await Promise.resolve(info.adapter.runtime.terminateSession(rebuilt.sessionId)).catch(
          () => {},
        );
      }
      return;
    }

    info.runtimeSessionId = rebuilt.sessionId;
    info.resumedNativeSession = resumedNative;
    info.needsRuntimeReacquire = false;
    info.runtimeGeneration += 1;
    info.fullPromptSentInRuntimeGen = undefined;
    this.opts.turnRollback?.registerAlias(rebuilt.sessionId, state.session.id);

    const prevMeta = this.opts.sessions.getWithMetadata(state.session.id)?.metadata;
    const activeRecord: SessionRecord = {
      ...rebuilt,
      status: "running",
      updatedAt: Date.now(),
    };
    const nextMeta = mergePreservedLogicalSessionMetadata(prevMeta, {
      actorSiteId: info.actor.siteId,
      actorOrdinal: info.actor.ordinal,
      plexusOwnedNativeSession: acquired.plexusOwnedNativeSession,
      ...(acquired.extraMetadata ?? {}),
    });
    delete nextMeta.activeRuntimeSessionId;

    this.opts.sessions.upsert(activeRecord, {
      mode: "workflow",
      scopeId: `run:${this.opts.runId}`,
      metadata: nextMeta,
    });
    this.opts.journal.upsertDriverSession({
      runId: this.opts.runId,
      siteId: info.actor.siteId,
      ordinal: info.actor.ordinal,
      sessionId: activeRecord.sessionId,
      harnessId: info.adapter.runtime.harnessId,
      resolvedModel: info.canonicalModel,
      status: activeRecord.status,
      updatedAt: Date.now(),
    });
    this.opts.transcripts?.append(
      {
        sessionId: state.session.id,
        turnIndex: activeTurnIndex,
        timestamp: Date.now(),
        kind: "system_notice",
        code: "session_rebuilt",
        message: `Rebuilt underlying runtime session on ${info.canonicalModel} before retry (${reason}).`,
        metadata: {
          reason,
          model: info.canonicalModel,
          resumedNative,
        },
      },
      { scopeId: `run:${this.opts.runId}` },
    );
    this.opts.bus.publish({
      scope: `run:${this.opts.runId}`,
      type: "session.updated",
      senderId: state.session.id,
      payload: { session: activeRecord },
    });
  }

  async executeWorldRead(op: WorldReadOp, args: unknown[]): Promise<unknown> {
    try {
      return await this.worldBridge.execute(op, args);
    } catch (err) {
      if (err instanceof WorkflowError) {
        throw err;
      }
      const detail = err instanceof Error ? err.message : String(err);
      throw new WorkflowError("DriverError", `World ${op} failed: ${detail}`, {
        cause: err,
      });
    }
  }

  async executeArtifactPublish(request: ArtifactPublishRequest): Promise<ArtifactVersionRecord> {
    const rawOpts =
      request.opts && typeof request.opts === "object" && !Array.isArray(request.opts)
        ? (request.opts as Record<string, unknown>)
        : {};
    const title = typeof rawOpts.title === "string" ? rawOpts.title : undefined;
    const description = typeof rawOpts.description === "string" ? rawOpts.description : undefined;
    const primary = rawOpts.primary === true;
    const scope = `run:${request.runId}`;

    if (request.op === "markdown") {
      const content = request.content ?? "";
      const bytes = Buffer.byteLength(content, "utf8");
      const contentType =
        typeof rawOpts.contentType === "string" ? rawOpts.contentType : "text/markdown; charset=utf-8";
      const stored = this.opts.broker.publishArtifact({
        scope,
        artifactId: request.id,
        kind: "markdown",
        ...(title ? { title } : {}),
        ...(description ? { description } : {}),
        contentType,
        bytes,
        spec: { previewText: content.slice(0, 64_000) },
        ...(primary ? { primary: true } : {}),
      });
      return {
        id: request.id,
        kind: "markdown",
        version: stored.version,
        ...(title ? { title } : {}),
        ...(description ? { description } : {}),
        contentType,
        bytes,
        publishedAt: stored.publishedAt,
      };
    }

    const relOrAbs = request.path?.trim();
    if (!relOrAbs) {
      throw new WorkflowError("DriverError", `artifact.file: path is required for "${request.id}"`);
    }
    const absPath = assertInsideWorkspace(this.opts.cwd, relOrAbs);
    if (!existsSync(absPath) || !statSync(absPath).isFile()) {
      throw new WorkflowError("DriverError", `artifact.file: file not found at "${relOrAbs}"`);
    }
    const st = statSync(absPath);
    if (st.size > 4 * 1024 * 1024) {
      throw new WorkflowError("DriverError", `artifact.file: "${relOrAbs}" exceeds 4MB limit`);
    }
    const buf = readFileSync(absPath);
    const ext = extname(absPath).toLowerCase();
    const contentType =
      typeof rawOpts.contentType === "string"
        ? rawOpts.contentType
        : ext === ".json"
          ? "application/json"
          : ext === ".md"
            ? "text/markdown; charset=utf-8"
            : ext === ".csv"
              ? "text/csv; charset=utf-8"
              : "text/plain; charset=utf-8";
    const isBinary = buf.includes(0);
    const previewText = isBinary ? undefined : buf.toString("utf8").slice(0, 64_000);
    const stored = this.opts.broker.publishArtifact({
      scope,
      artifactId: request.id,
      kind: "file",
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      contentType,
      bytes: buf.byteLength,
      sourcePath: relOrAbs,
      ...(previewText !== undefined ? { spec: { previewText } } : {}),
      ...(primary ? { primary: true } : {}),
    });
    return {
      id: request.id,
      kind: "file",
      version: stored.version,
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      contentType,
      bytes: buf.byteLength,
      sourcePath: relOrAbs,
      publishedAt: stored.publishedAt,
    };
  }

  private setSessionStatus(sessionId: string, status: SessionRecord["status"]): void {
    this.opts.sessions.updateStatus(sessionId, status);
    const updated = this.opts.sessions.get(sessionId);
    if (!updated) return;
    this.opts.bus.publish({
      scope: `run:${this.opts.runId}`,
      type: "session.updated",
      senderId: sessionId,
      payload: { session: updated },
    });
  }

  dispose(): void {
    this.disposing = true;
    if (this.providerDrainTimer) {
      clearTimeout(this.providerDrainTimer);
      this.providerDrainTimer = undefined;
    }
    for (const [key, state] of this.activeAsks) {
      state.settled = true;
      state.pausedOnProvider = undefined;
      this.dismissActiveEscalation(state, "Workflow disposed");
      state.abortController.abort();
      this.activeAsks.delete(key);
    }
    for (const [sessionId, info] of this.sessionAdapters) {
      if (info.adapter.runtime.terminateSession) {
        void Promise.resolve(info.adapter.runtime.terminateSession(info.runtimeSessionId)).catch(() => {});
      }
      const existing = this.opts.sessions.get(sessionId);
      if (existing?.status === "running") {
        this.setSessionStatus(sessionId, "cancelled");
      } else if (info.runtimeSessionId !== sessionId) {
        const runtimeRecord = this.opts.sessions.get(info.runtimeSessionId);
        if (runtimeRecord?.status === "running") {
          this.setSessionStatus(info.runtimeSessionId, "cancelled");
        }
      }
    }
    this.sessionAdapters.clear();
  }

  private loadPriorAskProgress(instance: InstanceRef): {
    dispatchedBefore: boolean;
    turn: number;
    toolCalls: number;
    lastTool?: { name: string; target?: string };
  } {
    const events = this.opts.journal.listEvents(this.opts.runId, {
      types: ["node-dispatched", "node-progress"],
      reportItems: { limit: 0 },
    });
    let dispatchCount = 0;
    let totalTurn = 0;
    let segFirstTurn: number | undefined;
    let segMaxTurn = 0;
    let totalToolCalls = 0;
    let segFirstToolCalls: number | undefined;
    let segMaxToolCalls = 0;
    let lastTool: { name: string; target?: string } | undefined;

    const flushSegment = () => {
      if (segFirstTurn !== undefined) {
        totalTurn =
          segFirstTurn > totalTurn || segFirstTurn === totalTurn
            ? Math.max(totalTurn, segMaxTurn)
            : totalTurn + segMaxTurn;
        segFirstTurn = undefined;
        segMaxTurn = 0;
      }
      if (segFirstToolCalls !== undefined) {
        totalToolCalls =
          segFirstToolCalls >= totalToolCalls
            ? Math.max(totalToolCalls, segMaxToolCalls)
            : totalToolCalls + segMaxToolCalls;
        segFirstToolCalls = undefined;
        segMaxToolCalls = 0;
      }
    };

    for (const { event } of events) {
      if (
        event.type === "node-dispatched" &&
        event.instance.siteId === instance.siteId &&
        event.instance.ordinal === instance.ordinal
      ) {
        flushSegment();
        dispatchCount += 1;
      } else if (
        event.type === "node-progress" &&
        event.instance.siteId === instance.siteId &&
        event.instance.ordinal === instance.ordinal
      ) {
        if (typeof event.turn === "number" && Number.isFinite(event.turn) && event.turn > 0) {
          const t = Math.floor(event.turn);
          if (segFirstTurn === undefined) segFirstTurn = t;
          segMaxTurn = Math.max(segMaxTurn, t);
        }
        if (
          typeof event.toolCalls === "number" &&
          Number.isFinite(event.toolCalls) &&
          event.toolCalls >= 0
        ) {
          const tc = Math.floor(event.toolCalls);
          if (segFirstToolCalls === undefined) segFirstToolCalls = tc;
          segMaxToolCalls = Math.max(segMaxToolCalls, tc);
        }
        if (event.lastTool && typeof event.lastTool.name === "string" && event.lastTool.name) {
          lastTool = {
            name: event.lastTool.name,
            ...(event.lastTool.target ? { target: event.lastTool.target } : {}),
          };
        }
      }
    }
    flushSegment();

    return {
      dispatchedBefore: dispatchCount >= 2 || totalTurn > 0 || totalToolCalls > 0,
      turn: totalTurn,
      toolCalls: totalToolCalls,
      ...(lastTool ? { lastTool } : {}),
    };
  }

  private async driveAskLoop(
    state: AskAttemptState,
    info: DriverSessionEntry,
  ): Promise<void> {
    const choiceOptions: InteractionOption[] | undefined = state.message.options?.choices?.map(
      (c, idx) => ({
        value: c.value,
        label: c.label ?? c.value,
        optionId: `choice_${idx + 1}`,
        ...(c.description ? { description: c.description } : {}),
        ...(c.requireReason ? { requireReason: true } : {}),
      }),
    );

    const priorProgress = this.loadPriorAskProgress(state.instance);
    let baseTaskPrompt = state.message.instructions;
    if (choiceOptions && choiceOptions.length > 0) {
      const renderedChoices = choiceOptions
        .map(
          (c, i) =>
            `${i + 1}. ${c.label} (value=${c.value})${c.description ? ` — ${c.description}` : ""}`,
        )
        .join("\n");
      baseTaskPrompt += `\n\nAvailable choices for escalation if human/lead decision is required:\n${renderedChoices}`;
    }
    let nextPrompt =
      info.resumedNativeSession && priorProgress.dispatchedBefore
        ? [
            WORKFLOW_RESUMED_HEADER,
            "Your previous execution of this step was interrupted, and your exact original session history has been restored.",
            "1. Inspect your prior progress and workspace state first — do NOT redo completed work or create duplicate output files.",
            "2. Clean up any partial/orphan temporary files left behind by the interruption before finalizing.",
            "3. Continue directly from where you stopped and return the final requested result.",
            "",
            "Original task reminder:",
            baseTaskPrompt,
          ].join("\n")
        : baseTaskPrompt;

    let cumulativeModelRequests = priorProgress.turn;
    let toolCalls = priorProgress.toolCalls;
    let turns = priorProgress.turn;
    let worldToolCalls = 0;
    let escalationsUsed = 0;
    let restoredProgressEmitted = false;
    let sameLoopAttempt = 0;
    let transcriptTurnIdx = this.opts.transcripts?.nextTurnIndex(state.session.id) ?? 0;
    let pendingSwitchFailure: TurnOutcome | undefined;
    let inProcessInjectedSeedDigest: string | undefined;
    let inProcessInjectedRuntimeGen: number | undefined;

    const commitConsumedCheckpointSeed = (digest: string | undefined): void => {
      if (!digest) return;
      const consumeSeed = (): RunEvent | undefined => {
        const current = this.opts.sessions.getWithMetadata(state.session.id);
        if (!current) return undefined;
        const currentSeed = isPendingCheckpointSeed(current.metadata.pendingCheckpointSeed)
          ? current.metadata.pendingCheckpointSeed
          : undefined;
        if (!currentSeed || currentSeed.checkpointDigest !== digest) {
          return undefined;
        }
        const nextMeta = { ...current.metadata };
        delete nextMeta.pendingCheckpointSeed;
        this.opts.sessions.upsert(current.session, {
          mode: current.mode,
          scopeId: current.scopeId,
          metadata: nextMeta,
        });
        if (currentSeed.stopToken) {
          const appliedEvent: RunEvent = {
            type: "session-reset-applied",
            actor: info.actor,
            sessionId: state.session.id,
            stopToken: currentSeed.stopToken,
            checkpointDigest: currentSeed.checkpointDigest,
          };
          this.opts.journal.appendEvent(this.opts.runId, appliedEvent);
          return appliedEvent;
        }
        return undefined;
      };
      const appliedEvent = this.opts.runInTransaction
        ? this.opts.runInTransaction(consumeSeed)
        : consumeSeed();
      if (appliedEvent) {
        this.emit(appliedEvent);
      }
    };

    const tryApplyPendingModelSwitch = async (turnIndex: number): Promise<boolean> => {
      if (!state.pendingModelSwitch || this.disposing || state.settled) {
        return false;
      }
      this.dismissActiveEscalation(state, "Model/runtime switched");
      try {
        await this.performActorModelSwitch(state, info, turnIndex);
        sameLoopAttempt = 0;
        nextPrompt = baseTaskPrompt;
      } catch (switchErr) {
        const classified = classifyRuntimeError(switchErr);
        state.abortController = new AbortController();
        pendingSwitchFailure = {
          status: "failed",
          text: "",
          error: classified.message,
          errorClass: classified.kind,
          runtimeError: classified,
        };
      }
      return true;
    };

    // Serialize against any in-flight idle actor switch before starting P2 so we never race spawnSession.
    while (info.pendingIdleSwitchPromise) {
      await info.pendingIdleSwitchPromise.catch(() => {});
    }
    if (info.needsRuntimeReacquire && !this.disposing && !state.settled && !state.abortController.signal.aborted) {
      try {
        await this.rebuildActorRuntimeSession(state, info, transcriptTurnIdx, "unavailable");
      } catch (reacquireErr) {
        const classified = classifyRuntimeError(reacquireErr);
        pendingSwitchFailure = {
          status: "failed",
          text: "",
          error: classified.message,
          errorClass: classified.kind,
          runtimeError: classified,
        };
      }
    }

    while (!this.disposing && !state.settled && !state.abortController.signal.aborted) {
      this.opts.sink.askExecuting(state.instance);
      if (!restoredProgressEmitted && priorProgress.turn > 0) {
        restoredProgressEmitted = true;
        this.opts.sink.askProgress(state.instance, {
          turn: priorProgress.turn,
          toolCalls: priorProgress.toolCalls,
          ...(priorProgress.lastTool ? { lastTool: priorProgress.lastTool } : {}),
        });
      }
      this.setSessionStatus(state.session.id, "running");

      const baseTrimmed = baseTaskPrompt.trim();
      const nextTrimmed = nextPrompt.trim();
      const retried = this.opts.transcripts?.prepareRetryTurn(state.session.id, {
        scopeId: `run:${this.opts.runId}`,
        matchPredicate: (prevText) => {
          const prevTrimmed = prevText.trim();
          return (
            prevTrimmed === nextTrimmed ||
            prevTrimmed === baseTrimmed ||
            (prevTrimmed.startsWith(WORKFLOW_RESUMED_HEADER) && prevTrimmed.includes(baseTrimmed))
          );
        },
      });
      const persistedWithMetaNow = this.opts.sessions.getWithMetadata(state.session.id);
      const hasLiveNativeSession = Boolean(persistedWithMetaNow?.session.nativeSessionId);
      const activePendingSeed: PendingCheckpointSeed | undefined = isPendingCheckpointSeed(
        persistedWithMetaNow?.metadata.pendingCheckpointSeed,
      )
        ? persistedWithMetaNow.metadata.pendingCheckpointSeed
        : undefined;
      const alreadyInjectedInCurrentRuntime = Boolean(
        activePendingSeed &&
          inProcessInjectedSeedDigest === activePendingSeed.checkpointDigest &&
          inProcessInjectedRuntimeGen === info.runtimeGeneration,
      );
      const shouldInjectCheckpointSeed = Boolean(
        activePendingSeed && !alreadyInjectedInCurrentRuntime,
      );
      // Decouple "native session has prior history" from "current ask prompt was accepted by the
      // live runtime": BOTH zero-based fresh spawns (`fullPromptSentInRuntimeGen === undefined`)
      // AND resumed sessions whose current ask previously failed with zero-output `auth`/`usage_limit`
      // (`awaitingFullPromptDelivery === true`) MUST disable compact retry & `retryLastTurn()` and
      // dispatch full `baseTaskPrompt` via `sendTurn()`.
      const hasAcceptedCurrentTaskOnLiveRuntime =
        (Boolean(info.resumedNativeSession) ||
          (info.fullPromptSentInRuntimeGen !== undefined &&
            info.fullPromptSentInRuntimeGen === info.runtimeGeneration)) &&
        retried?.awaitingFullPromptDelivery !== true;
      const useCompactRetry = Boolean(
        !shouldInjectCheckpointSeed &&
          hasAcceptedCurrentTaskOnLiveRuntime &&
          retried &&
          hasLiveNativeSession &&
          (retried.entry.text.startsWith(WORKFLOW_RESUMED_HEADER) ||
            (retried.entry.retryCount ?? 0) >= 2),
      );
      const wirePrompt = shouldInjectCheckpointSeed && activePendingSeed
        ? `${activePendingSeed.seedText}\n\n---\n\nCurrent Task:\n${nextPrompt}`
        : useCompactRetry
          ? WORKFLOW_COMPACT_RETRY_PROMPT
          : nextPrompt;
      const turnInjectedSeedDigest =
        shouldInjectCheckpointSeed && activePendingSeed
          ? activePendingSeed.checkpointDigest
          : undefined;

      let activeTurnIndex: number;
      if (retried) {
        activeTurnIndex = retried.turnIndex;
        transcriptTurnIdx = Math.max(transcriptTurnIdx, retried.turnIndex + 1);
      } else {
        activeTurnIndex = transcriptTurnIdx;
        transcriptTurnIdx += 1;
        this.opts.transcripts?.append(
          {
            sessionId: state.session.id,
            turnIndex: activeTurnIndex,
            timestamp: Date.now(),
            kind: "user_message",
            text: nextPrompt,
            ...(info.actorSkills && info.actorSkills.length > 0
              ? { skills: [...info.actorSkills] }
              : {}),
          },
          { scopeId: `run:${this.opts.runId}` },
        );
      }
      if (this.opts.turnRollback) {
        this.opts.turnRollback.registerAlias(info.runtimeSessionId, state.session.id);
        const sessionMeta = this.opts.sessions.get(state.session.id);
        await this.opts.turnRollback.beginTurn({
          sessionId: state.session.id,
          cwd: this.opts.cwd,
          workspaceMode: sessionMeta?.workspaceMode ?? "inherit",
          turnIndex: activeTurnIndex,
        });
      }
      if (await tryApplyPendingModelSwitch(activeTurnIndex)) {
        continue;
      }
      if (this.disposing || state.settled || state.abortController.signal.aborted) {
        const current = this.opts.sessions.get(state.session.id);
        if (current?.status === "running") {
          this.setSessionStatus(state.session.id, "cancelled");
        }
        return;
      }
      const turnStartedAt = Date.now();
      let latestTool: { name: string; target?: string } | undefined;
      let turnToolCalls = 0;
      let turnStreamedToken = false;
      let turnReasoningLen = 0;
      let turnReportedTokens = 0;
      let turnObservedRequests = 0;

      const flushTurnOutcome = (outcome: TurnOutcome, completedTurn: boolean) => {
        const authoritativeTotal = resolveOutcomeTotalTokens(outcome);
        const turnRequests = Math.max(
          completedTurn ? 1 : 0,
          typeof outcome.modelRequestCount === "number" && outcome.modelRequestCount > 0
            ? Math.floor(outcome.modelRequestCount)
            : turnObservedRequests || (completedTurn ? 1 : 0),
        );
        if (turnRequests > 0) {
          turns = cumulativeModelRequests + turnRequests;
        }
        if (completedTurn) {
          cumulativeModelRequests = turns;
        }
        const delta =
          outcome.usageSource === "provider" || authoritativeTotal >= turnReportedTokens
            ? authoritativeTotal - turnReportedTokens
            : 0;
        if (delta !== 0 || (completedTurn && !this.disposing)) {
          turnReportedTokens += delta;
          const safeTurn = Math.max(1, turns);
          // Strict ordering contract: askProgress MUST precede askStats in the same turn.
          this.opts.sink.askProgress(state.instance, {
            turn: safeTurn,
            toolCalls,
            ...(latestTool ? { lastTool: latestTool } : {}),
          });
          this.opts.sink.askStats(state.instance, {
            tokens: delta,
            toolCalls,
            turns: safeTurn,
            worldToolCalls,
          });
        }
      };

      const dispatchTurn = async () => {
        const dispatchFn =
          retried &&
          hasAcceptedCurrentTaskOnLiveRuntime &&
          !shouldInjectCheckpointSeed &&
          info.adapter.runtime.retryLastTurn
            ? info.adapter.runtime.retryLastTurn.bind(info.adapter.runtime)
            : info.adapter.runtime.sendTurn.bind(info.adapter.runtime);
        const send = () => {
          sameLoopAttempt += 1;
          return dispatchFn(
            {
              sessionId: info.runtimeSessionId,
              prompt: wirePrompt,
              outputSchema:
                state.message.typed && state.message.schema
                  ? (state.message.schema as Record<string, unknown>)
                  : undefined,
              signal: state.abortController.signal,
            },
            (evt) => {
              if (evt.kind === "token") {
                turnStreamedToken = true;
              } else if (evt.kind === "reasoning") {
                const rDelta =
                  typeof evt.data.delta === "string"
                    ? evt.data.delta
                    : typeof evt.data.text === "string"
                      ? evt.data.text
                      : "";
                turnReasoningLen += rDelta.length;
              } else if (evt.kind === "tool_start") {
                toolCalls += 1;
                turnToolCalls += 1;
                const toolName = String(evt.data.toolName ?? "tool");
                const target = typeof evt.data.target === "string" ? evt.data.target : undefined;
                if (
                  target &&
                  /write|edit|patch|create|save|append|delete|remove|rm|move/i.test(toolName)
                ) {
                  this.opts.turnRollback?.recordBeforeWrite(state.session.id, target);
                }
                latestTool = { name: toolName, ...(target ? { target } : {}) };
                if (!state.mutated && (toolName === "write_file" || toolName === "edit_file" || toolName === "run_command")) {
                  state.mutated = true;
                  this.opts.sink.askMutating(state.instance);
                }
                if (
                  toolName === "read_file" ||
                  toolName === "write_file" ||
                  toolName === "edit_file" ||
                  toolName === "grep" ||
                  toolName === "list_dir" ||
                  toolName === "run_command"
                ) {
                  worldToolCalls += 1;
                }
              } else if (evt.kind === "usage") {
                const explicitTotal =
                  typeof evt.data.totalTokens === "number" && Number.isFinite(evt.data.totalTokens)
                    ? Math.max(0, Math.round(evt.data.totalTokens))
                    : undefined;
                const fallbackTotal = Math.max(
                  0,
                  Math.round(
                    Number(evt.data.inputTokens ?? 0) +
                      Number(evt.data.outputTokens ?? 0) +
                      Number(evt.data.cachedReadTokens ?? evt.data.cachedTokens ?? 0) +
                      Number(evt.data.cachedWriteTokens ?? 0),
                  ),
                );
                const observedTotal = explicitTotal ?? fallbackTotal;
                const reqCount =
                  typeof evt.data.modelRequestCount === "number" &&
                  Number.isFinite(evt.data.modelRequestCount) &&
                  evt.data.modelRequestCount > 0
                    ? Math.floor(evt.data.modelRequestCount)
                    : Math.max(1, turnObservedRequests);
                turnObservedRequests = Math.max(turnObservedRequests, reqCount);
                const delta = observedTotal - turnReportedTokens;
                if (delta > 0 && !this.disposing && !state.abortController.signal.aborted) {
                  turnReportedTokens += delta;
                  const liveTurn = cumulativeModelRequests + turnObservedRequests;
                  // Strict ordering contract: askProgress MUST precede askStats in the same turn.
                  this.opts.sink.askProgress(state.instance, {
                    turn: liveTurn,
                    toolCalls,
                    ...(latestTool ? { lastTool: latestTool } : {}),
                  });
                  this.opts.sink.askStats(state.instance, {
                    tokens: delta,
                    toolCalls,
                    turns: liveTurn,
                    worldToolCalls,
                  });
                }
              }
              recordTurnRuntimeEvent({
                transcripts: this.opts.transcripts,
                sessionId: state.session.id,
                turnIndex: activeTurnIndex,
                scopeId: `run:${this.opts.runId}`,
                event: evt,
              });
              this.opts.bus.publish({
                scope: `run:${this.opts.runId}`,
                type: `session.${evt.kind}`,
                senderId: state.session.id,
                payload: {
                  runId: this.opts.runId,
                  sessionId: state.session.id,
                  runtimeSessionId: info.runtimeSessionId,
                  instance: state.instance,
                  ...evt.data,
                },
              });
            },
          );
        };

        if (state.message.options?.pool && this.opts.pools) {
          await using _permit = await this.opts.pools.acquire(
            state.message.options.pool,
            Math.max(1, Math.floor(state.message.options.limit ?? 1)),
            state.abortController.signal,
          );
          return send();
        }
        return send();
      };

      let outcome: TurnOutcome;
      if (pendingSwitchFailure) {
        outcome = pendingSwitchFailure;
        pendingSwitchFailure = undefined;
      } else {
        try {
          outcome = this.opts.lanes
            ? await this.opts.lanes.enqueue(`session:${state.session.id}`, dispatchTurn, {
                signal: state.abortController.signal,
              })
            : await dispatchTurn();
        } catch (err) {
          if (await tryApplyPendingModelSwitch(activeTurnIndex)) {
            continue;
          }
          if (this.disposing || state.settled || state.abortController.signal.aborted) {
            const current = this.opts.sessions.get(state.session.id);
            if (current?.status === "running") {
              this.setSessionStatus(state.session.id, "cancelled");
            }
            return;
          }
          const classified = classifyRuntimeError(err);
          outcome = {
            status: "failed",
            text: "",
            error: classified.message,
            errorClass: classified.kind,
            runtimeError: classified,
          };
        }
        // If the adapter transparently rebuilt the underlying runtime process (e.g., cold-start
        // empty model table recovery), keep persisted nativeSessionId synchronized.
        const liveRuntimeRecord = await info.adapter.runtime
          .getSessionStatus?.(info.runtimeSessionId)
          .catch(() => undefined);
        if (liveRuntimeRecord?.nativeSessionId) {
          const persisted = this.opts.sessions.getWithMetadata(state.session.id);
          if (persisted && persisted.session.nativeSessionId !== liveRuntimeRecord.nativeSessionId) {
            const synced: SessionRecord = {
              ...persisted.session,
              nativeSessionId: liveRuntimeRecord.nativeSessionId,
              updatedAt: Date.now(),
            };
            this.opts.sessions.upsert(synced, {
              mode: persisted.mode,
              scopeId: persisted.scopeId,
              metadata: persisted.metadata,
            });
          }
        }
      }

      if (state.pendingModelSwitch && !this.disposing && !state.settled) {
        flushTurnOutcome(outcome, false);
        await tryApplyPendingModelSwitch(activeTurnIndex);
        continue;
      }

      if (this.disposing || state.abortController.signal.aborted || outcome.status === "cancelled") {
        flushTurnOutcome(outcome, false);
        this.setSessionStatus(state.session.id, "cancelled");
        this.opts.transcripts?.append(
          {
            sessionId: state.session.id,
            turnIndex: activeTurnIndex,
            timestamp: Date.now(),
            kind: "turn_status",
            status: "cancelled",
            durationMs: Math.max(0, Date.now() - turnStartedAt),
          },
          { scopeId: `run:${this.opts.runId}` },
        );
        return;
      }

      // Turn-level / terminal-level invariant: normalize ALL outcomes unconditionally via
      // `normalizeTurnOutcome()` regardless of tool-call count or structuredResult presence.
      outcome = normalizeTurnOutcome(outcome);

      if (outcome.status === "failed") {
        this.opts.gateway?.recordHealthFailure(
          info.resolvedTarget.providerId || info.adapter.runtime.harnessId,
          info.resolvedTarget.modelId || "default",
          outcome.error ?? "Adapter turn failed",
          { harnessId: info.adapter.runtime.harnessId },
        );
        flushTurnOutcome(outcome, false);
        const errKind =
          outcome.errorClass ??
          outcome.runtimeError?.kind ??
          classifyRuntimeError(outcome.error ?? "Adapter turn failed").kind;
        const hadVerifiableHostReceipt =
          turnStreamedToken ||
          turnToolCalls > 0 ||
          turnReasoningLen > 0 ||
          (outcome.toolCallCount ?? 0) > 0 ||
          Boolean(outcome.lastReasoning?.trim()) ||
          Boolean(outcome.text?.trim());
        if (!hadVerifiableHostReceipt && requiresImmediateProcessTeardownAfterError(errKind)) {
          this.opts.transcripts?.setUserMessageAwaitingFullPromptDelivery(
            state.session.id,
            activeTurnIndex,
            true,
          );
        } else {
          if (retried?.awaitingFullPromptDelivery === true) {
            this.opts.transcripts?.setUserMessageAwaitingFullPromptDelivery(
              state.session.id,
              activeTurnIndex,
              false,
            );
          }
          if (!useCompactRetry) {
            info.fullPromptSentInRuntimeGen = info.runtimeGeneration;
          }
        }
        // Pausable provider stops park the session in `"waiting"` (not terminally `"failed"`)
        // so lossless resume preserves transient provider retries without triggering stale-failed resets.
        this.setSessionStatus(
          state.session.id,
          isPausableProviderErrorKind(errKind) ? "waiting" : "failed",
        );
        this.opts.transcripts?.append(
          {
            sessionId: state.session.id,
            turnIndex: activeTurnIndex,
            timestamp: Date.now(),
            kind: "turn_status",
            status: "failed",
            ...(outcome.error ? { error: outcome.error } : {}),
            durationMs: Math.max(0, Date.now() - turnStartedAt),
          },
          { scopeId: `run:${this.opts.runId}` },
        );
        const settledHistory = this.inspectActorSettledHistory(info.actor, info.seed);

        if (errKind === "session_not_found") {
          let finalStopErr: WorkflowError | undefined;
          if (!state.retriedSessionNotFound) {
            state.retriedSessionNotFound = true;
            try {
              await this.rebuildActorRuntimeSession(
                state,
                info,
                activeTurnIndex,
                "session_not_found",
              );
              if (!info.resumedNativeSession) {
                // Fresh native runtime has no memory of in-process repair/nudge prompts;
                // resend the full task prompt (with unconsumed checkpoint if present).
                nextPrompt = baseTaskPrompt;
              }
              continue;
            } catch (rebuildErr) {
              if (rebuildErr instanceof WorkflowError && rebuildErr.code === "ProviderStop") {
                finalStopErr = rebuildErr;
              } else {
                const classified = classifyRuntimeError(rebuildErr);
                if (classified.kind === "cancelled") {
                  if (await tryApplyPendingModelSwitch(activeTurnIndex)) {
                    continue;
                  }
                  if (this.disposing || state.settled || state.abortController.signal.aborted) {
                    this.setSessionStatus(state.session.id, "cancelled");
                    return;
                  }
                  // Adapter self-aborted during rebuild while the workflow ask is still active:
                  // never silently exit and strand the scheduler, and never issue a bogus
                  // `session_not_found` stopToken (preserving any pendingCheckpointSeed).
                  this.setSessionStatus(state.session.id, "waiting");
                  finalStopErr = new WorkflowError("ProviderStop", classified.message, {
                    providerStop: {
                      kind: "other",
                      reason: "transient",
                      providerId: info.canonicalModel,
                      modelId: info.resolvedTarget.modelId,
                      subagent: refToString(info.actor),
                      ...(info.actorName ? { subagentName: info.actorName } : {}),
                      sessionId: state.session.id,
                      ...(this.opts.sessions.get(state.session.id)?.nativeSessionId
                        ? { nativeSessionId: this.opts.sessions.get(state.session.id)?.nativeSessionId }
                        : {}),
                      rawMessage: classified.message.slice(0, 600),
                    },
                  });
                } else if (classified.kind === "session_not_found") {
                  finalStopErr = this.makeSessionNotFoundStop(
                    info.actor,
                    info.actorName,
                    info.canonicalModel,
                    info.resolvedTarget.modelId,
                    classified.message,
                    {
                      sessionId: state.session.id,
                      nativeSessionId: this.opts.sessions.get(state.session.id)?.nativeSessionId,
                      rawMessage: classified.message,
                    },
                  );
                } else {
                  // Preserve true provider error kind (auth / usage_limit / transient / content_blocked /
                  // unavailable) without issuing a bogus session_not_found stopToken.
                  const normalizedKind: RuntimeErrorKind =
                    classified.kind === "fatal" ? "unavailable" : classified.kind;
                  this.setSessionStatus(
                    state.session.id,
                    isPausableProviderErrorKind(normalizedKind) ? "waiting" : "failed",
                  );
                  finalStopErr = new WorkflowError("ProviderStop", classified.message, {
                    providerStop: {
                      kind: toProviderStopReason(normalizedKind),
                      reason: normalizedKind,
                      providerId: info.canonicalModel,
                      modelId: info.resolvedTarget.modelId,
                      subagent: refToString(info.actor),
                      ...(info.actorName ? { subagentName: info.actorName } : {}),
                      sessionId: state.session.id,
                      ...(this.opts.sessions.get(state.session.id)?.nativeSessionId
                        ? { nativeSessionId: this.opts.sessions.get(state.session.id)?.nativeSessionId }
                        : {}),
                      rawMessage: classified.message.slice(0, 600),
                    },
                  });
                }
              }
            }
          }
          const stopErr =
            finalStopErr ??
            this.makeSessionNotFoundStop(
              info.actor,
              info.actorName,
              info.canonicalModel,
              info.resolvedTarget.modelId,
              outcome.error ??
                `Native session for actor "${info.actorName ?? info.actor.siteId}" no longer exists. Reset actor session to rebuild from checkpoint.`,
              {
                sessionId: state.session.id,
                nativeSessionId: this.opts.sessions.get(state.session.id)?.nativeSessionId,
                rawMessage: outcome.error,
              },
            );
          if (!this.hasOtherActiveWork(state)) {
            this.drainAllPausedToStopRun(stopErr, state);
            return;
          }
          const actorLabel = info.actorName || info.actor.siteId;
          const parkedKind: RuntimeErrorKind =
            stopErr.providerStop?.kind === "session_not_found"
              ? "session_not_found"
              : ((stopErr.providerStop?.reason as RuntimeErrorKind | undefined) ?? "unavailable");
          const parkedMessage = stopErr.message || outcome.error || parkedKind;
          state.pausedOnProvider = {
            errKind: parkedKind,
            error: parkedMessage,
            stopErr,
          };
          this.opts.sink.askWaiting(state.instance, { cause: "backoff", reason: parkedKind });
          this.opts.transcripts?.append(
            {
              sessionId: state.session.id,
              turnIndex: activeTurnIndex,
              timestamp: Date.now(),
              kind: "system_notice",
              code:
                parkedKind === "session_not_found"
                  ? "actor_paused_session_not_found"
                  : "actor_paused_provider",
              message:
                parkedKind === "session_not_found"
                  ? `子代理「${actorLabel}」底层原生会话已失效，已安全暂停以保护已结算历史，其余并行子代理不受影响；全部同级任务完成后可执行「重置原生会话并从检查点重建」。`
                  : `子代理「${actorLabel}」重建运行时遭遇上游异常（${parkedKind}），已安全暂停，其余并行子代理不受影响。`,
              metadata: {
                errKind: parkedKind,
                model: info.canonicalModel,
                error: parkedMessage,
              },
            },
            { scopeId: `run:${this.opts.runId}` },
          );
          this.scheduleProviderDrainCheck();
          await waitForAbortSignal(state.abortController.signal);
          state.pausedOnProvider = undefined;
          if (await tryApplyPendingModelSwitch(activeTurnIndex)) {
            continue;
          }
          return;
        }

        // Preserve original nativeSessionId when actor already has settled history;
        // do not silently divert settled actors onto fallback models on provider errors.
        const canTryFallback =
          !settledHistory.hasSettledHistory &&
          (errKind === "usage_limit" ||
            errKind === "content_blocked" ||
            errKind === "transient" ||
            errKind === "unavailable");
        const candidateFallback = canTryFallback
          ? this.opts.fallbackModels?.find((m) => !info.triedModels.has(m.trim()))
          : undefined;

        if (candidateFallback) {
          const expectedRuntimeGen = info.runtimeGeneration;
          const expectedCanonicalModel = info.canonicalModel;
          const expectedRuntimeSessionId = info.runtimeSessionId;
          const expectedAbortController = state.abortController;
          const isFallbackStillAuthorized = (): boolean =>
            !this.disposing &&
            !state.settled &&
            !state.pendingModelSwitch &&
            state.abortController === expectedAbortController &&
            !expectedAbortController.signal.aborted &&
            info.runtimeGeneration === expectedRuntimeGen &&
            info.canonicalModel === expectedCanonicalModel &&
            info.runtimeSessionId === expectedRuntimeSessionId;

          try {
            info.triedModels.add(candidateFallback.trim());
            const nextTarget = await resolveOwningAdapterAndTarget({
              candidateModel: candidateFallback,
              adapters: this.opts.adapters,
              providers: this.opts.providers,
            });
            if (!isFallbackStillAuthorized()) {
              if (await tryApplyPendingModelSwitch(activeTurnIndex)) {
                continue;
              }
              return;
            }
            const policy = this.opts.getHandoffPolicy?.();
            const handoff = buildContextHandoff({
              fromSessionId: info.runtimeSessionId,
              fromHarnessId: info.adapter.runtime.harnessId,
              fromModel: info.canonicalModel,
              toModel: nextTarget.canonicalModel,
              reason: errKind === "usage_limit" ? "usage_limit" : "recovery",
              goal: state.message.instructions,
              summary: `Runtime interruption (${errKind}) encountered on ${info.canonicalModel} (${outcome.error ?? errKind}). Continuing seamlessly on ${nextTarget.canonicalModel}.`,
              recentMessages: info.recentMessages,
              ...(policy?.mode === "fixed" && policy.maxTokens !== undefined
                ? { maxTokens: policy.maxTokens }
                : policy?.mode !== "unlimited"
                  ? {
                      ...(nextTarget.target.contextWindow !== undefined
                        ? { targetContextWindow: nextTarget.target.contextWindow }
                        : {}),
                      ...(nextTarget.target.maxOutputTokens !== undefined
                        ? { targetMaxOutputTokens: nextTarget.target.maxOutputTokens }
                        : {}),
                      ...(policy?.ratio !== undefined ? { budgetRatio: policy.ratio } : {}),
                    }
                  : {}),
            });
            const prevRuntimeSessionId = info.runtimeSessionId;
            const replacementId = `${state.session.id}_fb_${info.triedModels.size}`;
            const spawnedReplacement = await nextTarget.adapter.runtime.spawnSession({
              sessionId: replacementId,
              cwd: this.opts.cwd,
              modelTarget: nextTarget.target,
              systemPrompt: info.actorSystemPrompt,
              permission:
                this.opts.permissionPolicy === "full-auto" ? "workspace-exec" : "workspace-write",
              ...(this.opts.permissionPolicy
                ? { permissionPolicy: this.opts.permissionPolicy }
                : {}),
              disallowedTools: [...DEFAULT_DISALLOWED_TOOLS, ...(this.opts.disallowedTools ?? [])],
              parentSessionId: this.opts.runId,
              role: info.actorName,
            });
            if (!isFallbackStillAuthorized()) {
              if (nextTarget.adapter.runtime.terminateSession) {
                await Promise.resolve(
                  nextTarget.adapter.runtime.terminateSession(spawnedReplacement.sessionId),
                ).catch(() => {});
              }
              if (await tryApplyPendingModelSwitch(activeTurnIndex)) {
                continue;
              }
              return;
            }
            if (info.adapter.runtime.terminateSession) {
              await Promise.resolve(
                info.adapter.runtime.terminateSession(prevRuntimeSessionId),
              ).catch(() => {});
            }
            if (!isFallbackStillAuthorized()) {
              if (nextTarget.adapter.runtime.terminateSession) {
                await Promise.resolve(
                  nextTarget.adapter.runtime.terminateSession(spawnedReplacement.sessionId),
                ).catch(() => {});
              }
              if (await tryApplyPendingModelSwitch(activeTurnIndex)) {
                continue;
              }
              return;
            }

            const now = Date.now();
            const commitFallbackOwnership = (): boolean => {
              if (!isFallbackStillAuthorized()) return false;
              const currentActorRow = this.opts.journal.getActor(
                this.opts.runId,
                info.actor.siteId,
                info.actor.ordinal,
              );
              const currentDriverRow = this.opts.journal.getDriverSession(
                this.opts.runId,
                info.actor.siteId,
                info.actor.ordinal,
              );
              if (
                (currentActorRow?.resolvedModel &&
                  currentActorRow.resolvedModel !== expectedCanonicalModel) ||
                (currentDriverRow?.resolvedModel &&
                  currentDriverRow.resolvedModel !== expectedCanonicalModel)
              ) {
                return false;
              }
              const logicalPrev = this.opts.sessions.getWithMetadata(state.session.id);
              this.opts.sessions.clearNativeSession(state.session.id);
              const logicalUpdated: SessionRecord = {
                ...(logicalPrev?.session ?? spawnedReplacement),
                sessionId: state.session.id,
                harnessId: nextTarget.adapter.runtime.harnessId,
                runtimeTier: nextTarget.adapter.runtime.tier,
                modelTarget: nextTarget.target,
                ...(spawnedReplacement.nativeSessionId
                  ? { nativeSessionId: spawnedReplacement.nativeSessionId }
                  : { nativeSessionId: undefined }),
                ...(spawnedReplacement.nativeDeepLink
                  ? { nativeDeepLink: spawnedReplacement.nativeDeepLink }
                  : {}),
                status: "running",
                updatedAt: now,
              };
              const logicalMeta = mergePreservedLogicalSessionMetadata(logicalPrev?.metadata, {
                actorSiteId: info.actor.siteId,
                actorOrdinal: info.actor.ordinal,
                plexusOwnedNativeSession: true,
                activeRuntimeSessionId: spawnedReplacement.sessionId,
                switchedFromModel: expectedCanonicalModel,
              });
              this.opts.sessions.upsert(logicalUpdated, {
                mode: "workflow",
                scopeId: `run:${this.opts.runId}`,
                metadata: logicalMeta,
              });
              this.opts.sessions.upsert(spawnedReplacement, {
                mode: "workflow",
                scopeId: `run:${this.opts.runId}`,
                metadata: {
                  logicalSessionId: state.session.id,
                  handoffFromSessionId: prevRuntimeSessionId,
                  actorSiteId: info.actor.siteId,
                  actorOrdinal: info.actor.ordinal,
                  plexusOwnedNativeSession: true,
                },
              });
              this.opts.journal.upsertDriverSession({
                runId: this.opts.runId,
                siteId: info.actor.siteId,
                ordinal: info.actor.ordinal,
                sessionId: state.session.id,
                harnessId: nextTarget.adapter.runtime.harnessId,
                resolvedModel: nextTarget.canonicalModel,
                status: "running",
                updatedAt: now,
              });
              if (currentActorRow) {
                this.opts.journal.putActor({
                  ...currentActorRow,
                  resolvedModel: nextTarget.canonicalModel,
                });
              }
              return true;
            };

            const committed = this.opts.runInTransaction
              ? this.opts.runInTransaction(commitFallbackOwnership)
              : commitFallbackOwnership();

            if (!committed) {
              if (nextTarget.adapter.runtime.terminateSession) {
                await Promise.resolve(
                  nextTarget.adapter.runtime.terminateSession(spawnedReplacement.sessionId),
                ).catch(() => {});
              }
              if (await tryApplyPendingModelSwitch(activeTurnIndex)) {
                continue;
              }
              return;
            }

            info.adapter = nextTarget.adapter;
            info.runtimeSessionId = spawnedReplacement.sessionId;
            info.canonicalModel = nextTarget.canonicalModel;
            info.resolvedTarget = nextTarget.target;
            info.resumedNativeSession = false;
            info.needsRuntimeReacquire = false;
            info.completedTurns = 0;
            info.runtimeGeneration += 1;
            info.fullPromptSentInRuntimeGen = undefined;
            info.triedModels.add(nextTarget.canonicalModel);
            this.opts.turnRollback?.registerAlias(spawnedReplacement.sessionId, state.session.id);

            this.opts.bus.publish({
              scope: `run:${this.opts.runId}`,
              type: "session.handoff",
              senderId: state.session.id,
              payload: {
                runId: this.opts.runId,
                logicalSessionId: state.session.id,
                handoff: handoff as unknown as Record<string, unknown>,
              },
            });
            const latestLogical = this.opts.sessions.get(state.session.id);
            if (latestLogical) {
              this.opts.bus.publish({
                scope: `run:${this.opts.runId}`,
                type: "session.updated",
                senderId: state.session.id,
                payload: { session: latestLogical },
              });
            }
            nextPrompt = `${renderContextHandoffPrompt(handoff)}\n\nResume and complete this task:\n${nextPrompt}`;
            continue;
          } catch {
            if (await tryApplyPendingModelSwitch(activeTurnIndex)) {
              continue;
            }
            // Fall through cleanly to ProviderStop or askFailed when fallback cannot initialize.
          }
        }

        if (isPausableProviderErrorKind(errKind)) {
          const stopErr = new WorkflowError(
            "ProviderStop",
            outcome.error ?? `Provider paused workflow (${errKind})`,
            {
              providerStop: {
                kind: toProviderStopReason(errKind),
                reason: errKind,
                providerId: info.canonicalModel,
              },
            },
          );
          if (!this.hasOtherActiveWork(state)) {
            this.drainAllPausedToStopRun(stopErr, state);
            return;
          }

          const actorLabel = info.actorName || info.actor.siteId;
          state.pausedOnProvider = {
            errKind,
            error: outcome.error ?? errKind,
            stopErr,
          };
          this.opts.sink.askWaiting(state.instance, { cause: "backoff", reason: errKind });
          this.opts.transcripts?.append(
            {
              sessionId: state.session.id,
              turnIndex: activeTurnIndex,
              timestamp: Date.now(),
              kind: "system_notice",
              code: "actor_paused_provider",
              message: `子代理「${actorLabel}」因提供方异常（${errKind}）已单独暂停，其余并行子代理将继续运行。可直接在节点或会话上「切换模型」，或在全部并发任务结束后统一断点续跑。`,
              metadata: {
                errKind,
                model: info.canonicalModel,
                error: outcome.error ?? errKind,
              },
            },
            { scopeId: `run:${this.opts.runId}` },
          );
          const raised = this.opts.broker.raiseEscalation({
            scope: `run:${this.opts.runId}`,
            actorId: refToString(info.actor),
            actorName: info.actorName,
            runId: this.opts.runId,
            ...(this.currentOwnerHost ? { ownerHost: this.currentOwnerHost } : {}),
            ...(this.currentParentSessionId ? { parentSessionId: this.currentParentSessionId } : {}),
            ...(this.opts.runName ? { summaryLabel: this.opts.runName } : {}),
            question: `子代理「${actorLabel}」因提供方拦截/异常（${errKind}）已单独暂停，其余并行子代理不受影响正在继续执行。可直接点击「切换模型」立即更换模型重跑，或回复重试。`,
            context: outcome.error ?? errKind,
            options: [{ value: "retry", label: "原模型重试 / Retry" }],
          });
          state.activeEscalationQid = raised.qid;
          this.emit({
            type: "escalation-raised",
            qid: raised.qid,
            actor: info.actor,
            ...(info.actorName ? { actorName: info.actorName } : {}),
            question: `子代理「${actorLabel}」因提供方拦截/异常（${errKind}）已单独暂停，其余并行子代理不受影响正在继续执行。`,
            context: outcome.error ?? errKind,
            askedAt: raised.askedAt,
          });
          this.scheduleProviderDrainCheck();

          let answer: string | undefined;
          try {
            answer = await raised.waitForAnswer(undefined, state.abortController.signal);
          } catch {
            if (await tryApplyPendingModelSwitch(activeTurnIndex)) {
              state.pausedOnProvider = undefined;
              continue;
            }
            if (this.disposing || state.settled || state.abortController.signal.aborted) {
              state.pausedOnProvider = undefined;
              this.dismissActiveEscalation(state, "Workflow stopped");
              return;
            }
            // User explicitly dismissed/ignored the escalation banner while the actor stays
            // paused on the provider error: clear the banner and wait quietly until either
            // the user switches this actor's model or all siblings finish & drain to stopped(provider).
            this.dismissActiveEscalation(state, "Dismissed by user");
            this.scheduleProviderDrainCheck();
            await waitForAbortSignal(state.abortController.signal);
            state.pausedOnProvider = undefined;
            if (await tryApplyPendingModelSwitch(activeTurnIndex)) {
              continue;
            }
            return;
          }

          const prevPaused = state.pausedOnProvider;
          state.activeEscalationQid = undefined;
          state.pausedOnProvider = undefined;
          this.emit({ type: "escalation-resolved", qid: raised.qid, answer });
          const trimmedAnswer = answer.trim();
          const shouldRebuildProcess =
            prevPaused !== undefined && requiresFreshRuntimeProcessAfterError(prevPaused.errKind);
          if (shouldRebuildProcess && !this.disposing && !state.settled) {
            try {
              await this.rebuildActorRuntimeSession(
                state,
                info,
                activeTurnIndex,
                prevPaused.errKind,
              );
            } catch (rebuildErr) {
              if (rebuildErr instanceof WorkflowError && rebuildErr.code === "ProviderStop") {
                if (!this.hasOtherActiveWork(state)) {
                  this.drainAllPausedToStopRun(rebuildErr, state);
                  return;
                }
                const errReason =
                  rebuildErr.providerStop?.kind === "session_not_found"
                    ? "session_not_found"
                    : ((rebuildErr.providerStop?.reason as RuntimeErrorKind | undefined) ??
                      "unavailable");
                state.pausedOnProvider = {
                  errKind: errReason,
                  error: rebuildErr.message,
                  stopErr: rebuildErr,
                };
                this.scheduleProviderDrainCheck();
                await waitForAbortSignal(state.abortController.signal);
                state.pausedOnProvider = undefined;
                if (await tryApplyPendingModelSwitch(activeTurnIndex)) {
                  continue;
                }
                return;
              }
              const classified = classifyRuntimeError(rebuildErr);
              pendingSwitchFailure = {
                status: "failed",
                text: "",
                error: classified.message,
                errorClass: classified.kind,
                runtimeError: classified,
              };
            }
          }
          if (trimmedAnswer && trimmedAnswer.toLowerCase() !== "retry") {
            nextPrompt = `Human response (${raised.qid}):\n${trimmedAnswer}\n\n${baseTaskPrompt}`;
          }
          continue;
        }

        if (await tryApplyPendingModelSwitch(activeTurnIndex)) {
          continue;
        }
        if (this.disposing || state.abortController.signal.aborted) {
          return;
        }

        this.opts.sink.askFailed(
          state.instance,
          new WorkflowError("DriverError", outcome.error ?? "Adapter turn failed"),
        );
        return;
      }

      if (retried?.awaitingFullPromptDelivery === true) {
        this.opts.transcripts?.setUserMessageAwaitingFullPromptDelivery(
          state.session.id,
          activeTurnIndex,
          false,
        );
      }
      info.fullPromptSentInRuntimeGen = info.runtimeGeneration;

      info.recentMessages.push({ role: "user", text: nextPrompt });
      if (outcome.text) {
        info.recentMessages.push({ role: "assistant", text: outcome.text });
      }
      if (info.recentMessages.length > 20) {
        info.recentMessages.splice(0, info.recentMessages.length - 20);
      }

      turns += 1;
      info.completedTurns += 1;
      // Record in-process checkpoint delivery to avoid duplicate prompt prepending on
      // same-process schema-repair/nudge/escalation follow-ups, while keeping durable
      // `pendingCheckpointSeed` & `session-reset-applied` strictly deferred until true
      // ask settlement acceptance.
      if (turnInjectedSeedDigest) {
        inProcessInjectedSeedDigest = turnInjectedSeedDigest;
        inProcessInjectedRuntimeGen = info.runtimeGeneration;
      }
      this.opts.gateway?.recordHealthSuccess(
        info.resolvedTarget.providerId || info.adapter.runtime.harnessId,
        info.resolvedTarget.modelId || "default",
        Math.max(0, Date.now() - turnStartedAt),
        { harnessId: info.adapter.runtime.harnessId },
      );
      flushTurnOutcome(outcome, true);
      this.opts.turnRollback?.commitTurn(state.session.id);
      this.setSessionStatus(state.session.id, "idle");
      this.opts.transcripts?.append(
        {
          sessionId: state.session.id,
          turnIndex: activeTurnIndex,
          timestamp: Date.now(),
          kind: "turn_status",
          status: "completed",
          durationMs: Math.max(0, Date.now() - turnStartedAt),
        },
        { scopeId: `run:${this.opts.runId}` },
      );
      info.messageCount += 2; // prompt + response
      this.sessionHistoryCounts.set(state.session.id, info.messageCount);

      if (this.opts.outbox && this.opts.enableCheckpoints !== false) {
        this.opts.outbox.enqueue({
          topic: TOPIC_GIT_CHECKPOINT,
          laneKey: `session:${state.session.id}`,
          dedupeKey: `ckpt:${state.session.id}:${info.actor.ordinal}:${turns}`,
          payload: {
            cwd: this.opts.cwd,
            sessionId: state.session.id,
            runId: this.opts.runId,
            turnIndex: turns,
            label: info.actorName,
          },
        });
        this.opts.bus.publish({
          scope: `run:${this.opts.runId}`,
          type: "outbox.enqueued",
          senderId: state.session.id,
          payload: { topic: TOPIC_GIT_CHECKPOINT, sessionId: state.session.id, turnIndex: turns },
        });
      }

      // Support always-on escalation convention returned cleanly by runtime adapters.
      const escalationReq = parseEscalationSignal(outcome.structuredResult, outcome.text, choiceOptions);
      if (escalationReq) {
        if (escalationsUsed >= WORKFLOW_MAX_ESCALATIONS_PER_ASK) {
          nextPrompt = WORKFLOW_ESCALATION_BUDGET_EXHAUSTED_PROMPT;
          continue;
        }
        escalationsUsed += 1;
        const raised = this.opts.broker.raiseEscalation({
          scope: `run:${this.opts.runId}`,
          actorId: refToString(info.actor),
          actorName: info.actorName,
          runId: this.opts.runId,
          ...(this.currentOwnerHost ? { ownerHost: this.currentOwnerHost } : {}),
          ...(this.currentParentSessionId ? { parentSessionId: this.currentParentSessionId } : {}),
          ...(this.opts.runName ? { summaryLabel: this.opts.runName } : {}),
          question: escalationReq.question,
          context: escalationReq.context,
          ...(escalationReq.options ? { options: escalationReq.options } : {}),
        });
        state.activeEscalationQid = raised.qid;
        this.emit({
          type: "escalation-raised",
          qid: raised.qid,
          actor: info.actor,
          ...(info.actorName ? { actorName: info.actorName } : {}),
          question: escalationReq.question,
          ...(escalationReq.context ? { context: escalationReq.context } : {}),
          askedAt: raised.askedAt,
        });
        let answer: string;
        try {
          answer = await raised.waitForAnswer(undefined, state.abortController.signal);
        } catch {
          if (await tryApplyPendingModelSwitch(activeTurnIndex)) {
            continue;
          }
          if (this.disposing || state.settled || state.abortController.signal.aborted) {
            this.dismissActiveEscalation(state, "Workflow stopped");
            return;
          }
          this.dismissActiveEscalation(state, "Dismissed by user");
          nextPrompt = `The user dismissed escalation (${raised.qid}) without additional input. Continue your task using your best judgment or clearly report any blocker.`;
          continue;
        }
        state.activeEscalationQid = undefined;
        this.emit({ type: "escalation-resolved", qid: raised.qid, answer });
        nextPrompt = `Human response to escalation (${raised.qid}):\n${answer}\n\nContinue your task and finalize your response.`;
        continue;
      }

      if (state.message.typed) {
        const verdictPromise = new Promise<SubmitVerdict | { kind: "cancelled" }>((resolve) => {
          state.verdictWaiter = resolve;
        });
        const payload = outcome.structuredResult ?? extractStructuredJson(outcome.text);
        if (payload !== undefined) {
          this.opts.sink.askSubmitAttempted(state.instance, payload);
        } else {
          this.opts.sink.askTurnEnded(state.instance, outcome.text);
        }
        const verdict = await verdictPromise;
        if (verdict.kind === "cancelled") {
          if (await tryApplyPendingModelSwitch(activeTurnIndex)) {
            continue;
          }
          return;
        }
        if (verdict.kind === "accept") {
          const settledRec = this.opts.journal.getNode(
            this.opts.runId,
            state.instance.siteId,
            state.instance.ordinal,
          );
          if (settledRec && settledRec.status === "completed") {
            commitConsumedCheckpointSeed(inProcessInjectedSeedDigest);
          }
          this.backfillMessageBoundary(state.instance, info.messageCount);
          return;
        }
        if (verdict.kind === "reject") {
          nextPrompt = formatSubmitViolationsPrompt(verdict.violations);
          continue;
        }
        nextPrompt = WORKFLOW_NUDGE_PROMPT;
        continue;
      }

      // Untyped ask settles synchronously inside askTurnEnded.
      this.opts.sink.askTurnEnded(state.instance, outcome.text);
      const settledRec = this.opts.journal.getNode(
        this.opts.runId,
        state.instance.siteId,
        state.instance.ordinal,
      );
      if (settledRec && settledRec.status === "completed") {
        commitConsumedCheckpointSeed(inProcessInjectedSeedDigest);
      }
      this.backfillMessageBoundary(state.instance, info.messageCount);
      return;
    }
  }

  private backfillMessageBoundary(instance: InstanceRef, messageBoundary: number): void {
    const rec = this.opts.journal.getNode(this.opts.runId, instance.siteId, instance.ordinal);
    if (rec && rec.status === "completed") {
      this.opts.journal.putNode({ ...rec, messageBoundary });
    }
  }
}

function parseEscalationSignal(
  structuredResult: unknown,
  text: string,
  fallbackOptions?: InteractionOption[],
): { question: string; context?: string; options?: InteractionOption[] } | undefined {
  const candidate = structuredResult ?? extractStructuredJson(text);
  if (typeof candidate !== "object" || candidate === null) return undefined;
  const obj = candidate as Record<string, unknown>;
  const esc =
    typeof obj.__plexusEscalate === "object" && obj.__plexusEscalate !== null
      ? (obj.__plexusEscalate as Record<string, unknown>)
      : obj.__plexus_escalate__ === true
        ? obj
        : undefined;
  if (!esc) return undefined;
  const q = esc.question;
  if (typeof q !== "string" || q.trim().length === 0) return undefined;
  const ctx = esc.context;
  const rawOptions = Array.isArray(esc.options) ? esc.options : undefined;
  const parsedOptions: InteractionOption[] | undefined = rawOptions
    ? rawOptions
        .filter((o): o is Record<string, unknown> => typeof o === "object" && o !== null)
        .map((o) => ({
          value: String(o.value ?? o.optionId ?? o.label ?? ""),
          label: String(o.label ?? o.value ?? ""),
          ...(typeof o.optionId === "string" ? { optionId: o.optionId } : {}),
          ...(typeof o.description === "string" ? { description: o.description } : {}),
          ...(o.requireReason === true ? { requireReason: true } : {}),
        }))
        .filter((o) => o.value.length > 0)
    : undefined;
  const effectiveOptions =
    parsedOptions && parsedOptions.length > 0 ? parsedOptions : fallbackOptions;
  return {
    question: q.trim(),
    ...(typeof ctx === "string" ? { context: ctx } : {}),
    ...(effectiveOptions && effectiveOptions.length > 0 ? { options: effectiveOptions } : {}),
  };
}
