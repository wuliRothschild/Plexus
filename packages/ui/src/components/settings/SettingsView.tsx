import React, { useEffect, useState } from "react";
import { ArrowRightLeft, Check, Globe, LayoutGrid, Palette, RotateCcw } from "lucide-react";
import {
  DEFAULT_HANDOFF_BUDGET_RATIO,
  MAX_HANDOFF_BUDGET_RATIO,
  type AppearanceSettings,
  type HandoffPolicy,
} from "@plexus/protocol";
import { getMessages, type Locale } from "../../i18n/messages.js";
import { CollapsiblePanel } from "../layout/CollapsiblePanel.js";
import { clearAllSavedOrders } from "../layout/sortable.js";

export interface SettingsViewProps {
  appearance: AppearanceSettings;
  onChangeAppearance?: (next: AppearanceSettings) => void;
  locale: Locale;
  onChangeLocale?: (next: Locale) => void;
  handoffPolicy?: HandoffPolicy;
  onSaveHandoffPolicy?: (policy: HandoffPolicy) => Promise<void> | void;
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
  onResetLayout,
}: SettingsViewProps) {
  const msg = getMessages(locale).settings;
  const isZh = locale === "zh-CN";

  const [mode, setMode] = useState<HandoffPolicy["mode"]>(handoffPolicy?.mode ?? "ratio");
  const [ratioPercent, setRatioPercent] = useState<string>(() =>
    String(Math.round((handoffPolicy?.ratio ?? DEFAULT_HANDOFF_BUDGET_RATIO) * 100)),
  );
  const [maxTokensText, setMaxTokensText] = useState<string>(() =>
    handoffPolicy?.maxTokens !== undefined ? String(handoffPolicy.maxTokens) : "32000",
  );
  const [handoffError, setHandoffError] = useState<string | null>(null);
  const [handoffSaved, setHandoffSaved] = useState(false);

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
      desc: isZh
        ? "弹性入场、卡片交错浮现、悬停抬升、流光与脉冲状态灯。"
        : "Spring enter, staggered cards, hover lift, shimmer & pulse beacons.",
    },
    {
      value: "subtle",
      label: msg.motionSubtle,
      desc: isZh
        ? "仅保留克制的透明度与色彩过渡，关闭位移抬升与循环动画。"
        : "Calm opacity & color fades only; zero lift, bounce, or loops.",
    },
    {
      value: "reduced",
      label: msg.motionReduced,
      desc: isZh
        ? "即时切换，关闭所有过渡与动画（无障碍优先）。"
        : "Instant transitions with animations disabled (accessibility).",
    },
  ];

  return (
    <div className="plexus-settings-layout plexus-view-enter">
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

      {/* 4. Layout & Custom Drag Orders */}
      {onResetLayout ? (
        <CollapsiblePanel
          title={msg.layoutTitle}
          icon={<LayoutGrid size={14} style={{ color: "var(--plexus-slate)" }} />}
          ariaLabel={msg.layoutTitle}
        >
          <div className="plexus-row-between" style={{ gap: 12, flexWrap: "wrap" }}>
            <span className="plexus-mono-muted" style={{ fontSize: 11.5 }}>
              {isZh
                ? "恢复默认分栏宽度，并重置所有自定义拖拽排序顺序。"
                : "Restore default pane widths and reset all custom drag-and-drop list orders."}
            </span>
            <button
              type="button"
              className="plexus-btn"
              onClick={() => {
                clearAllSavedOrders();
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
