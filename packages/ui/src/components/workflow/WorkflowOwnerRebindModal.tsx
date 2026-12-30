import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  HostBridgeSummary,
  HostSessionDescriptor,
  HostSessionPreviewResponse,
  HostSessionsHostMeta,
  OwnerHostKind,
  RebindWorkflowOwnerRequest,
  WakeupStatusSummary,
  WorkflowOwnerView,
} from "@plexus/protocol";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Link2,
  Radio,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { getMessages, type Locale } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";

const MAX_OWNER_LABEL_CHARS = 256;

const KNOWN_OWNER_HOSTS: OwnerHostKind[] = [
  "kettu",
  "antigravity",
  "codex",
  "claude",
  "zcode",
  "dsh",
  "kimi-code",
  "opencode",
  "hermes",
  "plexus",
  "unknown",
];

const PREFERRED_HOST_ORDER: readonly string[] = [
  "kettu",
  "antigravity",
  "codex",
  "claude",
  "zcode",
  "dsh",
  "kimi-code",
  "opencode",
  "hermes",
  "plexus",
];

export interface HostSessionsQueryOptions {
  host?: string;
  cwd?: string;
  cwdScope?: "all" | "exact";
  q?: string;
  includeNative?: boolean;
}

export interface HostSessionsDirectoryFacet {
  cwd: string;
  projectName?: string;
  count: number;
}

export interface HostSessionsResponse {
  sessions: HostSessionDescriptor[];
  bridges: HostBridgeSummary[];
  total?: number;
  countsByHost?: Record<string, number>;
  directories?: HostSessionsDirectoryFacet[];
  hostMeta?: Record<string, HostSessionsHostMeta>;
}

function clampOwnerLabel(raw?: string): string {
  if (!raw) return "";
  return raw.trim().slice(0, MAX_OWNER_LABEL_CHARS);
}

function isWindowsStylePath(cwd: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(cwd) || /^\\\\/.test(cwd);
}

function normalizeCwdForMatch(cwd?: string): string {
  if (!cwd) return "";
  const trimmed = cwd.trim();
  if (!trimmed) return "";
  if (isWindowsStylePath(trimmed)) {
    return trimmed.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  }
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, "") : trimmed;
}

function projectNameFromCwd(cwd?: string): string {
  if (!cwd) return "";
  const trimmed = cwd.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? trimmed;
}

function normalizeHarnessSlug(raw?: string): string {
  const s = (raw ?? "").trim().toLowerCase();
  if (!s) return "";
  if (s === "claude-code" || s === "claude_code") return "claude";
  if (s === "kimi" || s === "kimi_code") return "kimi-code";
  if (s === "agy") return "antigravity";
  return s;
}

export function formatOwnerHostDisplay(hostKind?: string): string {
  if (!hostKind) return "—";
  switch (normalizeHarnessSlug(hostKind)) {
    case "kettu":
      return "Kettu";
    case "antigravity":
      return "Antigravity";
    case "plexus":
      return "Plexus";
    case "codex":
      return "Codex";
    case "claude":
      return "Claude Code";
    case "dsh":
      return "DeepSeek Harness";
    case "zcode":
      return "ZCode";
    case "kimi-code":
      return "Kimi Code";
    case "opencode":
      return "OpenCode";
    case "hermes":
      return "Hermes";
    default:
      return hostKind;
  }
}

function shortHostGlyph(hostKind?: string): string {
  switch (normalizeHarnessSlug(hostKind)) {
    case "kettu":
      return "K";
    case "antigravity":
      return "A";
    case "codex":
      return "CX";
    case "claude":
      return "CL";
    case "zcode":
      return "Z";
    case "dsh":
      return "DS";
    case "kimi-code":
      return "KM";
    case "opencode":
      return "OC";
    case "hermes":
      return "HM";
    case "plexus":
      return "PX";
    default:
      return (hostKind?.slice(0, 2) ?? "?").toUpperCase();
  }
}

export function shortSessionId(sessionId?: string): string {
  if (!sessionId) return "";
  const trimmed = sessionId.trim();
  if (trimmed.length <= 14) return trimmed;
  return `${trimmed.slice(0, 8)}…${trimmed.slice(-4)}`;
}

function formatRelativeTime(ts: number | undefined, locale: Locale): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return "";
  const isZh = locale.toLowerCase().startsWith("zh");
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return isZh ? "刚刚" : "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return isZh ? `${diffMin} 分钟前` : `${diffMin}m ago`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return isZh ? `${diffHour} 小时前` : `${diffHour}h ago`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return isZh ? `${diffDay} 天前` : `${diffDay}d ago`;
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export interface WorkflowOwnerRebindModalProps {
  open: boolean;
  currentOwner?: WorkflowOwnerView;
  lastWakeupStatus?: WakeupStatusSummary;
  workflowCwd?: string;
  isPendingApproval?: boolean;
  registeredHarnesses?: readonly string[];
  onLoadHostSessions?: (opts?: HostSessionsQueryOptions) => Promise<HostSessionsResponse>;
  onLoadHostSessionPreview?: (
    hostKind: string,
    sessionId: string,
  ) => Promise<HostSessionPreviewResponse>;
  onConfirm: (req: RebindWorkflowOwnerRequest) => Promise<void> | void;
  onClose: () => void;
}

