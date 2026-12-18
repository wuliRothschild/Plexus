import React, { useEffect, useState } from "react";
import {
  ArrowRightLeft,
  Check,
  Globe,
  LayoutGrid,
  Palette,
  RotateCcw,
  Settings,
  SlidersHorizontal,
} from "lucide-react";
import {
  DEFAULT_BRIDGE_DEFAULT_TIMEOUT_MS,
  DEFAULT_BRIDGE_MAX_ACTIVE_PER_CALLER,
  DEFAULT_BRIDGE_MAX_CONCURRENT_PER_CALLER,
  DEFAULT_GATEWAY_FIRST_BYTE_TIMEOUT_MS,
  DEFAULT_GATEWAY_NON_STREAM_TIMEOUT_MS,
  DEFAULT_GATEWAY_STREAM_IDLE_TIMEOUT_MS,
  DEFAULT_HANDOFF_BUDGET_RATIO,
  MAX_HANDOFF_BUDGET_RATIO,
  type AppearanceSettings,
  type BridgeRuntimeSettings,
  type GatewayTimeoutSettings,
  type HandoffPolicy,
} from "@plexus/protocol";
import { getMessages, type Locale } from "../../i18n/messages.js";
import { CollapsiblePanel } from "../layout/CollapsiblePanel.js";
import { clearAllSavedViewportSizes } from "../layout/ResizableViewport.js";
import { WorkbenchViewHeader } from "../layout/WorkbenchViewHeader.js";
import { clearAllSavedOrders } from "../layout/sortable.js";

export interface SettingsViewProps {
  appearance: AppearanceSettings;
  onChangeAppearance?: (next: AppearanceSettings) => void;
  locale: Locale;
  onChangeLocale?: (next: Locale) => void;
  handoffPolicy?: HandoffPolicy;
  onSaveHandoffPolicy?: (policy: HandoffPolicy) => Promise<void> | void;
  bridgeSettings?: BridgeRuntimeSettings;
  onSaveBridgeSettings?: (next: BridgeRuntimeSettings) => Promise<void> | void;
  gatewaySettings?: GatewayTimeoutSettings;
  onSaveGatewaySettings?: (next: GatewayTimeoutSettings) => Promise<void> | void;
  onResetLayout?: () => void;
}

const THEME_SWATCHES: Record<
  AppearanceSettings["theme"],
  { rail: string; stage: string; card: string; accent: string; line: string }
> = {
  slate: {
    rail: "#282c35",
    stage: "#1f232b",
    card: "#2c313c",
    accent: "#e8913a",
    line: "rgba(242,244,248,0.22)",
  },
  obsidian: {
    rail: "#14171d",
    stage: "#0e1015",
    card: "#1a1e27",
    accent: "#e8913a",
    line: "rgba(242,244,248,0.18)",
  },
  light: {
    rail: "#eaedf3",
    stage: "#f8f9fc",
    card: "#ffffff",
    accent: "#d97724",
    line: "rgba(24,32,48,0.18)",
  },
};

