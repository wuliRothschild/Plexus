import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  HostBridgeSummary,
  HostSessionDescriptor,
  HostSessionPreviewResponse,
  HostSessionsHostMeta,
} from "@plexus/protocol";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  Radio,
  RefreshCw,
  Search,
} from "lucide-react";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";
import { ModalShell } from "../layout/ModalShell.js";
import {
  PREFERRED_HOST_ORDER,
  formatOwnerHostDisplay,
  formatRelativeTime,
  normalizeCwdForMatch,
  normalizeHarnessSlug,
  projectNameFromCwd,
  shortHostGlyph,
  shortSessionId,
  type HostSessionsQueryOptions,
  type HostSessionsResponse,
} from "./host-display.js";

export function hostSessionKey(hostKind: string, sessionId: string): string {
  return `${normalizeHarnessSlug(hostKind) || hostKind.toLowerCase()}::${sessionId}`;
}

export interface HostSessionPickerDetailContext {
  focusedSession?: HostSessionDescriptor;
  cachedPreview?: HostSessionPreviewResponse;
  onlineBridgeHosts: ReadonlySet<string>;
  sessions: readonly HostSessionDescriptor[];
  loading: boolean;
  loadError?: string;
}

export interface HostSessionPickerModalProps {
  open: boolean;
  onClose: () => void;
  ariaLabel: string;
  testId?: string;
  icon?: React.ReactNode;
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  headerBadge?: React.ReactNode;
  /** Optional banner or form section rendered above the filter toolbar (e.g. Group create fields). */
  topSection?: React.ReactNode;
  /** Optional extra alert rendered inside toolbar (e.g. Workflow wakeup warning). */
  toolbarAlert?: React.ReactNode;
  selectionMode: "single" | "multiple";
  originScope?: "all" | "native";
  defaultCwd?: string;
  registeredHarnesses?: readonly string[];
  /** Controlled single-selection identity (hostKind + sessionId) for `selectionMode="single"`. */
  selectedSingle?: { hostKind: string; sessionId: string };
  /** Controlled multi-selection keys (`hostSessionKey(hostKind, sessionId)`) for `selectionMode="multiple"`. */
  selectedKeys?: ReadonlySet<string>;
  /** Mark rows disabled (e.g. already added to Group). */
  isItemDisabled?: (sess: HostSessionDescriptor) => boolean;
  disabledBadgeLabel?: string;
  onSelectSingle?: (sess: HostSessionDescriptor) => void;
  onToggleMultiple?: (sess: HostSessionDescriptor) => void;
  onLoadHostSessions?: (opts?: HostSessionsQueryOptions) => Promise<HostSessionsResponse>;
  onLoadHostSessionPreview?: (
    hostKind: string,
    sessionId: string,
  ) => Promise<HostSessionPreviewResponse>;
  /** Extra mode-specific controls rendered in the right detail pane below metadata/preview. */
  renderDetailFooter?: (ctx: HostSessionPickerDetailContext) => React.ReactNode;
  footerHint?: React.ReactNode;
  confirmLabel: string;
  confirmBusyLabel?: string;
  confirmDisabled?: boolean;
  confirmTestId?: string;
  submitting?: boolean;
  submitError?: string;
  onSubmit: (e: React.FormEvent<HTMLFormElement>) => void;
  /** Optional callback notified whenever a load finishes (e.g. to open manual drawer when empty). */
  onSessionsLoaded?: (res: HostSessionsResponse) => void;
  onSessionsLoadError?: (error: string) => void;
}

/**
 * Unified wide two-column Master-Detail Host Session Picker built on `<ModalShell>`.
 * Powers Workflow Lead Rebind (`selectionMode="single"`, `originScope="all"`),
 * Group Native Session Picker (`selectionMode="multiple"`, `originScope="native"`),
 * and Bridge Attach (`selectionMode="single"`), with collapsible project folders in
 * "All Directories" view and silent live refresh on `hostBridgeRevision`.
 */
