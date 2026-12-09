import React, { createContext, useContext, useEffect, useRef, useState } from "react";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";

export const PLEXUS_VIEWPORT_KEY_PREFIX = "plexus.viewport.v1.";

export function clampViewportHeight(
  nextHeight: number,
  minHeight: number,
  maxHeight: number,
): number {
  const safeMin = Math.max(80, Math.round(Number.isFinite(minHeight) ? minHeight : 180));
  const safeMax = Math.max(safeMin, Math.round(Number.isFinite(maxHeight) ? maxHeight : safeMin));
  if (!Number.isFinite(nextHeight)) return safeMin;
  return Math.max(safeMin, Math.min(safeMax, Math.round(nextHeight)));
}

export function readSavedViewportHeight(storageKey: string): number | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    const raw = window.localStorage.getItem(`${PLEXUS_VIEWPORT_KEY_PREFIX}${storageKey}`);
    if (!raw) return undefined;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : undefined;
  } catch {
    return undefined;
  }
}

export function persistSavedViewportHeight(storageKey: string, height: number): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      `${PLEXUS_VIEWPORT_KEY_PREFIX}${storageKey}`,
      String(Math.round(height)),
    );
  } catch {
    // Ignore storage quota or sandbox restriction errors.
  }
}

export function clearSavedViewportHeight(storageKey: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(`${PLEXUS_VIEWPORT_KEY_PREFIX}${storageKey}`);
  } catch {
    // Ignore storage restriction errors.
  }
}

export function clearAllSavedViewportSizes(): void {
  if (typeof window === "undefined") return;
  try {
    const keys: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      if (k && k.startsWith(PLEXUS_VIEWPORT_KEY_PREFIX)) {
        keys.push(k);
      }
    }
    for (const k of keys) {
      window.localStorage.removeItem(k);
    }
  } catch {
    // Ignore storage restriction errors.
  }
}

export interface ViewportWidthResizeContextValue {
  beginWidthResize: () => (widthDeltaPx: number) => void;
  resetWidth: () => void;
  horizontalSign?: -1 | 1;
}

const ViewportWidthResizeContext = createContext<ViewportWidthResizeContextValue | null>(null);

export function ViewportWidthResizeProvider({
  value,
  children,
}: {
  value: ViewportWidthResizeContextValue;
  children: React.ReactNode;
}) {
  return (
    <ViewportWidthResizeContext.Provider value={value}>
      {children}
    </ViewportWidthResizeContext.Provider>
  );
}

export function useViewportWidthResize(): ViewportWidthResizeContextValue | null {
  return useContext(ViewportWidthResizeContext);
}

export interface ResizableViewportProps {
  storageKey: string;
  defaultHeight?: number;
  minHeight?: number;
  maxViewportFraction?: number;
  className?: string;
  bodyClassName?: string;
  testId?: string;
  ariaLabel?: string;
  children: React.ReactNode;
}

function getMaxViewportHeight(defaultHeight: number, maxViewportFraction: number): number {
  if (typeof window === "undefined") return Math.max(defaultHeight, 720);
  const vh = Number.isFinite(window.innerHeight) && window.innerHeight > 0 ? window.innerHeight : 900;
  return Math.max(defaultHeight, Math.round(vh * maxViewportFraction));
}

/**
 * Unified resizable bounded viewport container with a flush top-right striped
 * right-triangle corner grip (`◥`) supporting 2D drag resizing (height + optional
 * host pane width), double-click reset, keyboard arrows, and localStorage persistence.
 */