/**
 * Wide two-column Master-Detail Lead Session selector & hot-rebinding modal used across
 * active/paused workflow runs and unlaunched pending approvals. Supports unbounded 9-host
 * read-only discovery, directory & harness filtering, deduplicated online bridge badges,
 * on-demand read-only preview, and collapsible manual/offline binding.
 */
export function WorkflowOwnerRebindModal({
  open,
  currentOwner,
  lastWakeupStatus,
  workflowCwd,
  isPendingApproval = false,
  registeredHarnesses = [],
  onLoadHostSessions,
  onLoadHostSessionPreview,
  onConfirm,
  onClose,
}: WorkflowOwnerRebindModalProps) {
  const locale = usePlexusStore((s) => s.locale);
  const msg = getMessages(locale).workflow;

  const [sessions, setSessions] = useState<HostSessionDescriptor[]>([]);
  const [bridges, setBridges] = useState<HostBridgeSummary[]>([]);
  const [hostMeta, setHostMeta] = useState<Record<string, HostSessionsHostMeta>>({});
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | undefined>();

  // Filter state
  const [searchQuery, setSearchQuery] = useState("");
  const [dirScope, setDirScope] = useState<"all" | "current">("all");
  const [selectedDirKey, setSelectedDirKey] = useState<string>("");
  const [activeHostTab, setActiveHostTab] = useState<string>("all");

  // Selection & submission state
  const [ownerHost, setOwnerHost] = useState<OwnerHostKind>(currentOwner?.host ?? "kettu");
  const [ownerSessionId, setOwnerSessionId] = useState<string>(currentOwner?.sessionId ?? "");
  const [ownerLabel, setOwnerLabel] = useState<string>(clampOwnerLabel(currentOwner?.label));
  const [notifyNewOwner, setNotifyNewOwner] = useState<boolean>(false);
  const [replayPending, setReplayPending] = useState<boolean>(true);
  const [manualOpen, setManualOpen] = useState<boolean>(false);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [submitError, setSubmitError] = useState<string | undefined>();

  // On-demand read-only preview & list request generation guards
  const [previewCache, setPreviewCache] = useState<Record<string, HostSessionPreviewResponse>>({});
  const [previewLoadingKey, setPreviewLoadingKey] = useState<string | undefined>();
  const [previewError, setPreviewError] = useState<string | undefined>();
  const listReqIdRef = useRef(0);
  const previewReqIdRef = useRef(0);
  const wasOpenRef = useRef(false);
  const onLoadHostSessionsRef = useRef(onLoadHostSessions);
  onLoadHostSessionsRef.current = onLoadHostSessions;
  const onLoadHostSessionPreviewRef = useRef(onLoadHostSessionPreview);
  onLoadHostSessionPreviewRef.current = onLoadHostSessionPreview;
  const searchInputRef = useRef<HTMLInputElement>(null);

  const fetchSessions = useCallback(async () => {
    const loader = onLoadHostSessionsRef.current;
    if (!loader) return;
    const reqId = ++listReqIdRef.current;
    setLoading(true);
    setLoadError(undefined);
    try {
      const res = await loader({
        ...(workflowCwd ? { cwd: workflowCwd } : {}),
        cwdScope: "all",
        includeNative: true,
      });
      if (listReqIdRef.current !== reqId) return;
      const list = Array.isArray(res.sessions) ? res.sessions : [];
      setSessions(list);
      setBridges(Array.isArray(res.bridges) ? res.bridges : []);
      setHostMeta(res.hostMeta ?? {});
      if (list.length === 0) {
        setManualOpen(true);
      }
    } catch (err) {
      if (listReqIdRef.current !== reqId) return;
      setLoadError(err instanceof Error ? err.message : String(err));
      setManualOpen(true);
    } finally {
      if (listReqIdRef.current === reqId) {
        setLoading(false);
      }
    }
  }, [workflowCwd]);

  // Strictly initialize draft form state ONLY on closed -> open transition so parent
  // re-renders (e.g. live bus events updating store) or manual refresh NEVER wipe user
  // search, selected target, or handoff checkboxes.
  useEffect(() => {
    const wasOpen = wasOpenRef.current;
    wasOpenRef.current = open;
    if (!open) {
      listReqIdRef.current += 1;
      previewReqIdRef.current += 1;
      return;
    }
    if (!wasOpen) {
      setOwnerHost(currentOwner?.host ?? "kettu");
      setOwnerSessionId(currentOwner?.sessionId ?? "");
      setOwnerLabel(clampOwnerLabel(currentOwner?.label));
      setNotifyNewOwner(false);
      setReplayPending(true);
      setSubmitError(undefined);
      setSearchQuery("");
      setDirScope("all");
      setSelectedDirKey("");
      setActiveHostTab("all");
      setManualOpen(false);
      setPreviewError(undefined);
      void fetchSessions();
    }
  }, [open, currentOwner?.host, currentOwner?.sessionId, currentOwner?.label, fetchSessions]);

  // Bind Ctrl+F / Cmd+F inside the open modal to focus the search input.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      } else if (e.key === "Escape" && !submitting) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, submitting, onClose]);

  const normWfCwd = normalizeCwdForMatch(workflowCwd);

  // Deduplicate bridges by hostKind so a single host never displays duplicate "Antigravity · 在线" pills.
  const deduplicatedBridges = useMemo(() => {
    const byHost = new Map<
      string,
      { hostKind: string; onlineCount: number; offlineCount: number; bridgeIds: string[] }
    >();
    for (const b of bridges) {
      const hk = normalizeHarnessSlug(b.hostKind) || b.hostKind.toLowerCase();
      const entry = byHost.get(hk) ?? {
        hostKind: hk,
        onlineCount: 0,
        offlineCount: 0,
        bridgeIds: [],
      };
      if (b.status === "online") entry.onlineCount += 1;
      else entry.offlineCount += 1;
      entry.bridgeIds.push(b.bridgeId);
      byHost.set(hk, entry);
    }
    return [...byHost.values()].sort((a, b) => {
      const aOnline = a.onlineCount > 0 ? 0 : 1;
      const bOnline = b.onlineCount > 0 ? 0 : 1;
      if (aOnline !== bOnline) return aOnline - bOnline;
      return a.hostKind.localeCompare(b.hostKind);
    });
  }, [bridges]);

  const onlineBridgeHosts = useMemo(() => {
    const set = new Set<string>();
    for (const b of deduplicatedBridges) {
      if (b.onlineCount > 0) set.add(b.hostKind);
    }
    return set;
  }, [deduplicatedBridges]);

  // Step 1: Search filter (applied across all sessions before directory/host facets).
  const queryFilteredSessions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return sessions;
    return sessions.filter(
      (s) =>
        (s.title?.toLowerCase().includes(q) ?? false) ||
        s.sessionId.toLowerCase().includes(q) ||
        (s.cwd?.toLowerCase().includes(q) ?? false) ||
        (s.projectName?.toLowerCase().includes(q) ?? false) ||
        s.hostKind.toLowerCase().includes(q) ||
        formatOwnerHostDisplay(s.hostKind).toLowerCase().includes(q) ||
        (s.model?.toLowerCase().includes(q) ?? false),
    );
  }, [sessions, searchQuery]);

  // Directory dropdown options derived from query-filtered sessions.
  const directoryOptions = useMemo(() => {
    const map = new Map<string, { key: string; cwd: string; label: string; count: number }>();
    for (const s of queryFilteredSessions) {
      const rawCwd = s.cwd?.trim();
      if (!rawCwd) continue;
      const key = normalizeCwdForMatch(rawCwd);
      const existing = map.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        map.set(key, {
          key,
          cwd: rawCwd,
          label: s.projectName?.trim() || projectNameFromCwd(rawCwd) || rawCwd,
          count: 1,
        });
      }
    }
    const rawList = [...map.values()].sort((a, b) => {
      const aMatch = normWfCwd && a.key === normWfCwd ? 1 : 0;
      const bMatch = normWfCwd && b.key === normWfCwd ? 1 : 0;
      if (aMatch !== bMatch) return bMatch - aMatch;
      return b.count - a.count || a.label.localeCompare(b.label);
    });
    const labelCounts = new Map<string, number>();
    for (const item of rawList) {
      const lk = item.label.toLowerCase();
      labelCounts.set(lk, (labelCounts.get(lk) ?? 0) + 1);
    }
    return rawList.map((item) => {
      if ((labelCounts.get(item.label.toLowerCase()) ?? 0) <= 1) return item;
      const parts = item.cwd.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean);
      const disambiguated =
        parts.length >= 2 ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}` : item.cwd;
      return { ...item, label: disambiguated };
    });
  }, [queryFilteredSessions, normWfCwd]);

  // Step 2: Directory filter (`dirScope === "current"` or explicit dropdown directory).
  const dirFilteredSessions = useMemo(() => {
    if (dirScope === "current" && normWfCwd) {
      return queryFilteredSessions.filter((s) => normalizeCwdForMatch(s.cwd) === normWfCwd);
    }
    if (selectedDirKey) {
      return queryFilteredSessions.filter(
        (s) => normalizeCwdForMatch(s.cwd) === selectedDirKey,
      );
    }
    return queryFilteredSessions;
  }, [queryFilteredSessions, dirScope, normWfCwd, selectedDirKey]);

  // Harness tabs & counts (strictly reflecting current search + directory filter).
  const harnessTabs = useMemo(() => {
    const counts = new Map<string, number>();
    for (const s of dirFilteredSessions) {
      const hk = normalizeHarnessSlug(s.hostKind) || s.hostKind;
      counts.set(hk, (counts.get(hk) ?? 0) + 1);
    }

    const hostSet = new Set<string>();
    for (const h of registeredHarnesses) {
      const slug = normalizeHarnessSlug(h);
      if (slug && slug !== "plexus") hostSet.add(slug);
    }
    for (const b of deduplicatedBridges) {
      if (b.hostKind && b.hostKind !== "plexus") hostSet.add(b.hostKind);
    }
    for (const hk of counts.keys()) {
      hostSet.add(hk);
    }
    for (const hk of Object.keys(hostMeta)) {
      const slug = normalizeHarnessSlug(hk);
      if (slug && (hostMeta[hk]?.readError || (counts.get(slug) ?? 0) > 0)) {
        hostSet.add(slug);
      }
    }
    // Only show Plexus tab if standalone Plexus sessions exist or it is currently active.
    if ((counts.get("plexus") ?? 0) === 0 && activeHostTab !== "plexus") {
      hostSet.delete("plexus");
    }

    const sortedHosts = [...hostSet].sort((a, b) => {
      const aCount = counts.get(a) ?? 0;
      const bCount = counts.get(b) ?? 0;
      if (aCount > 0 !== bCount > 0) return aCount > 0 ? -1 : 1;
      const aIdx = PREFERRED_HOST_ORDER.indexOf(a);
      const bIdx = PREFERRED_HOST_ORDER.indexOf(b);
      if (aIdx !== -1 || bIdx !== -1) {
        return (aIdx === -1 ? 999 : aIdx) - (bIdx === -1 ? 999 : bIdx);
      }
      return a.localeCompare(b);
    });

    return [
      { id: "all", label: msg.ownerFilterAll, count: dirFilteredSessions.length },
      ...sortedHosts.map((id) => ({
        id,
        label: formatOwnerHostDisplay(id),
        count: counts.get(id) ?? 0,
      })),
    ];
  }, [
    dirFilteredSessions,
    registeredHarnesses,
    deduplicatedBridges,
    hostMeta,
    activeHostTab,
    msg.ownerFilterAll,
  ]);

  // Step 3: Harness filter.
  const visibleSessions = useMemo(() => {
    if (activeHostTab === "all") return dirFilteredSessions;
    return dirFilteredSessions.filter(
      (s) => (normalizeHarnessSlug(s.hostKind) || s.hostKind) === activeHostTab,
    );
  }, [dirFilteredSessions, activeHostTab]);

  // Step 4: Group visible sessions by project / directory (matching reference screenshot!).
  const projectGroups = useMemo(() => {
    const groups = new Map<
      string,
      { key: string; label: string; cwd?: string; isCurrentCwd: boolean; items: HostSessionDescriptor[] }
    >();
    for (const s of visibleSessions) {
      const normCwd = normalizeCwdForMatch(s.cwd);
      const groupKey = normCwd || "__unspecified__";
      const groupLabel =
        s.projectName?.trim() ||
        projectNameFromCwd(s.cwd) ||
        msg.ownerOtherDirectoryGroup;
      const existing = groups.get(groupKey);
      if (existing) {
        existing.items.push(s);
      } else {
        groups.set(groupKey, {
          key: groupKey,
          label: groupLabel,
          ...(s.cwd ? { cwd: s.cwd } : {}),
          isCurrentCwd: Boolean(normWfCwd && normCwd === normWfCwd),
          items: [s],
        });
      }
    }
    for (const g of groups.values()) {
      g.items.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    }
    return [...groups.values()].sort((a, b) => {
      if (a.isCurrentCwd !== b.isCurrentCwd) return a.isCurrentCwd ? -1 : 1;
      if (a.key === "__unspecified__") return 1;
      if (b.key === "__unspecified__") return -1;
      const aLatest = a.items[0]?.updatedAt ?? 0;
      const bLatest = b.items[0]?.updatedAt ?? 0;
      return bLatest - aLatest;
    });
  }, [visibleSessions, normWfCwd, msg.ownerOtherDirectoryGroup]);

  const selectedSession = useMemo(() => {
    const targetHost = normalizeHarnessSlug(ownerHost);
    const targetId = ownerSessionId.trim();
    if (!targetId) return undefined;
    return sessions.find(
      (s) =>
        (normalizeHarnessSlug(s.hostKind) || s.hostKind) === targetHost &&
        s.sessionId === targetId,
    );
  }, [sessions, ownerHost, ownerSessionId]);

  // On-demand read-only preview loader when a discovered session is selected.
  const selectedPreviewKey = selectedSession
    ? `${selectedSession.hostKind}:${selectedSession.sessionId}`
    : undefined;
  const cachedPreview = selectedPreviewKey ? previewCache[selectedPreviewKey] : undefined;

  useEffect(() => {
    const loader = onLoadHostSessionPreviewRef.current;
    if (!open || !selectedSession || !loader || !selectedPreviewKey) return;
    if (previewCache[selectedPreviewKey]) return;
    const reqId = ++previewReqIdRef.current;
    setPreviewLoadingKey(selectedPreviewKey);
    setPreviewError(undefined);
    void loader(selectedSession.hostKind, selectedSession.sessionId)
      .then((res) => {
        if (previewReqIdRef.current !== reqId) return;
        setPreviewCache((prev) => ({ ...prev, [selectedPreviewKey]: res }));
      })
      .catch((err) => {
        if (previewReqIdRef.current !== reqId) return;
        setPreviewError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (previewReqIdRef.current === reqId) {
          setPreviewLoadingKey(undefined);
        }
      });
  }, [open, selectedSession, selectedPreviewKey, previewCache]);

  const hostReadErrors = useMemo(() => {
    const errs: Array<{ host: string; error: string }> = [];
    for (const [hk, meta] of Object.entries(hostMeta)) {
      if (meta?.readError) {
        errs.push({ host: formatOwnerHostDisplay(hk), error: meta.readError });
      }
    }
    return errs;
  }, [hostMeta]);

  const selectedHostNormalized = normalizeHarnessSlug(ownerHost);
  const isSelectedHostOffline =
    selectedHostNormalized.length > 0 &&
    selectedHostNormalized !== "plexus" &&
    !onlineBridgeHosts.has(selectedHostNormalized);

  if (!open) return null;

  const resolveReachabilityLabel = (sess: HostSessionDescriptor): { label: string; dot: string } => {
    const r = sess.reachability;
    if (r === "bridge_confirmed" || sess.hostKind === "plexus") {
      return { label: msg.ownerReachabilityConfirmed, dot: "delivered" };
    }
    if (r === "native_unverified" || sess.hostOnline) {
      return { label: msg.ownerReachabilityUnverified, dot: "retrying" };
    }
    return { label: msg.ownerReachabilityOffline, dot: "offline" };
  };

  const handleSelectSession = (sess: HostSessionDescriptor) => {
    setOwnerHost(sess.hostKind);
    setOwnerSessionId(sess.sessionId);
    setOwnerLabel(clampOwnerLabel(sess.title));
    setSubmitError(undefined);
    setPreviewError(undefined);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanSessionId = ownerSessionId.trim();
    if (!ownerHost || !cleanSessionId) {
      setSubmitError(msg.ownerSessionRequiredError);
      return;
    }
    const safeLabel = clampOwnerLabel(ownerLabel);
    setSubmitting(true);
    setSubmitError(undefined);
    try {
      await onConfirm({
        ownerHost,
        ownerSessionId: cleanSessionId,
        ...(safeLabel ? { ownerLabel: safeLabel } : {}),
        notifyNewOwner: isPendingApproval ? false : notifyNewOwner,
        replayPending: isPendingApproval ? false : replayPending,
        ...(!isPendingApproval &&
        currentOwner?.ownerVersion !== undefined &&
        currentOwner.ownerVersion > 0
          ? { expectedOwnerVersion: currentOwner.ownerVersion }
          : {}),
      });
      onClose();
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const activeFirstPrompt =
    cachedPreview?.firstPrompt ?? selectedSession?.firstPrompt;
  const activeLastReply =
    cachedPreview?.lastReplyPreview ?? selectedSession?.lastReplyPreview;
  const activeTurnCount =
    cachedPreview?.turnCount ?? selectedSession?.turnCount;
  const isPreviewLoading = Boolean(
    selectedPreviewKey && previewLoadingKey === selectedPreviewKey && !cachedPreview,
  );

  return (
    <div
      className="plexus-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={msg.ownerModalTitle}
      data-testid="workflow-owner-rebind-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <form
        className="plexus-modal-card wf-owner-modal"
        onSubmit={(e) => void handleSubmit(e)}
      >
        {/* Top Header */}
        <div className="wf-owner-modal-head">
          <div className="wf-owner-modal-heading">
            <div className="wf-owner-modal-title-row">
              <Link2 size={15} style={{ color: "var(--plexus-accent)", flexShrink: 0 }} />
              <span>{msg.ownerModalTitle}</span>
            </div>
            <div className="wf-owner-modal-subtitle">{msg.ownerModalSubtitle}</div>
            {deduplicatedBridges.length > 0 ? (
              <div className="wf-owner-bridge-strip" data-testid="owner-bridge-strip" style={{ marginTop: 4 }}>
                {deduplicatedBridges.map((b) => {
                  const isOnline = b.onlineCount > 0;
                  const extraInstances =
                    isOnline && b.onlineCount > 1
                      ? ` · ${msg.ownerBridgeInstancesSuffix.replace("{count}", String(b.onlineCount))}`
                      : "";
                  return (
                    <span
                      key={b.hostKind}
                      className="plexus-badge"
                      data-status={isOnline ? "completed" : "stopped"}
                      title={b.bridgeIds.join(", ")}
                    >
                      <Radio size={10} />
                      <span>
                        {formatOwnerHostDisplay(b.hostKind)} ·{" "}
                        {isOnline ? msg.ownerBridgeOnline : msg.ownerBridgeOffline}
                        {extraInstances}
                      </span>
                    </span>
                  );
                })}
              </div>
            ) : null}
          </div>
          <button
            type="button"
            className="plexus-icon-btn"
            aria-label={msg.cancelBtn}
            disabled={submitting}
            onClick={onClose}
          >
            <X size={15} />
          </button>
        </div>

        {/* Search + Directory Scope + Harness Filter Toolbar */}
        <div className="wf-owner-toolbar">
          <div className="wf-owner-search-row">
            <div className="wf-owner-search-box">
              <Search size={13} className="wf-owner-search-icon" aria-hidden="true" />
              <input
                ref={searchInputRef}
                type="text"
                className="plexus-input wf-owner-search-input"
                aria-label={msg.ownerSearchPlaceholder}
                data-testid="owner-search-input"
                placeholder={msg.ownerSearchPlaceholder}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
              <span className="wf-owner-search-kbd" aria-hidden="true">
                Ctrl+F
              </span>
            </div>

            {workflowCwd ? (
              <div className="wf-owner-scope-segment" role="group" aria-label={msg.ownerDetailCwdLabel}>
                <button
                  type="button"
                  className={`wf-owner-scope-btn${dirScope === "all" && !selectedDirKey ? " is-active" : ""}`}
                  data-testid="owner-scope-all"
                  onClick={() => {
                    setDirScope("all");
                    setSelectedDirKey("");
                  }}
                >
                  {msg.ownerScopeAllDirs}
                </button>
                <button
                  type="button"
                  className={`wf-owner-scope-btn${dirScope === "current" ? " is-active" : ""}`}
                  data-testid="owner-scope-current"
                  onClick={() => {
                    setDirScope("current");
                    setSelectedDirKey("");
                  }}
                >
                  {msg.ownerScopeCurrentDir}
                </button>
              </div>
            ) : null}

            {directoryOptions.length > 0 ? (
              <select
                className="plexus-select wf-owner-dir-select"
                aria-label={msg.ownerDirectoryAllOption}
                data-testid="owner-dir-select"
                value={dirScope === "current" ? "" : selectedDirKey}
                onChange={(e) => {
                  const val = e.target.value;
                  setDirScope("all");
                  setSelectedDirKey(val);
                }}
              >
                <option value="">{msg.ownerDirectoryAllOption}</option>
                {directoryOptions.map((d) => (
                  <option key={d.key} value={d.key} title={d.cwd}>
                    {d.label} ({d.count})
                  </option>
                ))}
              </select>
            ) : null}

            {onLoadHostSessions ? (
              <button
                type="button"
                className="plexus-icon-btn"
                title={msg.ownerRefreshBtn}
                aria-label={msg.ownerRefreshBtn}
                disabled={loading}
                onClick={() => void fetchSessions()}
                data-testid="owner-refresh-sessions-btn"
              >
                <RefreshCw size={13} className={loading ? "plexus-spin" : undefined} />
              </button>
            ) : null}
          </div>

          <div className="wf-owner-harness-tabs" role="tablist" aria-label={msg.ownerHostLabel}>
            {harnessTabs.map((tab) => {
              const isActive = activeHostTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  className={`wf-owner-harness-tab${isActive ? " is-active" : ""}`}
                  data-testid={`owner-harness-tab-${tab.id}`}
                  onClick={() => setActiveHostTab(tab.id)}
                >
                  <span>{tab.label}</span>
                  <span className="wf-owner-harness-tab-count">{tab.count}</span>
                </button>
              );
            })}
          </div>

          {lastWakeupStatus &&
          (lastWakeupStatus.state === "target_missing" ||
            lastWakeupStatus.state === "dead_letter" ||
            lastWakeupStatus.state === "offline") ? (
            <div className="wf-owner-alert" data-testid="owner-modal-wakeup-warning">
              <AlertTriangle size={13} style={{ flexShrink: 0 }} />
              <span>{lastWakeupStatus.lastError || msg.ownerWakeupFailedHint}</span>
            </div>
          ) : null}

          {hostReadErrors.length > 0 ? (
            <div className="wf-owner-offline-hint" data-testid="owner-host-read-errors">
              <AlertTriangle size={12} style={{ flexShrink: 0, marginTop: 2 }} />
              <span>
                {hostReadErrors
                  .map((e) =>
                    msg.ownerHostReadErrorHint
                      .replace("{host}", e.host)
                      .replace("{error}", e.error),
                  )
                  .join(" · ")}
              </span>
            </div>
          ) : null}
        </div>

        {/* Main Master-Detail Split Body */}
        <div className="wf-owner-body">
          {/* Left Pane: Project-Grouped Left-Aligned Session List */}
          <div className="wf-owner-list-pane" data-testid="owner-session-list-pane">
            {loading && sessions.length === 0 ? (
              <div className="plexus-mono-muted" style={{ fontSize: 12 }}>
                {msg.ownerLoadingSessions}
              </div>
            ) : loadError ? (
              <div className="plexus-mono-muted" style={{ fontSize: 12, color: "var(--plexus-red)" }}>
                {loadError}
              </div>
            ) : projectGroups.length === 0 ? (
              <div className="plexus-mono-muted" style={{ fontSize: 12, lineHeight: 1.5 }}>
                {msg.ownerNoDiscoveredSessions}
              </div>
            ) : (
              projectGroups.map((group) => (
                <div key={group.key} className="wf-owner-project-group">
                  <div className="wf-owner-project-header" title={group.cwd}>
                    <div className="plexus-row-gap" style={{ gap: 6, minWidth: 0 }}>
                      <span className="plexus-row-title-ellipsis">{group.label}</span>
                      {group.isCurrentCwd ? (
                        <span className="plexus-badge" data-status="completed">
                          {msg.ownerSameCwdBadge}
                        </span>
                      ) : null}
                    </div>
                    <span className="wf-owner-project-count">
                      {group.items.length}
                      {msg.ownerCountUnit ? ` ${msg.ownerCountUnit}` : ""}
                    </span>
                  </div>
                  <div className="wf-owner-cards">
                    {group.items.map((sess) => {
                      const isSelected =
                        normalizeHarnessSlug(ownerHost) ===
                          (normalizeHarnessSlug(sess.hostKind) || sess.hostKind) &&
                        ownerSessionId.trim() === sess.sessionId;
                      const reach = resolveReachabilityLabel(sess);
                      const subParts: string[] = [
                        formatOwnerHostDisplay(sess.hostKind),
                        ...(sess.turnCount && sess.turnCount > 0
                          ? [msg.ownerTurnsUnit.replace("{count}", String(sess.turnCount))]
                          : []),
                        ...(sess.model ? [sess.model] : []),
                        reach.label,
                      ];
                      return (
                        <button
                          key={`${sess.hostKind}:${sess.sessionId}`}
                          type="button"
                          className={`wf-owner-session-row${isSelected ? " is-selected" : ""}`}
                          data-testid={`owner-session-option-${sess.hostKind}-${sess.sessionId}`}
                          onClick={() => handleSelectSession(sess)}
                        >
                          <div className="wf-owner-row-top">
                            <span className="wf-owner-row-title-wrap">
                              <span
                                className="wf-owner-host-tag"
                                title={formatOwnerHostDisplay(sess.hostKind)}
                              >
                                {shortHostGlyph(sess.hostKind)}
                              </span>
                              <span
                                className="wf-owner-row-title"
                                title={sess.title?.trim() || sess.sessionId}
                              >
                                {sess.title?.trim() || shortSessionId(sess.sessionId)}
                              </span>
                            </span>
                            {sess.updatedAt ? (
                              <span className="wf-owner-row-time">
                                {formatRelativeTime(sess.updatedAt, locale)}
                              </span>
                            ) : null}
                          </div>
                          <div className="wf-owner-row-sub" title={sess.cwd || sess.sessionId}>
                            <span
                              className="wf-wakeup-dot"
                              data-state={reach.dot}
                              aria-hidden="true"
                            />
                            <span className="plexus-row-title-ellipsis">
                              {subParts.join(" · ")}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))
            )}
          </div>

          {/* Right Pane: Selected Session Detail + On-Demand Preview + Handoff + Manual Drawer */}
          <div className="wf-owner-detail-pane" data-testid="owner-detail-pane">
            {selectedSession ? (
              <>
                <div className="wf-owner-detail-title">
                  {selectedSession.title?.trim() || shortSessionId(selectedSession.sessionId)}
                </div>

                <div className="wf-owner-meta-card">
                  <span className="wf-owner-meta-key">{msg.ownerDetailProjectLabel}</span>
                  <span className="wf-owner-meta-val">
                    {selectedSession.projectName?.trim() ||
                      projectNameFromCwd(selectedSession.cwd) ||
                      "—"}
                  </span>

                  <span className="wf-owner-meta-key">{msg.ownerDetailCwdLabel}</span>
                  <span className="wf-owner-meta-val plexus-mono-muted">
                    {selectedSession.cwd || "—"}
                  </span>

                  <span className="wf-owner-meta-key">{msg.ownerDetailHostLabel}</span>
                  <span className="wf-owner-meta-val">
                    {formatOwnerHostDisplay(selectedSession.hostKind)}
                  </span>

                  <span className="wf-owner-meta-key">{msg.ownerDetailReachabilityLabel}</span>
                  <span className="wf-owner-meta-val">
                    {(() => {
                      const reach = resolveReachabilityLabel(selectedSession);
                      return (
                        <>
                          <span className="wf-wakeup-dot" data-state={reach.dot} aria-hidden="true" />
                          <span>{reach.label}</span>
                        </>
                      );
                    })()}
                  </span>

                  <span className="wf-owner-meta-key">{msg.ownerDetailModelLabel}</span>
                  <span className="wf-owner-meta-val">
                    {[
                      selectedSession.model || "—",
                      ...(activeTurnCount && activeTurnCount > 0
                        ? [msg.ownerTurnsUnit.replace("{count}", String(activeTurnCount))]
                        : []),
                    ].join(" · ")}
                  </span>

                  <span className="wf-owner-meta-key">{msg.ownerDetailSafetyLabel}</span>
                  <span className="wf-owner-meta-val plexus-mono-muted">
                    {msg.ownerDetailSafetyValue}
                  </span>

                  <span className="wf-owner-meta-key">{msg.ownerDetailSessionIdLabel}</span>
                  <span className="wf-owner-meta-val plexus-mono-muted">
                    {selectedSession.sessionId}
                  </span>
                </div>

                {/* On-Demand Preview */}
                <div className="wf-owner-preview-section" data-testid="owner-preview-box">
                  <div className="wf-owner-preview-head">
                    <span>{msg.ownerPreviewFirstPrompt}</span>
                    <span className="plexus-mono-muted" style={{ fontSize: 11 }}>
                      {msg.ownerPreviewOnDemandTag}
                    </span>
                  </div>
                  <div className="wf-owner-preview-box">
                    {isPreviewLoading
                      ? msg.ownerPreviewLoading
                      : previewError
                        ? msg.ownerPreviewError.replace("{error}", previewError)
                        : activeFirstPrompt?.trim()
                          ? activeFirstPrompt.trim()
                          : msg.ownerPreviewUnavailable}
                  </div>
                  {activeLastReply?.trim() ? (
                    <>
                      <div className="wf-owner-preview-head" style={{ marginTop: 4 }}>
                        <span>{msg.ownerPreviewLastReply}</span>
                        {activeTurnCount && activeTurnCount > 0 ? (
                          <span className="plexus-mono-muted" style={{ fontSize: 11 }}>
                            {msg.ownerTurnsUnit.replace("{count}", String(activeTurnCount))}
                          </span>
                        ) : null}
                      </div>
                      <div className="wf-owner-preview-box">{activeLastReply.trim()}</div>
                    </>
                  ) : null}
                </div>
              </>
            ) : (
              <div className="plexus-mono-muted" style={{ fontSize: 12, lineHeight: 1.5 }}>
                {msg.ownerEmptyDetailHint}
              </div>
            )}

            {/* Display Label & Handoff Options */}
            <label className="wf-owner-field">
              <span>{msg.ownerLabelInput}</span>
              <input
                type="text"
                className="plexus-input"
                aria-label={msg.ownerLabelInput}
                data-testid="owner-label-input"
                maxLength={MAX_OWNER_LABEL_CHARS}
                placeholder={msg.ownerLabelPlaceholder}
                value={ownerLabel}
                onChange={(e) => setOwnerLabel(e.target.value.slice(0, MAX_OWNER_LABEL_CHARS))}
              />
            </label>

            {isSelectedHostOffline ? (
              <div className="wf-owner-offline-hint" data-testid="owner-offline-hint">
                <AlertTriangle size={12} style={{ flexShrink: 0, marginTop: 2 }} />
                <span>{msg.ownerOfflineQueueHint}</span>
              </div>
            ) : null}

            {!isPendingApproval ? (
              <div className="wf-owner-toggles">
                <label className="wf-owner-checkbox">
                  <input
                    type="checkbox"
                    checked={replayPending}
                    onChange={(e) => setReplayPending(e.target.checked)}
                    data-testid="owner-replay-pending-checkbox"
                  />
                  <span>{msg.ownerReplayPendingLabel}</span>
                </label>
                <label className="wf-owner-checkbox">
                  <input
                    type="checkbox"
                    checked={notifyNewOwner}
                    onChange={(e) => setNotifyNewOwner(e.target.checked)}
                    data-testid="owner-notify-checkbox"
                  />
                  <span>{msg.ownerNotifyNewLabel}</span>
                </label>
              </div>
            ) : null}

            {/* Collapsible Manual / Offline Target Drawer */}
            <details
              className="wf-owner-manual-details"
              data-testid="owner-manual-details"
              open={manualOpen}
              onToggle={(e) => setManualOpen((e.currentTarget as HTMLDetailsElement).open)}
            >
              <summary className="wf-owner-manual-summary">
                {manualOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                <span>{msg.ownerManualSectionTitle}</span>
              </summary>
              <div className="wf-owner-manual-section">
                <div className="wf-owner-manual-grid">
                  <label className="wf-owner-field">
                    <span>{msg.ownerHostLabel}</span>
                    <select
                      className="plexus-select"
                      aria-label={msg.ownerHostLabel}
                      data-testid="owner-host-select"
                      value={KNOWN_OWNER_HOSTS.includes(ownerHost) ? ownerHost : "unknown"}
                      onChange={(e) => setOwnerHost(e.target.value as OwnerHostKind)}
                    >
                      {KNOWN_OWNER_HOSTS.map((h) => (
                        <option key={h} value={h}>
                          {formatOwnerHostDisplay(h)} ({h})
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="wf-owner-field">
                    <span>{msg.ownerSessionIdLabel}</span>
                    <input
                      type="text"
                      className="plexus-input"
                      aria-label={msg.ownerSessionIdLabel}
                      data-testid="owner-session-id-input"
                      placeholder={msg.ownerSessionIdPlaceholder}
                      value={ownerSessionId}
                      onChange={(e) => setOwnerSessionId(e.target.value)}
                    />
                  </label>
                </div>
              </div>
            </details>

            {submitError ? (
              <div
                className="wf-owner-alert"
                style={{ borderColor: "var(--plexus-red)" }}
                data-testid="owner-submit-error"
              >
                <AlertTriangle size={13} style={{ flexShrink: 0 }} />
                <span>{submitError}</span>
              </div>
            ) : null}
          </div>
        </div>

        {/* Footer Actions */}
        <div className="wf-owner-footer">
          <span className="wf-owner-footer-hint">{msg.ownerSelectedHint}</span>
          <div className="plexus-row-gap" style={{ gap: 8 }}>
            <button
              type="button"
              className="plexus-btn-secondary"
              disabled={submitting}
              onClick={onClose}
            >
              {msg.cancelBtn}
            </button>
            <button
              type="submit"
              className="plexus-btn-primary"
              disabled={submitting || !ownerHost.trim() || !ownerSessionId.trim()}
              data-testid="owner-confirm-btn"
            >
              {submitting ? msg.ownerSavingBtn : msg.ownerConfirmBtn}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
