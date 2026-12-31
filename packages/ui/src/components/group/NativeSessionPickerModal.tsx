import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Shield, UserPlus, X } from "lucide-react";
import {
  normalizeOwnerHostKind,
  suggestGroupMemberAlias,
  type AddGroupMemberInput,
  type GroupMember,
  type HostSessionDescriptor,
  type HostSessionPreviewResponse,
  type KanbanBoard,
  type NativeHarnessSessionSummary,
} from "@plexus/protocol";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";
import {
  HostSessionPickerModal,
  hostSessionKey,
} from "../sessions/HostSessionPickerModal.js";
import {
  formatOwnerHostDisplay,
  shortSessionId,
  type HostSessionsQueryOptions,
  type HostSessionsResponse,
} from "../sessions/host-display.js";

export interface NativeSessionPickerModalProps {
  open: boolean;
  mode: "create" | "add";
  defaultCwd?: string;
  existingMembers?: GroupMember[];
  boards?: KanbanBoard[];
  registeredHarnesses?: readonly string[];
  /** Unified host-sessions loader (preferred in v0.1.7; queried with `originScope: "native"`). */
  onLoadHostSessions?: (opts?: HostSessionsQueryOptions) => Promise<HostSessionsResponse>;
  /** On-demand read-only preview loader for right-pane inspection. */
  onLoadHostSessionPreview?: (
    hostKind: string,
    sessionId: string,
  ) => Promise<HostSessionPreviewResponse>;
  /** Legacy native-sessions loader retained for test/caller compatibility. */
  onLoadNativeSessions?: (opts?: {
    harnessId?: string;
    query?: string;
  }) => Promise<NativeHarnessSessionSummary[]>;
  onCreateGroup?: (input: {
    name: string;
    cwd: string;
    boardId?: string;
    members: AddGroupMemberInput[];
  }) => Promise<void> | void;
  onAddMembers?: (members: AddGroupMemberInput[]) => Promise<void> | void;
  onClose: () => void;
}

interface SelectedNativeDraft {
  descriptor: HostSessionDescriptor;
  alias: string;
  role: string;
}

function nativeSummaryToDescriptor(s: NativeHarnessSessionSummary): HostSessionDescriptor {
  const hostKind = normalizeOwnerHostKind(s.harnessId) ?? "unknown";
  return {
    hostKind,
    sessionId: s.nativeSessionId,
    title: s.title,
    cwd: s.cwd,
    ...(s.projectId ? { projectId: s.projectId } : {}),
    ...(s.projectName ? { projectName: s.projectName } : {}),
    ...(s.model ? { model: s.model } : {}),
    ...(s.turnCount !== undefined ? { turnCount: s.turnCount } : {}),
    ...(s.firstPrompt ? { firstPrompt: s.firstPrompt } : {}),
    ...(s.lastReplyPreview ? { lastReplyPreview: s.lastReplyPreview } : {}),
    ...(s.origin === "native" ||
    s.origin === "user" ||
    s.origin === "subagent" ||
    s.origin === "task" ||
    s.origin === "routine" ||
    s.origin === "bot_main" ||
    s.origin === "bot_work" ||
    s.origin === "plexus"
      ? { origin: s.origin }
      : {}),
    ...(s.parentSessionId ? { parentSessionId: s.parentSessionId } : {}),
    ...(s.archived !== undefined ? { archived: s.archived } : {}),
    ...(s.permissionPolicy === "read-only" ||
    s.permissionPolicy === "ask" ||
    s.permissionPolicy === "auto-edit" ||
    s.permissionPolicy === "full-auto"
      ? { permissionPolicy: s.permissionPolicy }
      : {}),
    ...(s.titleFromContent !== undefined ? { titleFromContent: s.titleFromContent } : {}),
    reachability: s.active ? "bridge_confirmed" : "offline",
    bridgeOnline: s.active,
    source: s.source,
    updatedAt: s.updatedAt,
  };
}

/**
 * Thin mode wrapper around unified `HostSessionPickerModal` (`selectionMode="multiple"`,
 * `originScope="native"`) for creating a `plexus-group` or inviting existing native Agent
 * Harness sessions into an active group without imposing permission restrictions.
 */
