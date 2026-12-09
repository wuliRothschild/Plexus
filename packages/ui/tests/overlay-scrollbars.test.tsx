// @vitest-environment jsdom
import React, { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  GlobalOverlayScrollbars,
  computeThumbMetrics,
  intersectRects,
  isPointerNearRail,
  isScrollableAxis,
} from "../src/index.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("OverlayScrollbars pure geometry helpers", () => {
  it("checks scrollable axes and clamps thumb size & offset cleanly", () => {
    expect(isScrollableAxis(200, 600, "auto")).toBe(true);
    expect(isScrollableAxis(200, 600, "scroll")).toBe(true);
    expect(isScrollableAxis(200, 201, "auto")).toBe(false);
    expect(isScrollableAxis(200, 600, "hidden")).toBe(false);
    expect(isScrollableAxis(200, 600, "visible")).toBe(false);

    // Extreme ratio clamps to minThumb (32)
    expect(computeThumbMetrics(100, 5000, 0, 200)).toEqual({ size: 32, offset: 0 });
    // Half scroll offset places thumb halfway along remaining track
    const mid = computeThumbMetrics(200, 600, 200, 300);
    expect(mid.size).toBe(100);
    expect(mid.offset).toBe(100);
    // Max scroll clamps flush at end
    const end = computeThumbMetrics(200, 600, 9999, 300);
    expect(end.offset).toBe(200);
    // Degenerate zero track
    expect(computeThumbMetrics(0, 0, 0, 0)).toEqual({ size: 0, offset: 0 });
  });

  it("intersects visible rects and detects edge proximity cleanly", () => {
    const a = { left: 10, top: 20, right: 210, bottom: 220, width: 200, height: 200 };
    const b = { left: 50, top: 0, right: 300, bottom: 150, width: 250, height: 150 };
    expect(intersectRects(a, b)).toEqual({
      left: 50,
      top: 20,
      right: 210,
      bottom: 150,
      width: 160,
      height: 130,
    });
    expect(
      intersectRects(a, { left: 250, top: 0, right: 300, bottom: 50, width: 50, height: 50 }),
    ).toBeNull();

    expect(isPointerNearRail(195, 100, a, "vertical", 32)).toBe(true);
    expect(isPointerNearRail(80, 100, a, "vertical", 32)).toBe(false);
    expect(isPointerNearRail(100, 205, a, "horizontal", 32)).toBe(true);
    expect(isPointerNearRail(100, 60, a, "horizontal", 32)).toBe(false);
  });
});

