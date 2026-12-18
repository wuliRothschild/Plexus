import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type React from "react";

export const PLEXUS_SORT_MIME = "application/x-plexus-sort";
export const PLEXUS_ORDER_KEY_PREFIX = "plexus.order.v1.";

export type DropEdge = "before" | "after";
export type SortAxis = "vertical" | "horizontal" | "grid";

interface ActiveDragRecord {
  scope: string;
  id: string;
}

/**
 * Shared in-memory active drag pointer so listeners across groups/columns
 * can inspect active drag state cleanly.
 */
let activeDrag: ActiveDragRecord | null = null;

export function getActivePlexusDrag(): ActiveDragRecord | null {
  return activeDrag;
}

export function setActivePlexusDrag(record: ActiveDragRecord | null): void {
  activeDrag = record;
}

/**
 * Reorders `ids` by moving `sourceId` before or after `targetId`.
 * Returns a fresh array; if either ID is absent or identical, returns a shallow copy.
 */
export function reorderById(
  ids: readonly string[],
  sourceId: string,
  targetId: string,
  position: DropEdge = "before",
): string[] {
  if (sourceId === targetId) return [...ids];
  const fromIdx = ids.indexOf(sourceId);
  const targetIdx = ids.indexOf(targetId);
  if (fromIdx < 0 || targetIdx < 0) return [...ids];

  const without = ids.filter((id) => id !== sourceId);
  const nextTargetIdx = without.indexOf(targetId);
  if (nextTargetIdx < 0) return [...ids];
  const insertAt = position === "after" ? nextTargetIdx + 1 : nextTargetIdx;
  without.splice(insertAt, 0, sourceId);
  return without;
}

/**
 * Merges a persisted list of IDs onto live items: keeps saved order for known IDs,
 * drops stale IDs, and appends newly introduced items in their original relative order.
 */
export function applySavedOrder<T>(
  items: readonly T[],
  getId: (item: T) => string,
  savedIds: readonly string[],
): T[] {
  if (savedIds.length === 0 || items.length <= 1) return [...items];
  const rank = new Map<string, number>();
  savedIds.forEach((id, idx) => {
    if (!rank.has(id)) rank.set(id, idx);
  });
  return items
    .map((item, idx) => ({ item, idx, r: rank.get(getId(item)) }))
    .sort((a, b) => {
      if (a.r !== undefined && b.r !== undefined) return a.r - b.r;
      if (a.r !== undefined) return -1;
      if (b.r !== undefined) return 1;
      return a.idx - b.idx;
    })
    .map((entry) => entry.item);
}

export function resolveDropEdge(
  rect: { top: number; height: number; left: number; width: number },
  clientX: number,
  clientY: number,
  axis: SortAxis = "vertical",
): DropEdge {
  if (axis === "horizontal" || axis === "grid") {
    const midX = rect.left + rect.width / 2;
    return clientX >= midX ? "after" : "before";
  }
  const midY = rect.top + rect.height / 2;
  return clientY >= midY ? "after" : "before";
}

export function readSavedOrder(key: string): string[] {
  if (typeof window === "undefined") return [];
  try {
    const fullKey = key.startsWith(PLEXUS_ORDER_KEY_PREFIX)
      ? key
      : `${PLEXUS_ORDER_KEY_PREFIX}${key}`;
    const raw = window.localStorage.getItem(fullKey);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function persistSavedOrder(key: string, ids: readonly string[]): void {
  if (typeof window === "undefined") return;
  try {
    const fullKey = key.startsWith(PLEXUS_ORDER_KEY_PREFIX)
      ? key
      : `${PLEXUS_ORDER_KEY_PREFIX}${key}`;
    window.localStorage.setItem(fullKey, JSON.stringify([...ids]));
  } catch {
    // Ignore restricted storage contexts.
  }
}

export function clearAllSavedOrders(): void {
  if (typeof window === "undefined") return;
  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const k = window.localStorage.key(i);
      if (k && k.startsWith(PLEXUS_ORDER_KEY_PREFIX)) {
        keysToRemove.push(k);
      }
    }
    for (const k of keysToRemove) {
      window.localStorage.removeItem(k);
    }
    window.dispatchEvent(new CustomEvent("plexus:orders-reset"));
  } catch {
    // Ignore restricted storage contexts.
  }
}

