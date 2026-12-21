import React, { useEffect, useMemo, useState } from "react";
import {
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
import type { PersistedAttachmentFile, PersistedAttachmentImage } from "@plexus/protocol";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";
import { ResizableViewport } from "../layout/ResizableViewport.js";

export interface MergedToolCallItem {
  kind: "merged_tool";
  id: string;
  seq?: number;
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

export function isLongPrompt(text: string): boolean {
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

/**
 * Resolves a displayable image URL from a persisted attachment, preferring inline `dataUrl`
 * and seamlessly falling back to the authenticated daemon attachment endpoint for large images.
 */
export function resolvePersistedImageSrc(
  img: PersistedAttachmentImage,
  daemonUrl?: string,
  token?: string,
): string | undefined {
  if (img.dataUrl) return img.dataUrl;
  if (!img.attachmentUrl) return undefined;
  const base = (daemonUrl ?? "").replace(/\/+$/, "");
  const path = img.attachmentUrl.startsWith("/") ? img.attachmentUrl : `/${img.attachmentUrl}`;
  const qs = token ? `${path.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}` : "";
  return `${base}${path}${qs}`;
}

export function CopyTextButton({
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

export function ToolCallCard({ item }: { item: MergedToolCallItem }) {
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
                <span
                  className="plexus-section-label"
                  style={{ color: "var(--plexus-red, #e06c75)" }}
                >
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

export function ReasoningBlock({ text }: { text: string }) {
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

export interface AttachmentDisplayStripProps {
  skills?: readonly string[];
  images?: readonly PersistedAttachmentImage[];
  files?: readonly PersistedAttachmentFile[];
  onPreviewImage?: (src: string, alt: string) => void;
  showSkills?: boolean;
}

/**
 * Shared multimodal attachment display strip (invoked `/skills`, clickable image thumbnails,
 * and file attachment chips) reused identically by Session and Group message cards.
 */
export function AttachmentDisplayStrip({
  skills,
  images,
  files,
  onPreviewImage,
  showSkills = true,
}: AttachmentDisplayStripProps) {
  const baseUrl = usePlexusStore((s) => s.baseUrl);
  const token = usePlexusStore((s) => s.token);
  const hasSkills = showSkills && Boolean(skills && skills.length > 0);
  const hasImages = Boolean(images && images.length > 0);
  const hasFiles = Boolean(files && files.length > 0);
  if (!hasSkills && !hasImages && !hasFiles) return null;

  return (
    <>
      {hasSkills ? (
        <div className="plexus-row-gap" style={{ gap: 4, flexWrap: "wrap", marginTop: 6 }}>
          {skills!.map((s) => (
            <span key={s} className="plexus-badge" data-testid="message-skill-badge">
              /{s}
            </span>
          ))}
        </div>
      ) : null}
      {hasImages ? (
        <div className="sc-attach-strip" style={{ marginTop: 8 }} data-testid="message-images-strip">
          {images!.map((img, i) => {
            const name = img.name ?? `image.${img.mimeType.split("/")[1] ?? "png"}`;
            const src = resolvePersistedImageSrc(img, baseUrl, token);
            return src && onPreviewImage ? (
              <button
                key={`${name}-${i}`}
                type="button"
                className="sc-attach-chip is-clickable"
                title={img.path ?? name}
                onClick={() => onPreviewImage(src, name)}
              >
                <img className="sc-attach-thumb" src={src} alt={name} />
                <span>{name}</span>
              </button>
            ) : (
              <span key={`${name}-${i}`} className="sc-attach-chip" title={img.path ?? name}>
                <span>{name}</span>
              </span>
            );
          })}
        </div>
      ) : null}
      {hasFiles ? (
        <div className="sc-attach-strip" style={{ marginTop: 8 }} data-testid="message-files-strip">
          {files!.map((f, i) => (
            <span key={`${f.name}-${i}`} className="sc-attach-chip" title={f.path ?? f.name}>
              <FileCode2 size={12} />
              <span>{f.name}</span>
            </span>
          ))}
        </div>
      ) : null}
    </>
  );
}

export function ImageLightbox({
  image,
  closeLabel,
  onClose,
}: {
  image: { src: string; alt: string } | null;
  closeLabel: string;
  onClose: () => void;
}) {
  useEffect(() => {
    if (!image || typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [image, onClose]);

  if (!image) return null;

  return (
    <div
      className="sc-lightbox-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={image.alt}
      onClick={onClose}
    >
      <div className="sc-lightbox-card" onClick={(e) => e.stopPropagation()}>
        <div className="plexus-row-between" style={{ gap: 10 }}>
          <span className="plexus-mono-muted">{image.alt}</span>
          <button
            type="button"
            className="plexus-btn-xs"
            aria-label={closeLabel}
            onClick={onClose}
          >
            <X size={12} />
            <span>{closeLabel}</span>
          </button>
        </div>
        <img className="sc-lightbox-img" src={image.src} alt={image.alt} />
      </div>
    </div>
  );
}
