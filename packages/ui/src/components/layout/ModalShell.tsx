import React, { useEffect } from "react";
import { X } from "lucide-react";

export type ModalShellSize = "sm" | "md" | "lg" | "xl";

export interface ModalShellProps {
  open: boolean;
  onClose: () => void;
  ariaLabel: string;
  testId?: string;
  size?: ModalShellSize;
  busy?: boolean;
  icon?: React.ReactNode;
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  headerBadge?: React.ReactNode;
  headerExtra?: React.ReactNode;
  footer?: React.ReactNode;
  closeLabel?: string;
  /** Render the modal card as a `<form>` element when provided. */
  onSubmit?: (e: React.FormEvent<HTMLFormElement>) => void;
  /** Pass `noValidate` to the rendered `<form>` when caller uses custom validation UI. */
  noValidate?: boolean;
  /** Optional extra class names on the modal card container. */
  cardClassName?: string;
  /** Optional extra class names on the scrollable body container. */
  bodyClassName?: string;
  /** Set true when body manages its own internal split scroll panes (e.g. master-detail pickers). */
  flushBody?: boolean;
  /** Disable built-in Escape key listener if caller manages custom keyboard shortcuts. */
  disableEscapeClose?: boolean;
  children: React.ReactNode;
}

/**
 * Single shared modal chrome for all standard Plexus workbench dialogs.
 * Enforces unified backdrop blur, Escape/backdrop dismissal, left-aligned header,
 * crisp close button, scrollable body, and consistent footer actions.
 */
export function ModalShell({
  open,
  onClose,
  ariaLabel,
  testId,
  size = "md",
  busy = false,
  icon,
  title,
  subtitle,
  headerBadge,
  headerExtra,
  footer,
  closeLabel = "Close",
  onSubmit,
  noValidate = false,
  cardClassName,
  bodyClassName,
  flushBody = false,
  disableEscapeClose = false,
  children,
}: ModalShellProps) {
  useEffect(() => {
    if (!open || disableEscapeClose) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, disableEscapeClose, busy, onClose]);

  if (!open) return null;

  const cardClasses = [
    "plexus-modal-card",
    "plexus-modal-shell",
    `plexus-modal-size-${size}`,
    flushBody ? "is-flush" : "",
    cardClassName ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  const bodyClasses = [
    "plexus-modal-shell-body",
    flushBody ? "is-flush" : "",
    bodyClassName ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  const content = (
    <>
      <div className="plexus-modal-shell-head">
        <div className="plexus-modal-shell-heading">
          <div className="plexus-modal-shell-title-row">
            {icon ? <span className="plexus-modal-shell-icon">{icon}</span> : null}
            <span className="plexus-modal-shell-title">{title}</span>
            {headerBadge}
          </div>
          {subtitle ? <div className="plexus-modal-shell-subtitle">{subtitle}</div> : null}
          {headerExtra}
        </div>
        <button
          type="button"
          className="plexus-icon-btn"
          aria-label={closeLabel}
          disabled={busy}
          onClick={onClose}
        >
          <X size={15} />
        </button>
      </div>

      <div className={bodyClasses}>{children}</div>

      {footer ? <div className="plexus-modal-shell-footer">{footer}</div> : null}
    </>
  );

  return (
    <div
      className="plexus-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel}
      data-testid={testId}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      {onSubmit ? (
        <form className={cardClasses} onSubmit={onSubmit} noValidate={noValidate}>
          {content}
        </form>
      ) : (
        <div className={cardClasses}>{content}</div>
      )}
    </div>
  );
}