/**
 * Persists user drag-reorder preferences in `localStorage` and reacts cleanly to layout reset.
 */
export function usePersistedOrder<T>(
  storageKey: string,
  items: readonly T[],
  getId: (item: T) => string,
): [T[], (nextIds: string[]) => void] {
  const [savedIds, setSavedIds] = useState<string[]>(() => readSavedOrder(storageKey));

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onReset = () => setSavedIds([]);
    window.addEventListener("plexus:orders-reset", onReset);
    return () => window.removeEventListener("plexus:orders-reset", onReset);
  }, []);

  const ordered = useMemo(() => applySavedOrder(items, getId, savedIds), [items, getId, savedIds]);

  const setOrder = useCallback(
    (nextIds: string[]) => {
      setSavedIds(nextIds);
      persistSavedOrder(storageKey, nextIds);
    },
    [storageKey],
  );

  return [ordered, setOrder];
}

export interface UseSortableListOptions {
  scope: string;
  ids: readonly string[];
  axis?: SortAxis;
  disabled?: boolean;
  onReorder: (nextIds: string[], info: { sourceId: string; targetId: string; edge: DropEdge }) => void;
  onDragStateChange?: (draggingId: string | null) => void;
}

export interface UseSortableGroupsOptions {
  scope: string;
  ids: readonly string[];
  axis?: SortAxis;
  disabled?: boolean;
  onDropItem: (info: {
    sourceId: string;
    targetId?: string;
    targetGroup?: string;
    edge?: DropEdge;
  }) => void;
  onKeyboardReorder?: (
    nextIds: string[],
    info: { sourceId: string; targetId: string; edge: DropEdge },
  ) => void;
  onDragStateChange?: (draggingId: string | null) => void;
}

export interface SortableItemBindings {
  "data-sortable-scope": string;
  "data-sortable-id": string;
  "data-sortable-group"?: string;
  "data-dragging"?: "true";
  "data-drag-edge"?: DropEdge;
  "data-drag-axis": SortAxis;
  onPointerDown: (e: React.PointerEvent) => void;
  onKeyDown: (e: React.KeyboardEvent) => void;
}

export interface SortableGroupBindings {
  "data-drop-group-scope": string;
  "data-drop-group-key": string;
  "data-drop-active"?: "true";
}

