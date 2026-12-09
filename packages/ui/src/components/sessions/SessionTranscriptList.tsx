import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  FileCode2,
  Loader2,
  Terminal,
  X,
  XCircle,
} from "lucide-react";
import type { SessionTranscriptEntry } from "@plexus/protocol";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";
import { ResizableViewport } from "../layout/ResizableViewport.js";
import { MarkdownBlocks } from "./MarkdownBlocks.js";

export interface SessionTranscriptListProps {
  entries: SessionTranscriptEntry[];
  fallbackStreamText?: string;
  isRunning?: boolean;
}

interface MergedToolCallItem {
  kind: "merged_tool";
  id: string;
  callId: string;
  toolName: string;
  title?: string;
  toolKind?: string;
  target?: string;
  arguments?: unknown;
  status: "running" | "completed" | "failed";
  output?: string;
  error?: string;
  durationMs?: number;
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

function isLongPrompt(text: string): boolean {
  if (text.length > 480) return true;
  let lineCount = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      lineCount += 1;
      if (lineCount > 8) return true;
    }
  }
  return false;
}

function CopyTextButton({
  value,
  copyLabel,
  copiedLabel,
}: {
  value: string;
  copyLabel: string;
  copiedLabel: string;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(value).catch(() => {});
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <button
      type="button"
      className="sc-copy-mini"
      onClick={handleCopy}
      title={copied ? copiedLabel : copyLabel}
    >
      {copied ? <Check size={11} /> : <Copy size={11} />}
      <span>{copied ? copiedLabel : copyLabel}</span>
    </button>
  );
}

