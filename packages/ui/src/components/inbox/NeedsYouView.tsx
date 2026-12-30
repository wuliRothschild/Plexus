import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  Bell,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  GripVertical,
  Inbox,
  ShieldAlert,
  Terminal,
  Workflow,
  X,
} from "lucide-react";
import {
  formatUserInputAnswersSummary,
  isInteractionActionableForHuman,
  isTerminalInteractionStatus,
  type HostSessionPreviewResponse,
  type InteractionDecision,
  type InteractionOption,
  type InteractionRequest,
  type RebindWorkflowOwnerRequest,
  type RuntimeModelCatalogEntry,
} from "@plexus/protocol";
import { getMessages, type Locale, type PlexusMessages } from "../../i18n/messages.js";
import type { PendingConfirmWorkflow } from "../../store/plexus-store.js";
import { CollapsiblePanel } from "../layout/CollapsiblePanel.js";
import { ResizableViewport } from "../layout/ResizableViewport.js";
import { WorkbenchViewHeader } from "../layout/WorkbenchViewHeader.js";
import { usePersistedOrder, useSortableList } from "../layout/sortable.js";
import { MarkdownBlocks } from "../sessions/MarkdownBlocks.js";
import { WorkflowApprovalCard } from "../workflow/WorkflowConfirmModal.js";
import type {
  HostSessionsQueryOptions,
  HostSessionsResponse,
} from "../workflow/WorkflowOwnerRebindModal.js";

export interface NeedsYouViewProps {
  interactions: InteractionRequest[];
  pendingApprovals?: PendingConfirmWorkflow[];
  workflowNamesById?: Record<string, string>;
  runtimeCatalog?: RuntimeModelCatalogEntry[];
  availableModels?: string[];
  catalogLoading?: boolean;
  onRefreshCatalog?: () => Promise<void> | void;
  initialSelectedKey?: string;
  locale?: Locale;
  onRespond?: (interactionId: string, decision: InteractionDecision) => void;
  onNudgeHole?: (runId: string, holeSiteId: string) => Promise<void> | void;
  onOpenWorkflowRun?: (runId: string) => void;
  onOpenSession?: (sessionId: string) => void;
  onApproveWorkflow?: (
    approval: PendingConfirmWorkflow,
    opts: { subagentModel?: string; maxConcurrency: number },
  ) => void;
  onRejectWorkflow?: (approval: PendingConfirmWorkflow, reason?: string) => void;
  registeredHarnesses?: readonly string[];
  onLoadHostSessions?: (opts?: HostSessionsQueryOptions) => Promise<HostSessionsResponse>;
  onLoadHostSessionPreview?: (
    hostKind: string,
    sessionId: string,
  ) => Promise<HostSessionPreviewResponse>;
  onRebindApprovalOwner?: (
    approvalId: string,
    req: RebindWorkflowOwnerRequest,
  ) => Promise<void> | void;
}

type CombinedPendingEntry =
  | {
      kind: "approval";
      key: string;
      createdAt: number;
      actionable: true;
      approval: PendingConfirmWorkflow;
    }
  | {
      kind: "interaction";
      key: string;
      createdAt: number;
      actionable: boolean;
      interaction: InteractionRequest;
    };

function isEditableElement(target: EventTarget | null): boolean {
  if (!target || typeof (target as HTMLElement).tagName !== "string") return false;
  const tag = (target as HTMLElement).tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function approvalItemKey(approval: PendingConfirmWorkflow, index: number): string {
  return `approval:${approval.approvalId ?? `${approval.scriptHash}:${approval.cwd}:${index}`}`;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatFullDateTime(ts: number | undefined): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return "";
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function formatClockTime(ts: number | undefined, nowMs: number): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return "";
  const d = new Date(ts);
  const now = new Date(nowMs);
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatRelativeAge(
  ts: number | undefined,
  nowMs: number,
  msg: PlexusMessages["inbox"],
): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return msg.justNow;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return msg.minutesAgo.replace("{n}", String(diffMin));
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return msg.hoursAgo.replace("{n}", String(diffHr));
  const diffDay = Math.floor(diffHr / 24);
  return msg.daysAgo.replace("{n}", String(diffDay));
}

function formatDurationShort(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 1) return "<1s";
  if (totalSec < 60) return `${totalSec}s`;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (min < 60) return sec > 0 ? `${min}m ${sec}s` : `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${hr}h ${remMin}m` : `${hr}h`;
}

function resolveRunId(item: InteractionRequest): string | undefined {
  if (item.runId?.trim()) return item.runId.trim();
  if (item.scope.startsWith("run:")) {
    const sliced = item.scope.slice("run:".length).trim();
    return sliced || undefined;
  }
  return undefined;
}

function resolveWorkflowName(
  item: InteractionRequest,
  workflowNamesById?: Record<string, string>,
): string | undefined {
  const explicit = item.summaryLabel?.trim();
  if (explicit) return explicit;
  const runId = resolveRunId(item);
  if (!runId) return undefined;
  return workflowNamesById?.[runId]?.trim() || undefined;
}