function cssAttrEscape(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function isInteractiveDescendant(target: EventTarget | null, itemEl: HTMLElement): boolean {
  if (!(target instanceof Element)) return false;
  const interactive = target.closest(
    'button, input, textarea, select, option, a[href], [contenteditable="true"], [data-no-drag="true"]',
  );
  if (!interactive || interactive === itemEl) return false;
  if (interactive.hasAttribute("data-drag-handle")) return false;
  return true;
}

function resolveDragLabel(itemEl: HTMLElement): string {
  const explicit = itemEl.getAttribute("data-drag-label")?.trim();
  if (explicit) return explicit.slice(0, 60);
  const titleEl = itemEl.querySelector(
    ".plexus-row-title-ellipsis, .wf-overview-card-title, strong",
  );
  const titleText = titleEl?.textContent?.trim();
  if (titleText) return titleText.slice(0, 60);
  const raw = itemEl.textContent?.trim() ?? "";
  return raw.slice(0, 60);
}

function findScrollAncestor(el: HTMLElement | null): HTMLElement | null {
  if (typeof window === "undefined") return null;
  let cur = el?.parentElement ?? null;
  while (cur) {
    const style = window.getComputedStyle(cur);
    if (
      (style.overflowY === "auto" || style.overflowY === "scroll") &&
      cur.scrollHeight > cur.clientHeight
    ) {
      return cur;
    }
    cur = cur.parentElement;
  }
  return null;
}

function createDragGhost(label: string, x: number, y: number): HTMLDivElement | null {
  if (typeof document === "undefined" || !document.body) return null;
  const ghost = document.createElement("div");
  ghost.className = "plexus-drag-ghost";
  ghost.textContent = label || "Moving item";
  ghost.style.transform = `translate3d(${Math.round(x + 12)}px, ${Math.round(y + 10)}px, 0)`;
  document.body.appendChild(ghost);
  return ghost;
}

function hitTestSmallestRect(
  nodes: NodeListOf<HTMLElement>,
  clientX: number,
  clientY: number,
  excludeEl?: HTMLElement,
): { el: HTMLElement; rect: DOMRect } | null {
  let best: { el: HTMLElement; rect: DOMRect; area: number } | null = null;
  for (let i = 0; i < nodes.length; i += 1) {
    const el = nodes[i]!;
    if (excludeEl && el === excludeEl) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    if (
      clientX >= rect.left &&
      clientX <= rect.right &&
      clientY >= rect.top &&
      clientY <= rect.bottom
    ) {
      const area = rect.width * rect.height;
      if (!best || area < best.area) {
        best = { el, rect, area };
      }
    }
  }
  return best ? { el: best.el, rect: best.rect } : null;
}

function suppressNextClickOnce(sourceEl: HTMLElement): void {
  if (typeof window === "undefined") return;
  let cleared = false;
  const cleanup = () => {
    if (cleared) return;
    cleared = true;
    window.removeEventListener("click", onClick, true);
  };
  const onClick = (ev: MouseEvent) => {
    cleanup();
    if (!sourceEl.isConnected) return;
    if (!(ev.target instanceof Node) || !sourceEl.contains(ev.target)) return;
    ev.preventDefault();
    ev.stopPropagation();
    ev.stopImmediatePropagation?.();
  };
  window.addEventListener("click", onClick, { capture: true });
  setTimeout(cleanup, 0);
}

interface PointerDragCoreOptions {
  scope: string;
  ids: readonly string[];
  axis: SortAxis;
  disabled: boolean;
  allowGroups: boolean;
  onCommitDrop: (info: {
    sourceId: string;
    targetId?: string;
    targetGroup?: string;
    edge?: DropEdge;
  }) => void;
  onKeyboardReorder?: (
    nextIds: string[],
    info: { sourceId: string; targetId: string; edge: DropEdge },
  ) => void;
  onDragStateChange?: (draggingId: string | null) => void;
}

function usePointerSortableCore({
  scope,
  ids,
  axis,
  disabled,
  allowGroups,
  onCommitDrop,
  onKeyboardReorder,
  onDragStateChange,
}: PointerDragCoreOptions) {
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [overItem, setOverItem] = useState<{ id: string; edge: DropEdge } | null>(null);
  const [overGroupKey, setOverGroupKey] = useState<string | null>(null);

  const idsRef = useRef(ids);
  idsRef.current = ids;
  const onCommitDropRef = useRef(onCommitDrop);
  onCommitDropRef.current = onCommitDrop;
  const onDragStateChangeRef = useRef(onDragStateChange);
  onDragStateChangeRef.current = onDragStateChange;

  const activeSessionRef = useRef<{
    cleanup: () => void;
  } | null>(null);

  const clearDrag = useCallback(() => {
    activeSessionRef.current?.cleanup();
    activeSessionRef.current = null;
    setDraggingId(null);
    setOverItem(null);
    setOverGroupKey(null);
    if (activeDrag?.scope === scope) {
      activeDrag = null;
    }
    onDragStateChangeRef.current?.(null);
  }, [scope]);

  useEffect(() => {
    return () => {
      activeSessionRef.current?.cleanup();
      activeSessionRef.current = null;
      if (activeDrag?.scope === scope) {
        activeDrag = null;
      }
    };
  }, [scope]);

  const startPointerDrag = useCallback(
    (id: string, e: React.PointerEvent) => {
      if (disabled) return;
      if (e.button !== 0) return;
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;

      const itemEl = e.currentTarget as HTMLElement;
      if (isInteractiveDescendant(e.target, itemEl)) return;
      if (typeof window === "undefined" || typeof document === "undefined") return;

      activeSessionRef.current?.cleanup();

      const startX = e.clientX;
      const startY = e.clientY;
      const pointerId = e.pointerId;
      const label = resolveDragLabel(itemEl);
      const scrollParent = findScrollAncestor(itemEl);
      const escScope = cssAttrEscape(scope);

      let activated = false;
      let cleaned = false;
      let ghost: HTMLDivElement | null = null;
      let liveOverItem: { id: string; edge: DropEdge } | null = null;
      let liveOverGroup: string | null = null;

      const cleanupListeners = () => {
        if (cleaned) return;
        cleaned = true;
        window.removeEventListener("pointermove", onPointerMove, true);
        window.removeEventListener("pointerup", onPointerUp, true);
        window.removeEventListener("pointercancel", onPointerCancel, true);
        window.removeEventListener("blur", onPointerCancel);
        window.removeEventListener("keydown", onKeyCancel, true);
        if (ghost && ghost.parentNode) {
          ghost.parentNode.removeChild(ghost);
        }
        ghost = null;
        document.body?.classList.remove("plexus-is-dragging");
      };

      const resetVisualState = () => {
        setDraggingId(null);
        setOverItem(null);
        setOverGroupKey(null);
        if (activeDrag?.scope === scope) {
          activeDrag = null;
        }
        if (activated) {
          onDragStateChangeRef.current?.(null);
        }
        if (activeSessionRef.current === sessionHandle) {
          activeSessionRef.current = null;
        }
      };

      const onPointerMove = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;

        if (!activated) {
          if (Math.hypot(dx, dy) < 5) return;
          activated = true;
          activeDrag = { scope, id };
          setDraggingId(id);
          onDragStateChangeRef.current?.(id);
          document.body?.classList.add("plexus-is-dragging");
          ghost = createDragGhost(label, ev.clientX, ev.clientY);
        }

        ev.preventDefault();
        if (ghost) {
          ghost.style.transform = `translate3d(${Math.round(ev.clientX + 12)}px, ${Math.round(ev.clientY + 10)}px, 0)`;
        }

        if (scrollParent) {
          const sRect = scrollParent.getBoundingClientRect();
          if (ev.clientY < sRect.top + 28) {
            scrollParent.scrollTop = Math.max(0, scrollParent.scrollTop - 8);
          } else if (ev.clientY > sRect.bottom - 28) {
            scrollParent.scrollTop += 8;
          }
        }

        const itemNodes = document.querySelectorAll<HTMLElement>(
          `[data-sortable-scope="${escScope}"][data-sortable-id]`,
        );
        const itemHit = hitTestSmallestRect(itemNodes, ev.clientX, ev.clientY, itemEl);
        let nextItem: { id: string; edge: DropEdge } | null = null;
        let nextGroup: string | null = null;

        if (itemHit) {
          const targetId = itemHit.el.getAttribute("data-sortable-id");
          if (targetId && targetId !== id) {
            const edge = resolveDropEdge(itemHit.rect, ev.clientX, ev.clientY, axis);
            nextItem = { id: targetId, edge };
            if (allowGroups) {
              nextGroup = itemHit.el.getAttribute("data-sortable-group") ?? null;
            }
          }
        }

        if (!nextItem && allowGroups) {
          const groupNodes = document.querySelectorAll<HTMLElement>(
            `[data-drop-group-scope="${escScope}"][data-drop-group-key]`,
          );
          const groupHit = hitTestSmallestRect(groupNodes, ev.clientX, ev.clientY);
          nextGroup = groupHit?.el.getAttribute("data-drop-group-key") ?? null;
        }

        if (
          nextItem?.id !== liveOverItem?.id ||
          nextItem?.edge !== liveOverItem?.edge
        ) {
          liveOverItem = nextItem;
          setOverItem(nextItem);
        }
        if (nextGroup !== liveOverGroup) {
          liveOverGroup = nextGroup;
          setOverGroupKey(nextGroup);
        }
      };

      const onPointerCancel = () => {
        cleanupListeners();
        resetVisualState();
      };

      const onKeyCancel = (ev: KeyboardEvent) => {
        if (ev.key === "Escape") {
          ev.preventDefault();
          onPointerCancel();
        }
      };

      const onPointerUp = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        const wasActivated = activated;
        const finalItem = liveOverItem;
        const finalGroup = liveOverGroup;
        cleanupListeners();
        resetVisualState();
        if (!wasActivated) return;

        suppressNextClickOnce(itemEl);
        if (finalItem || (allowGroups && finalGroup)) {
          onCommitDropRef.current({
            sourceId: id,
            ...(finalItem ? { targetId: finalItem.id, edge: finalItem.edge } : {}),
            ...(allowGroups && finalGroup ? { targetGroup: finalGroup } : {}),
          });
        }
      };

      const sessionHandle = {
        cleanup: () => {
          cleanupListeners();
        },
      };
      activeSessionRef.current = sessionHandle;

      window.addEventListener("pointermove", onPointerMove, { capture: true });
      window.addEventListener("pointerup", onPointerUp, { capture: true });
      window.addEventListener("pointercancel", onPointerCancel, { capture: true });
      window.addEventListener("blur", onPointerCancel);
      window.addEventListener("keydown", onKeyCancel, { capture: true });
    },
    [allowGroups, axis, disabled, scope],
  );

  const getItemProps = useCallback(
    (id: string, groupKey?: string): SortableItemBindings => ({
      "data-sortable-scope": scope,
      "data-sortable-id": id,
      ...(groupKey !== undefined ? { "data-sortable-group": groupKey } : {}),
      ...(draggingId === id ? { "data-dragging": "true" as const } : {}),
      ...(overItem?.id === id && draggingId !== id ? { "data-drag-edge": overItem.edge } : {}),
      "data-drag-axis": axis,
      onPointerDown: (e) => {
        startPointerDrag(id, e);
      },
      onKeyDown: (e) => {
        if (disabled || !e.altKey || !onKeyboardReorder) return;
        const prevKey = axis === "horizontal" ? "ArrowLeft" : "ArrowUp";
        const nextKey = axis === "horizontal" ? "ArrowRight" : "ArrowDown";
        if (e.key !== prevKey && e.key !== nextKey) return;
        const currentIds = idsRef.current;
        const idx = currentIds.indexOf(id);
        if (idx < 0) return;
        const swapIdx = e.key === prevKey ? idx - 1 : idx + 1;
        if (swapIdx < 0 || swapIdx >= currentIds.length) return;
        e.preventDefault();
        const targetId = currentIds[swapIdx]!;
        const edge: DropEdge = e.key === prevKey ? "before" : "after";
        const nextIds = reorderById(currentIds, id, targetId, edge);
        onKeyboardReorder(nextIds, { sourceId: id, targetId, edge });
      },
    }),
    [axis, disabled, draggingId, onKeyboardReorder, overItem, scope, startPointerDrag],
  );

  const getGroupProps = useCallback(
    (groupKey: string): SortableGroupBindings => ({
      "data-drop-group-scope": scope,
      "data-drop-group-key": groupKey,
      ...(overGroupKey === groupKey ? { "data-drop-active": "true" as const } : {}),
    }),
    [overGroupKey, scope],
  );

  return {
    draggingId,
    overState: overItem,
    overGroupKey,
    getItemProps,
    getGroupProps,
    clearDrag,
  };
}