describe("GlobalOverlayScrollbars DOM behavior", () => {
  it("detects vertical & horizontal scrollers, excludes segmented control, handles nudge and pointer drag", () => {
    Object.defineProperty(window, "innerWidth", { value: 1200, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 900, configurable: true });

    const rectFor = (left: number, top: number, width: number, height: number): DOMRect =>
      ({
        left,
        top,
        width,
        height,
        right: left + width,
        bottom: top + height,
        x: left,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect;

    const origRaf = window.requestAnimationFrame;
    const origGetComputedStyle = window.getComputedStyle;
    window.requestAnimationFrame = (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    };

    try {
      function Harness() {
        const rootRef = useRef<HTMLDivElement>(null);
        return (
          <div ref={rootRef} data-testid="osb-root">
            <div
              data-testid="v-box"
              style={{ overflowY: "auto", width: "300px", height: "200px" }}
            />
            <div
              data-testid="h-box"
              className="wf-scroller"
              style={{ overflowX: "auto", overflowY: "hidden", width: "360px", height: "140px" }}
            />
            <div
              data-testid="skip-box"
              data-no-overlay-scrollbar="true"
              style={{ overflowX: "auto", width: "160px", height: "32px" }}
            />
            <GlobalOverlayScrollbars containerRef={rootRef} />
          </div>
        );
      }

      const view = render(<Harness />);
      const rootEl = screen.getByTestId("osb-root");
      const vBox = screen.getByTestId("v-box");
      const hBox = screen.getByTestId("h-box");
      const skipBox = screen.getByTestId("skip-box");

      Object.defineProperties(rootEl, {
        getBoundingClientRect: { value: () => rectFor(0, 0, 1000, 700), configurable: true },
      });
      Object.defineProperties(vBox, {
        clientWidth: { value: 300, configurable: true },
        clientHeight: { value: 200, configurable: true },
        scrollWidth: { value: 300, configurable: true },
        scrollHeight: { value: 800, configurable: true },
        scrollTop: { value: 0, writable: true, configurable: true },
        getBoundingClientRect: { value: () => rectFor(0, 0, 300, 200), configurable: true },
      });
      Object.defineProperties(hBox, {
        clientWidth: { value: 360, configurable: true },
        clientHeight: { value: 140, configurable: true },
        scrollWidth: { value: 960, configurable: true },
        scrollHeight: { value: 140, configurable: true },
        scrollLeft: { value: 0, writable: true, configurable: true },
        getBoundingClientRect: { value: () => rectFor(0, 220, 360, 140), configurable: true },
      });
      Object.defineProperties(skipBox, {
        clientWidth: { value: 160, configurable: true },
        clientHeight: { value: 32, configurable: true },
        scrollWidth: { value: 400, configurable: true },
        scrollHeight: { value: 32, configurable: true },
        getBoundingClientRect: { value: () => rectFor(0, 380, 160, 32), configurable: true },
      });

      vi.spyOn(window, "getComputedStyle").mockImplementation((el: Element) => {
        if (el === vBox) {
          return { overflow: "visible", overflowX: "visible", overflowY: "auto" } as CSSStyleDeclaration;
        }
        if (el === hBox || el === skipBox) {
          return { overflow: "visible", overflowX: "auto", overflowY: "hidden" } as CSSStyleDeclaration;
        }
        return origGetComputedStyle(el);
      });

      // Re-trigger mount scan after mock geometry is attached
      act(() => {
        window.dispatchEvent(new Event("resize"));
      });
      // Advance 120ms scan debounce if scheduled via timer, or trigger scroll capture for immediate track
      act(() => {
        fireEvent.scroll(vBox);
        fireEvent.scroll(hBox);
      });

      expect(rootEl.getAttribute("data-plexus-overlay-scroll")).toBe("true");
      const vRail = screen.getByTestId("osb-rail-vertical");
      const hRail = screen.getByTestId("osb-rail-horizontal");
      expect(screen.queryAllByTestId("osb-rail-horizontal")).toHaveLength(1);
      expect(vRail.getAttribute("data-state")).toBe("engaged");
      expect(hRail.getAttribute("data-state")).toBe("engaged");
      expect(hBox.getAttribute("data-overflow-right")).toBe("true");

      // Hovering horizontal rail shifts to hover state
      act(() => {
        fireEvent.pointerEnter(hRail);
      });
      expect(hRail.getAttribute("data-state")).toBe("hover");

      // Horizontal nudge scrolls forward
      const nextBtn = screen.getByTestId("osb-nudge-right");
      act(() => {
        fireEvent.click(nextBtn);
      });
      expect(hBox.scrollLeft).toBeGreaterThan(0);

      // Dragging vertical thumb updates scrollTop and restores userSelect
      const vThumb = screen.getByTestId("osb-thumb-vertical");
      act(() => {
        const downEv = Object.assign(new Event("pointerdown", { bubbles: true, cancelable: true }), {
          clientY: 10,
          pointerId: 1,
        });
        vThumb.dispatchEvent(downEv);
      });
      expect(vRail.getAttribute("data-state")).toBe("dragging");
      act(() => {
        const moveEv = Object.assign(new Event("pointermove", { bubbles: true }), {
          clientY: 60,
          pointerId: 1,
        });
        window.dispatchEvent(moveEv);
      });
      expect(vBox.scrollTop).toBeGreaterThan(0);
      act(() => {
        window.dispatchEvent(Object.assign(new Event("pointerup", { bubbles: true }), { pointerId: 1 }));
      });
      expect(document.body.style.userSelect).toBe("");

      view.unmount();
      expect(rootEl.hasAttribute("data-plexus-overlay-scroll")).toBe(false);
    } finally {
      window.requestAnimationFrame = origRaf;
    }
  });

  it("insets vertical overlay scrollbar rail below the top-right corner grip on .plexus-rv-scroll", () => {
    Object.defineProperty(window, "innerWidth", { value: 1200, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 900, configurable: true });

    const rectFor = (left: number, top: number, width: number, height: number): DOMRect =>
      ({
        left,
        top,
        width,
        height,
        right: left + width,
        bottom: top + height,
        x: left,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect;

    const origRaf = window.requestAnimationFrame;
    const origGetComputedStyle = window.getComputedStyle;
    window.requestAnimationFrame = (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    };

    try {
      function RvHarness() {
        const rootRef = useRef<HTMLDivElement>(null);
        return (
          <div ref={rootRef} data-testid="osb-rv-root">
            <div
              data-testid="rv-scroll-box"
              className="plexus-rv-scroll"
              style={{ overflowY: "auto", width: "320px", height: "240px" }}
            />
            <GlobalOverlayScrollbars containerRef={rootRef} />
          </div>
        );
      }

      const view = render(<RvHarness />);
      const rootEl = screen.getByTestId("osb-rv-root");
      const rvBox = screen.getByTestId("rv-scroll-box");

      Object.defineProperties(rootEl, {
        getBoundingClientRect: { value: () => rectFor(0, 0, 1000, 700), configurable: true },
      });
      Object.defineProperties(rvBox, {
        clientWidth: { value: 320, configurable: true },
        clientHeight: { value: 240, configurable: true },
        scrollWidth: { value: 320, configurable: true },
        scrollHeight: { value: 900, configurable: true },
        scrollTop: { value: 0, writable: true, configurable: true },
        getBoundingClientRect: { value: () => rectFor(10, 40, 320, 240), configurable: true },
      });

      vi.spyOn(window, "getComputedStyle").mockImplementation((el: Element) => {
        if (el === rvBox) {
          return { overflow: "visible", overflowX: "visible", overflowY: "auto" } as CSSStyleDeclaration;
        }
        return origGetComputedStyle(el);
      });

      act(() => {
        fireEvent.scroll(rvBox);
      });

      const vRail = screen.getByTestId("osb-rail-vertical");
      expect(Number.parseInt(vRail.style.top, 10)).toBeGreaterThanOrEqual(60);

      view.unmount();
    } finally {
      window.requestAnimationFrame = origRaf;
    }
  });
});
