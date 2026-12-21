import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Activity,
  Bot,
  Cpu,
  GripVertical,
  Pencil,
  Plus,
  RefreshCw,
  Server,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import {
  normalizeModelInputModalities,
  type AdapterCapabilities,
  type DirectApiProtocol,
  type HarnessModelInjection,
  type HarnessProbeResult,
  type HarnessProfile,
  type HarnessTransport,
  type PermissionPolicy,
  type ProviderModelEntry,
  type ProviderProfile,
  type RuntimeModelCatalogEntry,
  type SubagentRoutingPolicy,
} from "@plexus/protocol";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";
import { CollapsiblePanel } from "../layout/CollapsiblePanel.js";
import { ResizableViewport } from "../layout/ResizableViewport.js";
import { WorkbenchViewHeader } from "../layout/WorkbenchViewHeader.js";
import { usePersistedOrder, useSortableList } from "../layout/sortable.js";
import { RuntimeModelSelector } from "../sessions/RuntimeModelSelector.js";
import {
  ModelConfigModal,
  formatTokenCountCompact,
  type ModelConfigModalSavePayload,
} from "./ModelConfigModal.js";

export interface HostIntegrationStatusItem {
  id: string;
  displayName: string;
  detected: boolean;
  hooksPath: string;
  hooksSynced: boolean;
}

export interface HostMcpServerPreview {
  name: string;
  sourcePath: string;
  command: string;
  args: string[];
  redactedKeys: string[];
}

export interface HostMcpImportPreview {
  sourcesChecked: string[];
  servers: HostMcpServerPreview[];
  warnings: string[];
}

export interface ProvidersViewProps {
  adapters: AdapterCapabilities[];
  providers: ProviderProfile[];
  onSaveProvider?: (profile: ProviderProfile) => void;
  onRemoveProvider?: (id: string) => void;
  harnesses?: HarnessProfile[];
  gatewayBaseUrl?: string;
  onSaveHarness?: (profile: HarnessProfile) => void;
  onRemoveHarness?: (id: string) => void;
  onProbeHarness?: (id: string) => Promise<HarnessProbeResult>;
  mcpPreview?: HostMcpImportPreview;
  mcpLoading?: boolean;
  onScanHostMcp?: () => void;
  subagentRouting?: SubagentRoutingPolicy;
  onSaveSubagentRouting?: (policy: SubagentRoutingPolicy) => Promise<void> | void;
  runtimeCatalog?: RuntimeModelCatalogEntry[];
  availableModels?: string[];
  catalogLoading?: boolean;
  onRefreshCatalog?: () => Promise<void> | void;
  hostIntegrations?: HostIntegrationStatusItem[];
  onSyncHostIntegrations?: () => Promise<void> | void;
  onDisableHostIntegrations?: () => Promise<void> | void;
}

