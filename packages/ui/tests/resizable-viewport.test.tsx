// @vitest-environment jsdom
import React, { useMemo, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  PLEXUS_VIEWPORT_KEY_PREFIX,
  ResizableViewport,
  ViewportWidthResizeProvider,
  clampViewportHeight,
  clearAllSavedViewportSizes,
  readSavedViewportHeight,
  type ViewportWidthResizeContextValue,
} from "../src/index.js";

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe("ResizableViewport helpers", () => {
  it("clamps heights accurately and clears persisted viewport sizes", () => {
    expect(clampViewportHeight(100, 180, 700)).toBe(180);
    expect(clampViewportHeight(900, 180, 700)).toBe(700);
    expect(clampViewportHeight(435.6, 180, 700)).toBe(436);
    expect(clampViewportHeight(Number.NaN, 180, 700)).toBe(180);

    window.localStorage.setItem(`${PLEXUS_VIEWPORT_KEY_PREFIX}a`, "520");
    window.localStorage.setItem(`${PLEXUS_VIEWPORT_KEY_PREFIX}b`, "380");
    window.localStorage.setItem("unrelated.key", "keep");
    expect(readSavedViewportHeight("a")).toBe(520);

    clearAllSavedViewportSizes();
    expect(readSavedViewportHeight("a")).toBeUndefined();
    expect(readSavedViewportHeight("b")).toBeUndefined();
    expect(window.localStorage.getItem("unrelated.key")).toBe("keep");
  });
});

describe("ResizableViewport 2D top-right corner striped-triangle handle", () => {
  it("renders flush top-right striped right-triangle SVG, drags height + host pane width 2D, resets on double-click, and supports keyboard", () => {
    const resetWidth = vi.fn();
    let capturedWidth = 560;
    const onWidthChange = vi.fn((w: number) => {
      capturedWidth = w;
    });

    function Harness() {
      const [width, setWidth] = useState(560);
      const ctx = useMemo<ViewportWidthResizeContextValue>(
        () => ({
          horizontalSign: -1,
          beginWidthResize: () => {
            const base = width;
            return (deltaPx: number) => {
              const next = base + deltaPx;
              setWidth(next);
              onWidthChange(next);
            };
          },
          resetWidth: () => {
            setWidth(560);
            resetWidth();
          },
        }),
        [width],
      );

      return (
        <ViewportWidthResizeProvider value={ctx}>
          <ResizableViewport storageKey="test-box" defaultHeight={420} minHeight={180}>
            <div style={{ height: 900 }}>Scrollable viewport content</div>
          </ResizableViewport>
        </ViewportWidthResizeProvider>
      );
    }

    render(<Harness />);

    const handle = screen.getByTestId("rv-handle-test-box");
    const scrollEl = screen.getByTestId("rv-scroll-test-box");

    // 1. Renders flush top-right striped right-triangle (◥) with 3 graduated 45° diagonal grooves + corner fill
    const polygon = handle.querySelector("svg polygon.plexus-rv-corner-fill");
    expect(polygon).not.toBeNull();
    expect(polygon?.getAttribute("points")).toBe("0,0 14,0 14,14");
    const lines = Array.from(handle.querySelectorAll("svg line"));
    expect(lines).toHaveLength(3);
    const coords = lines.map((l) => ({
      x1: Number(l.getAttribute("x1")),
      y1: Number(l.getAttribute("y1")),
      x2: Number(l.getAttribute("x2")),
      y2: Number(l.getAttribute("y2")),
    }));
    expect(coords[0]!.x1).toBeLessThan(coords[1]!.x1);
    expect(coords[1]!.x1).toBeLessThan(coords[2]!.x1);
    expect(coords[0]!.y2).toBeGreaterThan(coords[1]!.y2);
    expect(coords[1]!.y2).toBeGreaterThan(coords[2]!.y2);
    for (const c of coords) {
      expect(c.x2 - c.x1).toBeCloseTo(c.y2 - c.y1, 4);
    }
    expect(scrollEl.style.maxHeight).toBe("420px");
    expect(scrollEl.style.height).toBe("");

    // 2. Pointer drag down (+80px height) and left (-90px clientX => +90px right pane width)
    act(() => {
      handle.dispatchEvent(
        Object.assign(new Event("pointerdown", { bubbles: true, cancelable: true }), {
          button: 0,
          clientX: 400,
          clientY: 200,
          pointerId: 1,
        }),
      );
    });
    expect(handle.getAttribute("data-resizing")).toBe("true");

    act(() => {
      window.dispatchEvent(
        Object.assign(new Event("pointermove", { bubbles: true }), {
          clientX: 310,
          clientY: 280,
          pointerId: 1,
        }),
      );
    });
    expect(scrollEl.style.height).toBe("500px");
    expect(screen.getByTestId("rv-size-test-box").textContent).toBe("500px");
    expect(capturedWidth).toBe(650);

    act(() => {
      window.dispatchEvent(Object.assign(new Event("pointerup", { bubbles: true }), { pointerId: 1 }));
    });
    expect(handle.getAttribute("data-resizing")).toBe("false");
    expect(document.body.style.userSelect).toBe("");
    expect(readSavedViewportHeight("test-box")).toBe(500);

    // 3. Double-clicking handle resets height to auto-fit default and invokes host resetWidth
    act(() => {
      fireEvent.doubleClick(handle);
    });
    expect(scrollEl.style.height).toBe("");
    expect(scrollEl.style.maxHeight).toBe("420px");
    expect(readSavedViewportHeight("test-box")).toBeUndefined();
    expect(resetWidth).toHaveBeenCalledTimes(1);

    // 4. Keyboard arrows adjust height cleanly and Home resets
    act(() => {
      fireEvent.keyDown(handle, { key: "ArrowDown" });
    });
    expect(scrollEl.style.height).toBe("444px");
    expect(readSavedViewportHeight("test-box")).toBe(444);

    act(() => {
      fireEvent.keyDown(handle, { key: "Home" });
    });
    expect(scrollEl.style.height).toBe("");
    expect(resetWidth).toHaveBeenCalledTimes(2);
  });
});
