import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  Check,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Hash,
  Kanban,
  MessagesSquare,
  PanelRight,
  Pause,
  Pencil,
  Play,
  Plus,
  Shield,
  ShieldAlert,
  Trash2,
  UserPlus,
  Users,
  X,
} from "lucide-react";
import {
  GROUP_DEFAULT_CHANNEL,
  GroupAliasSchema,
  type BotLoopGuardConfig,
  type CardLease,
  type GroupMember,
  type GroupMessage,
  type GroupRoom,
  type KanbanBoard,
  type KanbanCard,
  type KanbanColumn,
  type RenameGroupMemberRequest,
  type SessionAttachmentFile,
  type SessionAttachmentImage,
  type SkillCatalogItem,
} from "@plexus/protocol";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore, type GroupMemberLiveStream } from "../../store/plexus-store.js";
import { KanbanBoardView } from "../kanban/KanbanBoardView.js";
import { ResizableSplitter } from "../layout/ResizableSplitter.js";
import { WorkbenchViewHeader } from "../layout/WorkbenchViewHeader.js";
import { MarkdownBlocks } from "../sessions/MarkdownBlocks.js";
import {
  SessionComposer,
  type ComposerMentionOption,
  type ComposerQuickMention,
} from "../sessions/SessionComposer.js";
import {
  AttachmentDisplayStrip,
  ImageLightbox,
  ReasoningBlock,
  ToolCallCard,
  isLongPrompt,
} from "../sessions/TranscriptPrimitives.js";

export interface GroupPostMessageInput {
  channel: string;
  body: string;
  images?: SessionAttachmentImage[];
  files?: SessionAttachmentFile[];
  skills?: string[];
}

export interface GroupViewProps {
  group?: GroupRoom;
  messages: GroupMessage[];
  liveStreams?: Record<string, GroupMemberLiveStream>;
  skills?: SkillCatalogItem[];
  board?: KanbanBoard;
  boardCards: KanbanCard[];
  kanbanLeases: Record<string, CardLease>;
  onCreateGroupClick: () => void;
  onAddMembersClick: () => void;
  onRenameMember?: (
    groupId: string,
    oldAlias: string,
    input: RenameGroupMemberRequest,
  ) => Promise<void> | void;
  onRemoveMember: (groupId: string, alias: string) => Promise<void> | void;
  onPostMessage: (groupId: string, input: GroupPostMessageInput) => Promise<void> | void;
  onPauseGroup: (groupId: string) => Promise<void> | void;
  onResumeGroup: (groupId: string) => Promise<void> | void;
  onCreateChannel: (groupId: string, channel: string, topic?: string) => Promise<void> | void;
  onArchiveChannel: (groupId: string, channel: string) => Promise<void> | void;
  onToggleMemberChannel: (
    groupId: string,
    alias: string,
    channel: string,
    subscribed: boolean,
  ) => Promise<void> | void;
  onUpdateLoopGuard: (groupId: string, patch: Partial<BotLoopGuardConfig>) => Promise<void> | void;
  onResetLoopGuard: (groupId: string) => Promise<void> | void;
  onDispatchCard: (groupId: string, cardId: string, memberAlias: string) => Promise<void> | void;
  onCreateCard: (input: {
    boardId: string;
    title: string;
    column: KanbanColumn;
    acceptanceCriteria: string[];
    description?: string;
    modelTargetSpec?: string;
  }) => Promise<void> | void;
  onMoveCard: (cardId: string, column: KanbanColumn) => Promise<void> | void;
  onOpenSession?: (sessionId: string) => void;
}

type GroupDockTab = "kanban" | "members" | "guard";

function formatTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return "";
  }
}

function localizeGroupSender(
  fromKind: GroupMessage["fromKind"],
  fromAlias: string,
  locale: string,
): string {
  if (fromKind === "member") return `@${fromAlias}`;
  if (locale === "en") {
    if (fromKind === "user" && (fromAlias === "用户" || fromAlias === "User")) return "You";
    if (fromKind === "system" && fromAlias === "系统") return "System";
    if (fromKind === "kanban" && fromAlias === "看板") return "Kanban";
  }
  return fromAlias;
}

