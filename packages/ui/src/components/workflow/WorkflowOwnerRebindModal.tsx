import React, { useCallback, useEffect, useMemo, useState } from "react";
import type {
  HostBridgeSummary,
  HostSessionDescriptor,
  OwnerHostKind,
  RebindWorkflowOwnerRequest,
  WakeupStatusSummary,
  WorkflowOwnerView,
} from "@plexus/protocol";
import { RefreshCw, Radio, Link2, AlertTriangle, X } from "lucide-react";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";

const KNOWN_OWNER_HOSTS: OwnerHostKind[] = [
  "kettu",
  "antigravity",
  "plexus",
  "codex",
  "claude",
  "dsh",
  "zcode",
  "kimi-code",
  "opencode",
  "unknown",
];

function normalizeCwdForMatch(cwd?: string): string {
  if (!cwd) return "";
  return cwd.trim().replace(/[\\/]+$/, "").toLowerCase();
}

export function formatOwnerHostDisplay(hostKind?: string): string {
  if (!hostKind) return "—";
  switch (hostKind.toLowerCase()) {
    case "kettu":
      return "Kettu";
    case "antigravity":
      return "Antigravity";
    case "plexus":
      return "Plexus";
    case "codex":
      return "Codex";
    case "claude":
    case "claude-code":
      return "Claude Code";
    case "dsh":
      return "DeepSeek Harness";
    case "zcode":
      return "ZCode";
    case "kimi-code":
      return "Kimi Code";
    case "opencode":
      return "OpenCode";
    default:
      return hostKind;
  }
}

export function shortSessionId(sessionId?: string): string {
  if (!sessionId) return "";
  const trimmed = sessionId.trim();
  if (trimmed.length <= 14) return trimmed;
  return `${trimmed.slice(0, 8)}…${trimmed.slice(-4)}`;
}

export interface WorkflowOwnerRebindModalProps {
  open: boolean;
  currentOwner?: WorkflowOwnerView;
  lastWakeupStatus?: WakeupStatusSummary;
  workflowCwd?: string;
  isPendingApproval?: boolean;
  onLoadHostSessions?: (opts?: {
    host?: string;
    cwd?: string;
  }) => Promise<{ sessions: HostSessionDescriptor[]; bridges: HostBridgeSummary[] }>;
  onConfirm: (req: RebindWorkflowOwnerRequest) => Promise<void> | void;
  onClose: () => void;
}

/**
 * Unified Lead Session selector & hot-rebinding modal used across both active/paused workflow
 * runs and unlaunched pending approvals. Groups live host sessions by host (pinning matching
 * `cwd` sessions to the top) and supports manual offline binding without blocking submission.
 */
