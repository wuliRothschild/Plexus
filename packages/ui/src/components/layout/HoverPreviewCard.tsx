import React from "react";

export interface HoverPreviewCardProps {
  visible: boolean;
  anchorRect: { top: number; right: number; bottom: number; left: number } | null;
  title: string;
  badge?: string;
  badgeStatus?: string;
  subtitle?: string;
  rows?: Array<{ label: string; value: string }>;
  footer?: string;
}

const CARD_WIDTH = 296;
const ESTIMATED_HEIGHT = 152;
const VIEWPORT_MARGIN = 10;

/**
 * Antigravity-style floating hover preview card positioned beside truncated sidebar items.
 * Pointer-events are disabled so it never intercepts clicks or drag-and-drop gestures.
 */
export function HoverPreviewCard({
  visible,
  anchorRect,
  title,
  badge,
  badgeStatus,
  subtitle,
  rows,
  footer,
}: HoverPreviewCardProps) {
  if (!visible || !anchorRect) return null;

  const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  const openRight = anchorRect.right + CARD_WIDTH + 18 <= vw;
  const left = openRight
    ? anchorRect.right + 10
    : Math.max(VIEWPORT_MARGIN, anchorRect.left - CARD_WIDTH - 10);
  const top = Math.max(
    VIEWPORT_MARGIN,
    Math.min(anchorRect.top - 4, vh - ESTIMATED_HEIGHT - VIEWPORT_MARGIN),
  );

  return (
    <div
      className="plexus-hover-preview is-visible"
      role="tooltip"
      style={{ top, left, width: CARD_WIDTH }}
    >
      <div className="plexus-hover-preview-head">
        <strong className="plexus-hover-preview-title">{title}</strong>
        {badge ? (
          <span className="plexus-badge" data-status={badgeStatus}>
            {badge}
          </span>
        ) : null}
      </div>
      {subtitle ? <div className="plexus-hover-preview-sub">{subtitle}</div> : null}
      {rows && rows.length > 0 ? (
        <div className="plexus-hover-preview-grid">
          {rows.map((row) => (
            <div key={row.label} className="plexus-hover-preview-row">
              <span>{row.label}</span>
              <strong>{row.value}</strong>
            </div>
          ))}
        </div>
      ) : null}
      {footer ? <div className="plexus-hover-preview-foot">{footer}</div> : null}
    </div>
  );
}
