import React, { useEffect, useRef, useState } from "react";

export interface ResizableSplitterProps {
  ariaLabel: string;
  value: number;
  min: number;
  max: number;
  direction?: "left" | "right";
  orientation?: "vertical" | "horizontal";
  onChange: (nextValue: number) => void;
  onReset?: () => void;
  tooltip?: string;
  className?: string;
}

function clamp(v: number, min: number, max: number): number {
  const safeMin = Math.min(min, max);
  const safeMax = Math.max(min, max);
  return Math.max(safeMin, Math.min(safeMax, Math.round(v)));
}

/**
 * Antigravity-aligned pane resize sash:
 * - Vertical splitters render a zero-gap invisible hit sash with a full-height crisp hairline
 *   illuminating seamlessly on hover/focus/drag (matching Antigravity & `.pt-ext-aux-sash`).
 * - Horizontal splitters render a slim centered pill handle expanding smoothly on hover.
 */
export function ResizableSplitter({
  ariaLabel,
  value,
  min,
  max,
  direction = "left",
  orientation = "vertical",
  onChange,
  onReset,
  tooltip,
  className,
}: ResizableSplitterProps) {
  const [dragging, setDragging] = useState(false);
  const [hoverOffsetPct, setHoverOffsetPct] = useState(50);
  const dragRef = useRef<{ startPos: number; startValue: number } | null>(null);
  const savedStylesRef = useRef<{ userSelect: string; cursor: string } | null>(null);

  const isHorizontal = orientation === "horizontal";

  const restoreBodyStyles = () => {
    if (typeof document !== "undefined" && savedStylesRef.current) {
      document.body.style.userSelect = savedStylesRef.current.userSelect;
      document.body.style.cursor = savedStylesRef.current.cursor;
      savedStylesRef.current = null;
    }
  };

  useEffect(() => () => restoreBodyStyles(), []);

  const sign = direction === "left" ? 1 : -1;

  const updateTooltipAnchor = (e: React.PointerEvent<HTMLDivElement>) => {
    if (isHorizontal) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.height <= 0) return;
    const pct = ((e.clientY - rect.top) / rect.height) * 100;
    setHoverOffsetPct(Math.max(8, Math.min(92, pct)));
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    dragRef.current = {
      startPos: isHorizontal ? e.clientY : e.clientX,
      startValue: value,
    };
    setDragging(true);
    if (typeof document !== "undefined") {
      savedStylesRef.current = {
        userSelect: document.body.style.userSelect,
        cursor: document.body.style.cursor,
      };
      document.body.style.userSelect = "none";
      document.body.style.cursor = isHorizontal ? "row-resize" : "col-resize";
    }
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    updateTooltipAnchor(e);
    if (!dragRef.current) return;
    const pos = isHorizontal ? e.clientY : e.clientX;
    const delta = (pos - dragRef.current.startPos) * sign;
    onChange(clamp(dragRef.current.startValue + delta, min, max));
  };

  const finishDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    setDragging(false);
    restoreBodyStyles();
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 32 : 16;
    const decKey = isHorizontal ? "ArrowUp" : "ArrowLeft";
    const incKey = isHorizontal ? "ArrowDown" : "ArrowRight";
    if (e.key === decKey) {
      e.preventDefault();
      onChange(clamp(value - step * sign, min, max));
    } else if (e.key === incKey) {
      e.preventDefault();
      onChange(clamp(value + step * sign, min, max));
    } else if (e.key === "Home") {
      e.preventDefault();
      onChange(min);
    } else if (e.key === "End") {
      e.preventDefault();
      onChange(max);
    } else if (e.key === "Enter" && onReset) {
      e.preventDefault();
      onReset();
    }
  };

  const baseClass = isHorizontal ? "plexus-splitter is-horizontal" : "plexus-splitter is-vertical";

  return (
    <div
      role="separator"
      aria-orientation={orientation}
      aria-label={ariaLabel}
      aria-valuenow={Math.round(value)}
      aria-valuemin={Math.round(Math.min(min, max))}
      aria-valuemax={Math.round(Math.max(min, max))}
      tabIndex={0}
      data-dragging={dragging ? "true" : "false"}
      data-direction={direction}
      data-orientation={orientation}
      title={tooltip}
      className={className ? `${baseClass} ${className}` : baseClass}
      onPointerEnter={updateTooltipAnchor}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      onDoubleClick={() => onReset?.()}
      onKeyDown={handleKeyDown}
    >
      {isHorizontal ? (
        <span className="plexus-splitter-pill" aria-hidden="true" />
      ) : (
        <span className="plexus-splitter-line" aria-hidden="true" />
      )}
      {tooltip ? (
        <span
          className="plexus-splitter-tooltip"
          role="tooltip"
          style={isHorizontal ? undefined : { top: `${hoverOffsetPct}%` }}
        >
          {tooltip}
        </span>
      ) : null}
    </div>
  );
}