function isOpenableSessionId(item: InteractionRequest): boolean {
  const sid = item.sessionId?.trim();
  if (!sid) return false;
  const runId = resolveRunId(item);
  if (runId && sid === runId) return false;
  // Exclude internal workflow actor site coordinates (e.g. `actor#21@5` / `hole#abc/actor#3@1`).
  if (/(?:^|\/)actor#\d+@\d+$/.test(sid)) return false;
  return true;
}

function resolveResponderLabel(
  item: InteractionRequest,
  msg: PlexusMessages["inbox"],
): string | undefined {
  const raw = item.responderId?.trim();
  if (!raw) {
    return item.status === "cancelled" || item.status === "expired"
      ? msg.responderSystem
      : undefined;
  }
  const lower = raw.toLowerCase();
  if (lower === "human" || lower === "user" || lower === "ui") return msg.responderYou;
  if (lower === "system" || lower === "daemon") return msg.responderSystem;
  if (
    lower === "agent" ||
    lower.startsWith("agent:") ||
    lower.startsWith("mcp:") ||
    lower.startsWith("host:") ||
    (item.parentSessionId && raw === item.parentSessionId)
  ) {
    return msg.responderAgent;
  }
  return raw;
}

function resolveDecisionSummary(
  item: InteractionRequest,
  msg: PlexusMessages["inbox"],
): string {
  const d = item.decision;
  if (!d) return msg.statusLabels[item.status];
  const matchedLabel =
    d.label?.trim() ||
    item.options?.find(
      (opt) =>
        (d.optionId && opt.optionId === d.optionId) || (d.value && opt.value === d.value),
    )?.label;
  if (d.outcome === "selected") {
    const primary = matchedLabel || d.value?.trim();
    const note = d.reason?.trim() || (d.text?.trim() && d.text.trim() !== d.value?.trim() ? d.text.trim() : undefined);
    const joined = [primary, note].filter(Boolean).join(" — ");
    return joined || msg.statusLabels[item.status];
  }
  if (d.outcome === "answered") {
    const structured = formatUserInputAnswersSummary(item.questions, d.answers);
    return structured || d.text?.trim() || d.reason?.trim() || matchedLabel || d.value?.trim() || msg.statusLabels.answered;
  }
  return d.reason?.trim() || d.text?.trim() || msg.statusLabels.cancelled;
}

function buildPromptPreview(prompt: string, maxLen = 150): string {
  const cleaned = prompt
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[#>*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

/**
 * Unified 5-in-1 human triage queue (`workflow_approval`, `acp_permission`, `workflow_ask`,
 * `broker_escalation`, `teamwork_gate`) allowing non-blocking shelved approvals and keyboard triage.
 */
export function NeedsYouView({
  interactions,
  pendingApprovals = [],
  workflowNamesById,
  runtimeCatalog,
  availableModels = [],
  catalogLoading = false,
  onRefreshCatalog,
  initialSelectedKey,
  locale = "zh-CN",
  onRespond,
  onNudgeHole,
  onOpenWorkflowRun,
  onOpenSession,
  onApproveWorkflow,
  onRejectWorkflow,
  registeredHarnesses,
  onLoadHostSessions,
  onLoadHostSessionPreview,
  onRebindApprovalOwner,
}: NeedsYouViewProps) {
  const allMsg = getMessages(locale);
  const msg = allMsg.inbox;
  const wfMsg = allMsg.workflow;
  const [nudgedById, setNudgedById] = useState<Record<string, boolean>>({});
  const [expandedResolvedById, setExpandedResolvedById] = useState<Record<string, boolean>>({});
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const { combinedPending, actionableCount, resolvedItems } = useMemo(() => {
    const approvalEntries: CombinedPendingEntry[] = [...pendingApprovals]
      .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
      .map((approval, idx) => ({
        kind: "approval",
        key: approvalItemKey(approval, idx),
        createdAt: approval.createdAt ?? 0,
        actionable: true,
        approval,
      }));

    const actionableInteractions: CombinedPendingEntry[] = [];
    const backgroundInteractions: CombinedPendingEntry[] = [];
    const resolved: InteractionRequest[] = [];
    for (const item of interactions) {
      if (!isTerminalInteractionStatus(item.status)) {
        const actionable = isInteractionActionableForHuman(item);
        const entry: CombinedPendingEntry = {
          kind: "interaction",
          key: `interaction:${item.interactionId}`,
          createdAt: item.createdAt ?? 0,
          actionable,
          interaction: item,
        };
        if (actionable) {
          actionableInteractions.push(entry);
        } else {
          backgroundInteractions.push(entry);
        }
      } else {
        resolved.push(item);
      }
    }

    resolved.sort(
      (a, b) =>
        (b.resolvedAt ?? b.updatedAt ?? b.createdAt) -
        (a.resolvedAt ?? a.updatedAt ?? a.createdAt),
    );

    return {
      combinedPending: [
        ...approvalEntries,
        ...actionableInteractions,
        ...backgroundInteractions,
      ],
      actionableCount: approvalEntries.length + actionableInteractions.length,
      resolvedItems: resolved,
    };
  }, [interactions, pendingApprovals]);

  const getPendingKey = useCallback((entry: CombinedPendingEntry) => entry.key, []);
  const [orderedPending, setPendingOrder] = usePersistedOrder(
    "inbox-queue",
    combinedPending,
    getPendingKey,
  );
  const queueSortable = useSortableList({
    scope: "inbox-queue",
    ids: useMemo(() => orderedPending.map((e) => e.key), [orderedPending]),
    onReorder: (nextIds) => setPendingOrder(nextIds),
  });

  const [selectedKey, setSelectedKey] = useState<string | undefined>(initialSelectedKey);
  const [selectedOptionById, setSelectedOptionById] = useState<
    Record<string, InteractionOption | undefined>
  >({});
  const [textById, setTextById] = useState<Record<string, string>>({});
  const [questionChoicesById, setQuestionChoicesById] = useState<
    Record<string, Record<string, string[]>>
  >({});
  const [questionOtherById, setQuestionOtherById] = useState<
    Record<string, Record<string, string>>
  >({});
  const [validationError, setValidationError] = useState<string | undefined>();

  useEffect(() => {
    if (initialSelectedKey) {
      setSelectedKey(initialSelectedKey);
      setValidationError(undefined);
    }
  }, [initialSelectedKey]);

  const activeIdx = useMemo(() => {
    if (orderedPending.length === 0) return -1;
    if (selectedKey) {
      const idx = orderedPending.findIndex((i) => i.key === selectedKey);
      if (idx !== -1) return idx;
    }
    return 0;
  }, [orderedPending, selectedKey]);

  const activeEntry = activeIdx >= 0 ? orderedPending[activeIdx] : undefined;

  const submitItem = (item: InteractionRequest) => {
    if (!onRespond) return;

    if (item.questions && item.questions.length > 0) {
      const pickedMap = questionChoicesById[item.interactionId] ?? {};
      const otherMap = questionOtherById[item.interactionId] ?? {};
      const answers: Record<string, string[]> = {};
      for (const q of item.questions) {
        const picked = pickedMap[q.id] ?? [];
        const other = (otherMap[q.id] ?? "").trim();
        const combined = [...picked, ...(other ? [other] : [])].filter(Boolean);
        if (combined.length > 0) {
          answers[q.id] = combined;
        }
      }
      const fallbackNote = (textById[item.interactionId] ?? "").trim();
      if (Object.keys(answers).length === 0 && fallbackNote && item.questions.length === 1) {
        answers[item.questions[0]!.id] = [fallbackNote];
      }
      if (Object.keys(answers).length === 0) {
        setValidationError(msg.answerAllQuestionsHint);
        return;
      }
      setValidationError(undefined);
      const summary = formatUserInputAnswersSummary(item.questions, answers) || fallbackNote;
      onRespond(item.interactionId, {
        outcome: "answered",
        answers,
        ...(summary ? { text: summary, value: summary.slice(0, 256) } : {}),
        ...(fallbackNote && fallbackNote !== summary ? { reason: fallbackNote } : {}),
      });
      return;
    }

    const chosenOption = selectedOptionById[item.interactionId] ?? item.options?.[0];
    const enteredText = (textById[item.interactionId] ?? "").trim();

    if (item.options && item.options.length > 0 && chosenOption) {
      if (chosenOption.requireReason && !enteredText) {
        setValidationError(msg.requireReasonHint);
        return;
      }
      setValidationError(undefined);
      onRespond(item.interactionId, {
        outcome: "selected",
        value: chosenOption.value,
        ...(chosenOption.optionId ? { optionId: chosenOption.optionId } : {}),
        ...(enteredText ? { reason: enteredText, text: enteredText } : {}),
      });
      return;
    }

    if (!enteredText) {
      setValidationError(msg.requireReasonHint);
      return;
    }
    setValidationError(undefined);
    onRespond(item.interactionId, {
      outcome: "answered",
      text: enteredText,
    });
  };

  const declineItem = (item: InteractionRequest) => {
    if (!onRespond) return;
    const enteredText = (textById[item.interactionId] ?? "").trim();
    setValidationError(undefined);
    onRespond(item.interactionId, {
      outcome: "cancelled",
      ...(enteredText ? { reason: enteredText } : {}),
    });
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (combinedPending.length === 0 || activeIdx < 0 || !activeEntry) return;
    const editable = isEditableElement(e.target);

    if (activeEntry.kind === "interaction" && e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submitItem(activeEntry.interaction);
      return;
    }

    if (editable) return;

    if (e.key === "j" || e.key === "J" || e.key === "ArrowDown") {
      e.preventDefault();
      const nextIdx = Math.min(orderedPending.length - 1, activeIdx + 1);
      setSelectedKey(orderedPending[nextIdx]?.key);
      setValidationError(undefined);
      return;
    }

    if (e.key === "k" || e.key === "K" || e.key === "ArrowUp") {
      e.preventDefault();
      const prevIdx = Math.max(0, activeIdx - 1);
      setSelectedKey(orderedPending[prevIdx]?.key);
      setValidationError(undefined);
      return;
    }

    if (
      activeEntry.kind === "interaction" &&
      /^[1-9]$/.test(e.key) &&
      activeEntry.interaction.options &&
      activeEntry.interaction.options.length > 0
    ) {
      const opt = activeEntry.interaction.options[Number(e.key) - 1];
      if (opt) {
        e.preventDefault();
        setSelectedOptionById((prev) => ({
          ...prev,
          [activeEntry.interaction.interactionId]: opt,
        }));
        setValidationError(undefined);
      }
    }
  };

  return (
    <div
      className="plexus-stage-root plexus-inbox-layout plexus-view-enter"
      tabIndex={0}
      aria-label={msg.title}
      onKeyDown={handleKeyDown}
    >
      <WorkbenchViewHeader
        icon={<Inbox size={15} />}
        title={msg.title}
        badge={actionableCount}
        actions={
          <span
            className="plexus-row-gap plexus-mono-muted"
            style={{ gap: 6, fontSize: 11 }}
            title={msg.shortcutsHint}
          >
            <kbd className="plexus-kbd">J</kbd>
            <kbd className="plexus-kbd">K</kbd>
            <span>{msg.shortcutNav}</span>
            <kbd className="plexus-kbd">1-9</kbd>
            <span>{msg.shortcutPick}</span>
            <kbd className="plexus-kbd">Enter</kbd>
            <span>{msg.shortcutSubmit}</span>
          </span>
        }
      />

      {orderedPending.length === 0 ? (
        <section className="plexus-panel">
          <p className="plexus-mono-muted" style={{ margin: 0 }}>
            {msg.emptyHint}
          </p>
        </section>
      ) : (
        <div className="plexus-inbox-grid">
          <ResizableViewport
            storageKey="inbox-queue"
            defaultHeight={560}
            minHeight={220}
            className="plexus-inbox-queue-frame"
          >
            <div className="plexus-inbox-list" role="listbox" aria-label={msg.queueLabel}>
              {orderedPending.map((entry) => {
                const isActive = activeEntry?.key === entry.key;
                if (entry.kind === "approval") {
                  const a = entry.approval;
                  const sentClock = formatClockTime(a.createdAt, nowMs);
                  const sentAge = formatRelativeAge(a.createdAt, nowMs, msg);
                  return (
                    <button
                      key={entry.key}
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      className="plexus-inbox-row plexus-sortable-item"
                      data-active={isActive ? "true" : "false"}
                      {...queueSortable.getItemProps(entry.key)}
                      onClick={() => {
                        setSelectedKey(entry.key);
                        setValidationError(undefined);
                      }}
                    >
                      <div className="plexus-row-between" style={{ width: "100%", gap: 6 }}>
                        <span className="plexus-row-nowrap" style={{ gap: 4 }}>
                          <GripVertical size={11} className="plexus-drag-grip" aria-hidden="true" />
                          <span className="plexus-badge" style={{ color: "var(--plexus-accent)" }}>
                            {msg.kindLabels.workflow_approval}
                          </span>
                        </span>
                        {sentClock ? (
                          <span
                            className="plexus-inbox-row-time"
                            data-testid="inbox-row-time"
                            title={formatFullDateTime(a.createdAt)}
                          >
                            {sentClock}
                          </span>
                        ) : null}
                      </div>
                      <div className="plexus-inbox-row-title">
                        {a.name ?? wfMsg.defaultTitle}
                      </div>
                      <div className="plexus-inbox-row-meta">
                        <span className="plexus-row-title-ellipsis">
                          {a.phaseNames.length} {wfMsg.stagesUnit}
                        </span>
                        {sentAge ? <span className="plexus-inbox-row-age">{sentAge}</span> : null}
                      </div>
                    </button>
                  );
                }

                const item = entry.interaction;
                const wfName = resolveWorkflowName(item, workflowNamesById);
                const sourceMeta = [wfName, item.actorName].filter(Boolean).join(" · ") || item.sessionId.slice(0, 12);
                const sentClock = formatClockTime(item.createdAt, nowMs);
                const sentAge = formatRelativeAge(item.createdAt, nowMs, msg);
                const isHoleAwaiting =
                  item.sourceKind === "workflow_hole" && item.briefState === "awaiting_agent";
                const isAgentHandling = !entry.actionable && !isHoleAwaiting;
                return (
                  <button
                    key={entry.key}
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    className="plexus-inbox-row plexus-sortable-item"
                    data-active={isActive ? "true" : "false"}
                    data-actionable={entry.actionable ? "true" : "false"}
                    {...queueSortable.getItemProps(entry.key)}
                    onClick={() => {
                      setSelectedKey(entry.key);
                      setValidationError(undefined);
                    }}
                  >
                    <div className="plexus-row-between" style={{ width: "100%", gap: 6 }}>
                      <span className="plexus-row-nowrap" style={{ gap: 4 }}>
                        <GripVertical size={11} className="plexus-drag-grip" aria-hidden="true" />
                        <span className="plexus-badge">{msg.kindLabels[item.sourceKind]}</span>
                        {isHoleAwaiting ? (
                          <span className="plexus-mono-muted" style={{ fontSize: 10.5 }}>
                            {msg.awaitingAgentBriefBadge}
                          </span>
                        ) : isAgentHandling ? (
                          <span className="plexus-mono-muted" style={{ fontSize: 10.5 }}>
                            {msg.agentHandlingBadge}
                          </span>
                        ) : null}
                      </span>
                      {sentClock ? (
                        <span
                          className="plexus-inbox-row-time"
                          data-testid="inbox-row-time"
                          title={formatFullDateTime(item.createdAt)}
                        >
                          {sentClock}
                        </span>
                      ) : null}
                    </div>
                    <div className="plexus-inbox-row-title">{item.title}</div>
                    <div className="plexus-inbox-row-meta">
                      <span className="plexus-row-title-ellipsis">{sourceMeta}</span>
                      {sentAge ? <span className="plexus-inbox-row-age">{sentAge}</span> : null}
                    </div>
                  </button>
                );
              })}
            </div>
          </ResizableViewport>

          {activeEntry?.kind === "approval" ? (
            <section className="plexus-panel plexus-inbox-detail">
              {activeEntry.approval.createdAt ? (
                <div
                  className="plexus-inbox-detail-meta"
                  data-testid="inbox-detail-time"
                  title={formatFullDateTime(activeEntry.approval.createdAt)}
                >
                  <span className="plexus-inbox-meta-chip">
                    <Clock size={11} aria-hidden="true" />
                    <span>
                      {msg.sentAtLabel} {formatClockTime(activeEntry.approval.createdAt, nowMs)}
                      {" · "}
                      {formatRelativeAge(activeEntry.approval.createdAt, nowMs, msg)}
                    </span>
                  </span>
                </div>
              ) : null}
              <WorkflowApprovalCard
                key={activeEntry.key}
                name={activeEntry.approval.name}
                scriptHash={activeEntry.approval.scriptHash}
                scriptText={activeEntry.approval.scriptText}
                cwd={activeEntry.approval.cwd}
                ownerHost={activeEntry.approval.ownerHost}
                ownerLabel={activeEntry.approval.ownerLabel}
                parentSessionId={activeEntry.approval.parentSessionId}
                graph={activeEntry.approval.graph}
                phaseNames={activeEntry.approval.phaseNames}
                modelBindings={activeEntry.approval.modelBindings}
                declaredArtifacts={activeEntry.approval.declaredArtifacts}
                worldRunCommands={activeEntry.approval.worldRunCommands}
                runtimeCatalog={runtimeCatalog}
                availableModels={availableModels}
                catalogLoading={catalogLoading}
                onRefreshCatalog={onRefreshCatalog}
                registeredHarnesses={registeredHarnesses}
                onLoadHostSessions={onLoadHostSessions}
                onLoadHostSessionPreview={onLoadHostSessionPreview}
                onRebindOwner={
                  activeEntry.approval.approvalId && onRebindApprovalOwner
                    ? (req) => onRebindApprovalOwner(activeEntry.approval.approvalId!, req)
                    : undefined
                }
                variant="inline"
                onConfirm={(opts) => onApproveWorkflow?.(activeEntry.approval, opts)}
                onCancel={(reason) => onRejectWorkflow?.(activeEntry.approval, reason)}
              />
            </section>
          ) : null}

          {activeEntry?.kind === "interaction" ? (
            (() => {
              const activeItem = activeEntry.interaction;
              const isHoleBrief = activeItem.sourceKind === "workflow_hole";
              const isAwaitingBrief = isHoleBrief && activeItem.briefState === "awaiting_agent";
              const isAgentHandling = !activeEntry.actionable && !isAwaitingBrief;
              const statusBadgeText = isHoleBrief
                ? activeItem.briefState === "ready"
                  ? msg.briefReadyBadge
                  : msg.awaitingAgentBriefBadge
                : isAgentHandling
                  ? msg.agentHandlingBadge
                  : msg.statusLabels[activeItem.status];
              const wfRunId = resolveRunId(activeItem);
              const wfName = resolveWorkflowName(activeItem, workflowNamesById);
              const canOpenSession = Boolean(onOpenSession && isOpenableSessionId(activeItem));
              const canOpenWorkflow = Boolean(onOpenWorkflowRun && wfRunId);
              const sentClock = formatClockTime(activeItem.createdAt, nowMs);
              const sentAge = formatRelativeAge(activeItem.createdAt, nowMs, msg);
              const metaParts = [
                msg.kindLabels[activeItem.sourceKind],
                ...(wfName ? [wfName] : []),
                ...(activeItem.actorName
                  ? [activeItem.actorName]
                  : !wfName
                    ? [activeItem.sessionId]
                    : []),
              ];
              return (
                <section className="plexus-panel plexus-inbox-detail">
                  <div className="plexus-row-between" style={{ gap: 8 }}>
                    <div className="plexus-row-gap" style={{ gap: 8, minWidth: 0 }}>
                      <ShieldAlert size={14} style={{ color: "var(--plexus-warning)", flexShrink: 0 }} />
                      <strong className="plexus-row-title-ellipsis">{activeItem.title}</strong>
                    </div>
                    <span className="plexus-badge" style={{ flexShrink: 0 }}>{statusBadgeText}</span>
                  </div>

                  <div className="plexus-inbox-detail-meta">
                    <div className="plexus-inbox-meta-left">
                      <span className="plexus-mono-muted">{metaParts.join(" · ")}</span>
                      {sentClock ? (
                        <span
                          className="plexus-inbox-meta-chip"
                          data-testid="inbox-detail-time"
                          title={formatFullDateTime(activeItem.createdAt)}
                        >
                          <Clock size={11} aria-hidden="true" />
                          <span>
                            {msg.sentAtLabel} {sentClock}
                            {sentAge ? ` · ${sentAge}` : ""}
                          </span>
                        </span>
                      ) : null}
                    </div>
                    {canOpenWorkflow || canOpenSession ? (
                      <div className="plexus-row-gap" style={{ gap: 6, flexShrink: 0 }}>
                        {canOpenWorkflow && wfRunId ? (
                          <button
                            type="button"
                            className="plexus-btn plexus-inbox-jump-btn"
                            onClick={() => onOpenWorkflowRun?.(wfRunId)}
                          >
                            <Workflow size={11} />
                            <span>{msg.openWorkflowBtn}</span>
                          </button>
                        ) : null}
                        {canOpenSession ? (
                          <button
                            type="button"
                            className="plexus-btn plexus-inbox-jump-btn"
                            onClick={() => onOpenSession?.(activeItem.sessionId)}
                          >
                            <Terminal size={11} />
                            <span>{msg.openSessionBtn}</span>
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>

                  <ResizableViewport
                    storageKey="inbox-brief"
                    defaultHeight={360}
                    minHeight={140}
                    className="plexus-inbox-brief-frame"
                    bodyClassName="plexus-inbox-brief"
                  >
                    <MarkdownBlocks
                      markdown={activeItem.prompt}
                      copyLabel={wfMsg.script.copyBtn}
                      copiedLabel={wfMsg.script.copiedBtn}
                    />
                  </ResizableViewport>

                  {isAwaitingBrief ? (
                    <div className="plexus-confirm-section" style={{ gap: 8 }}>
                      <div className="plexus-mono-muted" style={{ fontSize: 12 }}>
                        {msg.awaitingAgentBriefHint}
                      </div>
                      {onNudgeHole && activeItem.runId && activeItem.holeSiteId ? (
                        <div className="plexus-row-gap" style={{ gap: 8 }}>
                          <button
                            type="button"
                            className="plexus-btn"
                            onClick={() => {
                              setNudgedById((prev) => ({ ...prev, [activeItem.interactionId]: true }));
                              void onNudgeHole(activeItem.runId!, activeItem.holeSiteId!);
                            }}
                          >
                            <Bell size={13} />
                            <span>{msg.nudgeMainAgentBtn}</span>
                          </button>
                          {nudgedById[activeItem.interactionId] ? (
                            <span className="plexus-mono-muted" style={{ fontSize: 11.5 }}>
                              {msg.nudgeSentHint}
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  ) : isAgentHandling ? (
                    <div className="plexus-mono-muted" style={{ fontSize: 12 }}>
                      {msg.agentHandlingHint}
                    </div>
                  ) : null}

                  {activeItem.questions && activeItem.questions.length > 0 ? (
                    <div className="plexus-inbox-questions" data-testid="inbox-structured-questions">
                      {activeItem.questions.map((q, qIdx) => {
                        const picked =
                          questionChoicesById[activeItem.interactionId]?.[q.id] ?? [];
                        const otherVal =
                          questionOtherById[activeItem.interactionId]?.[q.id] ?? "";
                        const showTextInput =
                          !q.options || q.options.length === 0 || q.allowOther !== false;
                        return (
                          <div
                            key={q.id}
                            className="plexus-inbox-question-card"
                            data-testid={`inbox-question-${q.id}`}
                          >
                            <div className="plexus-inbox-question-head">
                              <span className="plexus-badge">
                                {q.header?.trim() || `Q${qIdx + 1}`}
                              </span>
                              <span className="plexus-inbox-question-text">{q.question}</span>
                              {q.multiSelect ? (
                                <span className="plexus-mono-muted" style={{ fontSize: 10.5 }}>
                                  {msg.multiSelectHint}
                                </span>
                              ) : null}
                            </div>

                            {q.options && q.options.length > 0 ? (
                              <div className="plexus-inbox-options">
                                {q.options.map((opt, oi) => {
                                  const isPicked = picked.includes(opt.label);
                                  return (
                                    <button
                                      key={`${q.id}-${opt.label}-${oi}`}
                                      type="button"
                                      className="plexus-inbox-option-btn"
                                      aria-pressed={isPicked}
                                      onClick={() => {
                                        setQuestionChoicesById((prev) => {
                                          const itemMap = { ...(prev[activeItem.interactionId] ?? {}) };
                                          const current = itemMap[q.id] ?? [];
                                          if (q.multiSelect) {
                                            itemMap[q.id] = current.includes(opt.label)
                                              ? current.filter((v) => v !== opt.label)
                                              : [...current, opt.label];
                                          } else {
                                            itemMap[q.id] = isPicked ? [] : [opt.label];
                                          }
                                          return { ...prev, [activeItem.interactionId]: itemMap };
                                        });
                                        setValidationError(undefined);
                                      }}
                                    >
                                      <div className="plexus-row-between" style={{ width: "100%", gap: 8 }}>
                                        <span>
                                          <strong className="plexus-mono-muted" style={{ marginRight: 6 }}>
                                            {oi + 1}.
                                          </strong>
                                          {opt.label}
                                        </span>
                                      </div>
                                      {opt.description ? (
                                        <span className="plexus-mono-muted" style={{ fontSize: 11.5 }}>
                                          {opt.description}
                                        </span>
                                      ) : null}
                                    </button>
                                  );
                                })}
                              </div>
                            ) : null}

                            {showTextInput ? (
                              <input
                                type={q.isSecret ? "password" : "text"}
                                aria-label={q.header ? `${q.header}: ${q.question}` : q.question}
                                className="plexus-input"
                                placeholder={
                                  q.isSecret
                                    ? msg.secretAnswerPlaceholder
                                    : q.options && q.options.length > 0
                                      ? msg.otherAnswerPlaceholder
                                      : msg.answerPlaceholder
                                }
                                value={otherVal}
                                onChange={(e) => {
                                  const v = e.target.value;
                                  setQuestionOtherById((prev) => ({
                                    ...prev,
                                    [activeItem.interactionId]: {
                                      ...(prev[activeItem.interactionId] ?? {}),
                                      [q.id]: v,
                                    },
                                  }));
                                  if (v.trim()) setValidationError(undefined);
                                }}
                              />
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  ) : activeItem.options && activeItem.options.length > 0 ? (
                    <div className="plexus-inbox-options">
                      {activeItem.options.map((opt, idx) => {
                        const selectedOpt =
                          selectedOptionById[activeItem.interactionId] ?? activeItem.options?.[0];
                        const isPicked =
                          selectedOpt?.value === opt.value &&
                          selectedOpt?.optionId === opt.optionId;
                        return (
                          <button
                            key={`${opt.value}-${opt.optionId ?? idx}`}
                            type="button"
                            className="plexus-inbox-option-btn"
                            aria-pressed={isPicked}
                            onClick={() => {
                              setSelectedOptionById((prev) => ({
                                ...prev,
                                [activeItem.interactionId]: opt,
                              }));
                              setValidationError(undefined);
                            }}
                          >
                            <div className="plexus-row-between" style={{ width: "100%", gap: 8 }}>
                              <span>
                                <strong className="plexus-mono-muted" style={{ marginRight: 6 }}>
                                  {idx + 1}.
                                </strong>
                                {opt.label}
                              </span>
                              {opt.requireReason ? <span className="plexus-mono-muted">*</span> : null}
                            </div>
                            {opt.description ? (
                              <span className="plexus-mono-muted" style={{ fontSize: 11.5 }}>
                                {opt.description}
                              </span>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  ) : null}

                  {!(activeItem.questions && activeItem.questions.length > 0) ? (
                    <textarea
                      aria-label={
                        activeItem.options?.length ? msg.reasonPlaceholder : msg.answerPlaceholder
                      }
                      className="plexus-input"
                      rows={2}
                      style={{ height: "auto", padding: "8px 10px", resize: "vertical" }}
                      placeholder={
                        activeItem.options?.length ? msg.reasonPlaceholder : msg.answerPlaceholder
                      }
                      value={textById[activeItem.interactionId] ?? ""}
                      onChange={(e) => {
                        const v = e.target.value;
                        setTextById((prev) => ({ ...prev, [activeItem.interactionId]: v }));
                        if (v.trim()) setValidationError(undefined);
                      }}
                    />
                  ) : null}

                  {validationError ? (
                    <div
                      className="plexus-row-gap"
                      role="alert"
                      style={{ color: "var(--plexus-red)", gap: 6, fontSize: 12 }}
                    >
                      <AlertCircle size={13} />
                      <span>{validationError}</span>
                    </div>
                  ) : null}

                  <div className="plexus-row-gap" style={{ gap: 8 }}>
                    <button
                      type="button"
                      className="plexus-btn-primary"
                      onClick={() => submitItem(activeItem)}
                    >
                      <Check size={13} />
                      <span>{msg.submitBtn}</span>
                    </button>
                    {!isAwaitingBrief ? (
                      <button
                        type="button"
                        className="plexus-btn"
                        onClick={() => declineItem(activeItem)}
                      >
                        <X size={13} />
                        <span>{msg.cancelBtn}</span>
                      </button>
                    ) : null}
                  </div>

                  {activeItem.context || activeItem.holeSiteId || activeItem.runId ? (
                    <CollapsiblePanel title={msg.technicalDetailsToggle} defaultOpen={false}>
                      <div className="plexus-confirm-section" style={{ gap: 6 }}>
                        {activeItem.runId || activeItem.holeSiteId ? (
                          <div className="plexus-mono-muted" style={{ fontSize: 11.5 }}>
                            {activeItem.runId ? `runId: ${activeItem.runId}` : null}
                            {activeItem.runId && activeItem.holeSiteId ? " · " : null}
                            {activeItem.holeSiteId ? `holeSiteId: ${activeItem.holeSiteId}` : null}
                          </div>
                        ) : null}
                        {activeItem.context ? (
                          <ResizableViewport
                            storageKey="inbox-context"
                            defaultHeight={220}
                            minHeight={110}
                          >
                            <pre className="plexus-code-block" style={{ margin: 0 }}>
                              {activeItem.context}
                            </pre>
                          </ResizableViewport>
                        ) : null}
                      </div>
                    </CollapsiblePanel>
                  ) : null}
                </section>
              );
            })()
          ) : null}
        </div>
      )}

      {resolvedItems.length > 0 ? (
        <CollapsiblePanel
          title={msg.resolvedTitle}
          badge={resolvedItems.length}
          defaultOpen={false}
        >
          <div className="plexus-inbox-history-list">
            {resolvedItems.slice(0, 50).map((item) => {
              const expanded = Boolean(expandedResolvedById[item.interactionId]);
              const wfRunId = resolveRunId(item);
              const wfName = resolveWorkflowName(item, workflowNamesById);
              const responder = resolveResponderLabel(item, msg);
              const decisionSummary = resolveDecisionSummary(item, msg);
              const promptPreview = buildPromptPreview(item.prompt);
              const sentTs = item.createdAt;
              const doneTs = item.resolvedAt ?? item.updatedAt;
              const sentClock = formatClockTime(sentTs, nowMs);
              const doneClock = doneTs && doneTs !== sentTs ? formatClockTime(doneTs, nowMs) : "";
              const duration =
                sentTs && doneTs && doneTs >= sentTs ? formatDurationShort(doneTs - sentTs) : "";
              const timeSummary = [
                sentClock && doneClock
                  ? `${sentClock} → ${doneClock}`
                  : sentClock || doneClock,
                duration,
              ]
                .filter(Boolean)
                .join(" · ");
              const timeTooltip = [
                sentTs ? `${msg.sentAtLabel}: ${formatFullDateTime(sentTs)}` : "",
                doneTs ? `${msg.resolvedAtLabel}: ${formatFullDateTime(doneTs)}` : "",
              ]
                .filter(Boolean)
                .join(" / ");
              const metaChunks = [
                ...(wfName ? [`${msg.sourceWorkflowLabel}: ${wfName}`] : []),
                ...(item.actorName ? [`${msg.sourceActorLabel}: ${item.actorName}`] : []),
                ...(responder ? [`${msg.responderLabel}: ${responder}`] : []),
              ];
              const canOpenWorkflow = Boolean(onOpenWorkflowRun && wfRunId);
              const canOpenSession = Boolean(onOpenSession && isOpenableSessionId(item));

              return (
                <div
                  key={item.interactionId}
                  className="plexus-inbox-history-card"
                  data-expanded={expanded ? "true" : "false"}
                  data-status={item.status}
                  data-testid={`inbox-history-item-${item.interactionId}`}
                >
                  <button
                    type="button"
                    className="plexus-inbox-history-toggle"
                    aria-expanded={expanded}
                    onClick={() =>
                      setExpandedResolvedById((prev) => ({
                        ...prev,
                        [item.interactionId]: !prev[item.interactionId],
                      }))
                    }
                  >
                    <div className="plexus-inbox-history-head">
                      <span className="plexus-inbox-history-title-wrap">
                        {expanded ? (
                          <ChevronDown size={12} className="plexus-inbox-history-chevron" aria-hidden="true" />
                        ) : (
                          <ChevronRight size={12} className="plexus-inbox-history-chevron" aria-hidden="true" />
                        )}
                        <span
                          className={`plexus-badge plexus-inbox-status-badge plexus-inbox-status-${item.status}`}
                        >
                          {msg.statusLabels[item.status]}
                        </span>
                        <span className="plexus-badge">{msg.kindLabels[item.sourceKind]}</span>
                        <span className="plexus-inbox-history-title">{item.title}</span>
                      </span>
                      {timeSummary ? (
                        <span
                          className="plexus-inbox-history-time"
                          data-testid="inbox-history-time"
                          title={timeTooltip}
                        >
                          <Clock size={10} aria-hidden="true" />
                          <span>{timeSummary}</span>
                        </span>
                      ) : null}
                    </div>

                    {metaChunks.length > 0 ? (
                      <div className="plexus-inbox-history-meta">{metaChunks.join(" · ")}</div>
                    ) : null}

                    {promptPreview ? (
                      <div className="plexus-inbox-history-line">
                        <span className="plexus-inbox-history-k">{msg.promptLabel}</span>
                        <span className="plexus-inbox-history-v">{promptPreview}</span>
                      </div>
                    ) : null}

                    <div className="plexus-inbox-history-line">
                      <span className="plexus-inbox-history-k">{msg.decisionLabel}</span>
                      <span className="plexus-inbox-history-answer">{decisionSummary}</span>
                    </div>
                  </button>

                  {expanded ? (
                    <div className="plexus-inbox-history-body">
                      <div className="plexus-inbox-history-prompt">
                        <MarkdownBlocks
                          markdown={item.prompt}
                          copyLabel={wfMsg.script.copyBtn}
                          copiedLabel={wfMsg.script.copiedBtn}
                        />
                      </div>

                      {item.context ? (
                        <pre className="plexus-code-block" style={{ margin: 0, maxHeight: 180, overflow: "auto" }}>
                          {item.context}
                        </pre>
                      ) : null}

                      <div className="plexus-row-between" style={{ gap: 8, flexWrap: "wrap" }}>
                        <span className="plexus-mono-muted" style={{ fontSize: 11 }}>
                          {timeTooltip}
                          {wfRunId ? ` · ${wfRunId}` : ""}
                        </span>
                        {canOpenWorkflow || canOpenSession ? (
                          <div className="plexus-row-gap" style={{ gap: 6 }}>
                            {canOpenWorkflow && wfRunId ? (
                              <button
                                type="button"
                                className="plexus-btn plexus-inbox-jump-btn"
                                onClick={() => onOpenWorkflowRun?.(wfRunId)}
                              >
                                <ExternalLink size={11} />
                                <span>{msg.openWorkflowBtn}</span>
                              </button>
                            ) : null}
                            {canOpenSession ? (
                              <button
                                type="button"
                                className="plexus-btn plexus-inbox-jump-btn"
                                onClick={() => onOpenSession?.(item.sessionId)}
                              >
                                <Terminal size={11} />
                                <span>{msg.openSessionBtn}</span>
                              </button>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </CollapsiblePanel>
      ) : null}
    </div>
  );
}
