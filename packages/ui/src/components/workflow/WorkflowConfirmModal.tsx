import React, { useState } from "react";
import type {
  HostSessionPreviewResponse,
  OwnerHostKind,
  RebindWorkflowOwnerRequest,
  RuntimeModelCatalogEntry,
} from "@plexus/protocol";
import { Link2 } from "lucide-react";
import { buildWorkflowTimeline, type CreateWorkflowCausalityGraph } from "@plexus/workflow-engine/projections";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";
import { ModalShell } from "../layout/ModalShell.js";
import { RuntimeModelSelector } from "../sessions/RuntimeModelSelector.js";
import {
  WorkflowOwnerRebindModal,
  formatOwnerHostDisplay,
  shortSessionId,
  type HostSessionsQueryOptions,
  type HostSessionsResponse,
} from "./WorkflowOwnerRebindModal.js";

export interface WorkflowApprovalCardProps {
  name?: string;
  scriptHash: string;
  scriptText?: string;
  cwd?: string;
  ownerHost?: OwnerHostKind;
  ownerLabel?: string;
  parentSessionId?: string;
  graph?: CreateWorkflowCausalityGraph;
  phaseNames: string[];
  modelBindings: Record<string, string>;
  declaredArtifacts: Array<{ id: string; kind: string }>;
  worldRunCommands: string[];
  runtimeCatalog?: RuntimeModelCatalogEntry[];
  availableModels?: string[];
  catalogLoading?: boolean;
  onRefreshCatalog?: () => Promise<void> | void;
  registeredHarnesses?: readonly string[];
  onLoadHostSessions?: (opts?: HostSessionsQueryOptions) => Promise<HostSessionsResponse>;
  onLoadHostSessionPreview?: (
    hostKind: string,
    sessionId: string,
  ) => Promise<HostSessionPreviewResponse>;
  onRebindOwner?: (req: RebindWorkflowOwnerRequest) => Promise<void> | void;
  defaultMaxConcurrency?: number;
  variant?: "modal" | "inline";
  onConfirm: (opts: { subagentModel?: string; maxConcurrency: number }) => void;
  onCancel: (reason?: string) => void;
}

export interface WorkflowConfirmModalProps extends Omit<WorkflowApprovalCardProps, "variant"> {
  open: boolean;
}

/**
 * Shared workflow pre-flight approval card supporting both non-blocking inline inbox review
 * (`variant="inline"`) and standalone modal usage (`WorkflowConfirmModal`).
 */
