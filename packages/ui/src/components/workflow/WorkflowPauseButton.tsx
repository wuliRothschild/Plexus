import React, { useEffect, useRef, useState } from "react";
import { Pause } from "lucide-react";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";

export type WorkflowPauseButtonVariant = "card-icon" | "header-icon" | "compact";

export interface WorkflowPauseButtonProps {
  runId: string;
  /** Canonical UI source tag persisted for auditability (e.g. "ui:sidebar", "ui:digest"). */
  source: string;
  canPause: boolean;
  disabled?: boolean;
  variant?: WorkflowPauseButtonVariant;
  iconSize?: number;
  /** Auto-disarm timeout in milliseconds (defaults to 4000ms). */
  armTimeoutMs?: number;
  onConfirmStop: (runId: string, source: string) => void;
}

/**
 * Shared two-step anti-misclick pause control for running workflows.
 *
 * - Single click or accidental Enter/Space focus activation only arms an inline confirmation pill
 *   rather than immediately stopping a long-running workflow.
 * - Keyboard-triggered arming moves focus to Cancel so held or repeated Enter/Space keys disarm
 *   safely instead of confirming.
 * - Automatically disarms on Escape, outside pointer click, timeout, or run/availability change.
 */
export function WorkflowPauseButton({
  runId,
  source,
  canPause,
  disabled = false,
  variant = "card-icon",
  iconSize,
  armTimeoutMs = 4_000,
  onConfirmStop,
}: WorkflowPauseButtonProps) {
  const locale = usePlexusStore((s) => s.locale);
  const msg = getMessages(locale).workflow;
  const [armed, setArmed] = useState(false);
  const groupRef = useRef<HTMLSpanElement | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const armedViaKeyboardRef = useRef(false);

  const isDisabled = !canPause || disabled;

  useEffect(() => {
    setArmed(false);
  }, [runId, canPause, disabled]);

  useEffect(() => {
    if (!armed) return;
    if (armedViaKeyboardRef.current) {
      armedViaKeyboardRef.current = false;
      cancelBtnRef.current?.focus();
    }
    const timer = window.setTimeout(() => {
      setArmed(false);
    }, armTimeoutMs);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setArmed(false);
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      if (groupRef.current && !groupRef.current.contains(e.target as Node)) {
        setArmed(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [armed, armTimeoutMs]);

  if (armed && !isDisabled) {
    const compactClass = variant === "card-icon" ? " is-tight" : "";
    return (
      <span
        ref={groupRef}
        className={`plexus-pause-confirm${compactClass}`}
        role="group"
        aria-label={msg.confirmPauseBtn}
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          className={`plexus-btn-warning-xs${compactClass}`}
          data-testid="workflow-pause-confirm-btn"
          aria-label={msg.confirmPauseBtn}
          onClick={(e) => {
            e.stopPropagation();
            setArmed(false);
            onConfirmStop(runId, source);
          }}
        >
          {msg.confirmPauseBtn}
        </button>
        <button
          ref={cancelBtnRef}
          type="button"
          className={`plexus-btn-xs plexus-pause-cancel-btn${compactClass}`}
          data-testid="workflow-pause-cancel-btn"
          aria-label={msg.cancelPauseBtn}
          title={msg.cancelPauseBtn}
          onClick={(e) => {
            e.stopPropagation();
            setArmed(false);
          }}
        >
          ×
        </button>
      </span>
    );
  }

  const resolvedClass =
    variant === "header-icon"
      ? "wf-header-icon-btn"
      : variant === "compact"
        ? "plexus-btn-xs"
        : "plexus-run-action-btn";
  const resolvedIconSize = iconSize ?? (variant === "header-icon" ? 12 : 11);

  return (
    <button
      type="button"
      className={resolvedClass}
      data-testid="workflow-pause-btn"
      aria-label={msg.pauseBtn}
      title={canPause ? msg.pauseArmHint : msg.pauseDisabledHint}
      disabled={isDisabled}
      onClick={(e) => {
        e.stopPropagation();
        if (isDisabled) return;
        armedViaKeyboardRef.current = e.detail === 0;
        setArmed(true);
      }}
    >
      <Pause size={resolvedIconSize} />
      {variant === "compact" ? <span>{msg.pauseBtn}</span> : null}
    </button>
  );
}
