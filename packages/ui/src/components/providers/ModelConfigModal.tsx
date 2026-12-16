import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  CircleHelp,
  GripVertical,
  Lock,
  Plus,
  SlidersHorizontal,
  Sparkles,
  X,
} from "lucide-react";
import {
  ReasoningLevelTokenSchema,
  normalizeModelInputModalities,
  normalizeOrderedReasoningLevels,
  type DirectApiProtocol,
  type ModelCapabilities,
  type ModelInputModality,
  type ProviderModelEntry,
  type ReasoningParamMapping,
} from "@plexus/protocol";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";
import { useSortableList } from "../layout/sortable.js";

const SUGGESTED_REASONING_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

export function formatTokenCountCompact(tokens?: number): string | undefined {
  if (tokens === undefined || !Number.isFinite(tokens) || tokens <= 0) return undefined;
  if (tokens >= 1_048_576 && tokens % 1_048_576 === 0) {
    return `${tokens / 1_048_576}M`;
  }
  if (tokens >= 1_000_000 && tokens % 1_000_000 === 0) {
    return `${tokens / 1_000_000}M`;
  }
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(tokens >= 10_000_000 ? 0 : 1)}M`;
  }
  if (tokens >= 1024 && tokens % 1024 === 0) {
    return `${tokens / 1024}K`;
  }
  if (tokens >= 1000 && tokens % 1000 === 0) {
    return `${tokens / 1000}K`;
  }
  if (tokens >= 10_000) {
    return `${Math.round(tokens / 1000)}K`;
  }
  return tokens.toLocaleString();
}

function protocolReasoningTemplate(protocol: DirectApiProtocol): ReasoningParamMapping {
  switch (protocol) {
    case "anthropic":
      return {
        output_config: {
          effort: "{{reasoningLevel}}",
        },
      };
    case "gemini":
      return {
        generationConfig: {
          thinkingConfig: {
            thinkingLevel: "{{reasoningLevel}}",
          },
        },
      };
    case "openai-responses":
      return {
        reasoning: {
          effort: "{{reasoningLevel}}",
        },
      };
    case "openai":
    default:
      return {
        reasoning_effort: "{{reasoningLevel}}",
      };
  }
}

export interface ModelConfigModalSavePayload {
  entry: ProviderModelEntry;
  previousId?: string;
  setAsDefault: boolean;
}

export interface ModelConfigModalProps {
  open: boolean;
  providerDisplayName: string;
  providerProtocol: DirectApiProtocol;
  existingModelIds: readonly string[];
  initialEntry?: ProviderModelEntry;
  initialIsDefault?: boolean;
  providerDefaultContextWindow?: number;
  providerDefaultMaxOutputTokens?: number;
  onSave: (payload: ModelConfigModalSavePayload) => void;
  onClose: () => void;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  if (typeof val !== "object" || val === null || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

export function ModelConfigModal({
  open,
  providerDisplayName,
  providerProtocol,
  existingModelIds,
  initialEntry,
  initialIsDefault = false,
  providerDefaultContextWindow,
  providerDefaultMaxOutputTokens,
  onSave,
  onClose,
}: ModelConfigModalProps) {
  const locale = usePlexusStore((s) => s.locale);
  const allMsg = getMessages(locale);
  const msg = allMsg.providers;

  const isEdit = Boolean(initialEntry);

  const [modelId, setModelId] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [isDefault, setIsDefault] = useState(false);
  const [contextWindowText, setContextWindowText] = useState("");
  const [maxOutputText, setMaxOutputText] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(true);
  const [modalities, setModalities] = useState<ModelInputModality[]>(["text"]);
  const [capabilities, setCapabilities] = useState<ModelCapabilities>({
    structuredOutput: false,
    nativeWebSearch: false,
    midConversationSystem: false,
  });
  const [reasoningLevels, setReasoningLevels] = useState<string[]>([]);
  const [showLevelAdder, setShowLevelAdder] = useState(false);
  const [newLevelText, setNewLevelText] = useState("");
  const [levelError, setLevelError] = useState<string | null>(null);
  const [mappingText, setMappingText] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  const levelInputRef = useRef<HTMLInputElement | null>(null);

  const hydrateFromInitial = (entry?: ProviderModelEntry, defFlag = false) => {
    setModelId(entry?.id ?? "");
    setEnabled(entry?.enabled !== false);
    setIsDefault(defFlag);
    setContextWindowText(entry?.contextWindow !== undefined ? String(entry.contextWindow) : "");
    setMaxOutputText(entry?.maxOutputTokens !== undefined ? String(entry.maxOutputTokens) : "");
    const normMods = normalizeModelInputModalities(
      entry ? { inputModalities: entry.inputModalities, vision: entry.vision } : undefined,
    );
    setModalities(normMods);
    setCapabilities({
      structuredOutput: entry?.capabilities?.structuredOutput ?? false,
      nativeWebSearch: entry?.capabilities?.nativeWebSearch ?? false,
      midConversationSystem: entry?.capabilities?.midConversationSystem ?? false,
    });
    const normLevels = normalizeOrderedReasoningLevels(entry?.reasoningLevels) ?? [];
    setReasoningLevels(normLevels);
    setShowLevelAdder(false);
    setNewLevelText("");
    setLevelError(null);
    setMappingText(
      entry?.reasoningParamMapping && Object.keys(entry.reasoningParamMapping).length > 0
        ? JSON.stringify(entry.reasoningParamMapping, null, 2)
        : "",
    );
    setFormError(null);
    setAdvancedOpen(true);
  };

  useEffect(() => {
    if (!open) return;
    hydrateFromInitial(initialEntry, initialIsDefault);
  }, [open, initialEntry, initialIsDefault]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    if (showLevelAdder) {
      levelInputRef.current?.focus();
    }
  }, [showLevelAdder]);

  const reasoningSortable = useSortableList({
    scope: "model-config-reasoning-levels",
    ids: reasoningLevels,
    axis: "horizontal",
    onReorder: (next) => {
      setReasoningLevels(next);
      setFormError(null);
    },
  });

  const remainingSuggestions = useMemo(() => {
    const existing = new Set(reasoningLevels.map((l) => l.toLowerCase()));
    return SUGGESTED_REASONING_LEVELS.filter((s) => !existing.has(s));
  }, [reasoningLevels]);

  const templatePlaceholder = useMemo(
    () => JSON.stringify(protocolReasoningTemplate(providerProtocol), null, 2),
    [providerProtocol],
  );

  if (!open) return null;

  const parsedCtxNum = Number(contextWindowText.trim());
  const ctxCompact =
    contextWindowText.trim() && Number.isInteger(parsedCtxNum) && parsedCtxNum > 0
      ? formatTokenCountCompact(parsedCtxNum)
      : undefined;

  const parsedOutNum = Number(maxOutputText.trim());
  const outCompact =
    maxOutputText.trim() && Number.isInteger(parsedOutNum) && parsedOutNum > 0
      ? formatTokenCountCompact(parsedOutNum)
      : undefined;

  const toggleModality = (mod: ModelInputModality) => {
    if (mod === "text") return;
    setModalities((prev) => {
      const next = prev.includes(mod) ? prev.filter((m) => m !== mod) : [...prev, mod];
      return normalizeModelInputModalities({ inputModalities: next });
    });
  };

  const addReasoningLevel = (rawToken: string) => {
    const trimmed = rawToken.trim();
    if (!trimmed) return;
    const parsed = ReasoningLevelTokenSchema.safeParse(trimmed);
    if (!parsed.success) {
      setLevelError(msg.modelReasoningTokenError);
      return;
    }
    const canonical = parsed.data;
    if (reasoningLevels.some((l) => l.toLowerCase() === canonical.toLowerCase())) {
      setNewLevelText("");
      setLevelError(null);
      return;
    }
    setReasoningLevels((prev) => [...prev, canonical]);
    setNewLevelText("");
    setLevelError(null);
    setFormError(null);
  };

  const removeReasoningLevel = (level: string) => {
    setReasoningLevels((prev) => prev.filter((l) => l !== level));
  };

  const handleFormatJson = () => {
    const raw = mappingText.trim();
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!isPlainRecord(parsed)) {
        setFormError(msg.modelMappingJsonError);
        return;
      }
      setMappingText(JSON.stringify(parsed, null, 2));
      setFormError(null);
    } catch {
      setFormError(msg.modelMappingJsonError);
    }
  };

  const handleInsertTemplate = () => {
    setMappingText(JSON.stringify(protocolReasoningTemplate(providerProtocol), null, 2));
    setFormError(null);
  };

  const handleReset = () => {
    hydrateFromInitial(initialEntry, initialIsDefault);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    const trimmedId = modelId.trim();
    if (!trimmedId) {
      setFormError(msg.modelIdRequiredError);
      return;
    }
    const previousId = initialEntry?.id;
    const collision = existingModelIds.some(
      (id) => id === trimmedId && id !== previousId,
    );
    if (collision) {
      setFormError(msg.modelIdDuplicateError);
      return;
    }

    let contextWindow: number | undefined;
    if (contextWindowText.trim()) {
      const parsed = Number(contextWindowText.trim());
      if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
        setFormError(msg.modelPositiveIntError);
        return;
      }
      contextWindow = parsed;
    }

    let maxOutputTokens: number | undefined;
    if (maxOutputText.trim()) {
      const parsed = Number(maxOutputText.trim());
      if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
        setFormError(msg.modelPositiveIntError);
        return;
      }
      maxOutputTokens = parsed;
    }

    let reasoningParamMapping: ReasoningParamMapping | undefined;
    if (mappingText.trim()) {
      try {
        const parsed = JSON.parse(mappingText.trim()) as unknown;
        if (!isPlainRecord(parsed)) {
          setFormError(msg.modelMappingJsonError);
          return;
        }
        if (Object.keys(parsed).length > 0) {
          reasoningParamMapping = parsed;
        }
      } catch {
        setFormError(msg.modelMappingJsonError);
        return;
      }
    }

    const normalizedMods = normalizeModelInputModalities({ inputModalities: modalities });
    const normalizedLevels = normalizeOrderedReasoningLevels(reasoningLevels);
    const hasCustomCapabilities =
      capabilities.structuredOutput ||
      capabilities.nativeWebSearch ||
      capabilities.midConversationSystem;

    const entry: ProviderModelEntry = {
      id: trimmedId,
      enabled,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      vision: normalizedMods.includes("image"),
      inputModalities: normalizedMods,
      ...(hasCustomCapabilities ? { capabilities } : {}),
      ...(normalizedLevels && normalizedLevels.length > 0
        ? { reasoningLevels: normalizedLevels }
        : {}),
      ...(reasoningParamMapping ? { reasoningParamMapping } : {}),
    };

    onSave({
      entry,
      ...(previousId ? { previousId } : {}),
      setAsDefault: isDefault,
    });
  };

  return (
    <div
      className="plexus-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={isEdit ? msg.modelConfigEditTitle : msg.modelConfigAddTitle}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form
        className="plexus-modal-card plexus-model-config-modal"
        onSubmit={handleSubmit}
        noValidate
        data-testid="model-config-modal"
      >
        <div className="plexus-model-config-header">
          <div className="plexus-row-gap" style={{ gap: 8, minWidth: 0 }}>
            <SlidersHorizontal size={15} style={{ color: "var(--plexus-accent)", flexShrink: 0 }} />
            <strong style={{ fontSize: 14 }}>
              {isEdit ? msg.modelConfigEditTitle : msg.modelConfigAddTitle}
            </strong>
            <span className="plexus-chip">
              {providerDisplayName} · {providerProtocol}
            </span>
          </div>
          <button
            type="button"
            className="plexus-icon-btn"
            onClick={onClose}
            aria-label={msg.cancelBtn}
          >
            <X size={14} />
          </button>
        </div>

        <div className="plexus-model-config-body">
          {/* Enable & Default switches */}
          <div className="plexus-model-config-toggles">
            <label className="plexus-switch-row">
              <input
                type="checkbox"
                className="plexus-switch-input"
                checked={enabled}
                onChange={(e) => setEnabled(e.target.checked)}
              />
              <span className="plexus-switch-track" data-checked={enabled ? "true" : "false"}>
                <span className="plexus-switch-thumb" />
              </span>
              <span>{msg.modelEnabledLabel}</span>
            </label>

            <label className="plexus-switch-row">
              <input
                type="checkbox"
                className="plexus-switch-input"
                checked={isDefault}
                onChange={(e) => setIsDefault(e.target.checked)}
              />
              <span className="plexus-switch-track" data-checked={isDefault ? "true" : "false"}>
                <span className="plexus-switch-thumb" />
              </span>
              <span>{msg.modelSetDefaultLabel}</span>
            </label>
          </div>

          {/* Model ID */}
          <label className="plexus-field">
            <span className="plexus-field-label">{msg.modelIdLabel}</span>
            <input
              aria-label={msg.modelIdLabel}
              className="plexus-input"
              placeholder={msg.modelIdPlaceholder}
              value={modelId}
              onChange={(e) => {
                setModelId(e.target.value);
                setFormError(null);
              }}
            />
          </label>

          {/* Context Window & Max Output Tokens */}
          <div className="plexus-form-grid">
            <label className="plexus-field">
              <div className="plexus-field-head">
                <span className="plexus-field-label plexus-field-label-help">
                  <span>{msg.modelContextWindowLabel}</span>
                  <span className="plexus-help-icon" title={msg.modelContextWindowHint}>
                    <CircleHelp size={12} />
                  </span>
                </span>
                {ctxCompact ? <span className="plexus-chip plexus-num">{ctxCompact}</span> : null}
              </div>
              <input
                aria-label={msg.modelContextWindowLabel}
                className="plexus-input plexus-num"
                type="number"
                min="1"
                step="1"
                inputMode="numeric"
                placeholder={
                  providerDefaultContextWindow !== undefined
                    ? String(providerDefaultContextWindow)
                    : "1048576"
                }
                value={contextWindowText}
                onChange={(e) => {
                  setContextWindowText(e.target.value);
                  setFormError(null);
                }}
              />
            </label>

            <label className="plexus-field">
              <div className="plexus-field-head">
                <span className="plexus-field-label plexus-field-label-help">
                  <span>{msg.modelMaxOutputLabel}</span>
                  <span className="plexus-help-icon" title={msg.modelMaxOutputHint}>
                    <CircleHelp size={12} />
                  </span>
                </span>
                {outCompact ? <span className="plexus-chip plexus-num">{outCompact}</span> : null}
              </div>
              <input
                aria-label={msg.modelMaxOutputLabel}
                className="plexus-input plexus-num"
                type="number"
                min="1"
                step="1"
                inputMode="numeric"
                placeholder={
                  providerDefaultMaxOutputTokens !== undefined
                    ? String(providerDefaultMaxOutputTokens)
                    : "131072"
                }
                value={maxOutputText}
                onChange={(e) => {
                  setMaxOutputText(e.target.value);
                  setFormError(null);
                }}
              />
            </label>
          </div>

          {/* Collapsible Advanced Configuration */}
          <div>
            <button
              type="button"
              className="plexus-advanced-toggle"
              aria-expanded={advancedOpen}
              onClick={() => setAdvancedOpen((v) => !v)}
            >
              {advancedOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              <span>{msg.modelAdvancedTitle}</span>
            </button>

            {advancedOpen ? (
              <div className="plexus-advanced-section">
                {/* Input Modalities */}
                <div className="plexus-field">
                  <span className="plexus-field-label plexus-field-label-help">
                    <span>{msg.modelInputTypesLabel}</span>
                    <span className="plexus-help-icon" title={msg.modelInputTypesHint}>
                      <CircleHelp size={12} />
                    </span>
                  </span>
                  <div
                    className="plexus-cap-pill-group"
                    role="group"
                    aria-label={msg.modelInputTypesLabel}
                  >
                    <label className="plexus-cap-pill" data-checked="true" data-locked="true">
                      <input type="checkbox" checked disabled readOnly />
                      <span>{msg.modelInputText}</span>
                      <Lock size={11} style={{ color: "var(--plexus-muted)" }} />
                    </label>
                    {(
                      [
                        ["image", msg.modelInputImage],
                        ["video", msg.modelInputVideo],
                        ["pdf", msg.modelInputPdf],
                      ] as const
                    ).map(([mod, label]) => {
                      const active = modalities.includes(mod);
                      return (
                        <label
                          key={mod}
                          className="plexus-cap-pill"
                          data-checked={active ? "true" : "false"}
                        >
                          <input
                            type="checkbox"
                            checked={active}
                            onChange={() => toggleModality(mod)}
                          />
                          <span>{label}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>

                {/* Model Capabilities */}
                <div className="plexus-field">
                  <span className="plexus-field-label plexus-field-label-help">
                    <span>{msg.modelCapabilitiesLabel}</span>
                    <span className="plexus-help-icon" title={msg.modelCapabilitiesHint}>
                      <CircleHelp size={12} />
                    </span>
                  </span>
                  <div
                    className="plexus-cap-pill-group"
                    role="group"
                    aria-label={msg.modelCapabilitiesLabel}
                  >
                    {(
                      [
                        ["structuredOutput", msg.modelCapStructuredOutput],
                        ["nativeWebSearch", msg.modelCapNativeWebSearch],
                        ["midConversationSystem", msg.modelCapMidSystem],
                      ] as const
                    ).map(([capKey, label]) => {
                      const active = capabilities[capKey];
                      return (
                        <label
                          key={capKey}
                          className="plexus-cap-pill"
                          data-checked={active ? "true" : "false"}
                        >
                          <input
                            type="checkbox"
                            checked={active}
                            onChange={(e) =>
                              setCapabilities((prev) => ({ ...prev, [capKey]: e.target.checked }))
                            }
                          />
                          <span>{label}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>

                {/* Ordered Reasoning Levels (Low to High) */}
                <div className="plexus-field">
                  <span className="plexus-field-label plexus-field-label-help">
                    <span>{msg.modelReasoningLevelsLabel}</span>
                    <span className="plexus-help-icon" title={msg.modelReasoningLevelsHint}>
                      <CircleHelp size={12} />
                    </span>
                  </span>

                  <div className="plexus-reasoning-rail" data-testid="reasoning-levels-rail">
                    {reasoningLevels.map((level) => (
                      <div
                        key={level}
                        className="plexus-reasoning-pill plexus-sortable-item"
                        {...reasoningSortable.getItemProps(level)}
                      >
                        <GripVertical size={11} className="plexus-drag-grip" aria-hidden="true" />
                        <span>{level}</span>
                        <button
                          type="button"
                          className="plexus-reasoning-pill-remove"
                          aria-label={`Remove reasoning level ${level}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            removeReasoningLevel(level);
                          }}
                        >
                          <X size={11} />
                        </button>
                      </div>
                    ))}
                    <button
                      type="button"
                      className="plexus-reasoning-add-btn"
                      aria-label={msg.modelAddReasoningBtn}
                      title={msg.modelAddReasoningBtn}
                      onClick={() => {
                        setShowLevelAdder((v) => !v);
                        setLevelError(null);
                      }}
                    >
                      <Plus size={14} />
                    </button>
                    {reasoningLevels.length === 0 && !showLevelAdder ? (
                      <span className="plexus-mono-muted" style={{ fontSize: 11.5 }}>
                        {msg.modelReasoningEmptyHint}
                      </span>
                    ) : null}
                  </div>

                  {showLevelAdder ? (
                    <div className="plexus-reasoning-adder">
                      <div className="plexus-row-gap" style={{ gap: 6 }}>
                        <input
                          ref={levelInputRef}
                          aria-label={msg.modelReasoningPlaceholder}
                          className="plexus-input"
                          placeholder={msg.modelReasoningPlaceholder}
                          value={newLevelText}
                          onChange={(e) => {
                            setNewLevelText(e.target.value);
                            setLevelError(null);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              addReasoningLevel(newLevelText);
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="plexus-btn-xs"
                          onClick={() => addReasoningLevel(newLevelText)}
                        >
                          <Plus size={12} />
                          <span>{msg.modelAddReasoningBtn}</span>
                        </button>
                      </div>
                      {remainingSuggestions.length > 0 ? (
                        <div className="plexus-row-gap" style={{ gap: 5, flexWrap: "wrap" }}>
                          {remainingSuggestions.map((preset) => (
                            <button
                              key={preset}
                              type="button"
                              className="plexus-btn-xs"
                              onClick={() => addReasoningLevel(preset)}
                            >
                              + {preset}
                            </button>
                          ))}
                        </div>
                      ) : null}
                      {levelError ? (
                        <div role="alert" style={{ color: "var(--plexus-red)", fontSize: 11.5 }}>
                          {levelError}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>

                {/* Reasoning Parameter Mapping (Declarative JSON) */}
                <div className="plexus-field">
                  <div className="plexus-field-head">
                    <span className="plexus-field-label plexus-field-label-help">
                      <span>{msg.modelReasoningMappingLabel}</span>
                      <span className="plexus-help-icon" title={msg.modelReasoningMappingHint}>
                        <CircleHelp size={12} />
                      </span>
                    </span>
                    <div className="plexus-row-gap" style={{ gap: 6 }}>
                      <button
                        type="button"
                        className="plexus-btn-xs"
                        onClick={handleInsertTemplate}
                      >
                        <Sparkles size={11} />
                        <span>{msg.modelInsertTemplateBtn}</span>
                      </button>
                      <button
                        type="button"
                        className="plexus-btn-xs"
                        disabled={!mappingText.trim()}
                        onClick={handleFormatJson}
                      >
                        {msg.modelFormatJsonBtn}
                      </button>
                    </div>
                  </div>
                  <textarea
                    aria-label={msg.modelReasoningMappingLabel}
                    className="plexus-code-textarea"
                    spellCheck={false}
                    placeholder={templatePlaceholder}
                    value={mappingText}
                    onChange={(e) => {
                      setMappingText(e.target.value);
                      setFormError(null);
                    }}
                  />
                </div>
              </div>
            ) : null}
          </div>

          {formError ? (
            <div role="alert" className="plexus-inline-error">
              {formError}
            </div>
          ) : null}
        </div>

        <div className="plexus-model-config-footer">
          <button type="button" className="plexus-text-link-btn" onClick={handleReset}>
            {msg.modelResetFormBtn}
          </button>
          <div className="plexus-row-gap" style={{ gap: 8 }}>
            <button type="button" className="plexus-btn" onClick={onClose}>
              {msg.cancelBtn}
            </button>
            <button type="submit" className="plexus-btn-primary">
              {msg.saveBtn}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
