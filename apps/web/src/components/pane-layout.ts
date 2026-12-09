export interface PaneWidthBounds {
  minSidebar: number;
  maxSidebar: number;
  minRight: number;
  maxRight: number;
  minCenter: number;
  defaultSidebar: number;
  defaultRight: number;
  expandedRight: number;
}

export const FALLBACK_WORKSPACE_WIDTH = 1280;

/**
 * Computes container-relative pane resize bounds guaranteeing at least a 20%–80%
 * manual drag range for both the left sidebar and the right split pane.
 */
export function computePaneBounds(containerWidth: number): PaneWidthBounds {
  const w = Math.max(640, Math.round(Number.isFinite(containerWidth) ? containerWidth : FALLBACK_WORKSPACE_WIDTH));
  const pct20 = Math.round(w * 0.2);
  const pct80 = Math.round(w * 0.8);
  return {
    minSidebar: Math.min(200, pct20),
    maxSidebar: pct80,
    minRight: Math.min(220, pct20),
    maxRight: pct80,
    minCenter: Math.min(160, Math.round(w * 0.12)),
    defaultSidebar: Math.max(220, Math.min(272, Math.round(w * 0.2))),
    defaultRight: Math.max(480, Math.min(680, Math.round(w * 0.42))),
    expandedRight: Math.min(pct80, Math.max(660, Math.round(w * 0.62))),
  };
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(v)));
}

/**
 * Applies a user drag of the left sidebar across the full 20%–80% range,
 * smoothly compressing the right split pane only when all three panes would exceed `containerWidth`.
 */
export function resizeSidebarWidth(
  nextSidebar: number,
  currentRight: number,
  rightOpen: boolean,
  containerWidth: number,
): { sidebarWidth: number; rightPaneWidth: number } {
  const w = Math.max(640, Math.round(containerWidth));
  const b = computePaneBounds(w);
  const targetSidebar = clamp(nextSidebar, b.minSidebar, b.maxSidebar);

  if (!rightOpen) {
    return {
      sidebarWidth: Math.min(targetSidebar, w - b.minCenter),
      rightPaneWidth: currentRight,
    };
  }

  const emergencyRightFloor = Math.min(140, Math.round(w * 0.08));
  const maxSidebarWithRight = Math.min(b.maxSidebar, w - b.minCenter - emergencyRightFloor);
  const clampedSidebar = clamp(targetSidebar, b.minSidebar, maxSidebarWithRight);
  const remainingForRight = w - clampedSidebar - b.minCenter;
  const nextRight =
    currentRight > remainingForRight
      ? Math.max(emergencyRightFloor, remainingForRight)
      : currentRight;

  return { sidebarWidth: clampedSidebar, rightPaneWidth: nextRight };
}

/**
 * Applies a user drag of the right split pane across the full 20%–80% range,
 * smoothly compressing the left sidebar only when all three panes would exceed `containerWidth`.
 */
export function resizeRightPaneWidth(
  nextRight: number,
  currentSidebar: number,
  sidebarOpen: boolean,
  containerWidth: number,
): { sidebarWidth: number; rightPaneWidth: number } {
  const w = Math.max(640, Math.round(containerWidth));
  const b = computePaneBounds(w);
  const targetRight = clamp(nextRight, b.minRight, b.maxRight);

  if (!sidebarOpen) {
    return {
      sidebarWidth: currentSidebar,
      rightPaneWidth: Math.min(targetRight, w - b.minCenter),
    };
  }

  const emergencySidebarFloor = Math.min(140, Math.round(w * 0.08));
  const maxRightWithSidebar = Math.min(b.maxRight, w - b.minCenter - emergencySidebarFloor);
  const clampedRight = clamp(targetRight, b.minRight, maxRightWithSidebar);
  const remainingForSidebar = w - clampedRight - b.minCenter;
  const nextSidebar =
    currentSidebar > remainingForSidebar
      ? Math.max(emergencySidebarFloor, remainingForSidebar)
      : currentSidebar;

  return { sidebarWidth: nextSidebar, rightPaneWidth: clampedRight };
}