export function HostSessionPickerModal({
  open,
  onClose,
  ariaLabel,
  testId,
  icon,
  title,
  subtitle,
  headerBadge,
  topSection,
  toolbarAlert,
  selectionMode,
  originScope = "all",
  defaultCwd,
  registeredHarnesses = [],
  selectedSingle,
  selectedKeys,
  isItemDisabled,
  disabledBadgeLabel,
  onSelectSingle,
  onToggleMultiple,
  onLoadHostSessions,
  onLoadHostSessionPreview,
  renderDetailFooter,
  footerHint,
  confirmLabel,
  confirmBusyLabel,
  confirmDisabled = false,
  confirmTestId,
  submitting = false,
  submitError,
  onSubmit,
  onSessionsLoaded,
  onSessionsLoadError,
}: HostSessionPickerModalProps) {
  const locale = usePlexusStore((s) => s.locale);
  const hostBridgeRevision = usePlexusStore((s) => s.hostBridgeRevision);
  const msg = getMessages(locale).workflow;

  const [sessions, setSessions] = useState<HostSessionDescriptor[]>([]);
  const [bridges, setBridges] = useState<HostBridgeSummary[]>([]);
  const [hostMeta, setHostMeta] = useState<Record<string, HostSessionsHostMeta>>({});
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | undefined>();

  // Filter & collapsible folder state
  const [searchQuery, setSearchQuery] = useState("");
  const [dirScope, setDirScope] = useState<"all" | "current">("all");
  const [selectedDirKey, setSelectedDirKey] = useState<string>("");
  const [activeHostTab, setActiveHostTab] = useState<string>("all");
  const [folderOverrides, setFolderOverrides] = useState<Record<string, boolean>>({});
  const [focusedKey, setFocusedKey] = useState<string | undefined>();

  // On-demand read-only preview cache separating immutable text content from per-revision reachability.
  const [previewCache, setPreviewCache] = useState<
    Record<string, { data: HostSessionPreviewResponse; bridgeRevision: number }>
  >({});
  const [previewLoadingKey, setPreviewLoadingKey] = useState<string | undefined>();
  const [previewError, setPreviewError] = useState<string | undefined>();
  const listReqIdRef = useRef(0);
  const previewReqIdRef = useRef(0);
  const wasOpenRef = useRef(false);
  const lastBridgeRevRef = useRef(hostBridgeRevision);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const onLoadHostSessionsRef = useRef(onLoadHostSessions);
  onLoadHostSessionsRef.current = onLoadHostSessions;
  const onLoadHostSessionPreviewRef = useRef(onLoadHostSessionPreview);
  onLoadHostSessionPreviewRef.current = onLoadHostSessionPreview;
  const onSessionsLoadedRef = useRef(onSessionsLoaded);
  onSessionsLoadedRef.current = onSessionsLoaded;
  const onSessionsLoadErrorRef = useRef(onSessionsLoadError);
  onSessionsLoadErrorRef.current = onSessionsLoadError;

  const fetchSessions = useCallback(
    async (opts?: { silent?: boolean }) => {
      const loader = onLoadHostSessionsRef.current;
      if (!loader) return;
      const reqId = ++listReqIdRef.current;
      if (!opts?.silent) {
        setLoading(true);
        setLoadError(undefined);
      }
      try {
        const res = await loader({
          ...(defaultCwd ? { cwd: defaultCwd } : {}),
          cwdScope: "all",
          originScope,
          includeNative: true,
        });
        if (listReqIdRef.current !== reqId) return;
        const list = Array.isArray(res.sessions) ? res.sessions : [];
        setSessions(list);
        setBridges(Array.isArray(res.bridges) ? res.bridges : []);
        setHostMeta(res.hostMeta ?? {});
        onSessionsLoadedRef.current?.(res);
      } catch (err) {
        if (listReqIdRef.current !== reqId) return;
        const errText = err instanceof Error ? err.message : String(err);
        if (!opts?.silent) {
          setLoadError(errText);
          onSessionsLoadErrorRef.current?.(errText);
        }
      } finally {
        // Always clear `loading` when the latest authoritative request finishes, even if
        // triggered by a silent live bridge refresh that superseded an initial load.
        if (listReqIdRef.current === reqId) {
          setLoading(false);
        }
      }
    },
    [defaultCwd, originScope],
  );

  // Initialize filter/folder state strictly on closed -> open transition so silent bridge
  // refreshes and parent re-renders NEVER wipe search, folder overrides, or user drafts.
  useEffect(() => {
    const wasOpen = wasOpenRef.current;
    wasOpenRef.current = open;
    if (!open) {
      listReqIdRef.current += 1;
      previewReqIdRef.current += 1;
      return;
    }
    if (!wasOpen) {
      setSearchQuery("");
      setDirScope("all");
      setSelectedDirKey("");
      setActiveHostTab("all");
      setFolderOverrides({});
      setFocusedKey(
        selectedSingle?.hostKind && selectedSingle.sessionId
          ? hostSessionKey(selectedSingle.hostKind, selectedSingle.sessionId)
          : undefined,
      );
      setPreviewError(undefined);
      lastBridgeRevRef.current = hostBridgeRevision;
      void fetchSessions({ silent: false });
    }
  }, [open, selectedSingle?.hostKind, selectedSingle?.sessionId, hostBridgeRevision, fetchSessions]);

  // Silent live refresh when a host bridge registers, updates catalog, or expires while modal is open.
  useEffect(() => {
    if (!open) {
      lastBridgeRevRef.current = hostBridgeRevision;
      return;
    }
    if (hostBridgeRevision !== lastBridgeRevRef.current) {
      lastBridgeRevRef.current = hostBridgeRevision;
      void fetchSessions({ silent: true });
    }
  }, [open, hostBridgeRevision, fetchSessions]);

  // Bind Ctrl+F / Cmd+F inside the open modal to focus search input.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open]);

  const normDefaultCwd = normalizeCwdForMatch(defaultCwd);

  // Deduplicate bridges by hostKind so a single host never displays duplicate pills.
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

  // Step 1: Search filter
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

  // Directory dropdown options derived from query-filtered sessions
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
      const aMatch = normDefaultCwd && a.key === normDefaultCwd ? 1 : 0;
      const bMatch = normDefaultCwd && b.key === normDefaultCwd ? 1 : 0;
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
  }, [queryFilteredSessions, normDefaultCwd]);

  // Step 2: Directory filter
  const dirFilteredSessions = useMemo(() => {
    if (dirScope === "current" && normDefaultCwd) {
      return queryFilteredSessions.filter((s) => normalizeCwdForMatch(s.cwd) === normDefaultCwd);
    }
    if (selectedDirKey) {
      return queryFilteredSessions.filter(
        (s) => normalizeCwdForMatch(s.cwd) === selectedDirKey,
      );
    }
    return queryFilteredSessions;
  }, [queryFilteredSessions, dirScope, normDefaultCwd, selectedDirKey]);

  // Harness tabs & counts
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
      if (originScope === "native" && hk === "plexus") continue;
      hostSet.add(hk);
    }
    for (const hk of Object.keys(hostMeta)) {
      const slug = normalizeHarnessSlug(hk);
      if (slug && (hostMeta[hk]?.readError || (counts.get(slug) ?? 0) > 0)) {
        if (originScope === "native" && slug === "plexus") continue;
        hostSet.add(slug);
      }
    }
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
    originScope,
    msg.ownerFilterAll,
  ]);

  // Step 3: Harness filter
  const visibleSessions = useMemo(() => {
    if (activeHostTab === "all") return dirFilteredSessions;
    return dirFilteredSessions.filter(
      (s) => (normalizeHarnessSlug(s.hostKind) || s.hostKind) === activeHostTab,
    );
  }, [dirFilteredSessions, activeHostTab]);

  // Step 4: Group visible sessions by project directory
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
          isCurrentCwd: Boolean(normDefaultCwd && normCwd === normDefaultCwd),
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
  }, [visibleSessions, normDefaultCwd, msg.ownerOtherDirectoryGroup]);

  // Collapsible folder logic:
  // - When searching or filtering to a single directory -> auto-expand all matching folders.
  // - In "All Directories" view -> expand only `defaultCwd` match (or first/newest folder if none matches),
  //   collapse all others, respecting manual `folderOverrides`.
  const autoExpandAll = Boolean(searchQuery.trim() || dirScope === "current" || selectedDirKey);
  const hasAnyCurrentCwdGroup = useMemo(
    () => projectGroups.some((g) => g.isCurrentCwd),
    [projectGroups],
  );

  const isFolderExpanded = useCallback(
    (group: { key: string; isCurrentCwd: boolean }, idx: number): boolean => {
      const override = folderOverrides[group.key];
      if (override !== undefined) return override;
      if (autoExpandAll || projectGroups.length <= 1) return true;
      if (hasAnyCurrentCwdGroup) return group.isCurrentCwd;
      return idx === 0;
    },
    [folderOverrides, autoExpandAll, projectGroups.length, hasAnyCurrentCwdGroup],
  );

  const anyFolderCollapsed = useMemo(
    () => projectGroups.some((g, idx) => !isFolderExpanded(g, idx)),
    [projectGroups, isFolderExpanded],
  );

  const toggleAllFolders = () => {
    const nextExpanded = anyFolderCollapsed;
    setFolderOverrides((prev) => {
      const next = { ...prev };
      for (const g of projectGroups) {
        next[g.key] = nextExpanded;
      }
      return next;
    });
  };

  const toggleFolder = (key: string, currentExpanded: boolean) => {
    setFolderOverrides((prev) => ({ ...prev, [key]: !currentExpanded }));
  };

  // Determine the focused session shown in the right detail pane
  const focusedSession = useMemo(() => {
    if (selectionMode === "single" && selectedSingle?.sessionId.trim()) {
      const targetKey = hostSessionKey(selectedSingle.hostKind, selectedSingle.sessionId.trim());
      const found = sessions.find((s) => hostSessionKey(s.hostKind, s.sessionId) === targetKey);
      if (found) return found;
    }
    if (focusedKey) {
      const found = sessions.find((s) => hostSessionKey(s.hostKind, s.sessionId) === focusedKey);
      if (found) return found;
    }
    return undefined;
  }, [selectionMode, selectedSingle, focusedKey, sessions]);

  const focusedPreviewKey = focusedSession
    ? `${focusedSession.hostKind}:${focusedSession.sessionId}`
    : undefined;
  const cachedPreviewEntry = focusedPreviewKey ? previewCache[focusedPreviewKey] : undefined;
  // Expose immutable preview content immediately, while suppressing stale reachability from older bridge revisions.
  const cachedPreview: HostSessionPreviewResponse | undefined = useMemo(() => {
    if (!cachedPreviewEntry) return undefined;
    if (cachedPreviewEntry.bridgeRevision === hostBridgeRevision) {
      return cachedPreviewEntry.data;
    }
    const { reachability: _staleReach, bridgeOnline: _staleOnline, ...contentOnly } =
      cachedPreviewEntry.data;
    return contentOnly;
  }, [cachedPreviewEntry, hostBridgeRevision]);

  // On-demand read-only preview fetch: preserves cached prompt/reply text across silent refreshes
  // while re-confirming live reachability whenever `hostBridgeRevision` advances.
  useEffect(() => {
    const loader = onLoadHostSessionPreviewRef.current;
    if (!open || !focusedSession || !loader || !focusedPreviewKey) return;
    const existingEntry = previewCache[focusedPreviewKey];
    if (existingEntry && existingEntry.bridgeRevision === hostBridgeRevision) {
      return;
    }
    const reqId = ++previewReqIdRef.current;
    const capturedBridgeRev = hostBridgeRevision;
    if (!existingEntry) {
      setPreviewLoadingKey(focusedPreviewKey);
    }
    setPreviewError(undefined);
    void loader(focusedSession.hostKind, focusedSession.sessionId)
      .then((res) => {
        if (previewReqIdRef.current !== reqId) return;
        setPreviewCache((prev) => {
          const prevData = prev[focusedPreviewKey]?.data;
          const prevContent = prevData
            ? (({ reachability: _oldReach, bridgeOnline: _oldOnline, ...rest }) => rest)(prevData)
            : undefined;
          return {
            ...prev,
            [focusedPreviewKey]: {
              bridgeRevision: capturedBridgeRev,
              data: {
                ...prevContent,
                ...res,
                firstPrompt: res.firstPrompt ?? prevContent?.firstPrompt,
                lastReplyPreview: res.lastReplyPreview ?? prevContent?.lastReplyPreview,
              },
            },
          };
        });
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
  }, [open, focusedSession, focusedPreviewKey, previewCache, hostBridgeRevision]);

  const hostReadErrors = useMemo(() => {
    const errs: Array<{ host: string; error: string }> = [];
    for (const [hk, meta] of Object.entries(hostMeta)) {
      if (meta?.readError) {
        errs.push({ host: formatOwnerHostDisplay(hk), error: meta.readError });
      }
    }
    return errs;
  }, [hostMeta]);

  const resolveReachabilityLabel = (sess: HostSessionDescriptor): { label: string; dot: string } => {
    const key = `${sess.hostKind}:${sess.sessionId}`;
    const entry = previewCache[key];
    // ONLY trust cached preview reachability when confirmed at the current `hostBridgeRevision`.
    const previewReach =
      entry && entry.bridgeRevision === hostBridgeRevision ? entry.data.reachability : undefined;
    const r = previewReach ?? sess.reachability;
    if (r === "bridge_confirmed" || sess.hostKind === "plexus") {
      return { label: msg.ownerReachabilityConfirmed, dot: "delivered" };
    }
    if (r === "native_unverified" || sess.hostOnline) {
      return { label: msg.ownerReachabilityUnverified, dot: "retrying" };
    }
    return { label: msg.ownerReachabilityOffline, dot: "offline" };
  };

  const handleRowClick = (sess: HostSessionDescriptor) => {
    const key = hostSessionKey(sess.hostKind, sess.sessionId);
    setFocusedKey(key);
    setPreviewError(undefined);
    if (isItemDisabled?.(sess)) return;
    if (selectionMode === "single") {
      onSelectSingle?.(sess);
    } else {
      onToggleMultiple?.(sess);
    }
  };

  const activeFirstPrompt = cachedPreview?.firstPrompt ?? focusedSession?.firstPrompt;
  const activeLastReply = cachedPreview?.lastReplyPreview ?? focusedSession?.lastReplyPreview;
  const activeTurnCount = cachedPreview?.turnCount ?? focusedSession?.turnCount;
  const isPreviewLoading = Boolean(
    focusedPreviewKey && previewLoadingKey === focusedPreviewKey && !cachedPreview,
  );

  const bridgeStrip =
    deduplicatedBridges.length > 0 ? (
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
    ) : null;

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      ariaLabel={ariaLabel}
      testId={testId}
      size="xl"
      busy={submitting}
      icon={icon}
      title={title}
      subtitle={subtitle}
      headerBadge={headerBadge}
      headerExtra={bridgeStrip}
      closeLabel={msg.cancelBtn}
      flushBody
      onSubmit={onSubmit}
      cardClassName="plexus-host-picker-modal"
      footer={
        <>
          <span className="plexus-picker-footer-hint">{footerHint ?? msg.ownerSelectedHint}</span>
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
              disabled={submitting || confirmDisabled}
              data-testid={confirmTestId}
            >
              {submitting ? (confirmBusyLabel ?? msg.ownerSavingBtn) : confirmLabel}
            </button>
          </div>
        </>
      }
    >
      {topSection ? <div className="plexus-picker-top-section">{topSection}</div> : null}

      {/* Search + Directory Scope + Expand/Collapse All + Harness Filter Toolbar */}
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

          {defaultCwd ? (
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

          {projectGroups.length > 1 ? (
            <button
              type="button"
              className="plexus-btn-xs plexus-picker-fold-all-btn"
              data-testid="picker-toggle-all-folders-btn"
              onClick={toggleAllFolders}
            >
              {anyFolderCollapsed ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              <span>
                {anyFolderCollapsed ? msg.ownerExpandAllFolders : msg.ownerCollapseAllFolders}
              </span>
            </button>
          ) : null}

          {onLoadHostSessions ? (
            <button
              type="button"
              className="plexus-icon-btn"
              title={msg.ownerRefreshBtn}
              aria-label={msg.ownerRefreshBtn}
              disabled={loading}
              onClick={() => void fetchSessions({ silent: false })}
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

        {toolbarAlert}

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
        {/* Left Pane: Collapsible Project-Grouped Session List */}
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
            projectGroups.map((group, idx) => {
              const expanded = isFolderExpanded(group, idx);
              return (
                <div
                  key={group.key}
                  className="wf-owner-project-group"
                  data-testid={`picker-folder-${group.key}`}
                >
                  <button
                    type="button"
                    className="wf-owner-project-header is-collapsible"
                    aria-expanded={expanded}
                    data-testid={`picker-folder-toggle-${group.key}`}
                    title={group.cwd ?? group.label}
                    onClick={() => toggleFolder(group.key, expanded)}
                  >
                    <div className="plexus-row-gap" style={{ gap: 6, minWidth: 0 }}>
                      {expanded ? (
                        <ChevronDown size={13} style={{ flexShrink: 0 }} />
                      ) : (
                        <ChevronRight size={13} style={{ flexShrink: 0 }} />
                      )}
                      {expanded ? (
                        <FolderOpen size={13} style={{ flexShrink: 0, color: "var(--plexus-accent)" }} />
                      ) : (
                        <Folder size={13} style={{ flexShrink: 0, color: "var(--plexus-muted)" }} />
                      )}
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
                  </button>

                  {expanded ? (
                    <div className="wf-owner-cards">
                      {group.items.map((sess) => {
                        const key = hostSessionKey(sess.hostKind, sess.sessionId);
                        const disabled = Boolean(isItemDisabled?.(sess));
                        const isSelected =
                          selectionMode === "single"
                            ? Boolean(
                                selectedSingle &&
                                  hostSessionKey(selectedSingle.hostKind, selectedSingle.sessionId.trim()) ===
                                    key,
                              )
                            : Boolean(selectedKeys?.has(key));
                        const isFocused = focusedKey === key;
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
                            key={key}
                            type="button"
                            className={`wf-owner-session-row${isSelected ? " is-selected" : ""}${isFocused ? " is-focused" : ""}${disabled ? " is-disabled" : ""}`}
                            data-selected={isSelected ? "true" : "false"}
                            data-disabled={disabled ? "true" : "false"}
                            data-testid={`owner-session-option-${sess.hostKind}-${sess.sessionId}`}
                            onClick={() => handleRowClick(sess)}
                          >
                            <div className="wf-owner-row-top">
                              <span className="wf-owner-row-title-wrap">
                                {selectionMode === "multiple" ? (
                                  <span
                                    className="plexus-picker-checkbox"
                                    data-checked={isSelected || disabled ? "true" : "false"}
                                    aria-hidden="true"
                                  >
                                    {isSelected || disabled ? <Check size={10} /> : null}
                                  </span>
                                ) : null}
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
                                {disabled && disabledBadgeLabel ? (
                                  <span className="plexus-badge">{disabledBadgeLabel}</span>
                                ) : null}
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
                  ) : null}
                </div>
              );
            })
          )}
        </div>

        {/* Right Pane: Focused Session Detail + On-Demand Preview + Mode-Specific Footer */}
        <div className="wf-owner-detail-pane" data-testid="owner-detail-pane">
          {focusedSession ? (
            <>
              <div className="wf-owner-detail-title">
                {focusedSession.title?.trim() || shortSessionId(focusedSession.sessionId)}
              </div>

              <div className="wf-owner-meta-card">
                <span className="wf-owner-meta-key">{msg.ownerDetailProjectLabel}</span>
                <span className="wf-owner-meta-val">
                  {focusedSession.projectName?.trim() ||
                    projectNameFromCwd(focusedSession.cwd) ||
                    "—"}
                </span>

                <span className="wf-owner-meta-key">{msg.ownerDetailCwdLabel}</span>
                <span className="wf-owner-meta-val plexus-mono-muted">
                  {focusedSession.cwd || "—"}
                </span>

                <span className="wf-owner-meta-key">{msg.ownerDetailHostLabel}</span>
                <span className="wf-owner-meta-val">
                  {formatOwnerHostDisplay(focusedSession.hostKind)}
                </span>

                <span className="wf-owner-meta-key">{msg.ownerDetailReachabilityLabel}</span>
                <span className="wf-owner-meta-val">
                  {(() => {
                    const reach = resolveReachabilityLabel(focusedSession);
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
                    focusedSession.model || "—",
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
                  {focusedSession.sessionId}
                </span>
              </div>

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

          {renderDetailFooter?.({
            focusedSession,
            cachedPreview,
            onlineBridgeHosts,
            sessions,
            loading,
            loadError,
          })}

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
    </ModalShell>
  );
}