export function WorkflowOwnerRebindModal({
  open,
  currentOwner,
  lastWakeupStatus,
  workflowCwd,
  isPendingApproval = false,
  onLoadHostSessions,
  onConfirm,
  onClose,
}: WorkflowOwnerRebindModalProps) {
  const locale = usePlexusStore((s) => s.locale);
  const msg = getMessages(locale).workflow;

  const [sessions, setSessions] = useState<HostSessionDescriptor[]>([]);
  const [bridges, setBridges] = useState<HostBridgeSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | undefined>();

  const [ownerHost, setOwnerHost] = useState<OwnerHostKind>(currentOwner?.host ?? "kettu");
  const [ownerSessionId, setOwnerSessionId] = useState<string>(currentOwner?.sessionId ?? "");
  const [ownerLabel, setOwnerLabel] = useState<string>(currentOwner?.label ?? "");
  const [notifyNewOwner, setNotifyNewOwner] = useState<boolean>(false);
  const [replayPending, setReplayPending] = useState<boolean>(true);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [submitError, setSubmitError] = useState<string | undefined>();

  const fetchSessions = useCallback(async () => {
    if (!onLoadHostSessions) return;
    setLoading(true);
    setLoadError(undefined);
    try {
      const res = await onLoadHostSessions(workflowCwd ? { cwd: workflowCwd } : undefined);
      setSessions(Array.isArray(res.sessions) ? res.sessions : []);
      setBridges(Array.isArray(res.bridges) ? res.bridges : []);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [onLoadHostSessions, workflowCwd]);

  useEffect(() => {
    if (!open) return;
    setOwnerHost(currentOwner?.host ?? "kettu");
    setOwnerSessionId(currentOwner?.sessionId ?? "");
    setOwnerLabel(currentOwner?.label ?? "");
    setNotifyNewOwner(false);
    setReplayPending(true);
    setSubmitError(undefined);
    void fetchSessions();
  }, [open, currentOwner?.host, currentOwner?.sessionId, currentOwner?.label, fetchSessions]);

  const normWfCwd = normalizeCwdForMatch(workflowCwd);

  const groupedSessions = useMemo(() => {
    const groups = new Map<string, HostSessionDescriptor[]>();
    for (const s of sessions) {
      const key = s.hostKind || "custom";
      const list = groups.get(key) ?? [];
      list.push(s);
      groups.set(key, list);
    }
    for (const [key, list] of groups.entries()) {
      list.sort((a, b) => {
        const aMatch = normWfCwd && normalizeCwdForMatch(a.cwd) === normWfCwd ? 1 : 0;
        const bMatch = normWfCwd && normalizeCwdForMatch(b.cwd) === normWfCwd ? 1 : 0;
        if (aMatch !== bMatch) return bMatch - aMatch;
        return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
      });
      groups.set(key, list);
    }
    return [...groups.entries()].sort((a, b) => {
      const aHasMatch = a[1].some((s) => normWfCwd && normalizeCwdForMatch(s.cwd) === normWfCwd);
      const bHasMatch = b[1].some((s) => normWfCwd && normalizeCwdForMatch(s.cwd) === normWfCwd);
      if (aHasMatch !== bHasMatch) return aHasMatch ? -1 : 1;
      return a[0].localeCompare(b[0]);
    });
  }, [sessions, normWfCwd]);

  const onlineBridgeHosts = useMemo(() => {
    const set = new Set<string>();
    for (const b of bridges) {
      if (b.status === "online") set.add(b.hostKind.toLowerCase());
    }
    return set;
  }, [bridges]);

  const selectedHostNormalized = ownerHost.trim().toLowerCase();
  const isSelectedHostOffline =
    selectedHostNormalized.length > 0 &&
    selectedHostNormalized !== "plexus" &&
    bridges.length >= 0 &&
    !onlineBridgeHosts.has(selectedHostNormalized);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanSessionId = ownerSessionId.trim();
    if (!ownerHost || !cleanSessionId) {
      setSubmitError(msg.ownerSessionRequiredError);
      return;
    }
    setSubmitting(true);
    setSubmitError(undefined);
    try {
      await onConfirm({
        ownerHost,
        ownerSessionId: cleanSessionId,
        ...(ownerLabel.trim() ? { ownerLabel: ownerLabel.trim() } : {}),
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
        <div className="plexus-row-between">
          <div className="plexus-row-gap" style={{ gap: 6 }}>
            <Link2 size={15} style={{ color: "var(--plexus-accent)" }} />
            <strong>{msg.ownerModalTitle}</strong>
          </div>
          <div className="plexus-row-gap" style={{ gap: 6 }}>
            {onLoadHostSessions ? (
              <button
                type="button"
                className="plexus-btn-xs"
                disabled={loading}
                onClick={() => void fetchSessions()}
                data-testid="owner-refresh-sessions-btn"
              >
                <RefreshCw size={11} className={loading ? "plexus-spin" : undefined} />
                <span>{msg.ownerRefreshBtn}</span>
              </button>
            ) : null}
            <button
              type="button"
              className="plexus-icon-btn"
              aria-label={msg.cancelBtn}
              disabled={submitting}
              onClick={onClose}
            >
              <X size={14} />
            </button>
          </div>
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

        {bridges.length > 0 ? (
          <div className="wf-owner-bridge-strip" data-testid="owner-bridge-strip">
            {bridges.map((b) => {
              const isOnline = b.status === "online";
              return (
                <span
                  key={b.bridgeId}
                  className="plexus-badge"
                  data-status={isOnline ? "completed" : "stopped"}
                >
                  <Radio size={10} />
                  <span>
                    {formatOwnerHostDisplay(b.hostKind)} ·{" "}
                    {isOnline ? msg.ownerBridgeOnline : msg.ownerBridgeOffline}
                  </span>
                </span>
              );
            })}
          </div>
        ) : null}

        <div className="wf-owner-session-list">
          <div className="plexus-section-label">{msg.ownerDiscoveredSessionsLabel}</div>
          {loading && sessions.length === 0 ? (
            <div className="plexus-mono-muted" style={{ fontSize: 12 }}>
              {msg.ownerLoadingSessions}
            </div>
          ) : loadError ? (
            <div className="plexus-mono-muted" style={{ fontSize: 12, color: "var(--plexus-red)" }}>
              {loadError}
            </div>
          ) : groupedSessions.length === 0 ? (
            <div className="plexus-mono-muted" style={{ fontSize: 12 }}>
              {msg.ownerNoDiscoveredSessions}
            </div>
          ) : (
            groupedSessions.map(([hostKey, hostSessions]) => (
              <div key={hostKey} className="wf-owner-host-group">
                <div className="wf-owner-host-group-title">
                  <span>{formatOwnerHostDisplay(hostKey)}</span>
                  <span className="plexus-badge">{hostSessions.length}</span>
                </div>
                <div className="wf-owner-cards">
                  {hostSessions.map((sess) => {
                    const isSelected =
                      ownerHost.trim().toLowerCase() === sess.hostKind.toLowerCase() &&
                      ownerSessionId.trim() === sess.sessionId;
                    const sameCwd =
                      Boolean(normWfCwd) && normalizeCwdForMatch(sess.cwd) === normWfCwd;
                    return (
                      <button
                        key={`${sess.hostKind}:${sess.sessionId}`}
                        type="button"
                        className={`wf-owner-session-card${isSelected ? " is-selected" : ""}`}
                        data-testid={`owner-session-option-${sess.hostKind}-${sess.sessionId}`}
                        onClick={() => {
                          setOwnerHost(sess.hostKind);
                          setOwnerSessionId(sess.sessionId);
                          setOwnerLabel(sess.title?.trim() || "");
                          setSubmitError(undefined);
                        }}
                      >
                        <div className="plexus-row-between" style={{ gap: 6, width: "100%" }}>
                          <strong className="plexus-row-title-ellipsis" style={{ fontSize: 12.5 }}>
                            {sess.title?.trim() || shortSessionId(sess.sessionId)}
                          </strong>
                          <div className="plexus-row-gap" style={{ gap: 4, flexShrink: 0 }}>
                            {sameCwd ? (
                              <span className="plexus-badge" data-status="completed">
                                {msg.ownerSameCwdBadge}
                              </span>
                            ) : null}
                            {sess.origin ? (
                              <span className="plexus-badge">{sess.origin}</span>
                            ) : null}
                          </div>
                        </div>
                        <div
                          className="plexus-mono-muted plexus-row-title-ellipsis"
                          style={{ fontSize: 11, width: "100%", textAlign: "left" }}
                          title={sess.cwd || sess.sessionId}
                        >
                          {sess.sessionId}
                          {sess.cwd ? ` · ${sess.cwd}` : ""}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </div>

        <div className="wf-owner-manual-section">
          <div className="plexus-section-label">{msg.ownerManualSectionTitle}</div>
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
          <label className="wf-owner-field" style={{ marginTop: 6 }}>
            <span>{msg.ownerLabelInput}</span>
            <input
              type="text"
              className="plexus-input"
              aria-label={msg.ownerLabelInput}
              data-testid="owner-label-input"
              placeholder={msg.ownerLabelPlaceholder}
              value={ownerLabel}
              onChange={(e) => setOwnerLabel(e.target.value)}
            />
          </label>
        </div>

        {isSelectedHostOffline ? (
          <div className="wf-owner-offline-hint" data-testid="owner-offline-hint">
            <AlertTriangle size={12} style={{ flexShrink: 0 }} />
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

        <div className="plexus-modal-actions">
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
      </form>
    </div>
  );
}
