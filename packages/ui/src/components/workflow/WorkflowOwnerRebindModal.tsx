import React, { useEffect, useRef, useState } from "react";
import type {
  HostSessionDescriptor,
  HostSessionPreviewResponse,
  OwnerHostKind,
  RebindWorkflowOwnerRequest,
  WakeupStatusSummary,
  WorkflowOwnerView,
} from "@plexus/protocol";
import { AlertTriangle, ChevronDown, ChevronRight, Link2 } from "lucide-react";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";
import { HostSessionPickerModal } from "../sessions/HostSessionPickerModal.js";
import {
  KNOWN_OWNER_HOSTS,
  MAX_OWNER_LABEL_CHARS,
  clampOwnerLabel,
  formatOwnerHostDisplay,
  normalizeHarnessSlug,
  shortSessionId,
  type HostSessionsDirectoryFacet,
  type HostSessionsQueryOptions,
  type HostSessionsResponse,
} from "../sessions/host-display.js";

export {
  formatOwnerHostDisplay,
  shortSessionId,
  type HostSessionsDirectoryFacet,
  type HostSessionsQueryOptions,
  type HostSessionsResponse,
};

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
 * Thin mode wrapper around unified `HostSessionPickerModal` (`selectionMode="single"`,
 * `originScope="all"`) for Workflow lead-session hot rebinding and pending approval binding.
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

  const [ownerHost, setOwnerHost] = useState<OwnerHostKind>(currentOwner?.host ?? "kettu");
  const [ownerSessionId, setOwnerSessionId] = useState<string>(currentOwner?.sessionId ?? "");
  const [ownerLabel, setOwnerLabel] = useState<string>(clampOwnerLabel(currentOwner?.label));
  const [notifyNewOwner, setNotifyNewOwner] = useState<boolean>(false);
  const [replayPending, setReplayPending] = useState<boolean>(true);
  const [manualOpen, setManualOpen] = useState<boolean>(false);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [submitError, setSubmitError] = useState<string | undefined>();
  const wasOpenRef = useRef(false);

  // Initialize draft fields strictly on closed -> open transition so parent re-renders
  // and silent bridge refreshes never overwrite user edits.
  useEffect(() => {
    const wasOpen = wasOpenRef.current;
    wasOpenRef.current = open;
    if (open && !wasOpen) {
      setOwnerHost(currentOwner?.host ?? "kettu");
      setOwnerSessionId(currentOwner?.sessionId ?? "");
      setOwnerLabel(clampOwnerLabel(currentOwner?.label));
      setNotifyNewOwner(false);
      setReplayPending(true);
      setManualOpen(false);
      setSubmitError(undefined);
    }
  }, [open, currentOwner?.host, currentOwner?.sessionId, currentOwner?.label]);

  const handleSelectSession = (sess: HostSessionDescriptor) => {
    setOwnerHost(sess.hostKind);
    setOwnerSessionId(sess.sessionId);
    setOwnerLabel(clampOwnerLabel(sess.title));
    setSubmitError(undefined);
  };

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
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

  const wakeupWarning =
    lastWakeupStatus &&
    (lastWakeupStatus.state === "target_missing" ||
      lastWakeupStatus.state === "dead_letter" ||
      lastWakeupStatus.state === "offline") ? (
      <div className="wf-owner-alert" data-testid="owner-modal-wakeup-warning">
        <AlertTriangle size={13} style={{ flexShrink: 0 }} />
        <span>{lastWakeupStatus.lastError || msg.ownerWakeupFailedHint}</span>
      </div>
    ) : null;

  return (
    <HostSessionPickerModal
      open={open}
      onClose={onClose}
      ariaLabel={msg.ownerModalTitle}
      testId="workflow-owner-rebind-modal"
      icon={<Link2 size={15} style={{ color: "var(--plexus-accent)" }} />}
      title={msg.ownerModalTitle}
      subtitle={msg.ownerModalSubtitle}
      toolbarAlert={wakeupWarning}
      selectionMode="single"
      originScope="all"
      defaultCwd={workflowCwd}
      registeredHarnesses={registeredHarnesses}
      selectedSingle={{ hostKind: ownerHost, sessionId: ownerSessionId }}
      onSelectSingle={handleSelectSession}
      onLoadHostSessions={onLoadHostSessions}
      onLoadHostSessionPreview={onLoadHostSessionPreview}
      onSessionsLoaded={(res) => {
        if (!res.sessions || res.sessions.length === 0) setManualOpen(true);
      }}
      onSessionsLoadError={() => setManualOpen(true)}
      confirmLabel={msg.ownerConfirmBtn}
      confirmBusyLabel={msg.ownerSavingBtn}
      confirmDisabled={!ownerHost.trim() || !ownerSessionId.trim()}
      confirmTestId="owner-confirm-btn"
      footerHint={msg.ownerSelectedHint}
      submitting={submitting}
      submitError={submitError}
      onSubmit={(e) => void handleSubmit(e)}
      renderDetailFooter={({ onlineBridgeHosts }) => {
        const selectedHostNormalized = normalizeHarnessSlug(ownerHost);
        const isSelectedHostOffline =
          selectedHostNormalized.length > 0 &&
          selectedHostNormalized !== "plexus" &&
          !onlineBridgeHosts.has(selectedHostNormalized);
        return (
          <>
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
          </>
        );
      }}
    />
  );
}
