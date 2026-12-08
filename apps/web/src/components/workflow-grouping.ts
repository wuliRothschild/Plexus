import type { WorkflowRunState } from "@plexus/workflow-engine/projections";
import type { PlexusMessages, WorkflowMetaItem } from "@plexus/ui";

export interface EnrichedWorkflowItem {
  runId: string;
  run: WorkflowRunState;
  meta: WorkflowMetaItem;
  title: string;
  cwd?: string;
  groupName: string | null;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
  spentTokens: number;
}

export interface WorkflowGroupBucket {
  key: string;
  label: string;
  items: EnrichedWorkflowItem[];
}

export function formatShortCwd(cwd: string | undefined): string {
  if (!cwd) return "";
  const normalized = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length <= 2) return normalized;
  return `.../${parts.slice(-2).join("/")}`;
}

export function formatRelativeTimestamp(ts: number | undefined, msg: PlexusMessages): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return "—";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return msg.app.justNow;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return msg.app.minutesAgo.replace("{n}", String(diffMin));
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return msg.app.hoursAgo.replace("{n}", String(diffHours));
  const diffDays = Math.floor(diffHours / 24);
  return msg.app.daysAgo.replace("{n}", String(diffDays));
}

export function formatTokensCompact(tokens: number | undefined): string {
  if (!tokens || !Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens < 1000) return String(Math.round(tokens));
  if (tokens < 1_000_000) return `${(tokens / 1000).toFixed(1)}k`;
  return `${(tokens / 1_000_000).toFixed(2)}M`;
}

export function enrichAndFilterWorkflows(input: {
  runs: readonly WorkflowRunState[];
  workflowMeta: Record<string, WorkflowMetaItem>;
  selectedProjectCwd: string | null;
  searchQuery: string;
  msg: PlexusMessages;
}): {
  allItems: EnrichedWorkflowItem[];
  filteredItems: EnrichedWorkflowItem[];
  projectCwds: string[];
  groups: WorkflowGroupBucket[];
} {
  const { runs, workflowMeta, selectedProjectCwd, searchQuery, msg } = input;
  const allItems: EnrichedWorkflowItem[] = [];
  const cwdSet = new Set<string>();

  for (const run of runs) {
    const meta = workflowMeta[run.runId] ?? {};
    if (meta.cwd) cwdSet.add(meta.cwd);
    const createdAt = meta.createdAt ?? 0;
    const updatedAt = meta.updatedAt ?? createdAt;
    const spentTokens = Math.max(run.usage.spentTokens ?? 0, meta.spentTokens ?? 0);

    allItems.push({
      runId: run.runId,
      run,
      meta,
      title: meta.name || msg.workflow.defaultTitle,
      cwd: meta.cwd,
      groupName: meta.groupName ?? null,
      sortOrder: typeof meta.sortOrder === "number" ? meta.sortOrder : 0,
      createdAt,
      updatedAt,
      spentTokens,
    });
  }

  allItems.sort((a, b) => {
    if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
    return (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt);
  });

  const q = searchQuery.trim().toLowerCase();
  const filteredItems = allItems.filter((item) => {
    if (selectedProjectCwd && item.cwd !== selectedProjectCwd) return false;
    if (!q) return true;
    return (
      item.title.toLowerCase().includes(q) ||
      item.runId.toLowerCase().includes(q) ||
      (item.cwd ?? "").toLowerCase().includes(q) ||
      (item.groupName ?? "").toLowerCase().includes(q)
    );
  });

  const bucketMap = new Map<string, EnrichedWorkflowItem[]>();
  for (const item of filteredItems) {
    const key = item.groupName ? `g:${item.groupName}` : "ungrouped";
    const list = bucketMap.get(key) ?? [];
    list.push(item);
    bucketMap.set(key, list);
  }

  const groups: WorkflowGroupBucket[] = [];
  for (const [key, items] of bucketMap.entries()) {
    if (key === "ungrouped") continue;
    groups.push({
      key,
      label: items[0]?.groupName ?? msg.app.ungrouped,
      items,
    });
  }
  const ungrouped = bucketMap.get("ungrouped");
  if (ungrouped && ungrouped.length > 0) {
    groups.push({
      key: "ungrouped",
      label: msg.app.ungrouped,
      items: ungrouped,
    });
  }

  const projectCwds = [...cwdSet].sort((a, b) => a.localeCompare(b));
  return { allItems, filteredItems, projectCwds, groups };
}
