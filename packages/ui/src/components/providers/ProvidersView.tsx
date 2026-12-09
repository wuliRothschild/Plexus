import React, { useCallback, useMemo, useState } from "react";
import { Activity, Cpu, GripVertical, Pencil, Plus, RefreshCw, Server, ShieldCheck, Trash2, X } from "lucide-react";
import type {
  AdapterCapabilities,
  DirectApiProtocol,
  HarnessModelInjection,
  HarnessProbeResult,
  HarnessProfile,
  HarnessTransport,
  PermissionPolicy,
  ProviderProfile,
} from "@plexus/protocol";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";
import { CollapsiblePanel } from "../layout/CollapsiblePanel.js";
import { ResizableViewport } from "../layout/ResizableViewport.js";
import { WorkbenchViewHeader } from "../layout/WorkbenchViewHeader.js";
import { usePersistedOrder, useSortableList } from "../layout/sortable.js";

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
}: ProvidersViewProps) {
  const locale = usePlexusStore((s) => s.locale);
  const msg = getMessages(locale).providers;

  // Provider CRUD state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [id, setId] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [protocol, setProtocol] = useState<DirectApiProtocol>("openai");
  const [baseUrl, setBaseUrl] = useState("");
  const [defaultModel, setDefaultModel] = useState("");
  const [apiKeyEnvVar, setApiKeyEnvVar] = useState("");
  const [apiKey, setApiKey] = useState("");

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

  const resetProviderForm = () => {
    setEditingId(null);
    setId("");
    setDisplayName("");
    setProtocol("openai");
    setBaseUrl("");
    setDefaultModel("");
    setApiKeyEnvVar("");
    setApiKey("");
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
  };

  const handleSubmitProvider = (e: React.FormEvent) => {
    e.preventDefault();
    const targetId = (editingId ?? id).trim();
    if (!onSaveProvider || !targetId || !baseUrl.trim() || !defaultModel.trim()) return;
    const existing = providers.find((p) => p.id === targetId);
    onSaveProvider({
      ...(existing ?? {}),
      id: targetId,
      displayName: displayName.trim() || targetId,
      protocol,
      baseUrl: baseUrl.trim(),
      defaultModel: defaultModel.trim(),
      ...(apiKeyEnvVar.trim()
        ? { apiKeyEnvVar: apiKeyEnvVar.trim() }
        : { apiKeyEnvVar: undefined }),
      ...(apiKey.trim()
        ? { apiKey: apiKey.trim() }
        : existing?.apiKey
          ? { apiKey: existing.apiKey }
          : {}),
      vision: existing?.vision ?? false,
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
    setArgsText(profile.args.join(" "));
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
    if ((transport === "acp-stdio" || transport === "zcode-app-server") && !command.trim()) return;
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
                              {live ? live.tiers.join(" + ") : "L1"}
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
                                  : [h.command, ...h.args].filter(Boolean).join(" ")
                              }
                            >
                              {h.transport === "host-mcp-pull"
                                ? "mcp"
                                : [h.command, ...h.args].filter(Boolean).join(" ")}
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
                          <span className="plexus-badge">{a.tiers.join(" + ")}</span>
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

                {transport === "acp-stdio" || transport === "zcode-app-server" ? (
                  <>
                    <label className="plexus-field">
                      <span className="plexus-field-label">{msg.fieldCommand}</span>
                      <input
                        aria-label={msg.fieldCommand}
                        className="plexus-input"
                        placeholder={transport === "zcode-app-server" ? "ZCode.exe" : "kimi"}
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
                          transport === "zcode-app-server" ? "app-server --stdio" : "acp"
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
                        {p.models && p.models.length > 0
                          ? `${p.models.length} ${msg.modelsCountSuffix} · ${p.defaultModel}`
                          : p.defaultModel}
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
                              title={[srv.command, ...srv.args].join(" ")}
                            >
                              {[srv.command, ...srv.args].join(" ")}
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
    </div>
  );
}
