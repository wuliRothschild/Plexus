import React, { useEffect, useMemo, useState } from "react";
import { RefreshCw } from "lucide-react";
import {
  formatModelRef,
  parseModelRef,
  type RuntimeCatalogModel,
  type RuntimeModelCatalogEntry,
} from "@plexus/protocol";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";

export interface RuntimeModelSelectorProps {
  value: string;
  onChange: (nextCanonical: string) => void;
  runtimeCatalog?: RuntimeModelCatalogEntry[];
  availableModels?: string[];
  catalogLoading?: boolean;
  onRefreshCatalog?: () => Promise<void> | void;
  allowUnset?: boolean;
  unsetLabel?: string;
  disabled?: boolean;
  compact?: boolean;
  showCustomToggle?: boolean;
}

const FALLBACK_DEFAULT_HARNESS = "__default__";

function synthesizeFallbackCatalog(
  availableModels: readonly string[],
  defaultRuntimeLabel: string,
): RuntimeModelCatalogEntry[] {
  const groups = new Map<string, RuntimeCatalogModel[]>();
  const seenPerGroup = new Map<string, Set<string>>();

  for (const raw of availableModels) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const parsed = parseModelRef(trimmed);
    const harnessKey = parsed.harnessId ?? FALLBACK_DEFAULT_HARNESS;
    let list = groups.get(harnessKey);
    let seen = seenPerGroup.get(harnessKey);
    if (!list || !seen) {
      list = [];
      seen = new Set();
      groups.set(harnessKey, list);
      seenPerGroup.set(harnessKey, seen);
    }
    const dedupKey = `${parsed.providerId.toLowerCase()}/${parsed.modelId}`;
    const existingIdx = list.findIndex(
      (m) => `${m.providerId.toLowerCase()}/${m.modelId}` === dedupKey,
    );
    if (existingIdx >= 0) {
      if (parsed.effort) {
        const prev = list[existingIdx]!;
        const levels = Array.from(new Set([...(prev.reasoningLevels ?? []), parsed.effort]));
        list[existingIdx] = { ...prev, reasoningLevels: levels };
      }
      continue;
    }
    seen.add(dedupKey);
    list.push({
      value: parsed.baseValue,
      providerId: parsed.providerId,
      modelId: parsed.modelId,
      label: parsed.modelId,
      ...(parsed.effort ? { reasoningLevels: [parsed.effort] } : {}),
      source: "provider",
    });
  }

  const now = Date.now();
  return [...groups.entries()].map(([harnessKey, models]) => ({
    harnessId: harnessKey,
    displayName: harnessKey === FALLBACK_DEFAULT_HARNESS ? defaultRuntimeLabel : harnessKey,
    available: true,
    isDefaultExternal: harnessKey === FALLBACK_DEFAULT_HARNESS,
    models,
    updatedAt: now,
  }));
}

/**
 * Unified cascading `Runtime -> Available Model (+ Reasoning Effort)` selector built strictly on
 * `@plexus/protocol` `parseModelRef` & `RuntimeModelCatalogEntry` contracts (zero hardcoded models).
 */
