import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

export interface ContextMenuItem {
  id: string;
  label: string;
  icon?: React.ReactNode;
  disabled?: boolean;
  danger?: boolean;
  separatorBefore?: boolean;
  onSelect: () => void;
}

export interface ContextMenuProps {
  open: boolean;
  x: number;
  y: number;
  items: ContextMenuItem[];
  ariaLabel?: string;
  onClose: () => void;
}

const VIEWPORT_MARGIN = 8;

/**
 * Unified accessible floating context menu rendered in a document-body portal.
 * Clamps position to viewport bounds and supports Escape, outside dismissal, and arrow-key navigation.
 */
export function ContextMenu({
  open,
  x,
  y,
  items,
  ariaLabel = "Context menu",
  onClose,
}: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [coords, setCoords] = useState<{ left: number; top: number }>({ left: x, top: y });

  useLayoutEffect(() => {
    if (!open) {
      setCoords({ left: x, top: y });
      return;
    }
    const el = menuRef.current;
    if (!el || typeof window === "undefined") {
      setCoords({ left: x, top: y });
      return;
    }
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const clampedLeft = Math.max(
      VIEWPORT_MARGIN,
      Math.min(x, vw - rect.width - VIEWPORT_MARGIN),
    );
    const clampedTop = Math.max(
      VIEWPORT_MARGIN,
      Math.min(y, vh - rect.height - VIEWPORT_MARGIN),
    );
    setCoords({ left: clampedLeft, top: clampedTop });
  }, [open, x, y, items.length]);

  useEffect(() => {
    if (!open || typeof window === "undefined") return;
    const menuEl = menuRef.current;
    const firstEnabled = menuEl?.querySelector<HTMLButtonElement>(
      'button[role="menuitem"]:not(:disabled)',
    );
    firstEnabled?.focus({ preventScroll: true });

    const onPointerDown = (ev: PointerEvent) => {
      if (menuRef.current && ev.target instanceof Node && menuRef.current.contains(ev.target)) {
        return;
      }
      onClose();
    };
    const onContextMenuOutside = (ev: MouseEvent) => {
      if (menuRef.current && ev.target instanceof Node && menuRef.current.contains(ev.target)) {
        ev.preventDefault();
        return;
      }
      onClose();
    };
    const onScrollOrResize = () => onClose();
    const onBlur = () => onClose();
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        onClose();
        return;
      }
      const root = menuRef.current;
      if (!root) return;
      const enabled = Array.from(
        root.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)'),
      );
      if (enabled.length === 0) return;
      const currentIdx = enabled.indexOf(document.activeElement as HTMLButtonElement);
      if (ev.key === "ArrowDown") {
        ev.preventDefault();
        const next = enabled[(currentIdx + 1) % enabled.length];
        next?.focus({ preventScroll: true });
      } else if (ev.key === "ArrowUp") {
        ev.preventDefault();
        const prev = enabled[(currentIdx - 1 + enabled.length) % enabled.length];
        prev?.focus({ preventScroll: true });
      } else if (ev.key === "Home") {
        ev.preventDefault();
        enabled[0]?.focus({ preventScroll: true });
      } else if (ev.key === "End") {
        ev.preventDefault();
        enabled[enabled.length - 1]?.focus({ preventScroll: true });
      }
    };

    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("contextmenu", onContextMenuOutside, true);
    window.addEventListener("scroll", onScrollOrResize, true);
    window.addEventListener("resize", onScrollOrResize);
    window.addEventListener("blur", onBlur);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("contextmenu", onContextMenuOutside, true);
      window.removeEventListener("scroll", onScrollOrResize, true);
      window.removeEventListener("resize", onScrollOrResize);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, onClose]);

  if (!open) return null;

  const content = (
    <div
      ref={menuRef}
      role="menu"
      aria-label={ariaLabel}
      data-testid="plexus-context-menu"
      className="plexus-context-menu"
      style={{ left: Math.round(coords.left), top: Math.round(coords.top) }}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
    >
      {items.map((item) => (
        <React.Fragment key={item.id}>
          {item.separatorBefore ? <div role="separator" className="plexus-context-menu-sep" /> : null}
          <button
            type="button"
            role="menuitem"
            disabled={item.disabled}
            data-menu-item={item.id}
            data-danger={item.danger ? "true" : undefined}
            className={`plexus-context-menu-item${item.danger ? " is-danger" : ""}`}
            onClick={() => {
              if (item.disabled) return;
              onClose();
              item.onSelect();
            }}
          >
            {item.icon ? (
              <span className="plexus-context-menu-icon" aria-hidden="true">
                {item.icon}
              </span>
            ) : null}
            <span className="plexus-context-menu-label">{item.label}</span>
          </button>
        </React.Fragment>
      ))}
    </div>
  );

  if (typeof document !== "undefined" && document.body) {
    return createPortal(content, document.body);
  }
  return content;
}
