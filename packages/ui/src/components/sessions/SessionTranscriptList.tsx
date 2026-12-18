import React, { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ArrowDown, ChevronDown, ChevronRight, GitBranch } from "lucide-react";
import type { SessionTranscriptEntry } from "@plexus/protocol";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";
import { MarkdownBlocks } from "./MarkdownBlocks.js";
import {
  AttachmentDisplayStrip,
  ImageLightbox,
  ReasoningBlock,
  ToolCallCard,
  isLongPrompt,
  type MergedToolCallItem,
} from "./TranscriptPrimitives.js";

export interface SessionTranscriptListProps {
  entries: SessionTranscriptEntry[];
  fallbackStreamText?: string;
  isRunning?: boolean;
  onBranchFromTurn?: (turnIndex: number) => Promise<void> | void;
}

type DisplayTranscriptItem = SessionTranscriptEntry | MergedToolCallItem;

function mergeToolCalls(entries: SessionTranscriptEntry[]): DisplayTranscriptItem[] {
  const out: DisplayTranscriptItem[] = [];
  const toolIndexByCallId = new Map<string, number>();

  for (const entry of entries) {
    if (entry.kind === "tool_call") {
      const merged: MergedToolCallItem = {
        kind: "merged_tool",
        id: entry.id,
        callId: entry.callId,
        toolName: entry.toolName,
        title: entry.title,
        toolKind: entry.toolKind,
        target: entry.target,
        arguments: entry.arguments,
        status: entry.status,
        output: entry.output,
        error: entry.error,
        durationMs: entry.durationMs,
      };
      toolIndexByCallId.set(entry.callId, out.length);
      out.push(merged);
      continue;
    }

    if (entry.kind === "tool_result") {
      const idx = toolIndexByCallId.get(entry.callId);
      if (idx !== undefined) {
        const existing = out[idx] as MergedToolCallItem;
        out[idx] = {
          ...existing,
          status: entry.status,
          ...(entry.output !== undefined ? { output: entry.output } : {}),
          ...(entry.error !== undefined ? { error: entry.error } : {}),
          ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
        };
        continue;
      }
      out.push({
        kind: "merged_tool",
        id: entry.id,
        callId: entry.callId,
        toolName: entry.toolName ?? "tool",
        status: entry.status,
        output: entry.output,
        error: entry.error,
        durationMs: entry.durationMs,
      });
      continue;
    }

    if (entry.kind === "usage") {
      // Usage snapshots are aggregated at the whole-session header level (never per-instruction pills).
      continue;
    }

    out.push(entry);
  }

  return out;
}