/**
 * Antigravity-aligned Pointer-Event drag-and-drop reorder hook (compatible with Tauri WebView2
 * without native OLE hijack), supporting directional hairline drop indicators, floating ghost
 * pill, edge auto-scroll, and Alt+Arrow keyboard reordering.
 */
export function useSortableList({
  scope,
  ids,
  axis = "vertical",
  disabled = false,
  onReorder,
  onDragStateChange,
}: UseSortableListOptions) {
  const idsRef = useRef(ids);
  idsRef.current = ids;

  const core = usePointerSortableCore({
    scope,
    ids,
    axis,
    disabled,
    allowGroups: false,
    onCommitDrop: ({ sourceId, targetId, edge }) => {
      if (!targetId || !edge || sourceId === targetId) return;
      const currentIds = idsRef.current;
      const nextIds = reorderById(currentIds, sourceId, targetId, edge);
      const changed =
        nextIds.length === currentIds.length && nextIds.some((val, i) => val !== currentIds[i]);
      if (changed) {
        onReorder(nextIds, { sourceId, targetId, edge });
      }
    },
    onKeyboardReorder: onReorder,
    onDragStateChange,
  });

  return {
    draggingId: core.draggingId,
    overState: core.overState,
    getItemProps: (id: string) => core.getItemProps(id),
    clearDrag: core.clearDrag,
  };
}

/**
 * Cross-group / cross-column Pointer-Event drag-and-drop hook sharing the exact same engine
 * for grouped workflow lists, grid overviews, and Kanban columns.
 */
export function useSortableGroups({
  scope,
  ids,
  axis = "vertical",
  disabled = false,
  onDropItem,
  onKeyboardReorder,
  onDragStateChange,
}: UseSortableGroupsOptions) {
  return usePointerSortableCore({
    scope,
    ids,
    axis,
    disabled,
    allowGroups: true,
    onCommitDrop: onDropItem,
    onKeyboardReorder,
    onDragStateChange,
  });
}
