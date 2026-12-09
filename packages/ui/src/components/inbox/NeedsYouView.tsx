import React, { useCallback, useEffect, useMemo, useState } from "react";
import { AlertCircle, Bell, Check, GripVertical, Inbox, ShieldAlert, X } from "lucide-react";
import type {
  InteractionDecision,
  InteractionOption,
  InteractionRequest,
  RuntimeModelCatalogEntry,
} from "@plexus/protocol";
import { getMessages, type Locale } from "../../i18n/messages.js";
import type { PendingConfirmWorkflow } from "../../store/plexus-store.js";
import { CollapsiblePanel } from "../layout/CollapsiblePanel.js";
import { ResizableViewport } from "../layout/ResizableViewport.js";
import { WorkbenchViewHeader } from "../layout/WorkbenchViewHeader.js";
import { usePersistedOrder, useSortableList } from "../layout/sortable.js";
import { MarkdownBlocks } from "../sessions/MarkdownBlocks.js";
import { WorkflowApprovalCard } from "../workflow/WorkflowConfirmModal.js";

export interface NeedsYouViewProps {
  interactions: InteractionRequest[];
  pendingApprovals?: PendingConfirmWorkflow[];
  runtimeCatalog?: RuntimeModelCatalogEntry[];
  availableModels?: string[];
  catalogLoading?: boolean;
  onRefreshCatalog?: () => Promise<void> | void;
  initialSelectedKey?: string;
  locale?: Locale;
  onRespond?: (interactionId: string, decision: InteractionDecision) => void;
  onNudgeHole?: (runId: string, holeSiteId: string) => Promise<void> | void;
  onApproveWorkflow?: (
    approval: PendingConfirmWorkflow,
    opts: { subagentModel?: string; maxConcurrency: number },
  ) => void;
  onRejectWorkflow?: (approval: PendingConfirmWorkflow, reason?: string) => void;
}