function ToolCallCard({ item }: { item: MergedToolCallItem }) {
  const locale = usePlexusStore((s) => s.locale);
  const msg = getMessages(locale).sessions;
  const [open, setOpen] = useState(item.status === "failed");

  const statusIcon =
    item.status === "running" ? (
      <Loader2 size={12} className="plexus-spin" style={{ color: "var(--plexus-accent)" }} />
    ) : item.status === "completed" ? (
      <CheckCircle2 size={12} style={{ color: "var(--plexus-green, #7aae66)" }} />
    ) : (
      <XCircle size={12} style={{ color: "var(--plexus-red, #e06c75)" }} />
    );

  const formattedArgs = useMemo(() => {
    if (item.arguments === undefined) return undefined;
    try {
      return typeof item.arguments === "string"
        ? item.arguments
        : JSON.stringify(item.arguments, null, 2);
    } catch {
      return String(item.arguments);
    }
  }, [item.arguments]);

  return (
    <div
      className={`sc-tool-card ${item.status === "running" ? "is-running" : ""}`}
      data-testid="session-tool-card"
      data-tool-status={item.status}
    >
      {item.status === "running" ? <span className="sc-tool-progress" aria-hidden="true" /> : null}
      <button
        type="button"
        className="sc-tool-head"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="plexus-row-gap" style={{ gap: 7, minWidth: 0 }}>
          {statusIcon}
          <Terminal size={12} style={{ color: "var(--plexus-muted)", flexShrink: 0 }} />
          <strong style={{ fontSize: 12 }}>{item.title || item.toolName}</strong>
          {item.target ? (
            <code
              className="plexus-path-trunc"
              style={{ maxWidth: 340, fontSize: 11, color: "var(--plexus-muted)" }}
            >
              {item.target}
            </code>
          ) : null}
        </span>
        <span className="plexus-row-gap" style={{ gap: 6, flexShrink: 0 }}>
          {item.durationMs !== undefined ? (
            <span className="plexus-mono-muted" style={{ fontSize: 11 }}>
              <Clock size={10} style={{ marginRight: 3, verticalAlign: "middle" }} />
              {item.durationMs}ms
            </span>
          ) : null}
          {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        </span>
      </button>

      {open ? (
        <div className="sc-tool-body">
          {formattedArgs ? (
            <div className="sc-tool-section">
              <div className="plexus-row-between" style={{ gap: 8 }}>
                <span className="plexus-section-label">{msg.argsLabel}</span>
                <CopyTextButton
                  value={formattedArgs}
                  copyLabel={msg.copyCodeBtn}
                  copiedLabel={msg.copiedCodeBtn}
                />
              </div>
              <ResizableViewport
                storageKey="session-tool-args"
                defaultHeight={280}
                minHeight={110}
                className="sc-tool-viewport"
              >
                <pre className="sc-tool-pre">
                  <code>{formattedArgs}</code>
                </pre>
              </ResizableViewport>
            </div>
          ) : null}
          {item.output ? (
            <div className="sc-tool-section">
              <div className="plexus-row-between" style={{ gap: 8 }}>
                <span className="plexus-section-label">{msg.outputLabel}</span>
                <CopyTextButton
                  value={item.output}
                  copyLabel={msg.copyCodeBtn}
                  copiedLabel={msg.copiedCodeBtn}
                />
              </div>
              <ResizableViewport
                storageKey="session-tool-output"
                defaultHeight={300}
                minHeight={110}
                className="sc-tool-viewport"
              >
                <pre className="sc-tool-pre is-wrap">
                  <code>{item.output}</code>
                </pre>
              </ResizableViewport>
            </div>
          ) : null}
          {item.error ? (
            <div className="sc-tool-section">
              <div className="plexus-row-between" style={{ gap: 8 }}>
                <span className="plexus-section-label" style={{ color: "var(--plexus-red, #e06c75)" }}>
                  {msg.errorLabel}
                </span>
                <CopyTextButton
                  value={item.error}
                  copyLabel={msg.copyCodeBtn}
                  copiedLabel={msg.copiedCodeBtn}
                />
              </div>
              <ResizableViewport
                storageKey="session-tool-error"
                defaultHeight={260}
                minHeight={110}
                className="sc-tool-viewport"
              >
                <pre className="sc-tool-pre is-wrap is-error">
                  <code>{item.error}</code>
                </pre>
              </ResizableViewport>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function ReasoningBlock({ text }: { text: string }) {
  const locale = usePlexusStore((s) => s.locale);
  const msg = getMessages(locale).sessions;
  const [open, setOpen] = useState(false);

  return (
    <div className="sc-thinking-box" data-testid="session-thinking-block">
      <button
        type="button"
        className="sc-thinking-toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="plexus-row-gap" style={{ gap: 6 }}>
          <Brain size={12} style={{ color: "var(--plexus-accent)" }} />
          <span>{msg.thinkingTitle}</span>
          <span className="plexus-mono-muted">({text.length} chars)</span>
        </span>
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
      </button>
      {open ? (
        <ResizableViewport
          storageKey="session-thinking"
          defaultHeight={280}
          minHeight={110}
          className="sc-thinking-viewport"
        >
          <div className="sc-thinking-body">{text}</div>
        </ResizableViewport>
      ) : null}
    </div>
  );
}

function UserMessageCard({
  item,
  expandLabel,
  collapseLabel,
  retryBadgePrefix,
  onPreviewImage,
}: {
  item: Extract<SessionTranscriptEntry, { kind: "user_message" }>;
  expandLabel: string;
  collapseLabel: string;
  retryBadgePrefix: string;
  onPreviewImage: (src: string, alt: string) => void;
}) {
  const long = isLongPrompt(item.text);
  const [expanded, setExpanded] = useState(false);
  const hasSkills = Boolean(item.skills && item.skills.length > 0);
  const hasRetry = typeof item.retryCount === "number" && item.retryCount > 0;

  return (
    <div className="sc-user-card" data-testid="session-user-message">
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
      <div className={`sc-user-text ${long && !expanded ? "is-collapsed" : ""}`}>
        {item.text}
      </div>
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
      {item.images && item.images.length > 0 ? (
        <div className="sc-attach-strip" style={{ marginTop: 8 }}>
          {item.images.map((img, i) => {
            const name = img.name ?? `image.${img.mimeType.split("/")[1] ?? "png"}`;
            return img.dataUrl ? (
              <button
                key={i}
                type="button"
                className="sc-attach-chip is-clickable"
                onClick={() => onPreviewImage(img.dataUrl!, name)}
              >
                <img className="sc-attach-thumb" src={img.dataUrl} alt={name} />
                <span>{name}</span>
              </button>
            ) : (
              <span key={i} className="sc-attach-chip">
                <span>{name}</span>
              </span>
            );
          })}
        </div>
      ) : null}
      {item.files && item.files.length > 0 ? (
        <div className="sc-attach-strip" style={{ marginTop: 8 }}>
          {item.files.map((f, i) => (
            <span key={i} className="sc-attach-chip">
              <FileCode2 size={12} />
              <span>{f.name}</span>
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Structured ZCode-faithful session conversation view rendering centered reading-width
 * user prompt cards (with collapsible long prompts & image lightbox), collapsible thinking
 * blocks, merged tool call cards with copper progress sweep, Markdown responses, compact
 * token usage pills, system notices, and sticky bottom auto-scroll.
 */
export function SessionTranscriptList({
  entries,
  fallbackStreamText = "",
  isRunning = false,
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

  useEffect(() => {
    if (!lightboxImage || typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setLightboxImage(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lightboxImage]);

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

      {lightboxImage ? (
        <div
          className="sc-lightbox-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={lightboxImage.alt}
          onClick={() => setLightboxImage(null)}
        >
          <div className="sc-lightbox-card" onClick={(e) => e.stopPropagation()}>
            <div className="plexus-row-between" style={{ gap: 10 }}>
              <span className="plexus-mono-muted">{lightboxImage.alt}</span>
              <button
                type="button"
                className="plexus-btn-xs"
                aria-label={msg.closeLightbox}
                onClick={() => setLightboxImage(null)}
              >
                <X size={12} />
                <span>{msg.closeLightbox}</span>
              </button>
            </div>
            <img className="sc-lightbox-img" src={lightboxImage.src} alt={lightboxImage.alt} />
          </div>
        </div>
      ) : null}
    </div>
  );
}