export function SettingsView({
  appearance,
  onChangeAppearance,
  locale,
  onChangeLocale,
  handoffPolicy,
  onSaveHandoffPolicy,
  bridgeSettings,
  onSaveBridgeSettings,
  gatewaySettings,
  onSaveGatewaySettings,
  onResetLayout,
}: SettingsViewProps) {
  const msg = getMessages(locale).settings;

  const [mode, setMode] = useState<HandoffPolicy["mode"]>(handoffPolicy?.mode ?? "ratio");
  const [ratioPercent, setRatioPercent] = useState<string>(() =>
    String(Math.round((handoffPolicy?.ratio ?? DEFAULT_HANDOFF_BUDGET_RATIO) * 100)),
  );
  const [maxTokensText, setMaxTokensText] = useState<string>(() =>
    handoffPolicy?.maxTokens !== undefined ? String(handoffPolicy.maxTokens) : "32000",
  );
  const [handoffError, setHandoffError] = useState<string | null>(null);
  const [handoffSaved, setHandoffSaved] = useState(false);

  const [bridgeMaxConcurrentText, setBridgeMaxConcurrentText] = useState<string>(() =>
    String(bridgeSettings?.maxConcurrentPerCaller ?? DEFAULT_BRIDGE_MAX_CONCURRENT_PER_CALLER),
  );
  const [bridgeMaxActiveText, setBridgeMaxActiveText] = useState<string>(() =>
    String(bridgeSettings?.maxActivePerCaller ?? DEFAULT_BRIDGE_MAX_ACTIVE_PER_CALLER),
  );
  const [bridgeDefaultTimeoutText, setBridgeDefaultTimeoutText] = useState<string>(() =>
    String(bridgeSettings?.defaultTimeoutMs ?? DEFAULT_BRIDGE_DEFAULT_TIMEOUT_MS),
  );
  const [gatewayFirstByteText, setGatewayFirstByteText] = useState<string>(() =>
    String(gatewaySettings?.firstByteTimeoutMs ?? DEFAULT_GATEWAY_FIRST_BYTE_TIMEOUT_MS),
  );
  const [gatewayStreamIdleText, setGatewayStreamIdleText] = useState<string>(() =>
    String(gatewaySettings?.streamIdleTimeoutMs ?? DEFAULT_GATEWAY_STREAM_IDLE_TIMEOUT_MS),
  );
  const [gatewayNonStreamText, setGatewayNonStreamText] = useState<string>(() =>
    String(gatewaySettings?.nonStreamTimeoutMs ?? DEFAULT_GATEWAY_NON_STREAM_TIMEOUT_MS),
  );
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [runtimeSaved, setRuntimeSaved] = useState(false);

  useEffect(() => {
    if (!bridgeSettings) return;
    setBridgeMaxConcurrentText(String(bridgeSettings.maxConcurrentPerCaller));
    setBridgeMaxActiveText(String(bridgeSettings.maxActivePerCaller));
    setBridgeDefaultTimeoutText(
      String(bridgeSettings.defaultTimeoutMs ?? DEFAULT_BRIDGE_DEFAULT_TIMEOUT_MS),
    );
  }, [bridgeSettings]);

  useEffect(() => {
    if (!gatewaySettings) return;
    setGatewayFirstByteText(String(gatewaySettings.firstByteTimeoutMs));
    setGatewayStreamIdleText(String(gatewaySettings.streamIdleTimeoutMs));
    setGatewayNonStreamText(String(gatewaySettings.nonStreamTimeoutMs));
  }, [gatewaySettings]);

  const handleSaveRuntimeLimits = async (e: React.FormEvent) => {
    e.preventDefault();
    setRuntimeError(null);
    setRuntimeSaved(false);

    const parseNonNegInt = (raw: string): number | null => {
      const n = Number(raw.trim());
      if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) return null;
      return n;
    };

    const maxConcurrentPerCaller = parseNonNegInt(bridgeMaxConcurrentText);
    const maxActivePerCaller = parseNonNegInt(bridgeMaxActiveText);
    const defaultTimeoutMs = parseNonNegInt(bridgeDefaultTimeoutText);
    const firstByteTimeoutMs = parseNonNegInt(gatewayFirstByteText);
    const streamIdleTimeoutMs = parseNonNegInt(gatewayStreamIdleText);
    const nonStreamTimeoutMs = parseNonNegInt(gatewayNonStreamText);

    if (
      maxConcurrentPerCaller === null ||
      maxActivePerCaller === null ||
      defaultTimeoutMs === null ||
      maxConcurrentPerCaller > 1_000_000 ||
      maxActivePerCaller > 1_000_000 ||
      firstByteTimeoutMs === null ||
      streamIdleTimeoutMs === null ||
      nonStreamTimeoutMs === null
    ) {
      setRuntimeError(msg.runtimeInvalidError);
      return;
    }

    try {
      if (onSaveBridgeSettings) {
        await onSaveBridgeSettings({
          maxConcurrentPerCaller,
          maxActivePerCaller,
          defaultTimeoutMs,
        });
      }
      if (onSaveGatewaySettings) {
        await onSaveGatewaySettings({
          firstByteTimeoutMs,
          streamIdleTimeoutMs,
          nonStreamTimeoutMs,
        });
      }
      setRuntimeSaved(true);
    } catch (err) {
      setRuntimeError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    if (!handoffPolicy) return;
    setMode(handoffPolicy.mode);
    setRatioPercent(String(Math.round(handoffPolicy.ratio * 100)));
    if (handoffPolicy.maxTokens !== undefined) {
      setMaxTokensText(String(handoffPolicy.maxTokens));
    }
  }, [handoffPolicy]);

  const handleSaveHandoff = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onSaveHandoffPolicy) return;
    setHandoffError(null);
    setHandoffSaved(false);

    let payload: HandoffPolicy;
    if (mode === "ratio") {
      const pct = Number(ratioPercent);
      const ratio = pct / 100;
      if (!Number.isFinite(pct) || ratio <= 0 || ratio > MAX_HANDOFF_BUDGET_RATIO) {
        setHandoffError(msg.handoffInvalidError);
        return;
      }
      payload = { mode: "ratio", ratio };
    } else if (mode === "fixed") {
      const parsedTokens = Number(maxTokensText);
      if (
        !Number.isFinite(parsedTokens) ||
        !Number.isInteger(parsedTokens) ||
        parsedTokens <= 0
      ) {
        setHandoffError(msg.handoffInvalidError);
        return;
      }
      const existingRatio = Number(ratioPercent) / 100;
      const ratio =
        Number.isFinite(existingRatio) &&
        existingRatio > 0 &&
        existingRatio <= MAX_HANDOFF_BUDGET_RATIO
          ? existingRatio
          : DEFAULT_HANDOFF_BUDGET_RATIO;
      payload = { mode: "fixed", ratio, maxTokens: parsedTokens };
    } else {
      const existingRatio = Number(ratioPercent) / 100;
      const ratio =
        Number.isFinite(existingRatio) &&
        existingRatio > 0 &&
        existingRatio <= MAX_HANDOFF_BUDGET_RATIO
          ? existingRatio
          : DEFAULT_HANDOFF_BUDGET_RATIO;
      payload = { mode: "unlimited", ratio };
    }

    try {
      await onSaveHandoffPolicy(payload);
      setHandoffSaved(true);
    } catch (err) {
      setHandoffError(err instanceof Error ? err.message : String(err));
    }
  };

  const motionCards: Array<{
    value: AppearanceSettings["motion"];
    label: string;
    desc: string;
  }> = [
    {
      value: "full",
      label: msg.motionFull,
      desc: msg.motionFullDesc,
    },
    {
      value: "subtle",
      label: msg.motionSubtle,
      desc: msg.motionSubtleDesc,
    },
    {
      value: "reduced",
      label: msg.motionReduced,
      desc: msg.motionReducedDesc,
    },
  ];

  return (
    <div className="plexus-stage-root plexus-settings-layout plexus-view-enter">
      <WorkbenchViewHeader icon={<Settings size={15} />} title={msg.title} accent="slate" />

      {/* 1. Appearance: Live Theme Swatches + Live Animated Motion Comparison Lab */}
      <CollapsiblePanel
        title={msg.appearanceTitle}
        icon={<Palette size={14} style={{ color: "var(--plexus-accent)" }} />}
        ariaLabel={msg.appearanceTitle}
      >
        <div className="plexus-confirm-section" style={{ gap: 16 }}>
          <div className="plexus-field">
            <span className="plexus-field-label">{msg.themeLabel}</span>
            <div className="plexus-theme-grid" role="group" aria-label={msg.themeLabel}>
              {(
                [
                  ["slate", msg.themeSlate],
                  ["obsidian", msg.themeObsidian],
                  ["light", msg.themeLight],
                ] as const
              ).map(([value, label]) => {
                const sw = THEME_SWATCHES[value];
                const active = appearance.theme === value;
                return (
                  <button
                    key={value}
                    type="button"
                    className="plexus-theme-card"
                    aria-pressed={active}
                    onClick={() => onChangeAppearance?.({ ...appearance, theme: value })}
                  >
                    <div className="plexus-theme-swatch" aria-hidden="true">
                      <div className="plexus-theme-swatch-rail" style={{ background: sw.rail }}>
                        <span
                          className="plexus-theme-swatch-bar"
                          style={{ width: "80%", background: sw.accent }}
                        />
                        <span
                          className="plexus-theme-swatch-bar"
                          style={{ width: "62%", background: sw.line }}
                        />
                        <span
                          className="plexus-theme-swatch-bar"
                          style={{ width: "70%", background: sw.line }}
                        />
                      </div>
                      <div className="plexus-theme-swatch-stage" style={{ background: sw.stage }}>
                        <div
                          style={{
                            flex: 1,
                            borderRadius: 4,
                            background: sw.card,
                            borderLeft: `2px solid ${sw.accent}`,
                            padding: 5,
                            display: "flex",
                            flexDirection: "column",
                            gap: 4,
                          }}
                        >
                          <span
                            className="plexus-theme-swatch-bar"
                            style={{ width: "58%", background: sw.line }}
                          />
                          <span
                            className="plexus-theme-swatch-bar"
                            style={{ width: "84%", background: sw.line, opacity: 0.6 }}
                          />
                        </div>
                      </div>
                    </div>
                    <div className="plexus-row-between" style={{ gap: 6 }}>
                      <strong style={{ fontSize: 12 }}>{label}</strong>
                      {active ? (
                        <Check size={13} style={{ color: "var(--plexus-accent)" }} />
                      ) : null}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="plexus-field">
            <span className="plexus-field-label">{msg.motionLabel}</span>
            <div className="plexus-motion-grid" role="group" aria-label={msg.motionLabel}>
              {motionCards.map((mc) => {
                const active = appearance.motion === mc.value;
                return (
                  <button
                    key={mc.value}
                    type="button"
                    className="plexus-motion-card"
                    data-preset={mc.value}
                    aria-pressed={active}
                    onClick={() => onChangeAppearance?.({ ...appearance, motion: mc.value })}
                  >
                    <div className="plexus-motion-stage" aria-hidden="true">
                      <span className="plexus-motion-demo-dot" />
                      <span className="plexus-motion-demo-track">
                        <span className="plexus-motion-demo-beam" />
                      </span>
                    </div>
                    <div className="plexus-row-between" style={{ gap: 6 }}>
                      <strong style={{ fontSize: 12 }}>{mc.label}</strong>
                      {active ? (
                        <Check size={13} style={{ color: "var(--plexus-accent)" }} />
                      ) : null}
                    </div>
                    <span className="plexus-motion-desc">{mc.desc}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="plexus-field">
            <span className="plexus-field-label">{msg.densityLabel}</span>
            <div className="plexus-segmented-group" role="group" aria-label={msg.densityLabel}>
              {(
                [
                  ["comfortable", msg.densityComfortable],
                  ["compact", msg.densityCompact],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  className="plexus-segmented-btn"
                  aria-pressed={appearance.density === value}
                  onClick={() => onChangeAppearance?.({ ...appearance, density: value })}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </CollapsiblePanel>

      {/* 2. Language */}
      <CollapsiblePanel
        title={msg.languageTitle}
        icon={<Globe size={14} style={{ color: "var(--plexus-slate)" }} />}
        ariaLabel={msg.languageTitle}
      >
        <div className="plexus-segmented-group" role="group" aria-label={msg.languageTitle}>
          {(
            [
              ["zh-CN", msg.zhCN],
              ["en", msg.enUS],
            ] as const
          ).map(([val, label]) => (
            <button
              key={val}
              type="button"
              className="plexus-segmented-btn"
              aria-pressed={locale === val}
              onClick={() => onChangeLocale?.(val)}
            >
              {label}
            </button>
          ))}
        </div>
      </CollapsiblePanel>

      {/* 3. Context Handoff Budget Policy */}
      {handoffPolicy || onSaveHandoffPolicy ? (
        <CollapsiblePanel
          title={msg.handoffTitle}
          icon={<ArrowRightLeft size={14} style={{ color: "var(--plexus-accent)" }} />}
          ariaLabel={msg.handoffTitle}
        >
          <form onSubmit={(e) => void handleSaveHandoff(e)} className="plexus-form-grid">
            <label className="plexus-field">
              <span className="plexus-field-label">{msg.handoffModeLabel}</span>
              <select
                aria-label={msg.handoffModeLabel}
                className="plexus-select"
                value={mode}
                onChange={(e) => {
                  setMode(e.target.value as HandoffPolicy["mode"]);
                  setHandoffSaved(false);
                  setHandoffError(null);
                }}
              >
                <option value="ratio">{msg.handoffModeRatio}</option>
                <option value="fixed">{msg.handoffModeFixed}</option>
                <option value="unlimited">{msg.handoffModeUnlimited}</option>
              </select>
            </label>

            {mode === "ratio" ? (
              <label className="plexus-field">
                <span className="plexus-field-label">{msg.handoffRatioLabel}</span>
                <input
                  aria-label={msg.handoffRatioLabel}
                  className="plexus-input"
                  type="number"
                  step="1"
                  value={ratioPercent}
                  onChange={(e) => {
                    setRatioPercent(e.target.value);
                    setHandoffSaved(false);
                    setHandoffError(null);
                  }}
                />
              </label>
            ) : null}

            {mode === "fixed" ? (
              <label className="plexus-field">
                <span className="plexus-field-label">{msg.handoffMaxTokensLabel}</span>
                <input
                  aria-label={msg.handoffMaxTokensLabel}
                  className="plexus-input"
                  type="number"
                  step="1"
                  value={maxTokensText}
                  onChange={(e) => {
                    setMaxTokensText(e.target.value);
                    setHandoffSaved(false);
                    setHandoffError(null);
                  }}
                />
              </label>
            ) : null}

            {handoffError ? (
              <div
                className="plexus-field-full"
                role="alert"
                style={{ color: "var(--plexus-red)", fontSize: 12 }}
              >
                {handoffError}
              </div>
            ) : null}

            {onSaveHandoffPolicy ? (
              <div className="plexus-field-full plexus-row-gap" style={{ gap: 10 }}>
                <button type="submit" className="plexus-btn-primary">
                  {msg.handoffSaveBtn}
                </button>
                {handoffSaved ? (
                  <span style={{ color: "var(--plexus-green)", fontSize: 12 }}>
                    {msg.handoffSavedNote}
                  </span>
                ) : null}
              </div>
            ) : null}
          </form>
        </CollapsiblePanel>
      ) : null}

      {/* 4. Runtime Bridge Concurrency & Gateway Timeouts */}
      {bridgeSettings || onSaveBridgeSettings || gatewaySettings || onSaveGatewaySettings ? (
        <CollapsiblePanel
          title={msg.runtimeLimitsTitle}
          icon={<SlidersHorizontal size={14} style={{ color: "var(--plexus-accent)" }} />}
          ariaLabel={msg.runtimeLimitsTitle}
        >
          <form onSubmit={(e) => void handleSaveRuntimeLimits(e)} className="plexus-form-grid">
            <label className="plexus-field">
              <span className="plexus-field-label">{msg.bridgeMaxConcurrentLabel}</span>
              <input
                aria-label={msg.bridgeMaxConcurrentLabel}
                className="plexus-input"
                type="number"
                min="0"
                max="1000000"
                step="1"
                value={bridgeMaxConcurrentText}
                onChange={(e) => {
                  setBridgeMaxConcurrentText(e.target.value);
                  setRuntimeSaved(false);
                  setRuntimeError(null);
                }}
              />
            </label>

            <label className="plexus-field">
              <span className="plexus-field-label">{msg.bridgeMaxActiveLabel}</span>
              <input
                aria-label={msg.bridgeMaxActiveLabel}
                className="plexus-input"
                type="number"
                min="0"
                max="1000000"
                step="1"
                value={bridgeMaxActiveText}
                onChange={(e) => {
                  setBridgeMaxActiveText(e.target.value);
                  setRuntimeSaved(false);
                  setRuntimeError(null);
                }}
              />
            </label>

            <label className="plexus-field">
              <span className="plexus-field-label">{msg.bridgeDefaultTimeoutLabel}</span>
              <input
                aria-label={msg.bridgeDefaultTimeoutLabel}
                className="plexus-input"
                type="number"
                min="0"
                step="1000"
                value={bridgeDefaultTimeoutText}
                onChange={(e) => {
                  setBridgeDefaultTimeoutText(e.target.value);
                  setRuntimeSaved(false);
                  setRuntimeError(null);
                }}
              />
            </label>

            <label className="plexus-field">
              <span className="plexus-field-label">{msg.gatewayFirstByteTimeoutLabel}</span>
              <input
                aria-label={msg.gatewayFirstByteTimeoutLabel}
                className="plexus-input"
                type="number"
                min="0"
                step="1000"
                value={gatewayFirstByteText}
                onChange={(e) => {
                  setGatewayFirstByteText(e.target.value);
                  setRuntimeSaved(false);
                  setRuntimeError(null);
                }}
              />
            </label>

            <label className="plexus-field">
              <span className="plexus-field-label">{msg.gatewayStreamIdleTimeoutLabel}</span>
              <input
                aria-label={msg.gatewayStreamIdleTimeoutLabel}
                className="plexus-input"
                type="number"
                min="0"
                step="1000"
                value={gatewayStreamIdleText}
                onChange={(e) => {
                  setGatewayStreamIdleText(e.target.value);
                  setRuntimeSaved(false);
                  setRuntimeError(null);
                }}
              />
            </label>

            <label className="plexus-field">
              <span className="plexus-field-label">{msg.gatewayNonStreamTimeoutLabel}</span>
              <input
                aria-label={msg.gatewayNonStreamTimeoutLabel}
                className="plexus-input"
                type="number"
                min="0"
                step="1000"
                value={gatewayNonStreamText}
                onChange={(e) => {
                  setGatewayNonStreamText(e.target.value);
                  setRuntimeSaved(false);
                  setRuntimeError(null);
                }}
              />
            </label>

            <div className="plexus-field-full">
              <span className="plexus-mono-muted" style={{ fontSize: 11.5 }}>
                {msg.runtimeUnlimitedHint}
              </span>
            </div>

            {runtimeError ? (
              <div
                className="plexus-field-full"
                role="alert"
                style={{ color: "var(--plexus-red)", fontSize: 12 }}
              >
                {runtimeError}
              </div>
            ) : null}

            {onSaveBridgeSettings || onSaveGatewaySettings ? (
              <div className="plexus-field-full plexus-row-gap" style={{ gap: 10 }}>
                <button type="submit" className="plexus-btn-primary">
                  {msg.runtimeSaveBtn}
                </button>
                {runtimeSaved ? (
                  <span style={{ color: "var(--plexus-green)", fontSize: 12 }}>
                    {msg.runtimeSavedNote}
                  </span>
                ) : null}
              </div>
            ) : null}
          </form>
        </CollapsiblePanel>
      ) : null}

      {/* 5. Layout & Custom Drag Orders */}
      {onResetLayout ? (
        <CollapsiblePanel
          title={msg.layoutTitle}
          icon={<LayoutGrid size={14} style={{ color: "var(--plexus-slate)" }} />}
          ariaLabel={msg.layoutTitle}
        >
          <div className="plexus-row-between" style={{ gap: 12, flexWrap: "wrap" }}>
            <span className="plexus-mono-muted" style={{ fontSize: 11.5 }}>
              {msg.resetLayoutDesc}
            </span>
            <button
              type="button"
              className="plexus-btn"
              onClick={() => {
                clearAllSavedOrders();
                clearAllSavedViewportSizes();
                onResetLayout();
              }}
            >
              <RotateCcw size={13} />
              <span>{msg.resetLayoutBtn}</span>
            </button>
          </div>
        </CollapsiblePanel>
      ) : null}
    </div>
  );
}
