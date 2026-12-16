import React, { useEffect, useMemo, useState } from "react";
import {
  Check,
  Folder,
  RefreshCw,
  Search,
  Shield,
  UserPlus,
  X,
} from "lucide-react";
import {
  suggestGroupMemberAlias,
  type AddGroupMemberInput,
  type GroupMember,
  type KanbanBoard,
  type NativeHarnessSessionSummary,
} from "@plexus/protocol";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";

export interface NativeSessionPickerModalProps {
  open: boolean;
  mode: "create" | "add";
  defaultCwd?: string;
  existingMembers?: GroupMember[];
  boards?: KanbanBoard[];
  onLoadNativeSessions: (opts?: {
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
  summary: NativeHarnessSessionSummary;
  alias: string;
  role: string;
}

const HARNESS_DISPLAY: Record<string, string> = {
  antigravity: "Antigravity",
  codex: "Codex",
  dsh: "DeepSeek Harness",
  zcode: "ZCode",
  "kimi-code": "Kimi Code",
  hermes: "Hermes",
  claude: "Claude Code",
  opencode: "OpenCode",
};

function formatHarnessName(harnessId: string): string {
  return HARNESS_DISPLAY[harnessId.toLowerCase()] ?? harnessId;
}

function shortCwd(cwd?: string): string {
  if (!cwd) return "";
  const clean = cwd.replace(/[\\/]+$/, "");
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts.length <= 2 ? clean : `…/${parts.slice(-2).join("/")}`;
}

function formatAge(ts?: number): string {
  if (!ts) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`;
  return `${Math.floor(diffSec / 86400)}d`;
}

function nativeKey(harnessId: string, nativeSessionId: string): string {
  return `${harnessId.toLowerCase()}::${nativeSessionId}`;
}

/**
 * Strictly native-only session selector modal for creating a `plexus-group` or
 * inviting additional native Agent Harness sessions into an existing group.
 * Never creates Plexus-managed hosted sessions and never restricts native permissions.
 */
export function NativeSessionPickerModal({
  open,
  mode,
  defaultCwd = ".",
  existingMembers = [],
  boards = [],
  onLoadNativeSessions,
  onCreateGroup,
  onAddMembers,
  onClose,
}: NativeSessionPickerModalProps) {
  const locale = usePlexusStore((s) => s.locale);
  const msg = getMessages(locale).group;
  const commonMsg = getMessages(locale).workflow;

  const [sessions, setSessions] = useState<NativeHarnessSessionSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [submitting, setSubmitting] = useState(false);

  const [groupName, setGroupName] = useState("");
  const [cwd, setCwd] = useState(defaultCwd);
  const [boardId, setBoardId] = useState("");
  const [harnessFilter, setHarnessFilter] = useState<string>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedMap, setSelectedMap] = useState<Record<string, SelectedNativeDraft>>({});

  const existingKeySet = useMemo(() => {
    const s = new Set<string>();
    for (const m of existingMembers) {
      s.add(nativeKey(m.harnessId, m.nativeSessionId));
    }
    return s;
  }, [existingMembers]);

  const loadList = async () => {
    setLoading(true);
    setError(undefined);
    try {
      const list = await onLoadNativeSessions();
      setSessions(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    setGroupName("");
    setCwd(defaultCwd || ".");
    setBoardId("");
    setHarnessFilter("all");
    setSearchQuery("");
    setSelectedMap({});
    setError(undefined);
    void loadList();
  }, [open, mode, defaultCwd]);

  const harnessCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const s of sessions) {
      counts.set(s.harnessId, (counts.get(s.harnessId) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }, [sessions]);

  const filteredSessions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return sessions.filter((s) => {
      if (harnessFilter !== "all" && s.harnessId !== harnessFilter) return false;
      if (!q) return true;
      const hay = `${s.title ?? ""} ${s.cwd ?? ""} ${s.model ?? ""} ${s.harnessId} ${s.nativeSessionId}`.toLowerCase();
      return hay.includes(q);
    });
  }, [sessions, harnessFilter, searchQuery]);

  const selectedEntries = useMemo(() => Object.values(selectedMap), [selectedMap]);

  if (!open) return null;

  const toggleSession = (summary: NativeHarnessSessionSummary) => {
    const key = nativeKey(summary.harnessId, summary.nativeSessionId);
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
      const suggested = suggestGroupMemberAlias(summary.harnessId, takenAliases);
      return {
        ...prev,
        [key]: { summary, alias: suggested, role: "" },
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

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(undefined);
    const members: AddGroupMemberInput[] = selectedEntries.map((d) => ({
      harnessId: d.summary.harnessId,
      nativeSessionId: d.summary.nativeSessionId,
      alias: d.alias.trim() || undefined,
      title: d.summary.title,
      cwd: d.summary.cwd,
      role: d.role.trim() || undefined,
      projectId: d.summary.projectId,
    }));

    if (mode === "add" && members.length === 0) return;
    if (mode === "create" && !groupName.trim()) {
      setError(msg.groupNamePlaceholder);
      return;
    }

    setSubmitting(true);
    try {
      if (mode === "create" && onCreateGroup) {
        const resolvedCwd = cwd.trim() || selectedEntries[0]?.summary.cwd || ".";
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
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="plexus-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={mode === "create" ? msg.createModalTitle : msg.addMembersModalTitle}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form
        className="plexus-modal-card plexus-group-picker-modal"
        onSubmit={(e) => void handleSubmit(e)}
      >
        <div className="plexus-modal-header">
          <div className="plexus-row-gap" style={{ gap: 8 }}>
            <UserPlus size={15} style={{ color: "var(--plexus-accent)" }} />
            <strong>{mode === "create" ? msg.createModalTitle : msg.addMembersModalTitle}</strong>
            <span className="plexus-badge plexus-group-native-pill">
              <Shield size={11} />
              {msg.unrestrictedBadge}
            </span>
          </div>
          <button type="button" className="plexus-btn-xs" aria-label="Close" onClick={onClose}>
            <X size={13} />
          </button>
        </div>

        <div className="plexus-group-picker-banner">
          <Shield size={13} style={{ flexShrink: 0, color: "var(--plexus-green)" }} />
          <span>{msg.nativeOnlyBanner}</span>
        </div>

        {mode === "create" ? (
          <div className="plexus-group-picker-fields">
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
        ) : null}

        <div className="plexus-group-picker-toolbar">
          <div className="plexus-group-harness-filters">
            <button
              type="button"
              className="plexus-chip plexus-group-filter-pill"
              data-active={harnessFilter === "all" ? "true" : "false"}
              onClick={() => setHarnessFilter("all")}
            >
              {msg.harnessFilterAll} ({sessions.length})
            </button>
            {harnessCounts.map(([hid, count]) => (
              <button
                key={hid}
                type="button"
                className="plexus-chip plexus-group-filter-pill"
                data-active={harnessFilter === hid ? "true" : "false"}
                onClick={() => setHarnessFilter(hid)}
              >
                {formatHarnessName(hid)} ({count})
              </button>
            ))}
          </div>

          <div className="plexus-row-gap" style={{ gap: 6 }}>
            <div style={{ position: "relative", flex: 1 }}>
              <Search
                size={12}
                style={{
                  position: "absolute",
                  left: 9,
                  top: "50%",
                  transform: "translateY(-50%)",
                  color: "var(--plexus-muted)",
                  pointerEvents: "none",
                }}
              />
              <input
                type="search"
                className="plexus-input"
                style={{ paddingLeft: 28, height: 30 }}
                placeholder={msg.discoverSearchPlaceholder}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
            </div>
            <button
              type="button"
              className="plexus-btn-xs"
              disabled={loading}
              onClick={() => void loadList()}
            >
              <RefreshCw size={12} className={loading ? "plexus-spin" : undefined} />
              <span>{msg.discoverRefreshBtn}</span>
            </button>
          </div>
        </div>

        <div className="plexus-group-picker-list">
          {loading && sessions.length === 0 ? (
            <div className="plexus-mono-muted" style={{ padding: 20, textAlign: "center" }}>
              {msg.discoverLoading}
            </div>
          ) : filteredSessions.length === 0 ? (
            <div className="plexus-mono-muted" style={{ padding: 20, textAlign: "center" }}>
              {msg.discoverEmpty}
            </div>
          ) : (
            filteredSessions.map((summary) => {
              const key = nativeKey(summary.harnessId, summary.nativeSessionId);
              const alreadyIn = existingKeySet.has(key);
              const selected = selectedMap[key];
              return (
                <div
                  key={key}
                  className="plexus-group-native-row"
                  data-selected={selected ? "true" : "false"}
                  data-disabled={alreadyIn ? "true" : "false"}
                  onClick={() => toggleSession(summary)}
                >
                  <div className="plexus-row-between" style={{ gap: 8 }}>
                    <div className="plexus-row-nowrap" style={{ gap: 8, flex: 1, minWidth: 0 }}>
                      <span
                        className="plexus-group-checkbox"
                        data-checked={selected || alreadyIn ? "true" : "false"}
                      >
                        {selected || alreadyIn ? <Check size={11} /> : null}
                      </span>
                      <span className="plexus-badge" data-harness={summary.harnessId}>
                        {formatHarnessName(summary.harnessId)}
                      </span>
                      <strong className="plexus-row-title-ellipsis" style={{ fontSize: 12.5 }}>
                        {summary.title || summary.nativeSessionId}
                      </strong>
                      {alreadyIn ? (
                        <span className="plexus-chip">{msg.alreadyJoinedBadge}</span>
                      ) : null}
                    </div>
                    <span className="plexus-mono-muted" style={{ fontSize: 11, flexShrink: 0 }}>
                      {summary.model ? `${summary.model} · ` : ""}
                      {formatAge(summary.updatedAt)}
                    </span>
                  </div>

                  <div className="plexus-group-native-meta">
                    {summary.cwd ? (
                      <span className="plexus-row-nowrap" style={{ gap: 4 }}>
                        <Folder size={11} />
                        <span className="plexus-row-title-ellipsis">{shortCwd(summary.cwd)}</span>
                      </span>
                    ) : null}
                    <span className="plexus-mono-muted" style={{ fontSize: 10.5 }}>
                      {summary.nativeSessionId}
                    </span>
                  </div>

                  {selected ? (
                    <div
                      className="plexus-group-native-draft"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <input
                        type="text"
                        className="plexus-input"
                        style={{ height: 26, fontSize: 11.5, width: 150 }}
                        placeholder={msg.aliasPlaceholder}
                        value={selected.alias}
                        onChange={(e) => updateDraft(key, { alias: e.target.value })}
                      />
                      <input
                        type="text"
                        className="plexus-input"
                        style={{ height: 26, fontSize: 11.5, flex: 1 }}
                        placeholder={msg.rolePlaceholder}
                        value={selected.role}
                        onChange={(e) => updateDraft(key, { role: e.target.value })}
                      />
                    </div>
                  ) : null}
                </div>
              );
            })
          )}
        </div>

        {error ? (
          <div className="plexus-form-error" role="alert">
            {error}
          </div>
        ) : null}

        <div className="plexus-modal-footer">
          <span className="plexus-mono-muted" style={{ fontSize: 12 }}>
            {msg.selectedCountLabel.replace("{count}", String(selectedEntries.length))}
          </span>
          <div className="plexus-row-gap" style={{ gap: 8 }}>
            <button type="button" className="plexus-btn" onClick={onClose}>
              {commonMsg.cancelBtn}
            </button>
            <button
              type="submit"
              className="plexus-btn plexus-btn-primary"
              disabled={
                submitting ||
                (mode === "add" && selectedEntries.length === 0) ||
                (mode === "create" && !groupName.trim())
              }
            >
              {mode === "create" ? msg.createConfirmBtn : msg.addConfirmBtn}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