function GroupMessageCard({
  item,
  senderMember,
  locale,
  mentionAllLabel,
  expandLabel,
  collapseLabel,
  copyLabel,
  copiedLabel,
  onPreviewImage,
}: {
  item: GroupMessage;
  senderMember?: GroupMember;
  locale: string;
  mentionAllLabel: string;
  expandLabel: string;
  collapseLabel: string;
  copyLabel: string;
  copiedLabel: string;
  onPreviewImage: (src: string, alt: string) => void;
}) {
  const longUserBody = item.fromKind === "user" && isLongPrompt(item.body);
  const [expanded, setExpanded] = useState(false);

  return (
    <article
      className="plexus-group-message"
      data-from-kind={item.fromKind}
      data-seq={item.seq}
    >
      <header className="plexus-group-message-head">
        <div className="plexus-row-gap" style={{ gap: 6, flexWrap: "wrap" }}>
          <span className="plexus-group-seq">#{item.seq}</span>
          <strong className="plexus-group-sender">
            {localizeGroupSender(item.fromKind, item.fromAlias, locale)}
          </strong>
          {senderMember ? (
            <span className="plexus-chip" style={{ fontSize: 10.5 }}>
              {senderMember.harnessId}
            </span>
          ) : null}
          {item.mentionAll ? (
            <span className="plexus-badge plexus-group-mention-chip">{mentionAllLabel}</span>
          ) : null}
          {item.mentions.map((alias) => (
            <span key={alias} className="plexus-chip plexus-group-mention-chip">
              @{alias}
            </span>
          ))}
          {item.skills?.map((s) => (
            <span key={s} className="plexus-badge" data-testid="message-skill-badge">
              /{s}
            </span>
          ))}
        </div>
        <span className="plexus-mono-muted" style={{ fontSize: 10.5 }}>
          {formatTime(item.createdAt)}
        </span>
      </header>

      {item.body ? (
        <div className={`plexus-group-message-body ${longUserBody && !expanded ? "sc-user-text is-collapsed" : ""}`}>
          <MarkdownBlocks
            markdown={item.body}
            copyLabel={copyLabel}
            copiedLabel={copiedLabel}
          />
        </div>
      ) : null}

      {longUserBody ? (
        <button
          type="button"
          className="sc-prompt-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          <span>{expanded ? collapseLabel : expandLabel}</span>
          {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        </button>
      ) : null}

      <AttachmentDisplayStrip
        images={item.images}
        files={item.files}
        showSkills={false}
        onPreviewImage={onPreviewImage}
      />
    </article>
  );
}

/**
 * First-class multi-runtime group chat & shared Kanban coordination stage (`plexus-group`).
 * Shares the unified multimodal `SessionComposer` and `TranscriptPrimitives` with standalone
 * Sessions while preserving native-only unrestricted members, `@mention` / `@all` / `@#channel`
 * routing, BotLoopGuard controls, and a 20%–80% resizable right coordination dock.
 */
export function GroupView({
  group,
  messages,
  liveStreams = {},
  skills = [],
  board,
  boardCards = [],
  kanbanLeases = {},
  onCreateGroupClick,
  onAddMembersClick,
  onRenameMember,
  onRemoveMember,
  onPostMessage,
  onPauseGroup,
  onResumeGroup,
  onCreateChannel,
  onArchiveChannel,
  onToggleMemberChannel,
  onUpdateLoopGuard,
  onResetLoopGuard,
  onDispatchCard,
  onCreateCard,
  onMoveCard,
  onOpenSession,
}: GroupViewProps) {
  const locale = usePlexusStore((s) => s.locale);
  const allMsgs = getMessages(locale);
  const msg = allMsgs.group;
  const sessionMsg = allMsgs.sessions;

  const [activeChannel, setActiveChannel] = useState<string>(GROUP_DEFAULT_CHANNEL);
  const [dockOpen, setDockOpen] = useState(true);
  const [dockTab, setDockTab] = useState<GroupDockTab>("kanban");
  const [dockWidth, setDockWidth] = useState(420);
  const stageRef = useRef<HTMLDivElement>(null);
  const [stageWidth, setStageWidth] = useState(1100);
  const [lightboxImage, setLightboxImage] = useState<{ src: string; alt: string } | null>(null);

  const [addingChannel, setAddingChannel] = useState(false);
  const [newChannelName, setNewChannelName] = useState("");
  const [newChannelTopic, setNewChannelTopic] = useState("");

  const [guardEnabled, setGuardEnabled] = useState(true);
  const [guardMaxEvents, setGuardMaxEvents] = useState(20);
  const [guardWindowSec, setGuardWindowSec] = useState(300);
  const [guardCooldownSec, setGuardCooldownSec] = useState(600);
  const [guardSavedHint, setGuardSavedHint] = useState(false);

  const [editingMemberAlias, setEditingMemberAlias] = useState<string | null>(null);
  const [editAliasDraft, setEditAliasDraft] = useState("");
  const [editRoleDraft, setEditRoleDraft] = useState("");
  const [renamingMember, setRenamingMember] = useState(false);
  const [removingMemberAlias, setRemovingMemberAlias] = useState<string | null>(null);
  const [memberActionError, setMemberActionError] = useState<string | null>(null);

  const timelineEndRef = useRef<HTMLDivElement>(null);
  const insertTokenRef = useRef<((token: string) => void) | null>(null);

  useEffect(() => {
    setActiveChannel(GROUP_DEFAULT_CHANNEL);
    setAddingChannel(false);
    setEditingMemberAlias(null);
    setMemberActionError(null);
  }, [group?.id]);

  useEffect(() => {
    if (!group) return;
    setGuardEnabled(group.loopGuard.enabled);
    setGuardMaxEvents(group.loopGuard.maxEvents);
    setGuardWindowSec(group.loopGuard.windowSeconds);
    setGuardCooldownSec(group.loopGuard.cooldownSeconds);
  }, [
    group?.id,
    group?.loopGuard.enabled,
    group?.loopGuard.maxEvents,
    group?.loopGuard.windowSeconds,
    group?.loopGuard.cooldownSeconds,
  ]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? 0;
      if (w > 0) setStageWidth(Math.round(w));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const channelMessages = useMemo(
    () => messages.filter((m) => m.channel === activeChannel),
    [messages, activeChannel],
  );

  const activeMembers = useMemo(
    () => (group ? group.members.filter((m) => m.state !== "removed") : []),
    [group],
  );

  const activeStreams = useMemo(
    () =>
      Object.values(liveStreams).filter((s) => {
        if (s.channel !== activeChannel) return false;
        if (s.text.length === 0 && s.reasoning.length === 0 && s.tools.length === 0) return false;
        if (group) {
          const member = activeMembers.find((m) => m.alias === s.alias);
          if (!member) return false;
          if (
            s.memberInstanceId &&
            member.memberInstanceId &&
            s.memberInstanceId !== member.memberInstanceId
          ) {
            return false;
          }
        }
        return true;
      }),
    [liveStreams, activeChannel, group, activeMembers],
  );

  useEffect(() => {
    timelineEndRef.current?.scrollIntoView?.({ behavior: "smooth", block: "end" });
  }, [channelMessages.length, activeStreams.length]);

  const mentionOptions = useMemo<ComposerMentionOption[]>(() => {
    if (!group) return [];
    const allToken = locale === "en" ? "@all" : "@全体";
    const out: ComposerMentionOption[] = [
      {
        token: allToken,
        label: msg.mentionAllLabel,
        meta: msg.mentionAllDesc,
        kind: "all",
      },
    ];
    for (const m of activeMembers) {
      out.push({
        token: `@${m.alias}`,
        label: `@${m.alias}`,
        meta: `${m.harnessId}${m.role ? ` · ${m.role}` : ""}`,
        kind: "member",
      });
    }
    for (const c of group.channels) {
      if (c.archived || c.name === GROUP_DEFAULT_CHANNEL) continue;
      out.push({
        token: `@#${c.name}`,
        label: `@#${c.name}`,
        meta: c.topic || msg.mentionChannelDesc,
        kind: "channel",
      });
    }
    return out;
  }, [group, activeMembers, locale, msg]);

  const quickMentions = useMemo<ComposerQuickMention[]>(() => {
    if (!group) return [];
    return [
      {
        token: locale === "en" ? "@all" : "@全体",
        label: msg.mentionAllLabel.replace(/^@/, ""),
        isAll: true,
      },
      ...activeMembers.slice(0, 6).map((m) => ({
        token: `@${m.alias}`,
        label: `@${m.alias}`,
      })),
    ];
  }, [group, activeMembers, locale, msg]);

  if (!group) {
    return (
      <section className="plexus-stage-root plexus-view-enter plexus-group-empty" aria-label={msg.title}>
        <div className="plexus-group-empty-card">
          <div className="plexus-group-empty-icon">
            <MessagesSquare size={22} />
          </div>
          <h3>{msg.emptyTitle}</h3>
          <p className="plexus-mono-muted">{msg.emptyHint}</p>
          <button
            type="button"
            className="plexus-btn plexus-btn-primary"
            data-testid="group-empty-create-btn"
            onClick={onCreateGroupClick}
          >
            <Plus size={14} />
            <span>{msg.newGroupBtn}</span>
          </button>
        </div>
      </section>
    );
  }

  const isCoolingDown = Boolean(group.cooldownUntil && group.cooldownUntil > Date.now());
  const minDock = Math.max(240, Math.round(stageWidth * 0.2));
  const maxDock = Math.max(minDock + 60, Math.round(stageWidth * 0.8));
  const clampedDockWidth = Math.min(maxDock, Math.max(minDock, dockWidth));

  const handleCreateChannelSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = newChannelName.trim().replace(/^#/, "");
    if (!name) return;
    await onCreateChannel(group.id, name, newChannelTopic.trim() || undefined);
    setNewChannelName("");
    setNewChannelTopic("");
    setAddingChannel(false);
    setActiveChannel(name);
  };

  const handleSaveGuard = async (e: React.FormEvent) => {
    e.preventDefault();
    await onUpdateLoopGuard(group.id, {
      enabled: guardEnabled,
      maxEvents: Number(guardMaxEvents),
      windowSeconds: Number(guardWindowSec),
      cooldownSeconds: Number(guardCooldownSec),
    });
    setGuardSavedHint(true);
    setTimeout(() => setGuardSavedHint(false), 2000);
  };

  const startMemberRename = (member: GroupMember) => {
    setDockOpen(true);
    setDockTab("members");
    setEditingMemberAlias(member.alias);
    setEditAliasDraft(member.alias);
    setEditRoleDraft(member.role ?? "");
    setMemberActionError(null);
  };

  const cancelMemberRename = () => {
    setEditingMemberAlias(null);
    setEditAliasDraft("");
    setEditRoleDraft("");
    setMemberActionError(null);
  };

  const commitMemberRename = async (member: GroupMember) => {
    if (!onRenameMember || renamingMember) return;
    const candidateAlias = editAliasDraft.trim().replace(/^@+/, "");
    const parsed = GroupAliasSchema.safeParse(candidateAlias);
    if (!parsed.success) {
      setMemberActionError(msg.renameMemberInvalidError);
      return;
    }
    const duplicate = activeMembers.some(
      (other) =>
        other.alias.toLowerCase() !== member.alias.toLowerCase() &&
        other.alias.toLowerCase() === parsed.data.toLowerCase(),
    );
    if (duplicate) {
      setMemberActionError(msg.renameMemberDuplicateError);
      return;
    }
    const nextRoleTrimmed = editRoleDraft.trim();
    const roleChanged = nextRoleTrimmed !== (member.role ?? "");
    if (parsed.data === member.alias && !roleChanged) {
      cancelMemberRename();
      return;
    }
    setRenamingMember(true);
    setMemberActionError(null);
    try {
      await onRenameMember(group.id, member.alias, {
        alias: parsed.data,
        ...(roleChanged ? { role: nextRoleTrimmed || null } : {}),
      });
      cancelMemberRename();
    } catch (err) {
      setMemberActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setRenamingMember(false);
    }
  };

  const handleRemoveMemberClick = async (alias: string) => {
    if (removingMemberAlias) return;
    setRemovingMemberAlias(alias);
    setMemberActionError(null);
    try {
      await onRemoveMember(group.id, alias);
      if (editingMemberAlias === alias) {
        cancelMemberRename();
      }
    } catch (err) {
      setMemberActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setRemovingMemberAlias(null);
    }
  };

  return (
    <section
      ref={stageRef}
      className="plexus-group-stage plexus-view-enter"
      aria-label={group.name}
      data-testid="group-view"
    >
      {/* Left/Center Group Chat Column */}
      <div className="plexus-group-main">
        <WorkbenchViewHeader
          icon={<MessagesSquare size={15} />}
          title={group.name}
          badge={`${activeMembers.length} ${msg.membersUnit}`}
          actions={
            <div className="plexus-row-gap" style={{ gap: 6, flexWrap: "wrap" }}>
              <span className="plexus-badge" data-variant="native" title={msg.nativeOnlyBanner}>
                <Shield size={11} />
                {msg.unrestrictedBadge}
              </span>
              {group.paused ? (
                <span className="plexus-badge" data-status="stopped">
                  {msg.pausedBadge}
                </span>
              ) : null}
              {isCoolingDown ? (
                <button
                  type="button"
                  className="plexus-btn-xs plexus-btn-danger"
                  onClick={() => void onResetLoopGuard(group.id)}
                >
                  <ShieldAlert size={11} />
                  <span>
                    {msg.cooldownBadge} · {msg.resetCooldownBtn}
                  </span>
                </button>
              ) : null}
              <button
                type="button"
                className="plexus-btn-xs"
                data-testid="group-add-member-btn"
                onClick={onAddMembersClick}
              >
                <UserPlus size={12} />
                <span>{msg.addMemberBtn}</span>
              </button>
              {group.paused ? (
                <button
                  type="button"
                  className="plexus-btn-xs plexus-btn-primary"
                  onClick={() => void onResumeGroup(group.id)}
                >
                  <Play size={11} />
                  <span>{msg.resumeBtn}</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="plexus-btn-xs"
                  onClick={() => void onPauseGroup(group.id)}
                >
                  <Pause size={11} />
                  <span>{msg.pauseBtn}</span>
                </button>
              )}
              <button
                type="button"
                className="plexus-btn-xs"
                title={msg.toggleDockTooltip}
                aria-pressed={dockOpen}
                onClick={() => setDockOpen((v) => !v)}
              >
                <PanelRight size={12} />
              </button>
            </div>
          }
        />

        {/* Channel Switcher + Member Roster Strip */}
        <div className="plexus-group-subbar">
          <div className="plexus-group-channels" role="tablist" aria-label={msg.channelsTitle}>
            {group.channels.map((ch) => (
              <button
                key={ch.name}
                type="button"
                role="tab"
                aria-selected={activeChannel === ch.name}
                className="plexus-group-channel-pill"
                data-archived={ch.archived ? "true" : "false"}
                onClick={() => setActiveChannel(ch.name)}
                title={ch.topic}
              >
                <Hash size={11} />
                <span>{ch.name}</span>
                {ch.archived ? <span className="plexus-mono-muted">({msg.archivedBadge})</span> : null}
              </button>
            ))}
            {addingChannel ? (
              <form className="plexus-row-gap" style={{ gap: 4 }} onSubmit={(e) => void handleCreateChannelSubmit(e)}>
                <input
                  type="text"
                  className="plexus-input"
                  style={{ height: 24, width: 115, fontSize: 11.5, padding: "2px 6px" }}
                  placeholder={msg.channelNamePlaceholder}
                  value={newChannelName}
                  onChange={(e) => setNewChannelName(e.target.value)}
                  autoFocus
                />
                <button type="submit" className="plexus-btn-xs plexus-btn-primary">
                  ✓
                </button>
                <button
                  type="button"
                  className="plexus-btn-xs"
                  onClick={() => setAddingChannel(false)}
                >
                  ×
                </button>
              </form>
            ) : (
              <button
                type="button"
                className="plexus-btn-xs"
                onClick={() => setAddingChannel(true)}
                title={msg.addChannelBtn}
              >
                <Plus size={11} />
                <span>{msg.addChannelBtn}</span>
              </button>
            )}
          </div>

          <div className="plexus-group-member-strip">
            {activeMembers.map((member) => (
              <div key={member.alias} className="plexus-group-member-pill" data-state={member.state}>
                <button
                  type="button"
                  className="plexus-group-member-pill-main"
                  title={`@${member.alias} (${member.harnessId}) · ${msg.memberStates[member.state]}`}
                  onClick={() => insertTokenRef.current?.(`@${member.alias}`)}
                  onDoubleClick={() => {
                    if (onRenameMember) startMemberRename(member);
                  }}
                >
                  <span
                    className="plexus-status-dot"
                    data-status={
                      member.state === "working"
                        ? "running"
                        : member.state === "stopped"
                          ? "errored"
                          : member.state === "paused"
                            ? "stopped"
                            : "completed"
                    }
                    data-running={member.state === "working" ? "true" : "false"}
                  />
                  <span className="plexus-group-member-alias">@{member.alias}</span>
                  <span className="plexus-mono-muted" style={{ fontSize: 10.5 }}>
                    {member.harnessId}
                  </span>
                </button>
                {onOpenSession ? (
                  <button
                    type="button"
                    className="plexus-group-member-inspect"
                    title={msg.openSessionBtn}
                    disabled={!member.mirrorSessionId}
                    onClick={() => {
                      if (member.mirrorSessionId) onOpenSession(member.mirrorSessionId);
                    }}
                  >
                    <ExternalLink size={10} />
                  </button>
                ) : null}
              </div>
            ))}
          </div>
        </div>

        {/* Unified Multimodal Message Timeline */}
        <div className="plexus-group-timeline" data-testid="group-message-timeline">
          {channelMessages.length === 0 && activeStreams.length === 0 ? (
            <div className="plexus-group-timeline-empty">{msg.emptyMessagesHint}</div>
          ) : null}

          {channelMessages.map((item) => {
            if (item.fromKind === "system" || item.fromKind === "kanban") {
              return (
                <div key={item.id} className="plexus-group-event-strip" data-kind={item.fromKind}>
                  <span className="plexus-group-seq">#{item.seq}</span>
                  <span className="plexus-badge" style={{ fontSize: 10 }}>
                    {localizeGroupSender(item.fromKind, item.fromAlias, locale)}
                  </span>
                  <span className="plexus-group-event-body">{item.body}</span>
                  <span className="plexus-mono-muted" style={{ fontSize: 10.5, marginLeft: "auto" }}>
                    {formatTime(item.createdAt)}
                  </span>
                </div>
              );
            }

            const senderMember =
              item.fromKind === "member"
                ? activeMembers.find((m) => m.alias === item.fromAlias)
                : undefined;

            return (
              <GroupMessageCard
                key={item.id}
                item={item}
                senderMember={senderMember}
                locale={locale}
                mentionAllLabel={msg.mentionAllLabel}
                expandLabel={sessionMsg.expandPrompt}
                collapseLabel={sessionMsg.collapsePrompt}
                copyLabel={sessionMsg.copyCodeBtn}
                copiedLabel={sessionMsg.copiedCodeBtn}
                onPreviewImage={(src, alt) => setLightboxImage({ src, alt })}
              />
            );
          })}

          {activeStreams.map((stream) => (
            <article
              key={`stream:${stream.alias}`}
              className="plexus-group-message is-streaming"
              data-from-kind="member"
            >
              <header className="plexus-group-message-head">
                <div className="plexus-row-gap" style={{ gap: 6 }}>
                  <span className="plexus-status-dot" data-status="running" data-running="true" />
                  <strong className="plexus-group-sender">@{stream.alias}</strong>
                  <span className="plexus-badge plexus-shimmer-text">{msg.streamingLabel}</span>
                </div>
              </header>
              {stream.reasoning ? <ReasoningBlock text={stream.reasoning} /> : null}
              {stream.tools.length > 0 ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {stream.tools.map((t) => (
                    <ToolCallCard
                      key={t.id}
                      item={{
                        kind: "merged_tool",
                        id: t.id,
                        callId: t.callId,
                        toolName: t.toolName,
                        title: t.title,
                        toolKind: t.toolKind,
                        target: t.target,
                        arguments: t.arguments,
                        status: t.status,
                        output: t.output,
                        error: t.error,
                        durationMs: t.durationMs,
                      }}
                    />
                  ))}
                </div>
              ) : null}
              {stream.text ? (
                <div className="plexus-group-message-body">
                  <MarkdownBlocks
                    markdown={stream.text}
                    copyLabel={sessionMsg.copyCodeBtn}
                    copiedLabel={sessionMsg.copiedCodeBtn}
                  />
                </div>
              ) : null}
            </article>
          ))}
          <div ref={timelineEndRef} />
        </div>

        {/* Unified Multimodal Composer (shared single source of truth with SessionInspectorView) */}
        <SessionComposer
          fullWidth
          resetKey={group.id}
          disabled={group.paused}
          skills={skills}
          mentions={mentionOptions}
          quickMentions={quickMentions}
          insertTokenRef={insertTokenRef}
          placeholder={group.paused ? msg.composerPausedHint : msg.composerPlaceholder}
          sendLabel={msg.sendBtn}
          sendTestId="group-send-btn"
          composerTestId="group-composer"
          showSteerToggle={false}
          onSend={async (req) => {
            await onPostMessage(group.id, {
              channel: activeChannel,
              body: req.prompt,
              ...(req.images && req.images.length > 0 ? { images: req.images } : {}),
              ...(req.files && req.files.length > 0 ? { files: req.files } : {}),
              ...(req.skills && req.skills.length > 0 ? { skills: req.skills } : {}),
            });
          }}
        />
      </div>

      {/* Resizable 20%–80% Coordination Dock */}
      {dockOpen ? (
        <>
          <ResizableSplitter
            ariaLabel="Resize group dock"
            value={clampedDockWidth}
            min={minDock}
            max={maxDock}
            direction="right"
            onChange={(w) => setDockWidth(w)}
            onReset={() => setDockWidth(420)}
          />
          <aside className="plexus-group-dock" style={{ width: clampedDockWidth }}>
            <div className="plexus-group-dock-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={dockTab === "kanban"}
                className="plexus-group-dock-tab"
                onClick={() => setDockTab("kanban")}
              >
                <Kanban size={12} />
                <span>{msg.dockKanbanTab}</span>
                <span className="plexus-badge" style={{ fontSize: 10 }}>
                  {boardCards.length}
                </span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={dockTab === "members"}
                className="plexus-group-dock-tab"
                onClick={() => setDockTab("members")}
              >
                <Users size={12} />
                <span>{msg.dockMembersTab}</span>
                <span className="plexus-badge" style={{ fontSize: 10 }}>
                  {activeMembers.length}
                </span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={dockTab === "guard"}
                className="plexus-group-dock-tab"
                onClick={() => setDockTab("guard")}
              >
                <Shield size={12} />
                <span>{msg.dockGuardTab}</span>
              </button>
            </div>

            <div className="plexus-group-dock-body">
              {dockTab === "kanban" ? (
                <KanbanBoardView
                  compact
                  boards={board ? [board] : []}
                  activeBoardId={group.boardId}
                  cards={boardCards}
                  leases={kanbanLeases}
                  dispatchMembers={activeMembers.map((m) => ({
                    alias: m.alias,
                    harnessId: m.harnessId,
                    role: m.role,
                  }))}
                  onCreateCard={onCreateCard}
                  onMoveCard={onMoveCard}
                  onDispatchCard={(cardId, memberAlias) =>
                    void onDispatchCard(group.id, cardId, memberAlias)
                  }
                  onOpenSession={onOpenSession}
                />
              ) : dockTab === "members" ? (
                <div className="plexus-group-roster-list">
                  {memberActionError ? (
                    <div
                      role="alert"
                      className="plexus-subcard"
                      style={{
                        borderColor: "rgba(224, 108, 117, 0.45)",
                        background: "rgba(224, 108, 117, 0.1)",
                        color: "var(--plexus-red)",
                        fontSize: 12,
                        padding: "7px 10px",
                      }}
                    >
                      {memberActionError}
                    </div>
                  ) : null}
                  {activeMembers.map((m: GroupMember) => {
                    const isEditing = editingMemberAlias === m.alias;
                    const isRemoving = removingMemberAlias === m.alias;
                    return (
                      <div key={m.alias} className="plexus-subcard plexus-group-roster-card">
                        <div className="plexus-row-between" style={{ gap: 6 }}>
                          <div className="plexus-row-gap" style={{ gap: 6, minWidth: 0 }}>
                            <span
                              className="plexus-status-dot"
                              data-status={
                                m.state === "working"
                                  ? "running"
                                  : m.state === "stopped"
                                    ? "errored"
                                    : "completed"
                              }
                              data-running={m.state === "working" ? "true" : "false"}
                            />
                            <strong
                              onDoubleClick={() => {
                                if (onRenameMember) startMemberRename(m);
                              }}
                            >
                              @{m.alias}
                            </strong>
                            <span className="plexus-badge">{m.harnessId}</span>
                            <span className="plexus-chip">{msg.memberStates[m.state]}</span>
                            {m.role ? <span className="plexus-chip">{m.role}</span> : null}
                          </div>
                          <div className="plexus-row-gap" style={{ gap: 4, flexShrink: 0 }}>
                            {onOpenSession ? (
                              <button
                                type="button"
                                className="plexus-btn-xs"
                                disabled={!m.mirrorSessionId}
                                onClick={() => {
                                  if (m.mirrorSessionId) onOpenSession(m.mirrorSessionId);
                                }}
                              >
                                <ExternalLink size={11} />
                                <span>{msg.openSessionBtn}</span>
                              </button>
                            ) : null}
                            {onRenameMember ? (
                              <button
                                type="button"
                                className="plexus-btn-xs"
                                aria-label={`${msg.renameMemberBtn} @${m.alias}`}
                                title={msg.renameMemberBtn}
                                data-testid={`group-rename-member-${m.alias}`}
                                disabled={isRemoving || renamingMember}
                                onClick={() =>
                                  isEditing ? cancelMemberRename() : startMemberRename(m)
                                }
                              >
                                <Pencil size={11} />
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className="plexus-btn-xs plexus-btn-danger"
                              aria-label={`${msg.removeMemberBtn} @${m.alias}`}
                              title={msg.removeMemberHint}
                              data-testid={`group-remove-member-${m.alias}`}
                              disabled={isRemoving}
                              onClick={() => void handleRemoveMemberClick(m.alias)}
                            >
                              <Trash2 size={11} />
                            </button>
                          </div>
                        </div>

                        {isEditing ? (
                          <form
                            className="plexus-group-rename-form"
                            onSubmit={(e) => {
                              e.preventDefault();
                              void commitMemberRename(m);
                            }}
                          >
                            <input
                              type="text"
                              className="plexus-input"
                              aria-label={msg.renameMemberPlaceholder}
                              placeholder={msg.renameMemberPlaceholder}
                              value={editAliasDraft}
                              onChange={(e) => {
                                setEditAliasDraft(e.target.value);
                                setMemberActionError(null);
                              }}
                              onKeyDown={(e) => {
                                if (e.key === "Escape") {
                                  e.preventDefault();
                                  cancelMemberRename();
                                }
                              }}
                              autoFocus
                            />
                            <input
                              type="text"
                              className="plexus-input"
                              aria-label={msg.renameMemberRolePlaceholder}
                              placeholder={msg.renameMemberRolePlaceholder}
                              value={editRoleDraft}
                              onChange={(e) => setEditRoleDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Escape") {
                                  e.preventDefault();
                                  cancelMemberRename();
                                }
                              }}
                            />
                            <div className="plexus-row-gap" style={{ gap: 6 }}>
                              <button
                                type="submit"
                                className="plexus-btn-xs plexus-btn-primary"
                                disabled={renamingMember}
                                data-testid="group-rename-member-save"
                              >
                                <Check size={11} />
                                <span>{msg.renameMemberSaveBtn}</span>
                              </button>
                              <button
                                type="button"
                                className="plexus-btn-xs"
                                disabled={renamingMember}
                                onClick={cancelMemberRename}
                              >
                                <X size={11} />
                                <span>{msg.renameMemberCancelBtn}</span>
                              </button>
                            </div>
                          </form>
                        ) : null}

                        {m.title ? (
                          <div style={{ fontSize: 12, color: "var(--plexus-text-2)" }}>{m.title}</div>
                        ) : null}
                        <div className="plexus-mono-muted" style={{ fontSize: 11, wordBreak: "break-all" }}>
                          {msg.nativeSessionIdLabel}: {m.nativeSessionId}
                        </div>
                        {m.cwd ? (
                          <div className="plexus-mono-muted" style={{ fontSize: 11, wordBreak: "break-all" }}>
                            {m.cwd}
                          </div>
                        ) : null}
                        <div className="plexus-row-gap" style={{ gap: 4, flexWrap: "wrap", marginTop: 4 }}>
                          <span className="plexus-badge" data-variant="native" style={{ fontSize: 10 }}>
                            <Shield size={10} />
                            {msg.unrestrictedBadge}
                          </span>
                          {group.channels
                            .filter((c) => !c.archived && c.name !== GROUP_DEFAULT_CHANNEL)
                            .map((c) => {
                              const sub = m.channels.includes(c.name);
                              return (
                                <button
                                  key={c.name}
                                  type="button"
                                  className="plexus-chip"
                                  data-active={sub ? "true" : "false"}
                                  onClick={() =>
                                    void onToggleMemberChannel(group.id, m.alias, c.name, !sub)
                                  }
                                >
                                  #{c.name} {sub ? "✓" : "+"}
                                </button>
                              );
                            })}
                        </div>
                      </div>
                    );
                  })}
                  <button
                    type="button"
                    className="plexus-btn"
                    style={{ width: "100%" }}
                    onClick={onAddMembersClick}
                  >
                    <UserPlus size={13} />
                    <span>{msg.addMemberBtn}</span>
                  </button>
                </div>
              ) : (
                <div className="plexus-group-guard-panel">
                  <form className="plexus-subcard plexus-group-guard-form" onSubmit={(e) => void handleSaveGuard(e)}>
                    <div className="plexus-row-between">
                      <strong>{msg.loopGuardTitle}</strong>
                      {isCoolingDown ? (
                        <button
                          type="button"
                          className="plexus-btn-xs plexus-btn-danger"
                          onClick={() => void onResetLoopGuard(group.id)}
                        >
                          {msg.resetCooldownBtn}
                        </button>
                      ) : null}
                    </div>
                    <p className="plexus-mono-muted" style={{ fontSize: 11.5, margin: 0 }}>
                      {msg.loopGuardDesc}
                    </p>
                    <label className="plexus-checkbox-row">
                      <input
                        type="checkbox"
                        checked={guardEnabled}
                        onChange={(e) => setGuardEnabled(e.target.checked)}
                      />
                      <span>{msg.loopGuardEnabled}</span>
                    </label>
                    <label className="plexus-field">
                      <span>{msg.loopGuardMaxEvents}</span>
                      <input
                        type="number"
                        min={2}
                        max={200}
                        className="plexus-input"
                        value={guardMaxEvents}
                        onChange={(e) => setGuardMaxEvents(Number(e.target.value))}
                      />
                    </label>
                    <label className="plexus-field">
                      <span>{msg.loopGuardWindowSec}</span>
                      <input
                        type="number"
                        min={10}
                        max={3600}
                        className="plexus-input"
                        value={guardWindowSec}
                        onChange={(e) => setGuardWindowSec(Number(e.target.value))}
                      />
                    </label>
                    <label className="plexus-field">
                      <span>{msg.loopGuardCooldownSec}</span>
                      <input
                        type="number"
                        min={10}
                        max={7200}
                        className="plexus-input"
                        value={guardCooldownSec}
                        onChange={(e) => setGuardCooldownSec(Number(e.target.value))}
                      />
                    </label>
                    <div className="plexus-row-between">
                      <button type="submit" className="plexus-btn plexus-btn-primary">
                        {msg.loopGuardSaveBtn}
                      </button>
                      {guardSavedHint ? (
                        <span className="plexus-mono-muted" style={{ color: "var(--plexus-green)" }}>
                          {msg.loopGuardSaved}
                        </span>
                      ) : null}
                    </div>
                  </form>

                  <div className="plexus-subcard" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <strong>{msg.channelsTitle}</strong>
                    {group.channels.map((ch) => (
                      <div key={ch.name} className="plexus-row-between" style={{ gap: 6 }}>
                        <span className="plexus-row-gap" style={{ gap: 5 }}>
                          <Hash size={12} />
                          <span>{ch.name}</span>
                          {ch.archived ? <span className="plexus-chip">{msg.archivedBadge}</span> : null}
                        </span>
                        {ch.name !== GROUP_DEFAULT_CHANNEL && !ch.archived ? (
                          <button
                            type="button"
                            className="plexus-btn-xs"
                            onClick={() => void onArchiveChannel(group.id, ch.name)}
                          >
                            <Archive size={11} />
                            <span>{msg.archiveChannelBtn}</span>
                          </button>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </aside>
        </>
      ) : null}

      <ImageLightbox
        image={lightboxImage}
        closeLabel={sessionMsg.closeLightbox}
        onClose={() => setLightboxImage(null)}
      />
    </section>
  );
}
