// @vitest-environment jsdom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ContextMenu, type ContextMenuItem } from "../src/index.js";

afterEach(() => {
  cleanup();
});

describe("ContextMenu", () => {
  it("renders portal items in document.body, clamps to viewport, and handles click/keyboard/outside dismissal", () => {
    const onSelectRename = vi.fn();
    const onSelectDelete = vi.fn();
    const onSelectDisabled = vi.fn();
    const onClose = vi.fn();

    const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    Object.defineProperty(window, "innerWidth", { value: 320, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 240, configurable: true });
    HTMLElement.prototype.getBoundingClientRect = function mockRect() {
      if (this.getAttribute("data-testid") === "plexus-context-menu") {
        return {
          x: 0,
          y: 0,
          top: 0,
          left: 0,
          right: 160,
          bottom: 120,
          width: 160,
          height: 120,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return originalGetBoundingClientRect.call(this);
    };

    try {
      const items: ContextMenuItem[] = [
        { id: "rename", label: "重命名", onSelect: onSelectRename },
        { id: "paused", label: "已禁用", disabled: true, onSelect: onSelectDisabled },
        { id: "delete", label: "删除", danger: true, separatorBefore: true, onSelect: onSelectDelete },
      ];

      render(
        <div>
          <button type="button" data-testid="outside-trigger">
            Outside
          </button>
          <ContextMenu
            open={true}
            x={300}
            y={220}
            items={items}
            ariaLabel="工作流操作"
            onClose={onClose}
          />
        </div>,
      );

      const menu = screen.getByTestId("plexus-context-menu");
      expect(menu.parentElement).toBe(document.body);
      expect(menu.style.left).toBe("152px");
      expect(menu.style.top).toBe("112px");

      // Disabled item is skipped on ArrowDown navigation
      const menuButtons = screen.getAllByRole("menuitem");
      expect(menuButtons).toHaveLength(3);
      expect(document.activeElement).toBe(menuButtons[0]);

      fireEvent.keyDown(window, { key: "ArrowDown" });
      expect(document.activeElement).toBe(menuButtons[2]);

      fireEvent.keyDown(window, { key: "ArrowUp" });
      expect(document.activeElement).toBe(menuButtons[0]);

      // Disabled item click does not fire handler
      fireEvent.click(menuButtons[1]!);
      expect(onSelectDisabled).not.toHaveBeenCalled();

      // Enabled item click fires onClose and onSelect
      fireEvent.click(menuButtons[0]!);
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onSelectRename).toHaveBeenCalledTimes(1);

      // Escape & outside pointerdown dismiss menu
      fireEvent.keyDown(window, { key: "Escape" });
      expect(onClose).toHaveBeenCalledTimes(2);

      fireEvent.pointerDown(screen.getByTestId("outside-trigger"));
      expect(onClose).toHaveBeenCalledTimes(3);
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
    }
  });
});
