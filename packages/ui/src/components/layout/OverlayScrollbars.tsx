import React, { useCallback, useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";

export interface ScrollRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export type OverlayRailAxis = "vertical" | "horizontal";
export type OverlayRailVisualState = "idle" | "engaged" | "hover" | "dragging";

interface OverlayRailDescriptor {
  key: string;
  el: HTMLElement;
  axis: OverlayRailAxis;
  layer: "base" | "elevated";
  rectLeft: number;
  rectTop: number;
  rectWidth: number;
  rectHeight: number;
  trackLength: number;
  thumbSize: number;
  thumbOffset: number;
  maxScroll: number;
  scrollPos: number;
  showNudge: boolean;
  canScrollPrev: boolean;
  canScrollNext: boolean;
  state: OverlayRailVisualState;
}

interface DragSession {
  key: string;
  el: HTMLElement;
  axis: OverlayRailAxis;
  startPointer: number;
  startScroll: number;
  maxOffset: number;
  maxScroll: number;
  prevUserSelect: string;
}

export function isScrollableAxis(
  clientSize: number,
  scrollSize: number,
  overflowValue: string,
): boolean {
  if (overflowValue !== "auto" && overflowValue !== "scroll" && overflowValue !== "overlay") {
    return false;
  }
  return scrollSize - clientSize > 2;
}

export function computeThumbMetrics(
  clientSize: number,
  scrollSize: number,
  scrollOffset: number,
  trackLength: number,
  minThumb = 32,
): { size: number; offset: number } {
  if (trackLength <= 0) {
    return { size: 0, offset: 0 };
  }
  if (clientSize <= 0 || scrollSize <= clientSize) {
    return { size: trackLength, offset: 0 };
  }
  const rawSize = (clientSize / scrollSize) * trackLength;
  const boundedMin = Math.min(minThumb, trackLength);
  const size = Math.max(boundedMin, Math.min(trackLength, rawSize));
  const maxScroll = Math.max(1, scrollSize - clientSize);
  const maxOffset = Math.max(0, trackLength - size);
  const ratio = Math.max(0, Math.min(1, scrollOffset / maxScroll));
  return { size, offset: ratio * maxOffset };
}

export function intersectRects(a: ScrollRect, b: ScrollRect): ScrollRect | null {
  const left = Math.max(a.left, b.left);
  const top = Math.max(a.top, b.top);
  const right = Math.min(a.right, b.right);
  const bottom = Math.min(a.bottom, b.bottom);
  const width = right - left;
  const height = bottom - top;
  if (width <= 0 || height <= 0) return null;
  return { left, top, right, bottom, width, height };
}

export function isPointerNearRail(
  px: number,
  py: number,
  containerRect: ScrollRect,
  axis: OverlayRailAxis,
  proximityPx = 32,
): boolean {
  if (
    px < containerRect.left - 4 ||
    px > containerRect.right + 4 ||
    py < containerRect.top - 4 ||
    py > containerRect.bottom + 4
  ) {
    return false;
  }
  if (axis === "vertical") {
    return containerRect.right - px <= proximityPx;
  }
  return containerRect.bottom - py <= proximityPx;
}

const ELEVATED_ANCESTOR_SELECTOR =
  ".plexus-modal-backdrop, .plexus-popover-card, .sc-skill-popover";
const MUTATION_ATTRS = ["class", "style", "data-collapsed", "data-phase-open", "data-theme"];
const ENGAGE_SCROLL_IDLE_MS = 900;
const DUAL_AXIS_CORNER_GAP = 14;
const NUDGE_CONTROLS_WIDTH = 38;
const NUDGE_MIN_RAIL_WIDTH = 156;

function isExcludedElement(el: HTMLElement): boolean {
  if (
    el.hasAttribute("data-plexus-scrollbar-layer") ||
    el.hasAttribute("data-no-overlay-scrollbar") ||
    el.classList.contains("wf-subview-seg")
  ) {
    return true;
  }
  return Boolean(
    el.closest('[data-plexus-scrollbar-layer], [data-no-overlay-scrollbar="true"]'),
  );
}

function toScrollRect(domRect: DOMRect | ScrollRect): ScrollRect {
  return {
    left: domRect.left,
    top: domRect.top,
    right: domRect.right,
    bottom: domRect.bottom,
    width: domRect.width,
    height: domRect.height,
  };
}

function computeClippedVisibleRect(el: HTMLElement, rootEl: HTMLElement): ScrollRect | null {
  if (typeof window === "undefined") return null;
  let visible: ScrollRect | null = intersectRects(toScrollRect(el.getBoundingClientRect()), {
    left: 0,
    top: 0,
    right: window.innerWidth,
    bottom: window.innerHeight,
    width: window.innerWidth,
    height: window.innerHeight,
  });
  if (!visible || visible.width < 12 || visible.height < 12) return null;

  let cur: HTMLElement | null = el.parentElement;
  const clipsAxis = (val: string) => Boolean(val) && val !== "visible";
  while (cur) {
    const cs = window.getComputedStyle(cur);
    if (clipsAxis(cs.overflow) || clipsAxis(cs.overflowX) || clipsAxis(cs.overflowY)) {
      visible = intersectRects(visible, toScrollRect(cur.getBoundingClientRect()));
      if (!visible || visible.width < 12 || visible.height < 12) return null;
    }
    if (cur === rootEl) break;
    cur = cur.parentElement;
  }
  return visible;
}

function syncEdgeOverflowAttrs(el: HTMLElement, hasHorizontal: boolean): void {
  if (!el.classList.contains("wf-scroller")) return;
  const nextLeft = hasHorizontal && el.scrollLeft > 2 ? "true" : "false";
  const nextRight =
    hasHorizontal && el.scrollLeft + el.clientWidth < el.scrollWidth - 2 ? "true" : "false";
  if (el.getAttribute("data-overflow-left") !== nextLeft) {
    el.setAttribute("data-overflow-left", nextLeft);
  }
  if (el.getAttribute("data-overflow-right") !== nextRight) {
    el.setAttribute("data-overflow-right", nextRight);
  }
}

function prefersReducedMotion(rootEl: HTMLElement): boolean {
  if (rootEl.getAttribute("data-motion") === "reduced") return true;
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return Boolean(window.matchMedia("(prefers-reduced-motion: reduce)").matches);
}

function railsEqual(a: OverlayRailDescriptor[], b: OverlayRailDescriptor[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.key !== y.key ||
      x.layer !== y.layer ||
      x.state !== y.state ||
      x.showNudge !== y.showNudge ||
      x.canScrollPrev !== y.canScrollPrev ||
      x.canScrollNext !== y.canScrollNext ||
      Math.round(x.rectLeft) !== Math.round(y.rectLeft) ||
      Math.round(x.rectTop) !== Math.round(y.rectTop) ||
      Math.round(x.rectWidth) !== Math.round(y.rectWidth) ||
      Math.round(x.rectHeight) !== Math.round(y.rectHeight) ||
      Math.round(x.thumbSize) !== Math.round(y.thumbSize) ||
      Math.round(x.thumbOffset) !== Math.round(y.thumbOffset)
    ) {
      return false;
    }
  }
  return true;
}