type CombinedPendingEntry =
  | {
      kind: "approval";
      key: string;
      createdAt: number;
      approval: PendingConfirmWorkflow;
    }
  | {
      kind: "interaction";
      key: string;
      createdAt: number;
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

/**
 * Unified 5-in-1 human triage queue (`workflow_approval`, `acp_permission`, `workflow_ask`,
 * `broker_escalation`, `teamwork_gate`) allowing non-blocking shelved approvals and keyboard triage.
 */
export function NeedsYouView({
  interactions,
  pendingApprovals = [],
  runtimeCatalog,
  availableModels = [],
  catalogLoading = false,
  onRefreshCatalog,
  initialSelectedKey,
  locale = "zh-CN",
  onRespond,
  onNudgeHole,
  onApproveWorkflow,
  onRejectWorkflow,
}: NeedsYouViewProps) {
  const allMsg = getMessages(locale);
  const msg = allMsg.inbox;
  const wfMsg = allMsg.workflow;
  const [nudgedById, setNudgedById] = useState<Record<string, boolean>>({});

  const { combinedPending, resolvedItems } = useMemo(() => {
    const approvalEntries: CombinedPendingEntry[] = [...pendingApprovals]
      .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
      .map((approval, idx) => ({
        kind: "approval",
        key: approvalItemKey(approval, idx),
        createdAt: approval.createdAt ?? 0,
        approval,
      }));

    const interactionEntries: CombinedPendingEntry[] = [];
    const resolved: InteractionRequest[] = [];
    for (const item of interactions) {
      if (item.status === "pending" || item.status === "escalated") {
        interactionEntries.push({
          kind: "interaction",
          key: `interaction:${item.interactionId}`,
          createdAt: item.createdAt ?? 0,
          interaction: item,
        });
      } else {
        resolved.push(item);
      }
    }

    return {
      combinedPending: [...approvalEntries, ...interactionEntries],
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
        badge={orderedPending.length}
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
                      <span className="plexus-mono-muted" style={{ whiteSpace: "nowrap", flexShrink: 0 }}>
                        {a.phaseNames.length} {wfMsg.stagesUnit}
                      </span>
                    </div>
                    <div className="plexus-inbox-row-title">
                      {a.name ?? wfMsg.defaultTitle}
                    </div>
                  </button>
                );
              }

              const item = entry.interaction;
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
                      <span className="plexus-badge">{msg.kindLabels[item.sourceKind]}</span>
                      {item.sourceKind === "workflow_hole" && item.briefState === "awaiting_agent" ? (
                        <span className="plexus-mono-muted" style={{ fontSize: 10.5 }}>
                          {msg.awaitingAgentBriefBadge}
                        </span>
                      ) : null}
                    </span>
                    <span
                      className="plexus-mono-muted plexus-row-title-ellipsis"
                      style={{ textAlign: "right" }}
                    >
                      {item.summaryLabel ?? item.actorName ?? item.sessionId.slice(0, 12)}
                    </span>
                  </div>
                  <div className="plexus-inbox-row-title">{item.title}</div>
                </button>
              );
            })}
            </div>
          </ResizableViewport>

          {activeEntry?.kind === "approval" ? (
            <section className="plexus-panel plexus-inbox-detail">
              <WorkflowApprovalCard
                key={activeEntry.key}
                name={activeEntry.approval.name}
                scriptHash={activeEntry.approval.scriptHash}
                scriptText={activeEntry.approval.scriptText}
                cwd={activeEntry.approval.cwd}
                graph={activeEntry.approval.graph}
                phaseNames={activeEntry.approval.phaseNames}
                modelBindings={activeEntry.approval.modelBindings}
                declaredArtifacts={activeEntry.approval.declaredArtifacts}
                worldRunCommands={activeEntry.approval.worldRunCommands}
                runtimeCatalog={runtimeCatalog}
                availableModels={availableModels}
                catalogLoading={catalogLoading}
                onRefreshCatalog={onRefreshCatalog}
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
              const statusBadgeText = isHoleBrief
                ? activeItem.briefState === "ready"
                  ? msg.briefReadyBadge
                  : msg.awaitingAgentBriefBadge
                : msg.statusLabels[activeItem.status];
              const metaParts = [
                msg.kindLabels[activeItem.sourceKind],
                ...(activeItem.summaryLabel ? [activeItem.summaryLabel] : []),
                ...(activeItem.actorName
                  ? [activeItem.actorName]
                  : !activeItem.summaryLabel
                    ? [activeItem.sessionId]
                    : []),
              ];
              return (
                <section className="plexus-panel plexus-inbox-detail">
                  <div className="plexus-row-between" style={{ gap: 8 }}>
                    <div className="plexus-row-gap" style={{ gap: 8 }}>
                      <ShieldAlert size={14} style={{ color: "var(--plexus-warning)" }} />
                      <strong>{activeItem.title}</strong>
                    </div>
                    <span className="plexus-badge">{statusBadgeText}</span>
                  </div>

                  <div className="plexus-mono-muted" style={{ fontSize: 11.5 }}>
                    {metaParts.join(" · ")}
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
                  ) : null}

                  {activeItem.options && activeItem.options.length > 0 ? (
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
          <div className="plexus-confirm-section" style={{ gap: 6 }}>
            {resolvedItems.slice(0, 12).map((item) => (
              <div key={item.interactionId} className="plexus-row-between">
                <span className="plexus-row-gap" style={{ gap: 8 }}>
                  <span className="plexus-badge">{msg.statusLabels[item.status]}</span>
                  <span>{item.title}</span>
                </span>
                <span className="plexus-mono-muted">
                  {item.decision?.text ?? item.decision?.value ?? item.decision?.outcome ?? ""}
                </span>
              </div>
            ))}
          </div>
        </CollapsiblePanel>
      ) : null}
    </div>
  );
}