function UserMessageCard({
  item,
  expandLabel,
  collapseLabel,
  retryBadgePrefix,
  branchFromTurnLabel,
  onBranchFromTurn,
  onPreviewImage,
}: {
  item: Extract<SessionTranscriptEntry, { kind: "user_message" }>;
  expandLabel: string;
  collapseLabel: string;
  retryBadgePrefix: string;
  branchFromTurnLabel: string;
  onBranchFromTurn?: (turnIndex: number) => Promise<void> | void;
  onPreviewImage: (src: string, alt: string) => void;
}) {
  const long = isLongPrompt(item.text);
  const [expanded, setExpanded] = useState(false);
  const hasSkills = Boolean(item.skills && item.skills.length > 0);
  const hasRetry = typeof item.retryCount === "number" && item.retryCount > 0;
  const canBranch = Boolean(onBranchFromTurn && typeof item.turnIndex === "number");

  return (
    <div className="sc-user-card" data-testid="session-user-message">
      {canBranch ? (
        <button
          type="button"
          className="sc-turn-branch-btn"
          data-testid={`session-branch-turn-${item.turnIndex}`}
          title={branchFromTurnLabel}
          onClick={() => void onBranchFromTurn?.(item.turnIndex!)}
        >
          <GitBranch size={11} />
          <span>{branchFromTurnLabel}</span>
        </button>
      ) : null}
      {hasSkills || hasRetry ? (
        <div className="plexus-row-gap" style={{ gap: 4, marginBottom: 6, flexWrap: "wrap" }}>
          {item.skills?.map((s) => (
            <span key={s} className="plexus-badge">
              /{s}
            </span>
          ))}
          {hasRetry ? (
            <span className="plexus-badge sc-retry-badge" data-testid="session-prompt-retry-badge">
              {retryBadgePrefix}
              {item.retryCount}
            </span>
          ) : null}
        </div>
      ) : null}
      {item.text ? (
        <div className={`sc-user-text ${long && !expanded ? "is-collapsed" : ""}`}>
          {item.text}
        </div>
      ) : null}
      {long ? (
        <button
          type="button"
          className="sc-prompt-toggle"
          data-testid="session-prompt-toggle"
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
    </div>
  );
}

/**
 * Structured session conversation view rendering centered reading-width user prompt cards
 * (with collapsible long prompts & image lightbox), collapsible thinking blocks, merged tool
 * call cards with copper progress sweep, Markdown responses, system notices, and sticky bottom auto-scroll.
 */
export function SessionTranscriptList({
  entries,
  fallbackStreamText = "",
  isRunning = false,
  onBranchFromTurn,
}: SessionTranscriptListProps) {
  const locale = usePlexusStore((s) => s.locale);
  const msg = getMessages(locale).sessions;
  const displayItems = useMemo(() => mergeToolCalls(entries), [entries]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const nearBottomRef = useRef(true);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [lightboxImage, setLightboxImage] = useState<{ src: string; alt: string } | null>(null);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distance <= 72;
    nearBottomRef.current = nearBottom;
    setShowScrollBottom(!nearBottom && el.scrollHeight > el.clientHeight + 90);
  };

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !nearBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [displayItems.length, fallbackStreamText]);

  const scrollToBottom = () => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    nearBottomRef.current = true;
    setShowScrollBottom(false);
  };

  return (
    <div className="sc-transcript-wrap">
      <div
        ref={scrollRef}
        className="sc-transcript"
        data-testid="session-stream-output"
        onScroll={handleScroll}
      >
        <div className="sc-transcript-inner">
          {displayItems.length === 0 ? (
            fallbackStreamText ? (
              <MarkdownBlocks
                markdown={fallbackStreamText}
                copyLabel={msg.copyCodeBtn}
                copiedLabel={msg.copiedCodeBtn}
              />
            ) : (
              <div className="plexus-mono-muted">
                {isRunning ? msg.awaitingStream : msg.emptyHint}
              </div>
            )
          ) : (
            displayItems.map((item) => {
              if (item.kind === "merged_tool") {
                return <ToolCallCard key={item.id} item={item} />;
              }

              if (item.kind === "user_message") {
                return (
                  <UserMessageCard
                    key={item.id}
                    item={item}
                    expandLabel={msg.expandPrompt}
                    collapseLabel={msg.collapsePrompt}
                    retryBadgePrefix={msg.retryBadgePrefix}
                    branchFromTurnLabel={msg.branchFromTurnBtn}
                    onBranchFromTurn={onBranchFromTurn}
                    onPreviewImage={(src, alt) => setLightboxImage({ src, alt })}
                  />
                );
              }

              if (item.kind === "reasoning") {
                return <ReasoningBlock key={item.id} text={item.text} />;
              }

              if (item.kind === "text") {
                return (
                  <MarkdownBlocks
                    key={item.id}
                    markdown={item.text}
                    copyLabel={msg.copyCodeBtn}
                    copiedLabel={msg.copiedCodeBtn}
                  />
                );
              }

              if (item.kind === "system_notice") {
                return (
                  <div key={item.id} className="sc-notice" data-testid="session-system-notice">
                    <AlertTriangle
                      size={12}
                      style={{ marginRight: 6, verticalAlign: "middle", color: "var(--plexus-accent)" }}
                    />
                    <span>{item.message}</span>
                  </div>
                );
              }

              if (item.kind === "turn_status" && item.error) {
                return (
                  <div
                    key={item.id}
                    className="sc-notice"
                    style={{ borderColor: "var(--plexus-red, #e06c75)" }}
                  >
                    {item.error}
                  </div>
                );
              }

              return null;
            })
          )}
        </div>
      </div>

      {showScrollBottom ? (
        <button
          type="button"
          className="sc-scroll-bottom-btn"
          onClick={scrollToBottom}
        >
          <ArrowDown size={12} />
          <span>{msg.scrollToBottom}</span>
        </button>
      ) : null}

      <ImageLightbox
        image={lightboxImage}
        closeLabel={msg.closeLightbox}
        onClose={() => setLightboxImage(null)}
      />
    </div>
  );
}