export interface GlobalOverlayScrollbarsProps {
  containerRef?: React.RefObject<HTMLElement | null>;
}

/**
 * Unified ambient-reveal overlay scrollbar engine shared across workbench panes,
 * workflows, metro timeline plots, modals, and embedded MCP App cards.
 */
export function GlobalOverlayScrollbars({ containerRef }: GlobalOverlayScrollbarsProps) {
  const anchorRef = useRef<HTMLSpanElement>(null);
  const [rails, setRails] = useState<OverlayRailDescriptor[]>([]);

  const trackedRef = useRef<Set<HTMLElement>>(new Set());
  const keyMapRef = useRef<WeakMap<HTMLElement, string>>(new WeakMap());
  const nextIdRef = useRef(1);
  const lastScrollAtRef = useRef<WeakMap<HTMLElement, number>>(new WeakMap());
  const pointerPosRef = useRef<{ x: number; y: number } | null>(null);
  const hoverRailRef = useRef<{ key: string; axis: OverlayRailAxis } | null>(null);
  const dragRef = useRef<DragSession | null>(null);
  const rootElRef = useRef<HTMLElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const idleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const railsRef = useRef<OverlayRailDescriptor[]>([]);

  const getElKey = useCallback((el: HTMLElement): string => {
    let key = keyMapRef.current.get(el);
    if (!key) {
      key = `osb-${nextIdRef.current++}`;
      keyMapRef.current.set(el, key);
    }
    return key;
  }, []);

  const refreshNow = useCallback(() => {
    const rootEl = rootElRef.current;
    if (!rootEl || typeof window === "undefined") return;

    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    const pointer = pointerPosRef.current;
    const hoverRail = hoverRailRef.current;
    const drag = dragRef.current;
    const nextRails: OverlayRailDescriptor[] = [];

    for (const el of Array.from(trackedRef.current)) {
      if (!el.isConnected || !rootEl.contains(el) || isExcludedElement(el)) {
        trackedRef.current.delete(el);
        continue;
      }

      const cs = window.getComputedStyle(el);
      const canV = isScrollableAxis(el.clientHeight, el.scrollHeight, cs.overflowY);
      const canH = isScrollableAxis(el.clientWidth, el.scrollWidth, cs.overflowX);
      syncEdgeOverflowAttrs(el, canH);
      if (!canV && !canH) continue;

      const visible = computeClippedVisibleRect(el, rootEl);
      if (!visible) continue;

      const key = getElKey(el);
      const layer: "base" | "elevated" = el.closest(ELEVATED_ANCESTOR_SELECTOR)
        ? "elevated"
        : "base";
      const lastScroll = lastScrollAtRef.current.get(el);
      const scrollingRecently =
        lastScroll !== undefined && now - lastScroll < ENGAGE_SCROLL_IDLE_MS;
      const cornerGap = canV && canH ? DUAL_AXIS_CORNER_GAP : 0;
      const pointerInContainer =
        pointer !== null &&
        pointer.x >= visible.left &&
        pointer.x <= visible.right &&
        pointer.y >= visible.top &&
        pointer.y <= visible.bottom;

      if (canV) {
        const railKey = `${key}:v`;
        const topInset = el.classList.contains("plexus-rv-scroll") ? 20 : 3;
        const railHeight = Math.max(20, visible.height - cornerGap - topInset - 3);
        const { size: thumbSize, offset: thumbOffset } = computeThumbMetrics(
          el.clientHeight,
          el.scrollHeight,
          el.scrollTop,
          railHeight,
        );
        let state: OverlayRailVisualState = "idle";
        if (drag && drag.el === el && drag.axis === "vertical") {
          state = "dragging";
        } else if (hoverRail && hoverRail.key === railKey) {
          state = "hover";
        } else if (
          scrollingRecently ||
          pointerInContainer ||
          (pointer !== null && isPointerNearRail(pointer.x, pointer.y, visible, "vertical"))
        ) {
          state = "engaged";
        }
        nextRails.push({
          key: railKey,
          el,
          axis: "vertical",
          layer,
          rectLeft: Math.max(visible.left, visible.right - 14),
          rectTop: visible.top + topInset,
          rectWidth: 14,
          rectHeight: railHeight,
          trackLength: railHeight,
          thumbSize,
          thumbOffset,
          maxScroll: Math.max(0, el.scrollHeight - el.clientHeight),
          scrollPos: el.scrollTop,
          showNudge: false,
          canScrollPrev: false,
          canScrollNext: false,
          state,
        });
      }

      if (canH) {
        const railKey = `${key}:h`;
        const railWidth = Math.max(20, visible.width - cornerGap - 6);
        const showNudge = railWidth >= NUDGE_MIN_RAIL_WIDTH;
        const trackLength = showNudge
          ? Math.max(32, railWidth - NUDGE_CONTROLS_WIDTH)
          : railWidth;
        const { size: thumbSize, offset: thumbOffset } = computeThumbMetrics(
          el.clientWidth,
          el.scrollWidth,
          el.scrollLeft,
          trackLength,
        );
        let state: OverlayRailVisualState = "idle";
        if (drag && drag.el === el && drag.axis === "horizontal") {
          state = "dragging";
        } else if (hoverRail && hoverRail.key === railKey) {
          state = "hover";
        } else if (
          scrollingRecently ||
          pointerInContainer ||
          (pointer !== null && isPointerNearRail(pointer.x, pointer.y, visible, "horizontal"))
        ) {
          state = "engaged";
        }
        nextRails.push({
          key: railKey,
          el,
          axis: "horizontal",
          layer,
          rectLeft: visible.left + 3,
          rectTop: Math.max(visible.top, visible.bottom - 14),
          rectWidth: railWidth,
          rectHeight: 14,
          trackLength,
          thumbSize,
          thumbOffset,
          maxScroll: Math.max(0, el.scrollWidth - el.clientWidth),
          scrollPos: el.scrollLeft,
          showNudge,
          canScrollPrev: el.scrollLeft > 1,
          canScrollNext: el.scrollLeft + el.clientWidth < el.scrollWidth - 1,
          state,
        });
      }
    }

    if (!railsEqual(railsRef.current, nextRails)) {
      railsRef.current = nextRails;
      setRails(nextRails);
    }
  }, [getElKey]);

  const scheduleRefresh = useCallback(() => {
    if (typeof window === "undefined") return;
    if (rafRef.current !== null) return;
    const raf =
      typeof window.requestAnimationFrame === "function"
        ? window.requestAnimationFrame
        : (cb: FrameRequestCallback) => window.setTimeout(() => cb(Date.now()), 0);
    let ranSync = false;
    const id = raf(() => {
      ranSync = true;
      rafRef.current = null;
      refreshNow();
    });
    if (!ranSync) {
      rafRef.current = id;
    }
  }, [refreshNow]);

  const scanScrollables = useCallback(() => {
    const rootEl = rootElRef.current;
    if (!rootEl || typeof window === "undefined") return;

    const consider = (el: HTMLElement) => {
      if (isExcludedElement(el)) return;
      const cs = window.getComputedStyle(el);
      if (
        cs.overflowY === "auto" ||
        cs.overflowY === "scroll" ||
        cs.overflowY === "overlay" ||
        cs.overflowX === "auto" ||
        cs.overflowX === "scroll" ||
        cs.overflowX === "overlay"
      ) {
        trackedRef.current.add(el);
      }
    };

    consider(rootEl);
    const descendants = rootEl.querySelectorAll<HTMLElement>("*");
    for (let i = 0; i < descendants.length; i++) {
      consider(descendants[i]!);
    }
    scheduleRefresh();
  }, [scheduleRefresh]);

  useEffect(() => {
    const rootEl = containerRef?.current ?? anchorRef.current?.parentElement ?? null;
    rootElRef.current = rootEl;
    if (!rootEl || typeof window === "undefined") return;

    rootEl.setAttribute("data-plexus-overlay-scroll", "true");
    scanScrollables();

    const scheduleIdleCheck = () => {
      if (idleTimerRef.current !== null) {
        clearTimeout(idleTimerRef.current);
      }
      idleTimerRef.current = setTimeout(() => {
        idleTimerRef.current = null;
        scheduleRefresh();
      }, ENGAGE_SCROLL_IDLE_MS + 30);
    };

    const onScrollCapture = (ev: Event) => {
      const target = ev.target;
      if (target instanceof HTMLElement && !isExcludedElement(target) && rootEl.contains(target)) {
        trackedRef.current.add(target);
        lastScrollAtRef.current.set(
          target,
          typeof performance !== "undefined" ? performance.now() : Date.now(),
        );
        scheduleIdleCheck();
        scheduleRefresh();
      }
    };

    const onPointerMove = (ev: PointerEvent) => {
      pointerPosRef.current = { x: ev.clientX, y: ev.clientY };
      scheduleRefresh();
    };

    const onPointerLeave = () => {
      pointerPosRef.current = null;
      scheduleRefresh();
    };

    let scanTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleScan = () => {
      if (scanTimer !== null) return;
      scanTimer = setTimeout(() => {
        scanTimer = null;
        scanScrollables();
      }, 120);
    };

    const mutationObserver =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver((records) => {
            for (const rec of records) {
              if (
                rec.target instanceof HTMLElement &&
                rec.target.closest("[data-plexus-scrollbar-layer]")
              ) {
                continue;
              }
              scheduleScan();
              break;
            }
          })
        : null;

    mutationObserver?.observe(rootEl, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: MUTATION_ATTRS,
    });

    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => scheduleScan())
        : null;
    resizeObserver?.observe(rootEl);

    rootEl.addEventListener("scroll", onScrollCapture, { capture: true, passive: true });
    rootEl.addEventListener("pointermove", onPointerMove, { passive: true });
    rootEl.addEventListener("pointerleave", onPointerLeave, { passive: true });
    window.addEventListener("resize", scheduleScan);

    return () => {
      rootEl.removeAttribute("data-plexus-overlay-scroll");
      rootEl.removeEventListener("scroll", onScrollCapture, { capture: true });
      rootEl.removeEventListener("pointermove", onPointerMove);
      rootEl.removeEventListener("pointerleave", onPointerLeave);
      window.removeEventListener("resize", scheduleScan);
      mutationObserver?.disconnect();
      resizeObserver?.disconnect();
      if (scanTimer !== null) clearTimeout(scanTimer);
      if (idleTimerRef.current !== null) clearTimeout(idleTimerRef.current);
      if (rafRef.current !== null && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      if (dragRef.current) {
        document.body.style.userSelect = dragRef.current.prevUserSelect;
        dragRef.current = null;
      }
    };
  }, [containerRef, scanScrollables, scheduleRefresh]);

  const startThumbDrag = (
    e: React.PointerEvent<HTMLDivElement>,
    rail: OverlayRailDescriptor,
  ) => {
    e.preventDefault();
    e.stopPropagation();
    const maxOffset = Math.max(1, rail.trackLength - rail.thumbSize);
    if (rail.maxScroll <= 0) return;

    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      // Synthetic jsdom events without active pointerId can safely continue via window listeners.
    }

    const rawCoord = rail.axis === "vertical" ? e.clientY : e.clientX;
    const session: DragSession = {
      key: rail.key,
      el: rail.el,
      axis: rail.axis,
      startPointer: Number.isFinite(rawCoord) ? rawCoord : 0,
      startScroll: rail.scrollPos,
      maxOffset,
      maxScroll: rail.maxScroll,
      prevUserSelect: document.body.style.userSelect,
    };
    dragRef.current = session;
    document.body.style.userSelect = "none";
    refreshNow();

    const onMove = (moveEv: PointerEvent) => {
      const currentDrag = dragRef.current;
      if (!currentDrag) return;
      const curCoord = currentDrag.axis === "vertical" ? moveEv.clientY : moveEv.clientX;
      if (!Number.isFinite(curCoord)) return;
      const deltaPx = curCoord - currentDrag.startPointer;
      const deltaScroll = (deltaPx / currentDrag.maxOffset) * currentDrag.maxScroll;
      const nextScroll = Math.max(
        0,
        Math.min(currentDrag.maxScroll, currentDrag.startScroll + deltaScroll),
      );
      if (currentDrag.axis === "vertical") {
        currentDrag.el.scrollTop = nextScroll;
      } else {
        currentDrag.el.scrollLeft = nextScroll;
      }
      lastScrollAtRef.current.set(
        currentDrag.el,
        typeof performance !== "undefined" ? performance.now() : Date.now(),
      );
      scheduleRefresh();
    };

    const cleanupDrag = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", cleanupDrag);
      window.removeEventListener("pointercancel", cleanupDrag);
      if (dragRef.current) {
        document.body.style.userSelect = dragRef.current.prevUserSelect;
        dragRef.current = null;
      }
      scheduleRefresh();
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", cleanupDrag);
    window.addEventListener("pointercancel", cleanupDrag);
  };

  const handleTrackJump = (
    e: React.PointerEvent<HTMLDivElement>,
    rail: OverlayRailDescriptor,
  ) => {
    if (e.target !== e.currentTarget || rail.maxScroll <= 0) return;
    e.preventDefault();
    e.stopPropagation();
    const trackRect = e.currentTarget.getBoundingClientRect();
    const clickPos =
      rail.axis === "vertical" ? e.clientY - trackRect.top : e.clientX - trackRect.left;
    const maxOffset = Math.max(1, rail.trackLength - rail.thumbSize);
    const centeredOffset = Math.max(0, Math.min(maxOffset, clickPos - rail.thumbSize / 2));
    const targetScroll = (centeredOffset / maxOffset) * rail.maxScroll;
    if (rail.axis === "vertical") {
      rail.el.scrollTop = targetScroll;
    } else {
      rail.el.scrollLeft = targetScroll;
    }
    scheduleRefresh();
  };

  const nudgeHorizontal = (rail: OverlayRailDescriptor, dir: -1 | 1) => {
    const step = Math.max(160, Math.round(rail.el.clientWidth * 0.62)) * dir;
    const rootEl = rootElRef.current;
    const reduced = rootEl ? prefersReducedMotion(rootEl) : true;
    if (typeof rail.el.scrollBy === "function") {
      try {
        rail.el.scrollBy({ left: step, behavior: reduced ? "auto" : "smooth" });
      } catch {
        rail.el.scrollLeft += step;
      }
    } else {
      rail.el.scrollLeft += step;
    }
    lastScrollAtRef.current.set(
      rail.el,
      typeof performance !== "undefined" ? performance.now() : Date.now(),
    );
    scheduleRefresh();
  };

  const renderLayer = (layer: "base" | "elevated") => {
    const items = rails.filter((r) => r.layer === layer);
    return (
      <div
        data-plexus-scrollbar-layer={layer}
        className={`plexus-osb-layer${layer === "elevated" ? " is-elevated" : ""}`}
        aria-hidden="true"
      >
        {items.map((rail) => (
          <div
            key={rail.key}
            data-testid={`osb-rail-${rail.axis}`}
            data-axis={rail.axis}
            data-state={rail.state}
            className={`plexus-osb-rail is-${rail.axis}`}
            style={{
              left: Math.round(rail.rectLeft),
              top: Math.round(rail.rectTop),
              width: Math.round(rail.rectWidth),
              height: Math.round(rail.rectHeight),
            }}
            onPointerEnter={() => {
              hoverRailRef.current = { key: rail.key, axis: rail.axis };
              scheduleRefresh();
            }}
            onPointerLeave={() => {
              if (hoverRailRef.current?.key === rail.key) {
                hoverRailRef.current = null;
                scheduleRefresh();
              }
            }}
          >
            <div
              className="plexus-osb-track"
              onPointerDown={(e) => handleTrackJump(e, rail)}
            >
              <div
                className="plexus-osb-thumb"
                data-testid={`osb-thumb-${rail.axis}`}
                style={
                  rail.axis === "vertical"
                    ? {
                        height: Math.round(rail.thumbSize),
                        transform: `translateY(${Math.round(rail.thumbOffset)}px)`,
                      }
                    : {
                        width: Math.round(rail.thumbSize),
                        transform: `translateX(${Math.round(rail.thumbOffset)}px)`,
                      }
                }
                onPointerDown={(e) => startThumbDrag(e, rail)}
              />
            </div>

            {rail.axis === "horizontal" && rail.showNudge ? (
              <div className="plexus-osb-rail-controls">
                <button
                  type="button"
                  tabIndex={-1}
                  className="plexus-osb-nudge is-prev"
                  data-testid="osb-nudge-left"
                  aria-label="Scroll left"
                  disabled={!rail.canScrollPrev}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    nudgeHorizontal(rail, -1);
                  }}
                >
                  <ChevronLeft size={11} />
                </button>
                <button
                  type="button"
                  tabIndex={-1}
                  className="plexus-osb-nudge is-next"
                  data-testid="osb-nudge-right"
                  aria-label="Scroll right"
                  disabled={!rail.canScrollNext}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    nudgeHorizontal(rail, 1);
                  }}
                >
                  <ChevronRight size={11} />
                </button>
              </div>
            ) : null}
          </div>
        ))}
      </div>
    );
  };

  return (
    <>
      <span ref={anchorRef} style={{ display: "none" }} aria-hidden="true" />
      {renderLayer("base")}
      {renderLayer("elevated")}
    </>
  );
}