export function WorkflowApprovalCard({
  name,
  scriptHash,
  scriptText,
  cwd,
  ownerHost,
  ownerLabel,
  parentSessionId,
  graph,
  phaseNames,
  modelBindings,
  declaredArtifacts,
  worldRunCommands,
  runtimeCatalog,
  availableModels = [],
  catalogLoading = false,
  onRefreshCatalog,
  registeredHarnesses,
  onLoadHostSessions,
  onLoadHostSessionPreview,
  onRebindOwner,
  defaultMaxConcurrency = 4,
  variant = "modal",
  onConfirm,
  onCancel,
}: WorkflowApprovalCardProps) {
  const hasCatalog = Boolean(runtimeCatalog && runtimeCatalog.some((r) => r.models.length > 0));
  const hasPresetOptions = hasCatalog || availableModels.length > 0;
  const firstCatalogModel = runtimeCatalog?.find((r) => r.models.length > 0)?.models[0]?.value ?? "";

  const [modelMode, setModelMode] = useState<"unset" | "preset" | "custom">("unset");
  const [selectedModel, setSelectedModel] = useState<string>(firstCatalogModel || availableModels[0] || "");
  const [customModel, setCustomModel] = useState<string>("");
  const [maxConcurrency, setMaxConcurrency] = useState<number>(defaultMaxConcurrency);
  const [rejectReason, setRejectReason] = useState<string>("");
  const [showScript, setShowScript] = useState<boolean>(false);
  const [ownerModalOpen, setOwnerModalOpen] = useState<boolean>(false);
  const locale = usePlexusStore((s) => s.locale);
  const allMsg = getMessages(locale);
  const msg = allMsg.workflow;
  const inboxMsg = allMsg.inbox;

  const timeline = graph ? buildWorkflowTimeline(graph, undefined) : undefined;
  const effectivePresetModel = hasCatalog
    ? selectedModel || firstCatalogModel || availableModels[0] || ""
    : availableModels.includes(selectedModel)
      ? selectedModel
      : (availableModels[0] ?? "");
  const resolvedSubagentModel =
    modelMode === "unset"
      ? undefined
      : modelMode === "preset"
        ? effectivePresetModel || undefined
        : customModel.trim() || undefined;

  return (
    <div className={variant === "inline" ? "plexus-approval-inline" : "plexus-approval-modal-body"}>
      {variant === "inline" ? (
        <div className="plexus-modal-header">
          <div>
            <h3 style={{ margin: 0, fontSize: 14 }}>
              {name ? `${msg.confirmDialogTitle}: ${name}` : msg.confirmDialogTitle}
            </h3>
            <span className="plexus-mono-muted">
              sha256:{scriptHash.slice(0, 12)}
              {cwd ? ` · ${cwd}` : ""}
            </span>
          </div>
          <span className="plexus-badge">
            {(timeline?.stations.length ?? phaseNames.length)} {msg.stagesUnit}
          </span>
        </div>
      ) : null}

      {variant === "inline" ? (
        <div className="plexus-mono-muted" style={{ fontSize: 11.5 }}>
          {inboxMsg.approvalShelveHint}
        </div>
      ) : null}

      {ownerHost || parentSessionId || onRebindOwner ? (
        <div className="wf-owner-bar" data-testid="approval-owner-bar">
          <span className="wf-owner-pill" title={parentSessionId || undefined}>
            <span
              className="wf-wakeup-dot"
              data-state={ownerHost && parentSessionId ? "delivered" : "owner_unresolved"}
              aria-hidden="true"
            />
            <span className="plexus-row-title-ellipsis">
              {msg.ownerLeadLabel}:{" "}
              {ownerHost && parentSessionId
                ? `${formatOwnerHostDisplay(ownerHost)} · ${ownerLabel?.trim() || shortSessionId(parentSessionId)}`
                : msg.ownerUnboundLabel}
            </span>
          </span>
          {onRebindOwner ? (
            <button
              type="button"
              className="plexus-btn-xs"
              onClick={() => setOwnerModalOpen(true)}
              data-testid="approval-switch-owner-btn"
            >
              <Link2 size={11} />
              <span>{msg.ownerSwitchBtn}</span>
            </button>
          ) : null}
        </div>
      ) : null}

      {timeline && timeline.stations.length > 0 ? (
        <div className="plexus-confirm-section">
          <div className="plexus-section-label">{msg.executionPlan}</div>
          <div className="plexus-confirm-stations">
            {timeline.stations.map((st, idx) => (
              <div key={st.id} className="plexus-confirm-station">
                <span className="plexus-station-index">{idx + 1}.</span>
                <span>{st.naming.name ?? st.id}</span>
                <span className="plexus-mono-muted">
                  ({st.pills.length} {msg.actorsUnit})
                </span>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      <div className="plexus-confirm-section">
        <div className="plexus-section-label">{msg.modelPolicyLabel}</div>
        <div className="plexus-radio-row">
          <label>
            <input
              type="radio"
              name={`wf-model-mode-${scriptHash.slice(0, 8)}`}
              checked={modelMode === "unset"}
              onChange={() => setModelMode("unset")}
            />
            {msg.policyUnset}
          </label>
          <label>
            <input
              type="radio"
              name={`wf-model-mode-${scriptHash.slice(0, 8)}`}
              checked={modelMode === "preset"}
              onChange={() => setModelMode("preset")}
              disabled={!hasPresetOptions}
            />
            {msg.policyPreset}
          </label>
          <label>
            <input
              type="radio"
              name={`wf-model-mode-${scriptHash.slice(0, 8)}`}
              checked={modelMode === "custom"}
              onChange={() => setModelMode("custom")}
            />
            {msg.policyCustom}
          </label>
        </div>
        {modelMode === "preset" && hasPresetOptions ? (
          hasCatalog ? (
            <RuntimeModelSelector
              compact
              showCustomToggle={false}
              value={effectivePresetModel}
              onChange={setSelectedModel}
              runtimeCatalog={runtimeCatalog}
              availableModels={availableModels}
              catalogLoading={catalogLoading}
              onRefreshCatalog={onRefreshCatalog}
            />
          ) : (
            <select
              aria-label={msg.policyPreset}
              className="plexus-select"
              value={effectivePresetModel}
              onChange={(e) => setSelectedModel(e.target.value)}
            >
              {availableModels.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          )
        ) : null}
        {modelMode === "custom" ? (
          <input
            aria-label={msg.policyCustom}
            className="plexus-input"
            placeholder={msg.customModelPlaceholder}
            value={customModel}
            onChange={(e) => setCustomModel(e.target.value)}
          />
        ) : null}
      </div>

      <div className="plexus-confirm-section plexus-row-between">
        <div>
          <div className="plexus-section-label">{msg.maxConcurrency}</div>
          <div className="plexus-mono-muted">{msg.defaultParallelHint}</div>
        </div>
        <div className="plexus-stepper">
          <button
            type="button"
            aria-label={msg.decreaseConcurrency}
            onClick={() => setMaxConcurrency((c) => Math.max(1, c - 1))}
          >
            −
          </button>
          <span data-testid="confirm-concurrency-value">{maxConcurrency}</span>
          <button
            type="button"
            aria-label={msg.increaseConcurrency}
            onClick={() => setMaxConcurrency((c) => Math.min(32, c + 1))}
          >
            +
          </button>
        </div>
      </div>

      {Object.keys(modelBindings).length > 0 ? (
        <div className="plexus-confirm-section">
          <div className="plexus-section-label">{msg.explicitBindings}</div>
          <div className="plexus-chip-list">
            {Object.entries(modelBindings).map(([alias, canonical]) => (
              <span key={alias} className="plexus-chip">
                {alias} → {canonical}
              </span>
            ))}
          </div>
        </div>
      ) : null}

      {worldRunCommands.length > 0 ? (
        <div className="plexus-confirm-section">
          <div className="plexus-section-label">{msg.authorizedCommands}</div>
          <div className="plexus-chip-list">
            {worldRunCommands.map((cmd) => (
              <code key={cmd} className="plexus-chip">
                {cmd}
              </code>
            ))}
          </div>
        </div>
      ) : null}

      {declaredArtifacts.length > 0 ? (
        <div className="plexus-confirm-section">
          <div className="plexus-section-label">{msg.declaredArtifacts}</div>
          <div className="plexus-chip-list">
            {declaredArtifacts.map((art) => (
              <span key={art.id} className="plexus-chip">
                {art.id} ({art.kind})
              </span>
            ))}
          </div>
        </div>
      ) : null}

      {scriptText ? (
        <div className="plexus-confirm-section">
          <div>
            <button
              type="button"
              className="plexus-btn-xs"
              onClick={() => setShowScript((v) => !v)}
            >
              {showScript ? inboxMsg.hideScriptToggle : inboxMsg.viewScriptToggle}
            </button>
          </div>
          {showScript ? (
            <pre className="plexus-code-block" style={{ margin: 0, maxHeight: 220, overflow: "auto" }}>
              {scriptText}
            </pre>
          ) : null}
        </div>
      ) : null}

      {variant === "inline" ? (
        <input
          aria-label={inboxMsg.rejectReasonPlaceholder}
          className="plexus-input"
          placeholder={inboxMsg.rejectReasonPlaceholder}
          value={rejectReason}
          onChange={(e) => setRejectReason(e.target.value)}
        />
      ) : null}

      <div className="plexus-modal-actions">
        <button
          type="button"
          className="plexus-btn-secondary"
          onClick={() => onCancel(rejectReason.trim() || undefined)}
        >
          {msg.cancelBtn}
        </button>
        <button
          type="button"
          className="plexus-btn-primary"
          onClick={() => onConfirm({ subagentModel: resolvedSubagentModel, maxConcurrency })}
        >
          {msg.approveAndRunBtn}
        </button>
      </div>
      {onRebindOwner ? (
        <WorkflowOwnerRebindModal
          open={ownerModalOpen}
          isPendingApproval
          currentOwner={
            ownerHost && parentSessionId
              ? {
                  host: ownerHost,
                  sessionId: parentSessionId,
                  ...(ownerLabel ? { label: ownerLabel } : {}),
                  ownerVersion: 1,
                  bridgeStatus: ownerHost === "plexus" ? "local" : "online",
                }
              : undefined
          }
          workflowCwd={cwd}
          registeredHarnesses={registeredHarnesses}
          onLoadHostSessions={onLoadHostSessions}
          onLoadHostSessionPreview={onLoadHostSessionPreview}
          onConfirm={onRebindOwner}
          onClose={() => setOwnerModalOpen(false)}
        />
      ) : null}
    </div>
  );
}

/**
 * Modal wrapper around {@link WorkflowApprovalCard} built on shared `<ModalShell>`.
 */
export function WorkflowConfirmModal({ open, ...cardProps }: WorkflowConfirmModalProps) {
  const locale = usePlexusStore((s) => s.locale);
  const msg = getMessages(locale).workflow;
  const stageCount = cardProps.graph
    ? buildWorkflowTimeline(cardProps.graph, undefined).stations.length
    : cardProps.phaseNames.length;

  return (
    <ModalShell
      open={open}
      onClose={() => cardProps.onCancel(undefined)}
      ariaLabel={msg.confirmDialogTitle}
      size="lg"
      title={
        cardProps.name
          ? `${msg.confirmDialogTitle}: ${cardProps.name}`
          : msg.confirmDialogTitle
      }
      subtitle={`sha256:${cardProps.scriptHash.slice(0, 12)}${cardProps.cwd ? ` · ${cardProps.cwd}` : ""}`}
      headerBadge={
        <span className="plexus-badge">
          {stageCount} {msg.stagesUnit}
        </span>
      }
      closeLabel={msg.cancelBtn}
    >
      <WorkflowApprovalCard {...cardProps} variant="modal" />
    </ModalShell>
  );
}