export function ResizableViewport({
  storageKey,
  defaultHeight = 420,
  minHeight = 180,
  maxViewportFraction = 0.82,
  className,
  bodyClassName,
  testId,
  ariaLabel,
  children,
}: ResizableViewportProps) {
  const locale = usePlexusStore((s) => s.locale);
  const msg = getMessages(locale).app;
  const widthCtx = useViewportWidthResize();

  const [customHeight, setCustomHeight] = useState<number | undefined>(() =>
    readSavedViewportHeight(storageKey),
  );
  const [resizing, setResizing] = useState(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const prevUserSelectRef = useRef<string | null>(null);

  useEffect(() => {
    setCustomHeight(readSavedViewportHeight(storageKey));
  }, [storageKey]);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
      if (prevUserSelectRef.current !== null && typeof document !== "undefined") {
        document.body.style.userSelect = prevUserSelectRef.current;
        prevUserSelectRef.current = null;
      }
    };
  }, []);

  const maxHeight = getMaxViewportHeight(defaultHeight, maxViewportFraction);

  const resetViewport = () => {
    setCustomHeight(undefined);
    clearSavedViewportHeight(storageKey);
    widthCtx?.resetWidth();
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();

    dragCleanupRef.current?.();

    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      // Synthetic jsdom events may omit active pointerId.
    }

    const startX = Number.isFinite(e.clientX) ? e.clientX : 0;
    const startY = Number.isFinite(e.clientY) ? e.clientY : 0;
    const measuredHeight = scrollRef.current?.getBoundingClientRect().height ?? 0;
    const startHeight =
      customHeight ?? (measuredHeight > 0 ? Math.round(measuredHeight) : defaultHeight);

    const applyWidthDelta = widthCtx ? widthCtx.beginWidthResize() : null;
    const hSign = widthCtx?.horizontalSign ?? -1;

    if (typeof document !== "undefined") {
      prevUserSelectRef.current = document.body.style.userSelect;
      document.body.style.userSelect = "none";
    }

    let latestHeight = startHeight;
    let heightDirty = false;
    setCustomHeight(startHeight);
    setResizing(true);

    const onMove = (moveEv: PointerEvent) => {
      const cx = moveEv.clientX;
      const cy = moveEv.clientY;
      if (Number.isFinite(cy)) {
        const dy = cy - startY;
        if (Math.abs(dy) > 0 || heightDirty) {
          heightDirty = true;
          latestHeight = clampViewportHeight(startHeight + dy, minHeight, maxHeight);
          setCustomHeight(latestHeight);
        }
      }
      if (applyWidthDelta && Number.isFinite(cx)) {
        const dx = cx - startX;
        if (Math.abs(dx) > 0) {
          applyWidthDelta(dx * hSign);
        }
      }
    };

    const finishDrag = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finishDrag);
      window.removeEventListener("pointercancel", finishDrag);
      dragCleanupRef.current = null;
      if (prevUserSelectRef.current !== null && typeof document !== "undefined") {
        document.body.style.userSelect = prevUserSelectRef.current;
        prevUserSelectRef.current = null;
      }
      setResizing(false);
      if (heightDirty) {
        persistSavedViewportHeight(storageKey, latestHeight);
      } else if (readSavedViewportHeight(storageKey) === undefined) {
        setCustomHeight(undefined);
      }
    };

    dragCleanupRef.current = finishDrag;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finishDrag);
    window.addEventListener("pointercancel", finishDrag);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    const baseHeight =
      customHeight ??
      Math.round(scrollRef.current?.getBoundingClientRect().height || defaultHeight);

    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      const delta = e.key === "ArrowDown" ? 24 : -24;
      const clamped = clampViewportHeight(baseHeight + delta, minHeight, maxHeight);
      setCustomHeight(clamped);
      persistSavedViewportHeight(storageKey, clamped);
      return;
    }

    if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && widthCtx) {
      e.preventDefault();
      e.stopPropagation();
      const applyWidthDelta = widthCtx.beginWidthResize();
      const sign = widthCtx.horizontalSign ?? -1;
      applyWidthDelta((e.key === "ArrowRight" ? 24 : -24) * sign);
      return;
    }

    if (e.key === "Home") {
      e.preventDefault();
      e.stopPropagation();
      resetViewport();
    }
  };

  const activeHeight =
    customHeight !== undefined
      ? clampViewportHeight(customHeight, minHeight, maxHeight)
      : undefined;

  return (
    <div
      className={className ? `plexus-rv-frame ${className}` : "plexus-rv-frame"}
      data-testid={testId ?? `rv-frame-${storageKey}`}
      data-bidirectional={widthCtx ? "true" : "false"}
      data-resizing={resizing ? "true" : "false"}
    >
      <div className="plexus-rv-controls">
        {resizing && activeHeight !== undefined ? (
          <span className="plexus-rv-size-pill" data-testid={`rv-size-${storageKey}`}>
            {activeHeight}px
          </span>
        ) : null}
        <button
          type="button"
          className="plexus-rv-handle"
          data-testid={`rv-handle-${storageKey}`}
          data-resizing={resizing ? "true" : "false"}
          aria-label={ariaLabel ?? msg.viewportResizeLabel}
          title={msg.viewportResizeHint}
          onPointerDown={handlePointerDown}
          onDoubleClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            resetViewport();
          }}
          onKeyDown={handleKeyDown}
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 14 14"
            fill="none"
            aria-hidden="true"
            className="plexus-rv-triangle-svg"
          >
            <polygon
              className="plexus-rv-corner-fill"
              points="0,0 14,0 14,14"
            />
            <line
              x1="1.5"
              y1="1.5"
              x2="12.5"
              y2="12.5"
              stroke="currentColor"
              strokeWidth="1.25"
              strokeLinecap="round"
            />
            <line
              x1="5.5"
              y1="1.5"
              x2="12.5"
              y2="8.5"
              stroke="currentColor"
              strokeWidth="1.25"
              strokeLinecap="round"
            />
            <line
              x1="9.5"
              y1="1.5"
              x2="12.5"
              y2="4.5"
              stroke="currentColor"
              strokeWidth="1.25"
              strokeLinecap="round"
            />
          </svg>
        </button>
      </div>

      <div
        ref={scrollRef}
        className={bodyClassName ? `plexus-rv-scroll ${bodyClassName}` : "plexus-rv-scroll"}
        data-testid={`rv-scroll-${storageKey}`}
        style={activeHeight !== undefined ? { height: activeHeight } : { maxHeight: defaultHeight }}
      >
        {children}
      </div>
    </div>
  );
}
