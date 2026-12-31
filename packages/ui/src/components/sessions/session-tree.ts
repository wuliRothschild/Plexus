import type { SessionRecord } from "@plexus/protocol";

export interface SessionTreeNode {
  session: SessionRecord;
  depth: number;
  children: SessionTreeNode[];
  descendantCount: number;
}

export interface FlattenedSessionTreeRow {
  session: SessionRecord;
  depth: number;
  hasChildren: boolean;
  childCount: number;
  descendantCount: number;
  isExpanded: boolean;
  isLastChild: boolean;
  /** Ancestor connector guide flags (true = draw vertical rail at that column). */
  ancestorHasNext: boolean[];
}

/**
 * Builds a cycle-safe parent-child session forest preserving the input order of roots
 * and children. Any session whose `parentSessionId` is absent from `sessions` (e.g. an
 * external Kettu/Antigravity lead, a workflow run ID, or a deleted parent) is promoted
 * cleanly to top-level. Cycles (`A -> B -> A` or `A -> A`) are deterministically broken
 * so every input session appears strictly once.
 */
export function buildSessionTree(sessions: readonly SessionRecord[]): SessionTreeNode[] {
  const byId = new Map<string, SessionRecord>();
  for (const s of sessions) {
    byId.set(s.sessionId, s);
  }

  // Detect cycle participation: break back-edges so no session is ever dropped.
  const validParentById = new Map<string, string>();
  for (const s of sessions) {
    const pid = s.parentSessionId?.trim();
    if (!pid || pid === s.sessionId || !byId.has(pid)) continue;
    // Walk ancestors from pid to verify we do not cycle back to s.sessionId.
    const seen = new Set<string>([s.sessionId]);
    let cur: string | undefined = pid;
    let createsCycle = false;
    while (cur) {
      if (seen.has(cur)) {
        createsCycle = true;
        break;
      }
      seen.add(cur);
      cur = validParentById.get(cur);
    }
    if (!createsCycle) {
      validParentById.set(s.sessionId, pid);
    }
  }

  const childrenMap = new Map<string, SessionRecord[]>();
  const roots: SessionRecord[] = [];
  for (const s of sessions) {
    const pid = validParentById.get(s.sessionId);
    if (pid) {
      const list = childrenMap.get(pid) ?? [];
      list.push(s);
      childrenMap.set(pid, list);
    } else {
      roots.push(s);
    }
  }

  const visited = new Set<string>();
  const buildNode = (session: SessionRecord, depth: number): SessionTreeNode => {
    visited.add(session.sessionId);
    const rawChildren = childrenMap.get(session.sessionId) ?? [];
    const children: SessionTreeNode[] = [];
    let descendantCount = 0;
    for (const child of rawChildren) {
      if (visited.has(child.sessionId)) continue;
      const childNode = buildNode(child, depth + 1);
      children.push(childNode);
      descendantCount += 1 + childNode.descendantCount;
    }
    return { session, depth, children, descendantCount };
  };

  const forest: SessionTreeNode[] = [];
  for (const root of roots) {
    if (visited.has(root.sessionId)) continue;
    forest.push(buildNode(root, 0));
  }
  // Safety net: promote any unvisited node to top-level.
  for (const s of sessions) {
    if (!visited.has(s.sessionId)) {
      forest.push(buildNode(s, 0));
    }
  }
  return forest;
}

/**
 * Flattens a `SessionTreeNode[]` forest respecting per-parent collapsed state (`collapsedById`).
 * Nodes default to expanded (`collapsedById[id] !== true`) so active child subagents stay visible
 * immediately, while clicking a parent chevron collapses its entire subtree cleanly.
 */
export function flattenSessionTree(
  nodes: readonly SessionTreeNode[],
  collapsedById: Readonly<Record<string, boolean>>,
): FlattenedSessionTreeRow[] {
  const rows: FlattenedSessionTreeRow[] = [];

  const visit = (list: readonly SessionTreeNode[], ancestorHasNext: boolean[]) => {
    for (let i = 0; i < list.length; i += 1) {
      const node = list[i]!;
      const isLastChild = i === list.length - 1;
      const hasChildren = node.children.length > 0;
      const isExpanded = hasChildren && collapsedById[node.session.sessionId] !== true;
      rows.push({
        session: node.session,
        depth: node.depth,
        hasChildren,
        childCount: node.children.length,
        descendantCount: node.descendantCount,
        isExpanded,
        isLastChild,
        ancestorHasNext,
      });
      if (isExpanded) {
        visit(node.children, [...ancestorHasNext, !isLastChild]);
      }
    }
  };

  visit(nodes, []);
  return rows;
}