export function NativeSessionPickerModal({
  open,
  mode,
  defaultCwd = ".",
  existingMembers = [],
  boards = [],
  registeredHarnesses = [],
  onLoadHostSessions,
  onLoadHostSessionPreview,
  onLoadNativeSessions,
  onCreateGroup,
  onAddMembers,
  onClose,
}: NativeSessionPickerModalProps) {
  const locale = usePlexusStore((s) => s.locale);
  const msg = getMessages(locale).group;

  const [groupName, setGroupName] = useState("");
  const [cwd, setCwd] = useState(defaultCwd);
  const [boardId, setBoardId] = useState("");
  const [selectedMap, setSelectedMap] = useState<Record<string, SelectedNativeDraft>>({});
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | undefined>();
  const wasOpenRef = useRef(false);

  useEffect(() => {
    const wasOpen = wasOpenRef.current;
    wasOpenRef.current = open;
    if (open && !wasOpen) {
      setGroupName("");
      setCwd(defaultCwd || ".");
      setBoardId("");
      setSelectedMap({});
      setSubmitError(undefined);
    }
  }, [open, mode, defaultCwd]);

  const existingKeySet = useMemo(() => {
    const s = new Set<string>();
    for (const m of existingMembers) {
      s.add(hostSessionKey(m.harnessId, m.nativeSessionId));
    }
    return s;
  }, [existingMembers]);

  const selectedKeySet = useMemo(() => new Set(Object.keys(selectedMap)), [selectedMap]);
  const selectedEntries = useMemo(() => Object.values(selectedMap), [selectedMap]);

  const loadUnifiedSessions = useCallback(
    async (opts?: HostSessionsQueryOptions): Promise<HostSessionsResponse> => {
      if (onLoadHostSessions) {
        return onLoadHostSessions({
          ...opts,
          originScope: "native",
          includeNative: true,
        });
      }
      if (onLoadNativeSessions) {
        const list = await onLoadNativeSessions({
          ...(opts?.host ? { harnessId: opts.host } : {}),
          ...(opts?.q ? { query: opts.q } : {}),
        });
        return {
          sessions: list.map(nativeSummaryToDescriptor),
          bridges: [],
        };
      }
      return { sessions: [], bridges: [] };
    },
    [onLoadHostSessions, onLoadNativeSessions],
  );

  const toggleSession = (desc: HostSessionDescriptor) => {
    const key = hostSessionKey(desc.hostKind, desc.sessionId);
    if (existingKeySet.has(key)) return;
    setSelectedMap((prev) => {
      if (prev[key]) {
        const next = { ...prev };
        delete next[key];
        return next;
      }
      const takenAliases = [
        ...existingMembers.map((m) => m.alias),
        ...Object.values(prev).map((d) => d.alias),
      ];
      const suggested = suggestGroupMemberAlias(desc.hostKind, takenAliases);
      return {
        ...prev,
        [key]: { descriptor: desc, alias: suggested, role: "" },
      };
    });
  };

  const updateDraft = (key: string, patch: Partial<Pick<SelectedNativeDraft, "alias" | "role">>) => {
    setSelectedMap((prev) => {
      const cur = prev[key];
      if (!cur) return prev;
      return { ...prev, [key]: { ...cur, ...patch } };
    });
  };

  const removeSelected = (key: string) => {
    setSelectedMap((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setSubmitError(undefined);
    const members: AddGroupMemberInput[] = selectedEntries.map((d) => ({
      harnessId: d.descriptor.hostKind,
      nativeSessionId: d.descriptor.sessionId,
      alias: d.alias.trim() || undefined,
      title: d.descriptor.title,
      cwd: d.descriptor.cwd,
      role: d.role.trim() || undefined,
      projectId: d.descriptor.projectId,
    }));

    if (mode === "add" && members.length === 0) return;
    if (mode === "create" && !groupName.trim()) {
      setSubmitError(msg.groupNamePlaceholder);
      return;
    }

    setSubmitting(true);
    try {
      if (mode === "create" && onCreateGroup) {
        const resolvedCwd = cwd.trim() || selectedEntries[0]?.descriptor.cwd || ".";
        await onCreateGroup({
          name: groupName.trim(),
          cwd: resolvedCwd,
          ...(boardId ? { boardId } : {}),
          members,
        });
      } else if (mode === "add" && onAddMembers) {
        await onAddMembers(members);
      }
      onClose();
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const modalTitle = mode === "create" ? msg.createModalTitle : msg.addMembersModalTitle;
  const confirmLabel =
    mode === "create"
      ? msg.createConfirmBtn
      : msg.addConfirmBtn.replace("{count}", String(selectedEntries.length));

  return (
    <HostSessionPickerModal
      open={open}
      onClose={onClose}
      ariaLabel={modalTitle}
      testId="native-session-picker-modal"
      icon={<UserPlus size={15} style={{ color: "var(--plexus-accent)" }} />}
      title={modalTitle}
      subtitle={msg.nativeOnlyBanner}
      headerBadge={
        <span className="plexus-badge" data-variant="native">
          <Shield size={11} />
          {msg.unrestrictedBadge}
        </span>
      }
      topSection={
        mode === "create" ? (
          <div className="plexus-picker-create-fields">
            <label className="plexus-field">
              <span>{msg.groupNameLabel}</span>
              <input
                type="text"
                className="plexus-input"
                placeholder={msg.groupNamePlaceholder}
                value={groupName}
                onChange={(e) => setGroupName(e.target.value)}
                required
                autoFocus
              />
            </label>
            <label className="plexus-field">
              <span>{msg.cwdLabel}</span>
              <input
                type="text"
                className="plexus-input"
                value={cwd}
                onChange={(e) => setCwd(e.target.value)}
              />
            </label>
            <label className="plexus-field">
              <span>{msg.boardBindLabel}</span>
              <select
                className="plexus-select"
                value={boardId}
                onChange={(e) => setBoardId(e.target.value)}
              >
                <option value="">{msg.boardAutoCreate}</option>
                {boards.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name} ({b.id})
                  </option>
                ))}
              </select>
            </label>
          </div>
        ) : undefined
      }
      selectionMode="multiple"
      originScope="native"
      defaultCwd={defaultCwd === "." ? undefined : defaultCwd}
      registeredHarnesses={registeredHarnesses}
      selectedKeys={selectedKeySet}
      isItemDisabled={(desc) => existingKeySet.has(hostSessionKey(desc.hostKind, desc.sessionId))}
      disabledBadgeLabel={msg.alreadyJoinedBadge}
      onToggleMultiple={toggleSession}
      onLoadHostSessions={loadUnifiedSessions}
      onLoadHostSessionPreview={onLoadHostSessionPreview}
      footerHint={msg.selectedCountLabel.replace("{count}", String(selectedEntries.length))}
      confirmLabel={confirmLabel}
      confirmDisabled={
        (mode === "create" && !groupName.trim()) ||
        (mode === "add" && selectedEntries.length === 0)
      }
      confirmTestId="native-session-picker-submit"
      submitting={submitting}
      submitError={submitError}
      onSubmit={(e) => void handleSubmit(e)}
      renderDetailFooter={() =>
        selectedEntries.length > 0 ? (
          <div className="plexus-picker-selected-drafts" data-testid="group-selected-drafts">
            <div className="wf-owner-preview-head">
              <span>{msg.selectedCountLabel.replace("{count}", String(selectedEntries.length))}</span>
            </div>
            {selectedEntries.map((draft) => {
              const key = hostSessionKey(draft.descriptor.hostKind, draft.descriptor.sessionId);
              return (
                <div key={key} className="plexus-picker-draft-card">
                  <div className="plexus-row-between" style={{ gap: 6 }}>
                    <span className="plexus-row-title-ellipsis" style={{ fontSize: 12, fontWeight: 500 }}>
                      {formatOwnerHostDisplay(draft.descriptor.hostKind)} ·{" "}
                      {draft.descriptor.title?.trim() || shortSessionId(draft.descriptor.sessionId)}
                    </span>
                    <button
                      type="button"
                      className="plexus-icon-btn"
                      aria-label="Remove"
                      style={{ width: 20, height: 20 }}
                      onClick={() => removeSelected(key)}
                    >
                      <X size={11} />
                    </button>
                  </div>
                  <div className="plexus-picker-draft-inputs">
                    <input
                      type="text"
                      className="plexus-input"
                      style={{ height: 26, fontSize: 11.5 }}
                      aria-label={msg.aliasPlaceholder}
                      placeholder={msg.aliasPlaceholder}
                      value={draft.alias}
                      onChange={(e) => updateDraft(key, { alias: e.target.value })}
                    />
                    <input
                      type="text"
                      className="plexus-input"
                      style={{ height: 26, fontSize: 11.5 }}
                      aria-label={msg.rolePlaceholder}
                      placeholder={msg.rolePlaceholder}
                      value={draft.role}
                      onChange={(e) => updateDraft(key, { role: e.target.value })}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        ) : null
      }
    />
  );
}
