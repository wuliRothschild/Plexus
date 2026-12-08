import React, { useEffect, useMemo, useState } from "react";
import { Minus, Plus } from "lucide-react";
import { WORKFLOW_RUNS_LIMITS, type RuntimeModelCatalogEntry } from "@plexus/protocol";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";
import { RuntimeModelSelector } from "../sessions/RuntimeModelSelector.js";
import type { WorkflowRunSettingsUpdate } from "./workflow-controls.js";

const CUSTOM_MODEL_OPTION = "__custom__";

export interface WorkflowRunSettingsPopoverProps {
  open: boolean;
  currentConcurrency: number;
  defaultConcurrency?: number;
  maxConcurrencyCeiling?: number;
  currentSubagentModel?: string;
  runtimeCatalog?: RuntimeModelCatalogEntry[];
  availableModels?: string[];
  catalogLoading?: boolean;
  onRefreshCatalog?: () => Promise<void> | void;
  disabled?: boolean;
  onApply: (next: WorkflowRunSettingsUpdate) => void;
  onClose: () => void;
}

function clampConcurrency(value: number, maxCeiling: number): number {
  return Math.max(1, Math.min(maxCeiling, Math.floor(value)));
}

/**
 * 1:1 ZCode v4 workflow settings popover (`配置运行参数`): editable subagent model selector/custom input
 * + manually editable numeric concurrency input and −/+ stepper (`1–1024`).
 */