export function ProvidersView({
  adapters,
  providers,
  onSaveProvider,
  onRemoveProvider,
  harnesses = [],
  gatewayBaseUrl,
  onSaveHarness,
  onRemoveHarness,
  onProbeHarness,
  mcpPreview,
  mcpLoading = false,
  onScanHostMcp,
  subagentRouting,
  onSaveSubagentRouting,
  runtimeCatalog,
  availableModels = [],
  catalogLoading = false,
  onRefreshCatalog,
  hostIntegrations,
  onSyncHostIntegrations,
  onDisableHostIntegrations,
}: ProvidersViewProps) {
  const locale = usePlexusStore((s) => s.locale);
  const msg = getMessages(locale).providers;

  // Default subagent routing state
  const [routingMode, setRoutingMode] = useState<SubagentRoutingPolicy["mode"]>(
    subagentRouting?.mode ?? "native",
  );
  const [routingTarget, setRoutingTarget] = useState<string>(
    subagentRouting?.defaultTarget ?? "",
  );
  const [routingTier, setRoutingTier] = useState<SubagentRoutingPolicy["defaultTier"]>(
    subagentRouting?.defaultTier ?? "work",
  );
  const [routingStrict, setRoutingStrict] = useState<boolean>(
    subagentRouting?.strictIntercept ?? true,
  );
  const [routingExemptText, setRoutingExemptText] = useState<string>(() =>
    (subagentRouting?.exemptBuiltins ?? ["browser", "image-generator"]).join(", "),
  );
  const [routingError, setRoutingError] = useState<string | null>(null);
  const [routingSaved, setRoutingSaved] = useState(false);
  const [routingBusy, setRoutingBusy] = useState(false);
  const [hostSyncBusy, setHostSyncBusy] = useState(false);
  const [hostSyncError, setHostSyncError] = useState<string | null>(null);

  useEffect(() => {
    if (!subagentRouting) return;
    setRoutingMode(subagentRouting.mode);
    setRoutingTarget(subagentRouting.defaultTarget ?? "");
    setRoutingTier(subagentRouting.defaultTier);
    setRoutingStrict(subagentRouting.strictIntercept);
    setRoutingExemptText((subagentRouting.exemptBuiltins ?? []).join(", "));
  }, [subagentRouting]);

  const mergedRuntimeCatalog = useMemo<RuntimeModelCatalogEntry[]>(() => {
    const base = runtimeCatalog ? [...runtimeCatalog] : [];
    const seen = new Set(base.map((entry) => entry.harnessId));
    for (const h of harnesses) {
      if (seen.has(h.id)) continue;
      seen.add(h.id);
      base.push({
        harnessId: h.id,
        displayName: h.displayName,
        available: h.enabled,
        isDefaultExternal: h.defaultForExternalModels,
        models: [],
        updatedAt: 0,
      });
    }
    return base;
  }, [runtimeCatalog, harnesses]);

  const handleSaveRouting = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onSaveSubagentRouting) return;
    setRoutingError(null);
    setRoutingSaved(false);

    const trimmedTarget = routingTarget.trim();
    if (routingMode !== "native" && !trimmedTarget) {
      setRoutingError(msg.routingInvalidError);
      return;
    }

    const exemptBuiltins = Array.from(
      new Set(
        routingExemptText
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean),
      ),
    );

    setRoutingBusy(true);
    try {
      await onSaveSubagentRouting({
        mode: routingMode,
        ...(trimmedTarget ? { defaultTarget: trimmedTarget } : {}),
        defaultTier: routingTier,
        strictIntercept: routingStrict,
        exemptBuiltins,
      });
      setRoutingSaved(true);
    } catch (err) {
      setRoutingError(err instanceof Error ? err.message : String(err));
    } finally {
      setRoutingBusy(false);
    }
  };

  const handleHostSyncAction = async (fn?: () => Promise<void> | void) => {
    if (!fn) return;
    setHostSyncError(null);
    setHostSyncBusy(true);
    try {
      await fn();
    } catch (err) {
      setHostSyncError(err instanceof Error ? err.message : String(err));
    } finally {
      setHostSyncBusy(false);
    }
  };

  const routingModeLabel =
    routingMode === "plexus_only"
      ? msg.routingModeOnly
      : routingMode === "plexus_default"
        ? msg.routingModeDefault
        : msg.routingModeNative;

  const routingModeDesc =
    routingMode === "plexus_only"
      ? msg.routingModeOnlyDesc
      : routingMode === "plexus_default"
        ? msg.routingModeDefaultDesc
        : msg.routingModeNativeDesc;

  const showRoutingPanel = Boolean(
    subagentRouting || onSaveSubagentRouting || hostIntegrations || onSyncHostIntegrations,
  );

  // Provider CRUD state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [id, setId] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [protocol, setProtocol] = useState<DirectApiProtocol>("openai");
  const [baseUrl, setBaseUrl] = useState("");
  const [defaultModel, setDefaultModel] = useState("");
  const [apiKeyEnvVar, setApiKeyEnvVar] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [modelsDraft, setModelsDraft] = useState<ProviderModelEntry[]>([]);
  const [modelModal, setModelModal] = useState<
    | { mode: "direct"; provider: ProviderProfile; entry?: ProviderModelEntry }
    | { mode: "draft"; entry?: ProviderModelEntry; seedDefault?: boolean }
    | null
  >(null);

  // Harness CRUD & probe state
  const [editingHarnessId, setEditingHarnessId] = useState<string | null>(null);
  const [harnessId, setHarnessId] = useState("");
  const [harnessName, setHarnessName] = useState("");
  const [transport, setTransport] = useState<HarnessTransport>("acp-stdio");
  const [command, setCommand] = useState("");
  const [argsText, setArgsText] = useState("");
  const [injectionMode, setInjectionMode] =
    useState<HarnessModelInjection["mode"]>("openai-env");
  const [baseUrlEnv, setBaseUrlEnv] = useState("");
  const [apiKeyEnv, setApiKeyEnv] = useState("");
  const [modelEnv, setModelEnv] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [permissionPolicy, setPermissionPolicy] = useState<PermissionPolicy>("auto-edit");
  const [advertiseFsWrite, setAdvertiseFsWrite] = useState(false);
  const [injectPlexusMcp, setInjectPlexusMcp] = useState(true);
  const [defaultForExternalModels, setDefaultForExternalModels] = useState(false);

  const [probingId, setProbingId] = useState<string | null>(null);
  const [probeResults, setProbeResults] = useState<Record<string, HarnessProbeResult>>({});

  const effectiveModelsForProvider = (profile: ProviderProfile): ProviderModelEntry[] => {
    if (profile.models && profile.models.length > 0) {
      return profile.models;
    }
    if (profile.defaultModel.trim()) {
      return [
        {
          id: profile.defaultModel.trim(),
          enabled: true,
          ...(profile.contextWindow !== undefined ? { contextWindow: profile.contextWindow } : {}),
          ...(profile.maxOutputTokens !== undefined
            ? { maxOutputTokens: profile.maxOutputTokens }
            : {}),
          vision: profile.vision,
          inputModalities: normalizeModelInputModalities({ vision: profile.vision }),
        },
      ];
    }
    return [];
  };

  const applyModelConfigToList = (
    list: readonly ProviderModelEntry[],
    currentDefault: string,
    payload: ModelConfigModalSavePayload,
  ): { models: ProviderModelEntry[]; defaultModel: string; vision: boolean } => {
    const nextList: ProviderModelEntry[] = [];
    let replaced = false;
    for (const item of list) {
      if (payload.previousId && item.id === payload.previousId) {
        nextList.push(payload.entry);
        replaced = true;
      } else if (item.id === payload.entry.id) {
        if (!replaced) {
          nextList.push(payload.entry);
          replaced = true;
        }
      } else {
        nextList.push(item);
      }
    }
    if (!replaced) {
      nextList.push(payload.entry);
    }
    let nextDefault = currentDefault.trim();
    if (payload.setAsDefault || !nextDefault) {
      nextDefault = payload.entry.id;
    } else if (payload.previousId && nextDefault === payload.previousId) {
      nextDefault = payload.entry.id;
    }
    const nextVision = nextList.some(
      (m) => m.enabled !== false && (m.vision || m.inputModalities?.includes("image")),
    );
    return { models: nextList, defaultModel: nextDefault, vision: nextVision };
  };

  const handleModelModalSave = (payload: ModelConfigModalSavePayload) => {
    if (!modelModal) return;
    if (modelModal.mode === "direct") {
      if (!onSaveProvider) {
        setModelModal(null);
        return;
      }
      const baseList = effectiveModelsForProvider(modelModal.provider);
      const updated = applyModelConfigToList(baseList, modelModal.provider.defaultModel, payload);
      onSaveProvider({
        ...modelModal.provider,
        defaultModel: updated.defaultModel,
        models: updated.models,
        vision: updated.vision,
      });
      if (editingId === modelModal.provider.id) {
        setModelsDraft(updated.models);
        setDefaultModel(updated.defaultModel);
      }
      setModelModal(null);
      return;
    }

    const updated = applyModelConfigToList(modelsDraft, defaultModel, payload);
    setModelsDraft(updated.models);
    setDefaultModel(updated.defaultModel);
    setModelModal(null);
  };

  const resetProviderForm = () => {
    setEditingId(null);
    setId("");
    setDisplayName("");
    setProtocol("openai");
    setBaseUrl("");
    setDefaultModel("");
    setApiKeyEnvVar("");
    setApiKey("");
    setModelsDraft([]);
  };

  const startEditProvider = (profile: ProviderProfile) => {
    setEditingId(profile.id);
    setId(profile.id);
    setDisplayName(profile.displayName);
    setProtocol(profile.protocol);
    setBaseUrl(profile.baseUrl);
    setDefaultModel(profile.defaultModel);
    setApiKeyEnvVar(profile.apiKeyEnvVar ?? "");
    setApiKey("");
    setModelsDraft(profile.models ? profile.models.map((m) => ({ ...m })) : []);
  };

  const handleSubmitProvider = (e: React.FormEvent) => {
    e.preventDefault();
    const targetId = (editingId ?? id).trim();
    if (!onSaveProvider || !targetId || !baseUrl.trim() || !defaultModel.trim()) return;
    const existing = providers.find((p) => p.id === targetId);
    const hasModels = modelsDraft.length > 0;
    const derivedVision = hasModels
      ? modelsDraft.some(
          (m) => m.enabled !== false && (m.vision || m.inputModalities?.includes("image")),
        )
      : (existing?.vision ?? false);
    onSaveProvider({
      ...(existing ?? {}),
      id: targetId,
      displayName: displayName.trim() || targetId,
      protocol,
      baseUrl: baseUrl.trim(),
      defaultModel: defaultModel.trim(),
      ...(hasModels ? { models: modelsDraft } : { models: undefined }),
      ...(apiKeyEnvVar.trim()
        ? { apiKeyEnvVar: apiKeyEnvVar.trim() }
        : { apiKeyEnvVar: undefined }),
      ...(apiKey.trim()
        ? { apiKey: apiKey.trim() }
        : existing?.apiKey
          ? { apiKey: existing.apiKey }
          : {}),
      vision: derivedVision,
    });
    resetProviderForm();
  };

  const resetHarnessForm = () => {
    setEditingHarnessId(null);
    setHarnessId("");
    setHarnessName("");
    setTransport("acp-stdio");
    setCommand("");
    setArgsText("");
    setInjectionMode("openai-env");
    setBaseUrlEnv("");
    setApiKeyEnv("");
    setModelEnv("");
    setEnabled(true);
    setPermissionPolicy("auto-edit");
    setAdvertiseFsWrite(false);
    setInjectPlexusMcp(true);
    setDefaultForExternalModels(false);
  };

  const startEditHarness = (profile: HarnessProfile) => {
    setEditingHarnessId(profile.id);
    setHarnessId(profile.id);
    setHarnessName(profile.displayName);
    setTransport(profile.transport);
    setCommand(profile.command);
    setArgsText((profile.args ?? []).join(" "));
    setInjectionMode(profile.modelInjection?.mode ?? "none");
    setBaseUrlEnv(profile.modelInjection?.baseUrlEnv ?? "");
    setApiKeyEnv(profile.modelInjection?.apiKeyEnv ?? "");
    setModelEnv(profile.modelInjection?.modelEnv ?? "");
    setEnabled(profile.enabled);
    setPermissionPolicy(profile.permissionPolicy ?? "auto-edit");
    setAdvertiseFsWrite(Boolean(profile.advertiseFsWrite));
    setInjectPlexusMcp(profile.injectPlexusMcp !== false);
    setDefaultForExternalModels(profile.defaultForExternalModels);
  };

  const handleSubmitHarness = (e: React.FormEvent) => {
    e.preventDefault();
    const targetId = (editingHarnessId ?? harnessId).trim();
    if (!onSaveHarness || !targetId) return;
    if (transport !== "host-mcp-pull" && !command.trim()) return;
    const existing = harnesses.find((h) => h.id === targetId);
    const args = argsText
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean);

    onSaveHarness({
      ...(existing ?? {}),
      id: targetId,
      displayName: harnessName.trim() || targetId,
      transport,
      command: command.trim(),
      args,
      modelInjection: {
        mode: injectionMode,
        ...(baseUrlEnv.trim() ? { baseUrlEnv: baseUrlEnv.trim() } : {}),
        ...(apiKeyEnv.trim() ? { apiKeyEnv: apiKeyEnv.trim() } : {}),
        ...(modelEnv.trim() ? { modelEnv: modelEnv.trim() } : {}),
      },
      permissionPolicy,
      advertiseFsWrite,
      injectPlexusMcp,
      enabled,
      defaultForExternalModels,
    });
    resetHarnessForm();
  };

  const triggerProbe = (targetId: string, targetTransport: HarnessTransport) => {
    if (!onProbeHarness) return;
    setProbingId(targetId);
    void onProbeHarness(targetId)
      .then((res) => {
        setProbeResults((prev) => ({ ...prev, [targetId]: res }));
      })
      .catch((err: unknown) => {
        setProbeResults((prev) => ({
          ...prev,
          [targetId]: {
            ok: false,
            harnessId: targetId,
            transport: targetTransport,
            commandFound: false,
            error: err instanceof Error ? err.message : String(err),
          },
        }));
      })
      .finally(() => setProbingId(null));
  };

  const adapterMap = new Map(adapters.map((a) => [a.harnessId, a]));
  const harnessIds = new Set(harnesses.map((h) => h.id));
  const hostOnlyAdapters = adapters.filter((a) => !harnessIds.has(a.harnessId));
  const runtimeCount = harnesses.length + hostOnlyAdapters.length;

  const getHarnessId = useCallback((h: HarnessProfile) => h.id, []);
  const getProviderId = useCallback((p: ProviderProfile) => p.id, []);
  const [orderedHarnesses, setHarnessOrder] = usePersistedOrder(
    "harnesses",
    harnesses,
    getHarnessId,
  );
  const [orderedProviders, setProviderOrder] = usePersistedOrder(
    "providers",
    providers,
    getProviderId,
  );
  const harnessSortable = useSortableList({
    scope: "harnesses-table",
    ids: useMemo(() => orderedHarnesses.map((h) => h.id), [orderedHarnesses]),
    onReorder: (nextIds) => setHarnessOrder(nextIds),
  });
  const providerSortable = useSortableList({
    scope: "providers-table",
    ids: useMemo(() => orderedProviders.map((p) => p.id), [orderedProviders]),
    onReorder: (nextIds) => setProviderOrder(nextIds),
  });

  const hasProviderActions = Boolean(onSaveProvider || onRemoveProvider);
  const hasHarnessActions = Boolean(onSaveHarness || onRemoveHarness || onProbeHarness);

  const mcpCount = mcpPreview?.servers.length ?? 0;

  return (
    <div className="plexus-stage-root plexus-providers-layout plexus-view-enter">
      <WorkbenchViewHeader
        icon={<Cpu size={15} />}
        title={msg.title}
        badge={runtimeCount + providers.length}
        meta={
          onSaveHarness && gatewayBaseUrl ? (
            <span className="plexus-row-gap" style={{ gap: 6 }}>
              <span className="plexus-mono-muted">{msg.gatewayLabel}</span>
              <code className="plexus-chip">{gatewayBaseUrl}</code>
            </span>
          ) : undefined
        }
      />

      <div
        className="plexus-stage-kpi-strip"
        data-cols="3"
        data-testid="providers-kpi-strip"
      >
        <div className="wf-kpi-tile is-accent">
          <span className="wf-kpi-label">{msg.kpiRuntimes}</span>
          <span className="wf-kpi-value plexus-num">{runtimeCount}</span>
        </div>
        <div className="wf-kpi-tile">
          <span className="wf-kpi-label">{msg.kpiProviders}</span>
          <span className="wf-kpi-value plexus-num">{providers.length}</span>
        </div>
        <div className="wf-kpi-tile">
          <span className="wf-kpi-label">{msg.kpiMcp}</span>
          <span className="wf-kpi-value plexus-num">{mcpCount}</span>
        </div>
      </div>

      {/* 0. Default Subagent Routing */}
      {showRoutingPanel ? (
        <CollapsiblePanel
          title={msg.routingTitle}
          icon={<Bot size={14} style={{ color: "var(--plexus-accent)" }} />}
          badge={routingModeLabel}
          ariaLabel={msg.routingTitle}
        >
          <div className="plexus-confirm-section" style={{ gap: 12 }}>
            {subagentRouting || onSaveSubagentRouting ? (
              <form
                onSubmit={(e) => void handleSaveRouting(e)}
                className="plexus-subcard plexus-form-grid-wide"
              >
                <div className="plexus-field plexus-field-full">
                  <span className="plexus-field-label">{msg.routingModeLabel}</span>
                  <div
                    className="plexus-segmented-group"
                    role="group"
                    aria-label={msg.routingModeLabel}
                  >
                    {(
                      [
                        ["native", msg.routingModeNative],
                        ["plexus_default", msg.routingModeDefault],
                        ["plexus_only", msg.routingModeOnly],
                      ] as const
                    ).map(([val, label]) => (
                      <button
                        key={val}
                        type="button"
                        className="plexus-segmented-btn"
                        aria-pressed={routingMode === val}
                        onClick={() => {
                          setRoutingMode(val);
                          setRoutingSaved(false);
                          setRoutingError(null);
                        }}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <span className="plexus-mono-muted" style={{ fontSize: 11.5 }}>
                    {routingModeDesc}
                  </span>
                </div>

                <div className="plexus-field plexus-field-full">
                  <RuntimeModelSelector
                    value={routingTarget}
                    onChange={(next) => {
                      setRoutingTarget(next);
                      setRoutingSaved(false);
                      setRoutingError(null);
                    }}
                    runtimeCatalog={mergedRuntimeCatalog}
                    availableModels={availableModels}
                    catalogLoading={catalogLoading}
                    onRefreshCatalog={onRefreshCatalog}
                    allowUnset
                    unsetLabel={msg.routingTargetUnset}
                  />
                </div>

                <div className="plexus-field">
                  <span className="plexus-field-label">{msg.routingTierLabel}</span>
                  <div
                    className="plexus-segmented-group"
                    role="group"
                    aria-label={msg.routingTierLabel}
                  >
                    {(
                      [
                        ["read", msg.routingTierRead],
                        ["work", msg.routingTierWork],
                        ["full", msg.routingTierFull],
                      ] as const
                    ).map(([val, label]) => (
                      <button
                        key={val}
                        type="button"
                        className="plexus-segmented-btn"
                        aria-pressed={routingTier === val}
                        onClick={() => {
                          setRoutingTier(val);
                          setRoutingSaved(false);
                          setRoutingError(null);
                        }}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <label className="plexus-field">
                  <span className="plexus-field-label">{msg.routingExemptLabel}</span>
                  <input
                    aria-label={msg.routingExemptLabel}
                    className="plexus-input"
                    placeholder="browser, image-generator"
                    value={routingExemptText}
                    onChange={(e) => {
                      setRoutingExemptText(e.target.value);
                      setRoutingSaved(false);
                      setRoutingError(null);
                    }}
                  />
                </label>

                <div className="plexus-field-full">
                  <label className="plexus-check-row">
                    <input
                      type="checkbox"
                      checked={routingStrict}
                      onChange={(e) => {
                        setRoutingStrict(e.target.checked);
                        setRoutingSaved(false);
                        setRoutingError(null);
                      }}
                    />
                    <span>{msg.routingStrictLabel}</span>
                  </label>
                </div>

                {routingError ? (
                  <div
                    className="plexus-field-full"
                    role="alert"
                    style={{ color: "var(--plexus-red)", fontSize: 12 }}
                  >
                    {routingError}
                  </div>
                ) : null}

                {onSaveSubagentRouting ? (
                  <div className="plexus-field-full plexus-row-gap" style={{ gap: 10 }}>
                    <button
                      type="submit"
                      className="plexus-btn-primary"
                      disabled={routingBusy}
                    >
                      {msg.routingSaveBtn}
                    </button>
                    {routingSaved ? (
                      <span style={{ color: "var(--plexus-green)", fontSize: 12 }}>
                        {msg.routingSavedNote}
                      </span>
                    ) : null}
                  </div>
                ) : null}
              </form>
            ) : null}

            {hostIntegrations || onSyncHostIntegrations || onDisableHostIntegrations ? (
              <div className="plexus-subcard plexus-confirm-section" style={{ gap: 10 }}>
                <div className="plexus-row-between" style={{ gap: 8, flexWrap: "wrap" }}>
                  <strong style={{ fontSize: 12.5 }}>{msg.routingSyncTitle}</strong>
                  <div className="plexus-row-gap" style={{ gap: 6, flexWrap: "wrap" }}>
                    {onSyncHostIntegrations ? (
                      <button
                        type="button"
                        className="plexus-btn-xs"
                        disabled={hostSyncBusy}
                        onClick={() => void handleHostSyncAction(onSyncHostIntegrations)}
                      >
                        <RefreshCw size={11} className={hostSyncBusy ? "plexus-spin" : undefined} />
                        <span>{msg.routingSyncBtn}</span>
                      </button>
                    ) : null}
                    {onDisableHostIntegrations ? (
                      <button
                        type="button"
                        className="plexus-btn-xs"
                        disabled={hostSyncBusy}
                        onClick={() => void handleHostSyncAction(onDisableHostIntegrations)}
                      >
                        <X size={11} />
                        <span>{msg.routingDisableBtn}</span>
                      </button>
                    ) : null}
                  </div>
                </div>

                {hostSyncError ? (
                  <div role="alert" style={{ color: "var(--plexus-red)", fontSize: 12 }}>
                    {hostSyncError}
                  </div>
                ) : null}

                {hostIntegrations && hostIntegrations.length > 0 ? (
                  <div className="plexus-row-gap" style={{ gap: 8, flexWrap: "wrap" }}>
                    {hostIntegrations.map((host) => {
                      const synced = host.detected && host.hooksSynced;
                      const status = !host.detected
                        ? "stopped"
                        : synced
                          ? "completed"
                          : "pending";
                      const badgeLabel = !host.detected
                        ? msg.routingNotDetectedBadge
                        : synced
                          ? msg.routingSyncedBadge
                          : msg.routingUnsyncedBadge;
                      return (
                        <span
                          key={host.id}
                          className="plexus-chip plexus-row-gap"
                          style={{ gap: 6 }}
                          title={host.hooksPath}
                        >
                          <span>{host.displayName}</span>
                          <span className="plexus-badge" data-status={status}>
                            {badgeLabel}
                          </span>
                        </span>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        </CollapsiblePanel>
      ) : null}

      {/* 1. Unified Agent Harnesses & Runtimes */}
      <CollapsiblePanel
        title={msg.runtimesTitle}
        icon={<Cpu size={14} style={{ color: "var(--plexus-accent)" }} />}
        badge={runtimeCount}
        ariaLabel={msg.runtimesTitle}
      >
        <div className="plexus-confirm-section" style={{ gap: 12 }}>
          {runtimeCount === 0 ? (
            <p className="plexus-mono-muted" style={{ margin: 0 }}>
              {harnesses.length === 0 && onSaveHarness ? msg.noHarnesses : msg.noAdapters}
            </p>
          ) : (
            <ResizableViewport
              storageKey="providers-harnesses"
              defaultHeight={340}
              minHeight={160}
              className="plexus-table-viewport"
            >
              <div className="plexus-table-wrap">
                <table className="plexus-table">
                  <thead>
                    <tr>
                      <th>{msg.colHarness}</th>
                      <th>{msg.colTier}</th>
                      <th>{msg.colStatus}</th>
                      <th>{msg.colRuntimeType}</th>
                      <th>{msg.colCommand}</th>
                      {hasHarnessActions ? <th style={{ textAlign: "right" }}>{msg.colActions}</th> : null}
                    </tr>
                  </thead>
                  <tbody>
                    {orderedHarnesses.map((h) => {
                      const live = adapterMap.get(h.id);
                      const probe = probeResults[h.id];
                      const ready = live?.nativeRuntimeAvailable ?? h.enabled;
                      return (
                        <tr
                          key={h.id}
                          className="plexus-sortable-item"
                          {...harnessSortable.getItemProps(h.id)}
                          style={
                            editingHarnessId === h.id
                              ? { background: "var(--plexus-accent-soft)" }
                              : undefined
                          }
                        >
                          <td>
                            <div className="plexus-row-nowrap" style={{ gap: 6 }}>
                              <GripVertical size={11} className="plexus-drag-grip" aria-hidden="true" />
                              <strong className="plexus-row-title-ellipsis" style={{ flex: "0 1 auto" }}>
                                {h.displayName}
                              </strong>
                              <span className="plexus-chip">{h.id}</span>
                              {h.defaultForExternalModels ? (
                                <span className="plexus-badge" data-status="completed">
                                  {msg.defaultBadge}
                                </span>
                              ) : null}
                              {!h.enabled ? (
                                <span className="plexus-badge" data-status="stopped">
                                  {msg.disabledBadge}
                                </span>
                              ) : null}
                            </div>
                            {probe ? (
                              <div
                                className="plexus-mono-muted"
                                style={{
                                  marginTop: 3,
                                  color: probe.ok ? "var(--plexus-green)" : "var(--plexus-red)",
                                }}
                              >
                                {probe.ok
                                  ? `${msg.probeOk}${probe.agentInfo?.name ? ` · ${probe.agentInfo.name}` : ""}${probe.agentInfo?.version ? ` ${probe.agentInfo.version}` : ""}`
                                  : `${msg.probeFail}: ${probe.error ?? "unknown"}`}
                              </div>
                            ) : null}
                          </td>
                          <td>
                            <span className="plexus-badge">
                              {live ? (live.tiers ?? ["L1"]).join(" + ") : "L1"}
                            </span>
                          </td>
                          <td>
                            <span
                              className="plexus-badge"
                              data-status={ready ? "completed" : "pending"}
                            >
                              {ready ? msg.ready : msg.standby}
                            </span>
                          </td>
                          <td>
                            <span className="plexus-chip">{h.transport}</span>
                          </td>
                          <td className="plexus-mono-muted">
                            <span
                              className="plexus-path-trunc"
                              title={
                                h.transport === "host-mcp-pull"
                                  ? "mcp"
                                  : [h.command, ...(h.args ?? [])].filter(Boolean).join(" ")
                              }
                            >
                              {h.transport === "host-mcp-pull"
                                ? "mcp"
                                : [h.command, ...(h.args ?? [])].filter(Boolean).join(" ")}
                            </span>
                          </td>
                          {hasHarnessActions ? (
                            <td style={{ textAlign: "right" }}>
                              <div
                                className="plexus-row-gap"
                                style={{ justifyContent: "flex-end", gap: 6 }}
                              >
                                {onProbeHarness ? (
                                  <button
                                    type="button"
                                    className="plexus-btn-xs"
                                    aria-label={`Probe harness ${h.id}`}
                                    disabled={probingId === h.id}
                                    onClick={() => triggerProbe(h.id, h.transport)}
                                  >
                                    <Activity size={11} />
                                    <span>{probingId === h.id ? msg.probingLabel : msg.probeBtn}</span>
                                  </button>
                                ) : null}
                                {onSaveHarness ? (
                                  <button
                                    type="button"
                                    className="plexus-btn-xs"
                                    aria-label={`Edit harness ${h.id}`}
                                    onClick={() => startEditHarness(h)}
                                  >
                                    <Pencil size={11} />
                                    <span>{msg.editBtn}</span>
                                  </button>
                                ) : null}
                                {onRemoveHarness ? (
                                  <button
                                    type="button"
                                    className="plexus-btn-xs"
                                    aria-label={`Remove harness ${h.id}`}
                                    onClick={() => {
                                      if (editingHarnessId === h.id) resetHarnessForm();
                                      onRemoveHarness(h.id);
                                    }}
                                  >
                                    <Trash2 size={11} />
                                    <span>{msg.deleteBtn}</span>
                                  </button>
                                ) : null}
                              </div>
                            </td>
                          ) : null}
                        </tr>
                      );
                    })}

                    {hostOnlyAdapters.map((a) => (
                      <tr key={`adapter-${a.harnessId}`}>
                        <td>
                          <div className="plexus-row-gap" style={{ gap: 6 }}>
                            <strong>{a.displayName}</strong>
                            <span className="plexus-chip">{a.harnessId}</span>
                          </div>
                        </td>
                        <td>
                          <span className="plexus-badge">{(a.tiers ?? ["L1"]).join(" + ")}</span>
                        </td>
                        <td>
                          <span
                            className="plexus-badge"
                            data-status={a.nativeRuntimeAvailable ? "completed" : "pending"}
                          >
                            {a.nativeRuntimeAvailable ? msg.ready : msg.standby}
                          </span>
                        </td>
                        <td>
                          <span className="plexus-chip">{msg.hostManagedBadge}</span>
                        </td>
                        <td className="plexus-mono-muted">—</td>
                        {hasHarnessActions ? <td /> : null}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </ResizableViewport>
          )}

          {onSaveHarness ? (
            <form onSubmit={handleSubmitHarness} className="plexus-subcard plexus-form-grid-wide">
                <div className="plexus-field-full plexus-row-gap" style={{ gap: 6 }}>
                  {editingHarnessId ? (
                    <Pencil size={13} style={{ color: "var(--plexus-accent)" }} />
                  ) : (
                    <Plus size={13} style={{ color: "var(--plexus-accent)" }} />
                  )}
                  <strong>{editingHarnessId ? msg.editHarnessTitle : msg.addHarnessTitle}</strong>
                </div>

                <label className="plexus-field">
                  <span className="plexus-field-label">{msg.fieldId}</span>
                  <input
                    aria-label={msg.fieldId}
                    className="plexus-input"
                    placeholder="kimi-code"
                    value={harnessId}
                    disabled={editingHarnessId !== null}
                    onChange={(e) => setHarnessId(e.target.value)}
                  />
                </label>

                <label className="plexus-field">
                  <span className="plexus-field-label">{msg.fieldName}</span>
                  <input
                    aria-label={msg.fieldName}
                    className="plexus-input"
                    placeholder="Kimi Code"
                    value={harnessName}
                    onChange={(e) => setHarnessName(e.target.value)}
                  />
                </label>

                <label className="plexus-field">
                  <span className="plexus-field-label">{msg.fieldTransport}</span>
                  <select
                    aria-label={msg.fieldTransport}
                    className="plexus-select"
                    value={transport}
                    onChange={(e) => setTransport(e.target.value as HarnessTransport)}
                  >
                    <option value="acp-stdio">{msg.transportAcp}</option>
                    <option value="claude-stream-json">{msg.transportClaudeStreamJson}</option>
                    <option value="codex-app-server">{msg.transportCodexAppServer}</option>
                    <option value="zcode-app-server">{msg.transportZcodeAppServer}</option>
                    <option value="host-mcp-pull">{msg.transportHostPull}</option>
                  </select>
                </label>

                <label className="plexus-field">
                  <span className="plexus-field-label">{msg.fieldModelInjection}</span>
                  <select
                    aria-label={msg.fieldModelInjection}
                    className="plexus-select"
                    value={injectionMode}
                    onChange={(e) =>
                      setInjectionMode(e.target.value as HarnessModelInjection["mode"])
                    }
                  >
                    <option value="openai-env">{msg.injectionOpenAi}</option>
                    <option value="anthropic-env">{msg.injectionAnthropic}</option>
                    <option value="gemini-env">{msg.injectionGemini}</option>
                    <option value="none">{msg.injectionNone}</option>
                  </select>
                </label>

                {transport !== "host-mcp-pull" ? (
                  <>
                    <label className="plexus-field">
                      <span className="plexus-field-label">{msg.fieldCommand}</span>
                      <input
                        aria-label={msg.fieldCommand}
                        className="plexus-input"
                        placeholder={
                          transport === "zcode-app-server"
                            ? "ZCode.exe"
                            : transport === "claude-stream-json"
                              ? "claude"
                              : transport === "codex-app-server"
                                ? "codex"
                                : "kimi"
                        }
                        value={command}
                        onChange={(e) => setCommand(e.target.value)}
                      />
                    </label>

                    <label className="plexus-field">
                      <span className="plexus-field-label">{msg.fieldArgs}</span>
                      <input
                        aria-label={msg.fieldArgs}
                        className="plexus-input"
                        placeholder={
                          transport === "zcode-app-server"
                            ? "app-server --stdio"
                            : transport === "claude-stream-json"
                              ? ""
                              : transport === "codex-app-server"
                                ? "app-server"
                                : "acp"
                        }
                        value={argsText}
                        onChange={(e) => setArgsText(e.target.value)}
                      />
                    </label>
                  </>
                ) : null}

                {injectionMode !== "none" ? (
                  <>
                    <label className="plexus-field">
                      <span className="plexus-field-label">{msg.fieldBaseUrlEnv}</span>
                      <input
                        aria-label={msg.fieldBaseUrlEnv}
                        className="plexus-input"
                        placeholder="OPENAI_BASE_URL"
                        value={baseUrlEnv}
                        onChange={(e) => setBaseUrlEnv(e.target.value)}
                      />
                    </label>

                    <label className="plexus-field">
                      <span className="plexus-field-label">{msg.fieldApiKeyEnv}</span>
                      <input
                        aria-label={msg.fieldApiKeyEnv}
                        className="plexus-input"
                        placeholder="OPENAI_API_KEY"
                        value={apiKeyEnv}
                        onChange={(e) => setApiKeyEnv(e.target.value)}
                      />
                    </label>

                    <label className="plexus-field plexus-field-full">
                      <span className="plexus-field-label">{msg.fieldModelEnv}</span>
                      <input
                        aria-label={msg.fieldModelEnv}
                        className="plexus-input"
                        placeholder="OPENAI_MODEL"
                        value={modelEnv}
                        onChange={(e) => setModelEnv(e.target.value)}
                      />
                    </label>
                  </>
                ) : null}

                <label className="plexus-field">
                  <span className="plexus-field-label">{msg.fieldPermissionPolicy}</span>
                  <select
                    aria-label={msg.fieldPermissionPolicy}
                    className="plexus-select"
                    value={permissionPolicy}
                    onChange={(e) => setPermissionPolicy(e.target.value as PermissionPolicy)}
                  >
                    <option value="auto-edit">{msg.policyAutoEdit}</option>
                    <option value="ask">{msg.policyAsk}</option>
                    <option value="full-auto">{msg.policyFullAuto}</option>
                    <option value="read-only">{msg.policyReadOnly}</option>
                  </select>
                </label>

                <div
                  className="plexus-field-full plexus-row-gap"
                  style={{ gap: 16, flexWrap: "wrap" }}
                >
                  <label className="plexus-check-row">
                    <input
                      type="checkbox"
                      checked={enabled}
                      onChange={(e) => setEnabled(e.target.checked)}
                    />
                    <span>{msg.fieldEnabled}</span>
                  </label>

                  <label className="plexus-check-row">
                    <input
                      type="checkbox"
                      checked={advertiseFsWrite}
                      onChange={(e) => setAdvertiseFsWrite(e.target.checked)}
                    />
                    <span>{msg.fieldAdvertiseFsWrite}</span>
                  </label>

                  <label className="plexus-check-row">
                    <input
                      type="checkbox"
                      checked={injectPlexusMcp}
                      onChange={(e) => setInjectPlexusMcp(e.target.checked)}
                    />
                    <span>{msg.fieldInjectMcp}</span>
                  </label>

                  <label className="plexus-check-row">
                    <input
                      type="checkbox"
                      checked={defaultForExternalModels}
                      onChange={(e) => setDefaultForExternalModels(e.target.checked)}
                    />
                    <span>{msg.fieldDefaultExternal}</span>
                  </label>
                </div>

                <div className="plexus-field-full plexus-row-gap" style={{ gap: 8 }}>
                  <button type="submit" className="plexus-btn-primary" style={{ flex: 1 }}>
                    {msg.saveBtn}
                  </button>
                  {editingHarnessId ? (
                    <button type="button" className="plexus-btn" onClick={resetHarnessForm}>
                      <X size={13} />
                      <span>{msg.cancelBtn}</span>
                    </button>
                  ) : null}
                </div>
              </form>
          ) : null}
        </div>
      </CollapsiblePanel>

      {/* 2. Model Providers Table */}
      <CollapsiblePanel
        title={msg.providersTitle}
        icon={<Server size={14} style={{ color: "var(--plexus-slate)" }} />}
        badge={providers.length}
        ariaLabel={msg.providersTitle}
      >
        {providers.length === 0 ? (
          <p className="plexus-mono-muted" style={{ margin: 0 }}>
            {msg.noProviders}
          </p>
        ) : (
          <ResizableViewport
            storageKey="providers-list"
            defaultHeight={340}
            minHeight={160}
            className="plexus-table-viewport"
          >
            <div className="plexus-table-wrap">
              <table className="plexus-table">
                <thead>
                  <tr>
                    <th>{msg.colName}</th>
                    <th>{msg.colProtocol}</th>
                    <th>{msg.colModel}</th>
                    <th>{msg.colEndpoint}</th>
                    {hasProviderActions ? (
                      <th style={{ textAlign: "right" }}>{msg.colActions}</th>
                    ) : null}
                  </tr>
                </thead>
                <tbody>
                  {orderedProviders.map((p) => (
                    <tr
                      key={p.id}
                      className="plexus-sortable-item"
                      {...providerSortable.getItemProps(p.id)}
                      style={
                        editingId === p.id ? { background: "var(--plexus-accent-soft)" } : undefined
                      }
                    >
                      <td>
                        <div className="plexus-row-nowrap" style={{ gap: 6 }}>
                          <GripVertical size={11} className="plexus-drag-grip" aria-hidden="true" />
                          <strong className="plexus-row-title-ellipsis" style={{ flex: "0 1 auto" }}>
                            {p.displayName}
                          </strong>
                          <span className="plexus-chip">{p.id}</span>
                        </div>
                      </td>
                      <td>
                        <span className="plexus-chip">{p.protocol}</span>
                      </td>
                      <td className="plexus-num">
                        {(() => {
                          const modelList = effectiveModelsForProvider(p);
                          const visible = modelList.slice(0, 4);
                          const overflow = modelList.length - visible.length;
                          return (
                            <div className="plexus-provider-models-cell">
                              {visible.map((m) => {
                                const ctxHint = formatTokenCountCompact(m.contextWindow);
                                const outHint = formatTokenCountCompact(m.maxOutputTokens);
                                const specParts = [
                                  ctxHint,
                                  outHint ? `/${outHint}` : undefined,
                                  m.reasoningLevels && m.reasoningLevels.length > 0
                                    ? `${m.reasoningLevels.length}${msg.modelReasoningCountSuffix}`
                                    : undefined,
                                ].filter(Boolean);
                                return (
                                  <button
                                    key={m.id}
                                    type="button"
                                    className="plexus-provider-model-chip"
                                    data-default={m.id === p.defaultModel ? "true" : "false"}
                                    data-disabled={m.enabled === false ? "true" : "false"}
                                    aria-label={`Configure model ${p.id}/${m.id}`}
                                    disabled={!onSaveProvider}
                                    onClick={() =>
                                      setModelModal({ mode: "direct", provider: p, entry: m })
                                    }
                                    title={msg.configureModelBtn}
                                  >
                                    <span>{m.id}</span>
                                    {specParts.length > 0 ? (
                                      <span className="plexus-mono-muted" style={{ fontSize: 10 }}>
                                        {specParts.join(" · ")}
                                      </span>
                                    ) : null}
                                  </button>
                                );
                              })}
                              {overflow > 0 ? (
                                <button
                                  type="button"
                                  className="plexus-provider-model-chip"
                                  onClick={() => startEditProvider(p)}
                                >
                                  +{overflow}
                                </button>
                              ) : null}
                              {onSaveProvider ? (
                                <button
                                  type="button"
                                  className="plexus-provider-model-chip"
                                  aria-label={`Add model to ${p.id}`}
                                  title={msg.addModelBtn}
                                  onClick={() => setModelModal({ mode: "direct", provider: p })}
                                >
                                  <Plus size={11} />
                                </button>
                              ) : null}
                            </div>
                          );
                        })()}
                      </td>
                      <td>
                        <span className="plexus-path-trunc" title={p.baseUrl}>
                          {p.baseUrl}
                        </span>
                      </td>
                      {hasProviderActions ? (
                        <td style={{ textAlign: "right" }}>
                          <div
                            className="plexus-row-gap"
                            style={{ justifyContent: "flex-end", gap: 6 }}
                          >
                            {onSaveProvider ? (
                              <button
                                type="button"
                                className="plexus-btn-xs"
                                aria-label={`Edit provider ${p.id}`}
                                onClick={() => startEditProvider(p)}
                              >
                                <Pencil size={11} />
                                <span>{msg.editBtn}</span>
                              </button>
                            ) : null}
                            {onRemoveProvider ? (
                              <button
                                type="button"
                                className="plexus-btn-xs"
                                aria-label={`Remove provider ${p.id}`}
                                onClick={() => {
                                  if (editingId === p.id) resetProviderForm();
                                  onRemoveProvider(p.id);
                                }}
                              >
                                <Trash2 size={11} />
                                <span>{msg.deleteBtn}</span>
                              </button>
                            ) : null}
                          </div>
                        </td>
                      ) : null}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </ResizableViewport>
        )}
      </CollapsiblePanel>

      {/* 3. Add / Edit Provider Form */}
      {onSaveProvider ? (
        <CollapsiblePanel
          title={editingId ? msg.editFormTitle : msg.formTitle}
          icon={
            editingId ? (
              <Pencil size={14} style={{ color: "var(--plexus-accent)" }} />
            ) : (
              <Plus size={14} style={{ color: "var(--plexus-accent)" }} />
            )
          }
          ariaLabel={editingId ? msg.editFormTitle : msg.formTitle}
        >
          <form onSubmit={handleSubmitProvider} className="plexus-subcard plexus-form-grid-wide">
            <label className="plexus-field">
              <span className="plexus-field-label">{msg.fieldId}</span>
              <input
                aria-label={msg.idPlaceholder}
                className="plexus-input"
                placeholder={msg.idPlaceholder}
                value={id}
                disabled={editingId !== null}
                onChange={(e) => setId(e.target.value)}
              />
            </label>
            <label className="plexus-field">
              <span className="plexus-field-label">{msg.fieldProtocol}</span>
              <select
                aria-label="API Protocol"
                className="plexus-select"
                value={protocol}
                onChange={(e) => setProtocol(e.target.value as DirectApiProtocol)}
              >
                <option value="openai">openai</option>
                <option value="openai-responses">openai-responses</option>
                <option value="anthropic">anthropic</option>
                <option value="gemini">gemini</option>
              </select>
            </label>
            <label className="plexus-field">
              <span className="plexus-field-label">{msg.fieldName}</span>
              <input
                aria-label={msg.namePlaceholder}
                className="plexus-input"
                placeholder={msg.namePlaceholder}
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
              />
            </label>
            <label className="plexus-field">
              <span className="plexus-field-label">{msg.fieldModel}</span>
              <input
                aria-label={msg.modelPlaceholder}
                className="plexus-input"
                placeholder={msg.modelPlaceholder}
                value={defaultModel}
                onChange={(e) => setDefaultModel(e.target.value)}
              />
            </label>
            <label className="plexus-field plexus-field-full">
              <span className="plexus-field-label">{msg.fieldBaseUrl}</span>
              <input
                aria-label={msg.baseUrlPlaceholder}
                className="plexus-input"
                placeholder={msg.baseUrlPlaceholder}
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
              />
            </label>
            <label className="plexus-field">
              <span className="plexus-field-label">{msg.fieldKeyEnv}</span>
              <input
                aria-label={msg.keyEnvPlaceholder}
                className="plexus-input"
                placeholder={msg.keyEnvPlaceholder}
                value={apiKeyEnvVar}
                onChange={(e) => setApiKeyEnvVar(e.target.value)}
              />
            </label>
            <label className="plexus-field">
              <span className="plexus-field-label">{msg.fieldApiKey}</span>
              <input
                aria-label={msg.apiKeyPlaceholder}
                className="plexus-input"
                type="password"
                placeholder={editingId ? msg.keepApiKeyHint : msg.apiKeyPlaceholder}
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
              />
            </label>

            {/* Per-Provider Model Configurations */}
            <div className="plexus-field plexus-field-full" style={{ gap: 8 }}>
              <div className="plexus-row-between" style={{ gap: 8, flexWrap: "wrap" }}>
                <div className="plexus-row-gap" style={{ gap: 6 }}>
                  <span className="plexus-field-label">{msg.modelsSectionTitle}</span>
                  <span className="plexus-badge plexus-num">{modelsDraft.length}</span>
                </div>
                <div className="plexus-row-gap" style={{ gap: 6 }}>
                  {modelsDraft.length === 0 && defaultModel.trim() ? (
                    <button
                      type="button"
                      className="plexus-btn-xs"
                      onClick={() =>
                        setModelModal({
                          mode: "draft",
                          entry: {
                            id: defaultModel.trim(),
                            enabled: true,
                            vision: false,
                            inputModalities: ["text"],
                          },
                          seedDefault: true,
                        })
                      }
                    >
                      <SlidersHorizontal size={11} />
                      <span>{msg.configureDefaultModelBtn}</span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="plexus-btn-xs"
                    onClick={() => setModelModal({ mode: "draft" })}
                  >
                    <Plus size={11} />
                    <span>{msg.addModelBtn}</span>
                  </button>
                </div>
              </div>

              {modelsDraft.length > 0 ? (
                <div className="plexus-provider-model-list" data-testid="provider-models-draft-list">
                  {modelsDraft.map((m) => {
                    const mods = normalizeModelInputModalities({
                      inputModalities: m.inputModalities,
                      vision: m.vision,
                    });
                    const ctxText = formatTokenCountCompact(m.contextWindow);
                    const outText = formatTokenCountCompact(m.maxOutputTokens);
                    const isDef = m.id === defaultModel.trim();
                    return (
                      <div key={m.id} className="plexus-provider-model-row">
                        <div className="plexus-provider-model-meta">
                          <strong style={{ fontFamily: "var(--plexus-mono)", fontSize: 12 }}>
                            {m.id}
                          </strong>
                          {isDef ? (
                            <span className="plexus-badge" data-status="completed">
                              {msg.defaultModelBadge}
                            </span>
                          ) : null}
                          {m.enabled === false ? (
                            <span className="plexus-badge" data-status="stopped">
                              {msg.disabledBadge}
                            </span>
                          ) : null}
                          {ctxText ? (
                            <span className="plexus-chip plexus-num">
                              {msg.modelCtxShort} {ctxText}
                            </span>
                          ) : null}
                          {outText ? (
                            <span className="plexus-chip plexus-num">
                              {msg.modelOutShort} {outText}
                            </span>
                          ) : null}
                          {mods.includes("image") ? (
                            <span className="plexus-chip">{msg.modelInputImage}</span>
                          ) : null}
                          {mods.includes("video") ? (
                            <span className="plexus-chip">{msg.modelInputVideo}</span>
                          ) : null}
                          {mods.includes("pdf") ? (
                            <span className="plexus-chip">{msg.modelInputPdf}</span>
                          ) : null}
                          {m.reasoningLevels && m.reasoningLevels.length > 0 ? (
                            <span className="plexus-chip">
                              {m.reasoningLevels.join(" · ")}
                            </span>
                          ) : null}
                        </div>
                        <div className="plexus-row-gap" style={{ gap: 6 }}>
                          {!isDef ? (
                            <button
                              type="button"
                              className="plexus-btn-xs"
                              onClick={() => setDefaultModel(m.id)}
                            >
                              {msg.setDefaultModelBtn}
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="plexus-btn-xs"
                            aria-label={`Edit draft model ${m.id}`}
                            onClick={() => setModelModal({ mode: "draft", entry: m })}
                          >
                            <SlidersHorizontal size={11} />
                            <span>{msg.configureModelBtn}</span>
                          </button>
                          <button
                            type="button"
                            className="plexus-btn-xs"
                            aria-label={`Remove draft model ${m.id}`}
                            onClick={() => {
                              const next = modelsDraft.filter((item) => item.id !== m.id);
                              setModelsDraft(next);
                              if (isDef && next[0]) {
                                setDefaultModel(next[0].id);
                              }
                            }}
                          >
                            <Trash2 size={11} />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </div>

            <div className="plexus-field-full plexus-row-gap" style={{ marginTop: 4, gap: 8 }}>
              <button type="submit" className="plexus-btn-primary" style={{ flex: 1 }}>
                {msg.saveBtn}
              </button>
              {editingId ? (
                <button type="button" className="plexus-btn" onClick={resetProviderForm}>
                  <X size={13} />
                  <span>{msg.cancelEditBtn}</span>
                </button>
              ) : null}
            </div>
          </form>
        </CollapsiblePanel>
      ) : null}

      {/* 4. Read-Only Host MCP Scan Preview */}
      {onScanHostMcp || mcpPreview ? (
        <CollapsiblePanel
          title={msg.mcpTitle}
          icon={<ShieldCheck size={14} style={{ color: "var(--plexus-green)" }} />}
          badge={mcpCount}
          actions={
            onScanHostMcp ? (
              <button
                type="button"
                className="plexus-btn-xs"
                disabled={mcpLoading}
                onClick={onScanHostMcp}
              >
                <RefreshCw size={11} />
                <span>{mcpLoading ? msg.mcpScanningLabel : msg.mcpRescanBtn}</span>
              </button>
            ) : undefined
          }
          ariaLabel={msg.mcpTitle}
        >
          <div className="plexus-confirm-section" style={{ gap: 10 }}>
            {!mcpPreview || mcpPreview.servers.length === 0 ? (
              <p className="plexus-mono-muted" style={{ margin: 0 }}>
                {msg.mcpEmpty}
              </p>
            ) : (
              <ResizableViewport
                storageKey="providers-mcp"
                defaultHeight={300}
                minHeight={160}
                className="plexus-table-viewport"
              >
                <div className="plexus-table-wrap">
                  <table className="plexus-table">
                    <thead>
                      <tr>
                        <th>{msg.colName}</th>
                        <th>{msg.mcpCommandCol}</th>
                        <th>{msg.mcpSourceCol}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {mcpPreview.servers.map((srv, idx) => (
                        <tr key={`${srv.name}-${srv.sourcePath}-${idx}`}>
                          <td>
                            <div className="plexus-row-gap" style={{ gap: 6, flexWrap: "wrap" }}>
                              <strong>{srv.name}</strong>
                              {srv.redactedKeys.length > 0 ? (
                                <span className="plexus-chip">
                                  {srv.redactedKeys.length} {msg.mcpRedactedSuffix}
                                </span>
                              ) : null}
                            </div>
                          </td>
                          <td className="plexus-mono-muted">
                            <span
                              className="plexus-path-trunc"
                              title={[srv.command, ...(srv.args ?? [])].join(" ")}
                            >
                              {[srv.command, ...(srv.args ?? [])].join(" ")}
                            </span>
                          </td>
                          <td className="plexus-mono-muted">
                            <span className="plexus-path-trunc" title={srv.sourcePath}>
                              {srv.sourcePath}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </ResizableViewport>
            )}
          </div>
        </CollapsiblePanel>
      ) : null}

      <ModelConfigModal
        open={modelModal !== null}
        providerDisplayName={
          modelModal?.mode === "direct"
            ? modelModal.provider.displayName || modelModal.provider.id
            : displayName.trim() || editingId || id.trim() || msg.providersTitle
        }
        providerProtocol={
          modelModal?.mode === "direct" ? modelModal.provider.protocol : protocol
        }
        existingModelIds={
          modelModal?.mode === "direct"
            ? effectiveModelsForProvider(modelModal.provider).map((m) => m.id)
            : modelsDraft.map((m) => m.id)
        }
        initialEntry={modelModal?.entry}
        initialIsDefault={
          modelModal?.mode === "direct"
            ? Boolean(
                modelModal.entry && modelModal.entry.id === modelModal.provider.defaultModel,
              )
            : Boolean(
                modelModal?.seedDefault ||
                  (modelModal?.entry && modelModal.entry.id === defaultModel.trim()),
              )
        }
        providerDefaultContextWindow={
          modelModal?.mode === "direct" ? modelModal.provider.contextWindow : undefined
        }
        providerDefaultMaxOutputTokens={
          modelModal?.mode === "direct" ? modelModal.provider.maxOutputTokens : undefined
        }
        onSave={handleModelModalSave}
        onClose={() => setModelModal(null)}
      />
    </div>
  );
}