export function RuntimeModelSelector({
  value,
  onChange,
  runtimeCatalog,
  availableModels = [],
  catalogLoading = false,
  onRefreshCatalog,
  allowUnset = false,
  unsetLabel,
  disabled = false,
  compact = false,
  showCustomToggle = true,
}: RuntimeModelSelectorProps) {
  const locale = usePlexusStore((s) => s.locale);
  const appMsg = getMessages(locale).app;
  const wfMsg = getMessages(locale).workflow;

  const [useCustom, setUseCustom] = useState(false);
  const [customDraft, setCustomDraft] = useState("");
  const [pendingEmptyHarnessId, setPendingEmptyHarnessId] = useState<string | undefined>(undefined);

  const effectiveCatalog = useMemo(() => {
    if (runtimeCatalog && runtimeCatalog.length > 0) return runtimeCatalog;
    if (availableModels.length > 0) {
      return synthesizeFallbackCatalog(availableModels, appMsg.switchModelDefaultRuntime);
    }
    return [];
  }, [runtimeCatalog, availableModels, appMsg.switchModelDefaultRuntime]);

  const knownHarnessIds = useMemo(
    () =>
      effectiveCatalog
        .map((r) => r.harnessId)
        .filter((id) => id !== FALLBACK_DEFAULT_HARNESS),
    [effectiveCatalog],
  );
  const defaultExternalHarnessId = useMemo(
    () =>
      effectiveCatalog.find((r) => r.isDefaultExternal && r.harnessId !== FALLBACK_DEFAULT_HARNESS)
        ?.harnessId,
    [effectiveCatalog],
  );

  const parsedValue = useMemo(
    () =>
      parseModelRef(value, {
        knownHarnessIds,
        ...(defaultExternalHarnessId ? { defaultExternalHarnessId } : {}),
      }),
    [value, knownHarnessIds, defaultExternalHarnessId],
  );

  useEffect(() => {
    if (value.trim() && pendingEmptyHarnessId) {
      setPendingEmptyHarnessId(undefined);
    }
  }, [value, pendingEmptyHarnessId]);

  useEffect(() => {
    if (!pendingEmptyHarnessId) return;
    const rt = effectiveCatalog.find((r) => r.harnessId === pendingEmptyHarnessId);
    if (rt && rt.models.length > 0) {
      setPendingEmptyHarnessId(undefined);
    }
  }, [effectiveCatalog, pendingEmptyHarnessId]);

  const activeHarnessId = useMemo(() => {
    if (
      pendingEmptyHarnessId &&
      effectiveCatalog.some(
        (r) => r.harnessId === pendingEmptyHarnessId && r.models.length === 0,
      )
    ) {
      return pendingEmptyHarnessId;
    }
    if (allowUnset && !value.trim()) {
      return "";
    }
    if (parsedValue.harnessId) {
      if (effectiveCatalog.some((r) => r.harnessId === parsedValue.harnessId)) {
        return parsedValue.harnessId;
      }
      if (!effectiveCatalog.some((r) => r.harnessId === FALLBACK_DEFAULT_HARNESS)) {
        return parsedValue.harnessId;
      }
    }
    const defaultGroup = effectiveCatalog.find((r) => r.harnessId === FALLBACK_DEFAULT_HARNESS);
    if (defaultGroup) return defaultGroup.harnessId;
    return (
      effectiveCatalog.find((r) => r.available && r.models.length > 0)?.harnessId ??
      effectiveCatalog[0]?.harnessId ??
      ""
    );
  }, [allowUnset, effectiveCatalog, parsedValue.harnessId, pendingEmptyHarnessId, value]);

  const activeRuntime = useMemo(
    () => effectiveCatalog.find((r) => r.harnessId === activeHarnessId),
    [effectiveCatalog, activeHarnessId],
  );

  const displayModels = useMemo(() => {
    const base = activeRuntime?.models ?? [];
    if (!value.trim() || !parsedValue.modelId) return base;
    const belongsToActive =
      (parsedValue.harnessId ?? FALLBACK_DEFAULT_HARNESS) === activeHarnessId;
    if (!belongsToActive) return base;
    const exists = base.some(
      (m) =>
        m.value === parsedValue.baseValue ||
        (m.providerId.toLowerCase() === parsedValue.providerId.toLowerCase() &&
          m.modelId === parsedValue.modelId),
    );
    if (exists) return base;
    return [
      {
        value: parsedValue.baseValue,
        providerId: parsedValue.providerId,
        modelId: parsedValue.modelId,
        label: `${appMsg.switchModelCurrentPrefix} · ${parsedValue.modelId}`,
        ...(parsedValue.effort ? { reasoningLevels: [parsedValue.effort] } : {}),
        source: "observed" as const,
      },
      ...base,
    ];
  }, [activeRuntime, activeHarnessId, value, parsedValue, appMsg.switchModelCurrentPrefix]);

  const selectedModelEntry = useMemo(() => {
    if (!value.trim() || !parsedValue.modelId) return undefined;
    return displayModels.find(
      (m) =>
        m.value === parsedValue.baseValue ||
        (m.providerId.toLowerCase() === parsedValue.providerId.toLowerCase() &&
          m.modelId === parsedValue.modelId),
    );
  }, [displayModels, value, parsedValue]);

  const selectedModelValue = selectedModelEntry?.value ?? "";
  const reasoningLevels = selectedModelEntry?.reasoningLevels ?? [];
  const activeEffort =
    parsedValue.effort && reasoningLevels.includes(parsedValue.effort) ? parsedValue.effort : "";

  const providerGroups = useMemo(() => {
    const groups: Array<{ providerId: string; label: string; models: RuntimeCatalogModel[] }> = [];
    const byProv = new Map<string, { providerId: string; label: string; models: RuntimeCatalogModel[] }>();
    for (const m of displayModels) {
      const key = m.providerId || activeHarnessId || "default";
      let g = byProv.get(key);
      if (!g) {
        g = { providerId: key, label: m.providerLabel || key, models: [] };
        byProv.set(key, g);
        groups.push(g);
      }
      g.models.push(m);
    }
    return groups;
  }, [displayModels, activeHarnessId]);

  const handleRuntimeChange = (nextHarnessId: string) => {
    if (!nextHarnessId) {
      setPendingEmptyHarnessId(undefined);
      onChange("");
      return;
    }
    const targetRt = effectiveCatalog.find((r) => r.harnessId === nextHarnessId);
    if (!targetRt || targetRt.models.length === 0) {
      setPendingEmptyHarnessId(nextHarnessId);
      onChange("");
      return;
    }
    setPendingEmptyHarnessId(undefined);
    onChange(targetRt.models[0]!.value);
  };

  const handleModelChange = (nextBaseValue: string) => {
    setPendingEmptyHarnessId(undefined);
    if (!nextBaseValue) {
      onChange("");
      return;
    }
    const chosen = displayModels.find((m) => m.value === nextBaseValue);
    const keepEffort =
      parsedValue.effort && chosen?.reasoningLevels?.includes(parsedValue.effort)
        ? parsedValue.effort
        : "";
    onChange(keepEffort ? `${nextBaseValue}$${keepEffort}` : nextBaseValue);
  };

  const handleEffortChange = (nextEffort: string) => {
    const base = selectedModelEntry?.value || parsedValue.baseValue;
    if (!base) return;
    if (selectedModelEntry && activeHarnessId !== FALLBACK_DEFAULT_HARNESS) {
      onChange(
        formatModelRef({
          harnessId: activeHarnessId,
          providerId: selectedModelEntry.providerId,
          modelId: selectedModelEntry.modelId,
          ...(nextEffort ? { effort: nextEffort } : {}),
        }),
      );
      return;
    }
    onChange(nextEffort ? `${base}$${nextEffort}` : base);
  };

  const hasTempUnlistedRuntime =
    Boolean(activeHarnessId) &&
    activeHarnessId !== FALLBACK_DEFAULT_HARNESS &&
    !effectiveCatalog.some((r) => r.harnessId === activeHarnessId);

  return (
    <div className={`plexus-model-selector${compact ? " is-compact" : ""}`}>
      {!useCustom ? (
        <>
          <div className="plexus-model-selector-field">
            <div className="plexus-model-selector-head">
              <label className="plexus-section-label">{appMsg.switchModelRuntimeLabel}</label>
              {onRefreshCatalog ? (
                <button
                  type="button"
                  data-testid="model-catalog-refresh"
                  className="plexus-btn-xs"
                  disabled={disabled || catalogLoading}
                  onClick={() => void onRefreshCatalog()}
                  title={appMsg.switchModelRefresh}
                >
                  <RefreshCw size={11} className={catalogLoading ? "plexus-spin" : undefined} />
                  <span>{appMsg.switchModelRefresh}</span>
                </button>
              ) : null}
            </div>
            <select
              data-testid="model-runtime-select"
              aria-label={appMsg.switchModelRuntimeLabel}
              className="plexus-select"
              disabled={disabled || (effectiveCatalog.length === 0 && !allowUnset)}
              value={activeHarnessId}
              onChange={(e) => handleRuntimeChange(e.target.value)}
            >
              {allowUnset ? (
                <option value="">{unsetLabel ?? wfMsg.scriptSessionDefault}</option>
              ) : null}
              {hasTempUnlistedRuntime ? (
                <option value={activeHarnessId}>
                  {`${appMsg.switchModelCurrentPrefix} · ${activeHarnessId}`}
                </option>
              ) : null}
              {effectiveCatalog.map((rt) => {
                const namePart =
                  rt.displayName && rt.displayName !== rt.harnessId && rt.harnessId !== FALLBACK_DEFAULT_HARNESS
                    ? `${rt.displayName} (${rt.harnessId})`
                    : rt.displayName;
                const tags: string[] = [];
                if (rt.isDefaultExternal && rt.harnessId !== FALLBACK_DEFAULT_HARNESS) {
                  tags.push(appMsg.switchModelDefaultBadge);
                }
                if (!rt.available) {
                  tags.push(appMsg.switchModelUnavailable);
                }
                const countTag = `${rt.models.length}`;
                return (
                  <option key={rt.harnessId} value={rt.harnessId}>
                    {`${namePart} [${countTag}]${tags.length ? ` · ${tags.join(" · ")}` : ""}`}
                  </option>
                );
              })}
            </select>
          </div>

          {!allowUnset || activeHarnessId !== "" ? (
            <div className="plexus-model-selector-field">
              <label className="plexus-section-label">{appMsg.switchModelModelLabel}</label>
              <select
                data-testid="model-id-select"
                aria-label={appMsg.switchModelModelLabel}
                className="plexus-select"
                disabled={disabled || displayModels.length === 0}
                value={selectedModelValue}
                onChange={(e) => handleModelChange(e.target.value)}
              >
                {displayModels.length === 0 ? (
                  <option value="">—</option>
                ) : providerGroups.length > 1 ? (
                  providerGroups.map((g) => (
                    <optgroup key={g.providerId} label={g.label}>
                      {g.models.map((m) => (
                        <option key={m.value} value={m.value}>
                          {m.label}
                        </option>
                      ))}
                    </optgroup>
                  ))
                ) : (
                  displayModels.map((m) => (
                    <option key={m.value} value={m.value}>
                      {m.label}
                    </option>
                  ))
                )}
              </select>
              {displayModels.length === 0 ? (
                <div className="plexus-mono-muted" style={{ fontSize: 11.5 }}>
                  {activeRuntime?.probeError
                    ? `${appMsg.switchModelNoModels} (${activeRuntime.probeError})`
                    : appMsg.switchModelNoModels}
                </div>
              ) : null}
            </div>
          ) : null}

          {(!allowUnset || activeHarnessId !== "") && reasoningLevels.length > 0 ? (
            <div className="plexus-model-selector-field">
              <label className="plexus-section-label">{appMsg.switchModelEffortLabel}</label>
              <select
                data-testid="model-effort-select"
                aria-label={appMsg.switchModelEffortLabel}
                className="plexus-select"
                disabled={disabled}
                value={activeEffort}
                onChange={(e) => handleEffortChange(e.target.value)}
              >
                <option value="">{appMsg.switchModelEffortDefault}</option>
                {reasoningLevels.map((lvl) => (
                  <option key={lvl} value={lvl}>
                    {lvl}
                  </option>
                ))}
              </select>
            </div>
          ) : null}

          {value.trim() ? (
            <div className="plexus-model-preview" data-testid="model-target-preview">
              <span className="plexus-muted">{appMsg.switchModelPreviewLabel}:</span>
              <code>{value.trim()}</code>
            </div>
          ) : null}
        </>
      ) : null}

      {showCustomToggle ? (
        <>
          <label className="plexus-row-gap" style={{ gap: 6, fontSize: 12, cursor: "pointer" }}>
            <input
              type="checkbox"
              disabled={disabled}
              checked={useCustom}
              onChange={(e) => {
                const checked = e.target.checked;
                setUseCustom(checked);
                if (checked) {
                  const seed = value.trim();
                  setCustomDraft(seed);
                } else if (customDraft.trim()) {
                  onChange(customDraft.trim());
                }
              }}
            />
            <span>{wfMsg.policyCustom}</span>
          </label>
          {useCustom ? (
            <input
              aria-label={wfMsg.customModelPlaceholder}
              className="plexus-input"
              disabled={disabled}
              placeholder="harness:provider/model"
              value={customDraft}
              onChange={(e) => {
                setCustomDraft(e.target.value);
                onChange(e.target.value.trim());
              }}
            />
          ) : null}
        </>
      ) : null}
    </div>
  );
}