export function WorkflowRunSettingsPopover({
  open,
  currentConcurrency,
  defaultConcurrency = 4,
  maxConcurrencyCeiling = WORKFLOW_RUNS_LIMITS.maxConcurrencyCeiling,
  currentSubagentModel,
  runtimeCatalog,
  availableModels = [],
  catalogLoading = false,
  onRefreshCatalog,
  disabled = false,
  onApply,
  onClose,
}: WorkflowRunSettingsPopoverProps) {
  const hasCatalog = Boolean(runtimeCatalog && runtimeCatalog.length > 0);
  const modelOptions = useMemo(
    () => Array.from(new Set(availableModels.map((m) => m.trim()).filter(Boolean))),
    [availableModels],
  );

  const initialModelState = (rawModel: string | undefined) => {
    const trimmed = rawModel?.trim() ?? "";
    if (!trimmed) {
      return { selectValue: "", customText: "" };
    }
    if (hasCatalog || modelOptions.includes(trimmed)) {
      return { selectValue: trimmed, customText: trimmed };
    }
    return { selectValue: CUSTOM_MODEL_OPTION, customText: trimmed };
  };

  const [concurrencyDraft, setConcurrencyDraft] = useState<string>(String(currentConcurrency));
  const [modelSelectValue, setModelSelectValue] = useState<string>(
    () => initialModelState(currentSubagentModel).selectValue,
  );
  const [customModelDraft, setCustomModelDraft] = useState<string>(
    () => initialModelState(currentSubagentModel).customText,
  );
  const locale = usePlexusStore((s) => s.locale);
  const msg = getMessages(locale).workflow;

  useEffect(() => {
    setConcurrencyDraft(String(currentConcurrency));
    const initModel = initialModelState(currentSubagentModel);
    setModelSelectValue(initModel.selectValue);
    setCustomModelDraft(initModel.customText);
    // Intentionally sync drafts when opening or when upstream persisted props update.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, currentConcurrency, currentSubagentModel, modelOptions.join("|")]);

  if (!open) return null;

  const trimmedDigits = concurrencyDraft.trim();
  const parsedNumeric = /^\d+$/.test(trimmedDigits) ? Number(trimmedDigits) : Number.NaN;
  const concurrencyValid =
    Number.isInteger(parsedNumeric) &&
    parsedNumeric >= 1 &&
    parsedNumeric <= maxConcurrencyCeiling;
  const effectiveStepValue = Number.isFinite(parsedNumeric)
    ? clampConcurrency(parsedNumeric, maxConcurrencyCeiling)
    : clampConcurrency(currentConcurrency, maxConcurrencyCeiling);

  const resolvedModel: string | null =
    modelSelectValue === ""
      ? null
      : modelSelectValue === CUSTOM_MODEL_OPTION
        ? customModelDraft.trim() || null
        : modelSelectValue;
  const modelValid = modelSelectValue !== CUSTOM_MODEL_OPTION || customModelDraft.trim().length > 0;
  const canApply = !disabled && concurrencyValid && modelValid;

  const stepBy = (delta: number) => {
    const next = clampConcurrency(effectiveStepValue + delta, maxConcurrencyCeiling);
    setConcurrencyDraft(String(next));
  };

  const submit = () => {
    if (!canApply) return;
    onApply({
      maxConcurrency: parsedNumeric,
      subagentModel: resolvedModel,
    });
    onClose();
  };

  return (
    <div
      role="dialog"
      aria-label={msg.configPopoverTitle}
      className="plexus-popover-card wf-motion"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="plexus-popover-title">{msg.configPopoverTitle}</div>

      {disabled ? (
        <div className="plexus-mono-muted" style={{ marginTop: 6 }}>
          {msg.settingsReadonlyHint}
        </div>
      ) : null}

      <div className="plexus-confirm-section" style={{ marginTop: 8 }}>
        {hasCatalog ? (
          <>
            <div className="plexus-section-label">{msg.subagentModelLabel}</div>
            {modelSelectValue !== CUSTOM_MODEL_OPTION ? (
              <RuntimeModelSelector
                compact
                showCustomToggle={false}
                allowUnset
                unsetLabel={msg.scriptSessionDefault}
                value={modelSelectValue}
                onChange={(next) => setModelSelectValue(next)}
                runtimeCatalog={runtimeCatalog}
                availableModels={modelOptions}
                catalogLoading={catalogLoading}
                onRefreshCatalog={onRefreshCatalog}
                disabled={disabled}
              />
            ) : null}
            <label className="plexus-row-gap" style={{ gap: 6, fontSize: 12, marginTop: 6, cursor: "pointer" }}>
              <input
                type="checkbox"
                disabled={disabled}
                checked={modelSelectValue === CUSTOM_MODEL_OPTION}
                onChange={(e) => {
                  if (e.target.checked) {
                    setCustomModelDraft((prev) => prev || modelSelectValue);
                    setModelSelectValue(CUSTOM_MODEL_OPTION);
                  } else {
                    setModelSelectValue(customModelDraft.trim() || "");
                  }
                }}
              />
              <span>{msg.policyCustom}</span>
            </label>
          </>
        ) : (
          <>
            <label className="plexus-section-label" htmlFor="wf-popover-model-select">
              {msg.subagentModelLabel}
            </label>
            <select
              id="wf-popover-model-select"
              aria-label={msg.subagentModelLabel}
              className="plexus-select"
              disabled={disabled}
              value={modelSelectValue}
              onChange={(e) => setModelSelectValue(e.target.value)}
            >
              <option value="">{msg.scriptSessionDefault}</option>
              {modelOptions.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
              <option value={CUSTOM_MODEL_OPTION}>{msg.policyCustom}</option>
            </select>
          </>
        )}
        {modelSelectValue === CUSTOM_MODEL_OPTION ? (
          <input
            type="text"
            aria-label={msg.policyCustom}
            className="plexus-input"
            style={{ marginTop: 6 }}
            disabled={disabled}
            placeholder={msg.customModelPlaceholder}
            value={customModelDraft}
            onChange={(e) => setCustomModelDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && canApply) {
                e.preventDefault();
                submit();
              } else if (e.key === "Escape") {
                e.preventDefault();
                onClose();
              }
            }}
          />
        ) : null}
        <div className="plexus-mono-muted" style={{ marginTop: 4 }}>
          {msg.subagentModelScopeHint}
        </div>
      </div>

      <div className="plexus-confirm-section" style={{ marginTop: 10 }}>
        <label className="plexus-section-label" htmlFor="wf-popover-concurrency-input">
          {msg.maxConcurrency}
        </label>
        <div className="plexus-row-gap">
          <div className="wf-stepper-group">
            <button
              type="button"
              aria-label={msg.decreaseLiveConcurrency}
              disabled={disabled || effectiveStepValue <= 1}
              onClick={() => stepBy(-1)}
            >
              <Minus size={12} />
            </button>
            <input
              id="wf-popover-concurrency-input"
              type="text"
              inputMode="numeric"
              pattern="[0-9]*"
              aria-label={msg.maxConcurrency}
              data-testid="popover-concurrency-value"
              className="wf-stepper-val wf-stepper-input"
              disabled={disabled}
              value={concurrencyDraft}
              onChange={(e) => setConcurrencyDraft(e.target.value.replace(/[^\d]/g, ""))}
              onBlur={() => {
                if (trimmedDigits === "") {
                  setConcurrencyDraft(String(currentConcurrency));
                } else if (!concurrencyValid) {
                  setConcurrencyDraft(String(clampConcurrency(parsedNumeric, maxConcurrencyCeiling)));
                }
              }}
              onKeyDown={(e) => {
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  stepBy(1);
                } else if (e.key === "ArrowDown") {
                  e.preventDefault();
                  stepBy(-1);
                } else if (e.key === "Enter" && canApply) {
                  e.preventDefault();
                  submit();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  onClose();
                }
              }}
            />
            <button
              type="button"
              aria-label={msg.increaseLiveConcurrency}
              disabled={disabled || effectiveStepValue >= maxConcurrencyCeiling}
              onClick={() => stepBy(1)}
            >
              <Plus size={12} />
            </button>
          </div>
          <span className="plexus-mono-muted">
            {msg.defaultConcurrencyLabel} {defaultConcurrency}
          </span>
        </div>
        {!concurrencyValid ? (
          <div className="plexus-mono-muted" style={{ marginTop: 4, color: "var(--plexus-danger)" }}>
            {msg.concurrencyRangeHint}
          </div>
        ) : null}
      </div>

      <div className="plexus-row-between" style={{ marginTop: 12 }}>
        <button type="button" className="plexus-btn-xs" onClick={onClose}>
          {msg.cancelBtn}
        </button>
        <button
          type="button"
          className="plexus-btn-primary"
          disabled={!canApply}
          onClick={submit}
        >
          {msg.applyBtn}
        </button>
      </div>
    </div>
  );
}
