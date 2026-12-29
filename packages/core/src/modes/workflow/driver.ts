import { existsSync, readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
import {
  buildContextHandoff,
  classifyRuntimeError,
  detectProviderErrorBannerInText,
  extractStructuredJson,
  isPausableProviderErrorKind,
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
import { resolveOutcomeTotalTokens } from "../../runtime/usage.js";
import { recordTurnRuntimeEvent } from "../../runtime/turn-utils.js";
import { TOPIC_GIT_CHECKPOINT } from "../../workspace/git-checkpoint.js";
import type { TurnRollbackManager } from "../../workspace/turn-rollback.js";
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
  verdictWaiter?: (verdict: SubmitVerdict) => void;
  pendingModelSwitch?: PendingActorModelSwitch;
  pausedOnProvider?: {
    errKind: RuntimeErrorKind;
    error: string;
    stopErr: WorkflowError;
  };
  activeEscalationQid?: string;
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
): "auth" | "invalid_request" | "not_configured" | "model_unavailable" | "quota" | "other" {
  switch (kind) {
    case "usage_limit":
      return "quota";
    case "auth":
      return "auth";
    case "unavailable":
      return "model_unavailable";
    case "invalid_request":
      return "invalid_request";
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
  canonicalModel: string;
  resolvedTarget: ModelTarget;
  runtimeSessionId: string;
  triedModels: Set<string>;
  recentMessages: HandoffMessage[];
  messageCount: number;
  completedTurns: number;
  resumedNativeSession?: boolean;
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
      const existingDriverSession = this.opts.journal.getDriverSession(
        this.opts.runId,
        actor.siteId,
        actor.ordinal,
      );

      const { candidate, pinnedModel } = this.resolveActorModelSelection(
        persona,
        actorRecord?.resolvedModel,
        seed?.resolvedModel,
      );

      const deterministicSessionId =
        actorRecord?.sessionId ??
        existingDriverSession?.sessionId ??
        `wf_${this.opts.runId}_${actor.siteId.replace(/[^a-zA-Z0-9_-]/g, "_")}_${actor.ordinal}`;

      // Idempotent seed prefix tracking for amend-resume transcript fidelity.
      const existingCount = this.sessionHistoryCounts.get(deterministicSessionId) ?? 0;
      const seededCount = seed && existingCount === 0 ? seed.messageCount : existingCount;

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
            `Workflow driver disposed before starting session "${deterministicSessionId}"`,
          );
        }

        const persistedSession = this.opts.sessions.get(deterministicSessionId);
        const effectivePermission =
          this.opts.permissionPolicy === "full-auto" ? "workspace-exec" : "workspace-write";
        if (persistedSession?.nativeSessionId && persistedSession.harnessId === adapter.runtime.harnessId) {
          if (!adapter.runtime.resumeSession) {
            throw new WorkflowError(
              "ProviderStop",
              `Harness "${adapter.runtime.harnessId}" does not support resuming persisted native session "${persistedSession.nativeSessionId}" for actor "${actorName ?? actor.siteId}". Original session preserved.`,
              {
                providerStop: {
                  kind: toProviderStopReason("unavailable"),
                  reason: "unavailable",
                  providerId: canonicalModel,
                },
              },
            );
          }
          try {
            const resumed = await adapter.runtime.resumeSession({
              sessionId: deterministicSessionId,
              nativeSessionId: persistedSession.nativeSessionId,
              cwd: this.opts.cwd,
              modelTarget: target,
              permission: effectivePermission,
              ...(this.opts.permissionPolicy ? { permissionPolicy: this.opts.permissionPolicy } : {}),
              parentSessionId: this.opts.runId,
              role: actorName,
            });
            spawned = {
              ...resumed,
              nativeSessionId: resumed.nativeSessionId ?? persistedSession.nativeSessionId,
              createdAt: persistedSession.createdAt,
            };
            resumedNativeSession = true;
          } catch (resumeErr) {
            const classified = classifyRuntimeError(resumeErr);
            const stopKind: RuntimeErrorKind =
              classified.kind === "fatal" ? "unavailable" : classified.kind;
            throw new WorkflowError(
              "ProviderStop",
              `Failed to resume native session "${persistedSession.nativeSessionId}" on "${adapter.runtime.harnessId}": ${classified.message}. Original session preserved.`,
              {
                providerStop: {
                  kind: toProviderStopReason(stopKind),
                  reason: stopKind,
                  providerId: canonicalModel,
                },
              },
            );
          }
        } else {
          spawned = await adapter.runtime.spawnSession({
            sessionId: deterministicSessionId,
            cwd: this.opts.cwd,
            modelTarget: target,
            systemPrompt: actorSystemPrompt,
            permission: effectivePermission,
            ...(this.opts.permissionPolicy ? { permissionPolicy: this.opts.permissionPolicy } : {}),
            disallowedTools: [...DEFAULT_DISALLOWED_TOOLS, ...(this.opts.disallowedTools ?? [])],
            parentSessionId: this.opts.runId,
            role: actorName,
          });
        }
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

      this.sessionHistoryCounts.set(spawned.sessionId, seededCount);
      this.sessionAdapters.set(spawned.sessionId, {
        adapter,
        actor,
        actorName,
        actorSystemPrompt,
        actorSkills: resolvedSkills.map((s) => s.name),
        canonicalModel,
        resolvedTarget: target,
        runtimeSessionId: spawned.sessionId,
        triedModels: new Set([canonicalModel]),
        recentMessages: [],
        messageCount: seededCount,
        completedTurns: 0,
        resumedNativeSession,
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

      const prevMeta = this.opts.sessions.getWithMetadata(deterministicSessionId)?.metadata;
      const plexusOwnedNativeSession =
        !resumedNativeSession || prevMeta?.plexusOwnedNativeSession === true;

      this.opts.sessions.upsert(spawned, {
        mode: "workflow",
        scopeId: `run:${this.opts.runId}`,
        metadata: {
          actorSiteId: actor.siteId,
          actorOrdinal: actor.ordinal,
          plexusOwnedNativeSession,
          ...(seed ? { seedSourceSessionId: seed.sourceSessionId, seedMessageCount: seed.messageCount } : {}),
        },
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
      state.verdictWaiter({ kind: "accept" });
    }
    const info = this.sessionAdapters.get(state.session.id);
    if (info) {
      void info.adapter.runtime.cancelSession(info.runtimeSessionId).catch(() => {});
    }
    this.scheduleProviderDrainCheck();
  }

  /**
   * Switches a workflow actor's runtime & model cleanly. If an ask is currently in-flight for
   * `(actorCoord.siteId, actorCoord.ordinal)`, cancels the old turn, rolls back touched files,
   * cleans Plexus-owned native session state, spawns on the new model, and seamlessly restarts
   * that ask inside `driveAskLoop` with zero skipped nodes.
   */
  async switchActorRuntime(
    actorCoord: { siteId: string; ordinal: number },
    next: { adapter: HarnessAdapter; target: ModelTarget; canonicalModel: string },
    hooks?: {
      cleanupOwnedNativeArtifacts?: PendingActorModelSwitch["cleanupOwnedNativeArtifacts"];
    },
  ): Promise<{ switchedActiveAsk: boolean; sessionId?: string }> {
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
      return { switchedActiveAsk: true, sessionId: activeAttempt.session.id };
    }

    if (matchedSessionId) {
      const info = this.sessionAdapters.get(matchedSessionId);
      const sessionMeta = this.opts.sessions.getWithMetadata(matchedSessionId);
      if (info) {
        if (info.adapter.runtime.terminateSession) {
          await Promise.resolve(info.adapter.runtime.terminateSession(info.runtimeSessionId)).catch(
            () => {},
          );
        }
        hooks?.cleanupOwnedNativeArtifacts?.(
          info.adapter.runtime.harnessId,
          sessionMeta?.session.nativeSessionId,
          sessionMeta?.metadata.plexusOwnedNativeSession === true,
        );
        this.opts.sessions.clearNativeSession(matchedSessionId);
        info.adapter = next.adapter;
        info.canonicalModel = next.canonicalModel;
        info.resolvedTarget = next.target;
        info.resumedNativeSession = false;
        info.completedTurns = 0;
        info.triedModels.add(next.canonicalModel);
      }
      if (sessionMeta) {
        const updatedRecord: SessionRecord = {
          ...sessionMeta.session,
          harnessId: next.adapter.runtime.harnessId,
          runtimeTier: next.adapter.runtime.tier,
          modelTarget: next.target,
          nativeSessionId: undefined,
          status: "idle",
          updatedAt: Date.now(),
        };
        this.opts.sessions.upsert(updatedRecord, {
          mode: sessionMeta.mode,
          scopeId: sessionMeta.scopeId,
          metadata: {
            ...sessionMeta.metadata,
            plexusOwnedNativeSession: false,
          },
        });
        this.opts.bus.publish({
          scope: sessionMeta.scopeId,
          type: "session.updated",
          senderId: matchedSessionId,
          payload: { session: updatedRecord },
        });
      }
    }

    return { switchedActiveAsk: false, ...(matchedSessionId ? { sessionId: matchedSessionId } : {}) };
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

    const effectivePermission =
      this.opts.permissionPolicy === "full-auto" ? "workspace-exec" : "workspace-write";
    const spawned = await req.adapter.runtime.spawnSession({
      sessionId: state.session.id,
      cwd: this.opts.cwd,
      modelTarget: req.target,
      systemPrompt: info.actorSystemPrompt,
      permission: effectivePermission,
      ...(this.opts.permissionPolicy ? { permissionPolicy: this.opts.permissionPolicy } : {}),
      disallowedTools: [...DEFAULT_DISALLOWED_TOOLS, ...(this.opts.disallowedTools ?? [])],
      parentSessionId: this.opts.runId,
      role: info.actorName,
    });
    if (this.disposing || state.settled) {
      if (req.adapter.runtime.terminateSession) {
        await Promise.resolve(req.adapter.runtime.terminateSession(spawned.sessionId)).catch(
          () => {},
        );
      }
      return;
    }

    info.adapter = req.adapter;
    info.runtimeSessionId = spawned.sessionId;
    info.canonicalModel = req.canonicalModel;
    info.resolvedTarget = req.target;
    info.resumedNativeSession = false;
    info.completedTurns = 0;
    info.triedModels.add(req.canonicalModel);
    this.opts.turnRollback?.registerAlias(spawned.sessionId, state.session.id);

    const activeSpawned: SessionRecord = {
      ...spawned,
      status: "running",
      updatedAt: Date.now(),
    };
    this.opts.sessions.upsert(activeSpawned, {
      mode: "workflow",
      scopeId: `run:${this.opts.runId}`,
      metadata: {
        actorSiteId: info.actor.siteId,
        actorOrdinal: info.actor.ordinal,
        plexusOwnedNativeSession: true,
        switchedFromModel: prevCanonical,
      },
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
   * Tears down a crippled underlying runtime process (e.g., after cold-start `loadCodeAssist: EOF`
   * left an empty model table in memory) and rebuilds a fresh runtime session before retrying.
   * Preserves native history via `resumeSession` when the actor already has persisted turns;
   * spawns a clean fresh session when no turns have completed yet.
   */
  private async rebuildActorRuntimeSession(
    state: AskAttemptState,
    info: DriverSessionEntry,
    activeTurnIndex: number,
    reason: string,
  ): Promise<void> {
    const prevMeta = this.opts.sessions.getWithMetadata(state.session.id);
    if (info.adapter.runtime.terminateSession) {
      await Promise.resolve(info.adapter.runtime.terminateSession(info.runtimeSessionId)).catch(
        () => {},
      );
    }

    const effectivePermission =
      this.opts.permissionPolicy === "full-auto" ? "workspace-exec" : "workspace-write";
    const hasPriorHistory = Boolean(
      info.completedTurns > 0 || info.messageCount > 0 || info.resumedNativeSession,
    );
    const nativeSessionId = prevMeta?.session.nativeSessionId;
    let rebuilt: SessionRecord;
    let resumedNative = false;

    if (hasPriorHistory && nativeSessionId && info.adapter.runtime.resumeSession) {
      try {
        const resumed = await info.adapter.runtime.resumeSession({
          sessionId: state.session.id,
          nativeSessionId,
          cwd: this.opts.cwd,
          modelTarget: info.resolvedTarget,
          permission: effectivePermission,
          ...(this.opts.permissionPolicy ? { permissionPolicy: this.opts.permissionPolicy } : {}),
          parentSessionId: this.opts.runId,
          role: info.actorName,
        });
        rebuilt = {
          ...resumed,
          nativeSessionId: resumed.nativeSessionId ?? nativeSessionId,
          createdAt: prevMeta?.session.createdAt ?? resumed.createdAt,
        };
        resumedNative = true;
      } catch (resumeErr) {
        if (info.completedTurns === 0 && info.messageCount === 0) {
          this.opts.sessions.clearNativeSession(state.session.id);
          rebuilt = await info.adapter.runtime.spawnSession({
            sessionId: state.session.id,
            cwd: this.opts.cwd,
            modelTarget: info.resolvedTarget,
            systemPrompt: info.actorSystemPrompt,
            permission: effectivePermission,
            ...(this.opts.permissionPolicy ? { permissionPolicy: this.opts.permissionPolicy } : {}),
            disallowedTools: [...DEFAULT_DISALLOWED_TOOLS, ...(this.opts.disallowedTools ?? [])],
            parentSessionId: this.opts.runId,
            role: info.actorName,
          });
        } else {
          throw resumeErr;
        }
      }
    } else {
      this.opts.sessions.clearNativeSession(state.session.id);
      rebuilt = await info.adapter.runtime.spawnSession({
        sessionId: state.session.id,
        cwd: this.opts.cwd,
        modelTarget: info.resolvedTarget,
        systemPrompt: info.actorSystemPrompt,
        permission: effectivePermission,
        ...(this.opts.permissionPolicy ? { permissionPolicy: this.opts.permissionPolicy } : {}),
        disallowedTools: [...DEFAULT_DISALLOWED_TOOLS, ...(this.opts.disallowedTools ?? [])],
        parentSessionId: this.opts.runId,
        role: info.actorName,
      });
    }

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
    this.opts.turnRollback?.registerAlias(rebuilt.sessionId, state.session.id);

    const activeRecord: SessionRecord = {
      ...rebuilt,
      status: "running",
      updatedAt: Date.now(),
    };
    this.opts.sessions.upsert(activeRecord, {
      mode: "workflow",
      scopeId: `run:${this.opts.runId}`,
      metadata: {
        ...(prevMeta?.metadata ?? {}),
        actorSiteId: info.actor.siteId,
        actorOrdinal: info.actor.ordinal,
        plexusOwnedNativeSession:
          !resumedNative || prevMeta?.metadata.plexusOwnedNativeSession === true,
      },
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
      const hasLiveNativeSession = Boolean(
        this.opts.sessions.get(state.session.id)?.nativeSessionId,
      );
      const useCompactRetry = Boolean(
        retried &&
          hasLiveNativeSession &&
          (info.resumedNativeSession || sameLoopAttempt > 0) &&
          (retried.entry.text.startsWith(WORKFLOW_RESUMED_HEADER) ||
            (retried.entry.retryCount ?? 0) >= 2),
      );
      const wirePrompt = useCompactRetry ? WORKFLOW_COMPACT_RETRY_PROMPT : nextPrompt;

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
          retried && info.adapter.runtime.retryLastTurn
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
              if (evt.kind === "tool_start") {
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
          throw err;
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

      // Some ACP/harness adapters emit plain-text provider error banners (e.g., Antigravity's
      // "⚠ Individual quota reached..." or "⚠ failed to construct executor: ...") as a
      // "completed" turn. Promote those into structured pausable provider failures so they never
      // burn nudges or poison nodes as permanent ResultNotSubmitted failures.
      if (
        outcome.status === "completed" &&
        (turnToolCalls === 0 || /^\s*(?:⚠|⚠️|❌|⛔|🚨)/.test(outcome.text)) &&
        outcome.structuredResult === undefined &&
        extractStructuredJson(outcome.text) === undefined
      ) {
        const bannerErr = detectProviderErrorBannerInText(outcome.text);
        if (bannerErr) {
          outcome = {
            ...outcome,
            status: "failed",
            error: outcome.text.trim(),
            errorClass: bannerErr.kind,
            runtimeError: bannerErr,
          };
        }
      }

      if (outcome.status === "failed") {
        this.opts.gateway?.recordHealthFailure(
          info.resolvedTarget.providerId || info.adapter.runtime.harnessId,
          info.resolvedTarget.modelId || "default",
          outcome.error ?? "Adapter turn failed",
          { harnessId: info.adapter.runtime.harnessId },
        );
        flushTurnOutcome(outcome, false);
        this.setSessionStatus(state.session.id, "failed");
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
        const errKind =
          outcome.errorClass ??
          outcome.runtimeError?.kind ??
          classifyRuntimeError(outcome.error ?? "Adapter turn failed").kind;
        const canTryFallback =
          errKind === "usage_limit" ||
          errKind === "content_blocked" ||
          errKind === "transient" ||
          errKind === "unavailable";
        const candidateFallback = canTryFallback
          ? this.opts.fallbackModels?.find((m) => !info.triedModels.has(m.trim()))
          : undefined;

        if (candidateFallback) {
          try {
            info.triedModels.add(candidateFallback.trim());
            const nextTarget = await resolveOwningAdapterAndTarget({
              candidateModel: candidateFallback,
              adapters: this.opts.adapters,
              providers: this.opts.providers,
            });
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
            if (this.disposing || state.abortController.signal.aborted) {
              if (nextTarget.adapter.runtime.terminateSession) {
                await Promise.resolve(
                  nextTarget.adapter.runtime.terminateSession(spawnedReplacement.sessionId),
                ).catch(() => {});
              }
              return;
            }
            if (info.adapter.runtime.terminateSession) {
              await Promise.resolve(
                info.adapter.runtime.terminateSession(prevRuntimeSessionId),
              ).catch(() => {});
            }
            info.adapter = nextTarget.adapter;
            info.runtimeSessionId = spawnedReplacement.sessionId;
            info.canonicalModel = nextTarget.canonicalModel;
            info.resolvedTarget = nextTarget.target;
            info.completedTurns = 0;
            info.triedModels.add(nextTarget.canonicalModel);
            this.opts.turnRollback?.registerAlias(spawnedReplacement.sessionId, state.session.id);
            this.opts.sessions.upsert(spawnedReplacement, {
              mode: "workflow",
              scopeId: `run:${this.opts.runId}`,
              metadata: {
                logicalSessionId: state.session.id,
                handoffFromSessionId: prevRuntimeSessionId,
              },
            });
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
            nextPrompt = `${renderContextHandoffPrompt(handoff)}\n\nResume and complete this task:\n${nextPrompt}`;
            continue;
          } catch {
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
            prevPaused !== undefined &&
            (prevPaused.errKind === "transient" || prevPaused.errKind === "unavailable");
          if (shouldRebuildProcess && !this.disposing && !state.settled) {
            try {
              await this.rebuildActorRuntimeSession(
                state,
                info,
                activeTurnIndex,
                prevPaused.errKind,
              );
            } catch (rebuildErr) {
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

        if (this.disposing || state.abortController.signal.aborted) {
          return;
        }

        this.opts.sink.askFailed(
          state.instance,
          new WorkflowError("DriverError", outcome.error ?? "Adapter turn failed"),
        );
        return;
      }

      info.recentMessages.push({ role: "user", text: nextPrompt });
      if (outcome.text) {
        info.recentMessages.push({ role: "assistant", text: outcome.text });
      }
      if (info.recentMessages.length > 20) {
        info.recentMessages.splice(0, info.recentMessages.length - 20);
      }

      turns += 1;
      info.completedTurns += 1;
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
        const verdictPromise = new Promise<SubmitVerdict>((resolve) => {
          state.verdictWaiter = resolve;
        });
        const payload = outcome.structuredResult ?? extractStructuredJson(outcome.text);
        if (payload !== undefined) {
          this.opts.sink.askSubmitAttempted(state.instance, payload);
        } else {
          this.opts.sink.askTurnEnded(state.instance, outcome.text);
        }
        const verdict = await verdictPromise;
        if (verdict.kind === "accept") {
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
