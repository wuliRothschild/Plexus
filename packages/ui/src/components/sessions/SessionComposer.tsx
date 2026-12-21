import React, { useEffect, useMemo, useRef, useState } from "react";
import { AtSign, ImagePlus, Paperclip, Send, Sparkles, Square, X } from "lucide-react";
import type {
  SessionAttachmentFile,
  SessionAttachmentImage,
  SessionTurnRequest,
  SkillCatalogItem,
} from "@plexus/protocol";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";

export interface ComposerMentionOption {
  token: string;
  label: string;
  meta?: string;
  kind: "all" | "member" | "channel";
}

export interface ComposerQuickMention {
  token: string;
  label: string;
  isAll?: boolean;
}

export interface SessionComposerProps {
  disabled?: boolean;
  isRunning?: boolean;
  skills?: SkillCatalogItem[];
  /** Optional `@mention` / `@all` / `@#channel` autocomplete targets (enabled in Group rooms). */
  mentions?: ComposerMentionOption[];
  /** Optional quick-mention chip bar rendered directly above the composer card. */
  quickMentions?: ComposerQuickMention[];
  placeholder?: string;
  sendLabel?: string;
  sendTestId?: string;
  composerTestId?: string;
  showSteerToggle?: boolean;
  /** When true, spans full container width without centered 860px cap (used in split-pane Group view). */
  fullWidth?: boolean;
  /** Exposes imperative token insertion at the current caret (e.g., clicking a member pill in Group header). */
  insertTokenRef?: React.MutableRefObject<((token: string) => void) | null>;
  /** Resets transient draft & popovers when switching conversation scope (e.g., group ID). */
  resetKey?: string;
  onSend: (req: SessionTurnRequest) => Promise<void> | void;
  onCancel?: () => void;
}

const MAX_INLINE_FILE_READ_BYTES = 200 * 1024;
const MAX_BINARY_FILE_UPLOAD_BYTES = 8 * 1024 * 1024;

function readBlobAsBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read file"));
    reader.readAsDataURL(blob);
  });
}

function isLikelyTextFile(file: File): boolean {
  if (file.type.startsWith("text/")) return true;
  if (file.type.includes("json") || file.type.includes("xml") || file.type.includes("javascript")) {
    return true;
  }
  return /\.(ts|tsx|js|jsx|json|md|txt|csv|tsv|py|rs|toml|yaml|yml|css|html|sql|sh|ps1)$/i.test(
    file.name,
  );
}

function findSlashQueryAtCaret(
  text: string,
  caret: number,
): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const match = /(?:^|\s)\/([a-zA-Z0-9._:-]*)$/.exec(before);
  if (!match) return null;
  const query = match[1] ?? "";
  const start = before.length - query.length - 1;
  return { start, query };
}

function findMentionQueryAtCaret(
  text: string,
  caret: number,
): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const match = /(^|[\s\n])@(#?[A-Za-z0-9._\u4e00-\u9fff-]*)$/.exec(before);
  if (!match) return null;
  const query = match[2] ?? "";
  const start = before.length - query.length - 1;
  return { start, query };
}

/**
 * Unified multimodal conversation composer shared by both standalone Sessions and Group rooms.
 * Supports `/skill` autocomplete & catalog, clipboard `Ctrl+V` image paste, image & general
 * (text + binary) file upload with thumbnail preview chips, optional `@mention` / `@all` /
 * `@#channel` autocomplete + quick-mention bar, and optional mid-turn `steer` / `cancel`.
 */
export function SessionComposer({
  disabled = false,
  isRunning = false,
  skills = [],
  mentions = [],
  quickMentions = [],
  placeholder,
  sendLabel,
  sendTestId,
  composerTestId = "session-composer",
  showSteerToggle = true,
  fullWidth = false,
  insertTokenRef,
  resetKey,
  onSend,
  onCancel,
}: SessionComposerProps) {
  const locale = usePlexusStore((s) => s.locale);
  const msg = getMessages(locale).sessions;

  const [prompt, setPrompt] = useState("");
  const [caretPos, setCaretPos] = useState(0);
  const [images, setImages] = useState<SessionAttachmentImage[]>([]);
  const [files, setFiles] = useState<SessionAttachmentFile[]>([]);
  const [selectedSkills, setSelectedSkills] = useState<string[]>([]);
  const [steer, setSteer] = useState(false);
  const [skillCatalogOpen, setSkillCatalogOpen] = useState(false);
  const [dismissedPopoverCaret, setDismissedPopoverCaret] = useState<number | null>(null);
  const [highlightedIdx, setHighlightedIdx] = useState(0);
  const [submitting, setSubmitting] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (resetKey === undefined) return;
    setPrompt("");
    setCaretPos(0);
    setImages([]);
    setFiles([]);
    setSelectedSkills([]);
    setSkillCatalogOpen(false);
    setDismissedPopoverCaret(null);
    setHighlightedIdx(0);
  }, [resetKey]);

  const effectiveCaret = Math.min(caretPos, prompt.length);
  const mentionContext = useMemo(
    () => (mentions.length > 0 ? findMentionQueryAtCaret(prompt, effectiveCaret) : null),
    [mentions.length, prompt, effectiveCaret],
  );
  const slashContext = useMemo(
    () => findSlashQueryAtCaret(prompt, effectiveCaret),
    [prompt, effectiveCaret],
  );

  const filteredMentions = useMemo(() => {
    if (!mentionContext || mentions.length === 0) return [];
    const q = mentionContext.query.toLowerCase();
    return mentions.filter((m) => {
      if (!q) return true;
      const cleanToken = m.token.replace(/^@/, "").toLowerCase();
      return (
        cleanToken.includes(q) ||
        m.label.toLowerCase().includes(q) ||
        (m.meta?.toLowerCase().includes(q) ?? false) ||
        (m.kind === "all" && ("all".startsWith(q) || "全体".startsWith(q) || "everyone".startsWith(q)))
      );
    });
  }, [mentions, mentionContext]);

  const filteredSkills = useMemo(() => {
    if (!skillCatalogOpen && !slashContext) return [];
    const q = (slashContext?.query ?? "").toLowerCase();
    return skills.filter(
      (s) => s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q),
    );
  }, [skills, slashContext, skillCatalogOpen]);

  const popoverDismissed = dismissedPopoverCaret !== null && dismissedPopoverCaret === effectiveCaret;
  const activePopover: "mention" | "skill" | null = popoverDismissed
    ? null
    : mentionContext && filteredMentions.length > 0
      ? "mention"
      : filteredSkills.length > 0 && (skillCatalogOpen || slashContext !== null)
        ? "skill"
        : null;

  useEffect(() => {
    setHighlightedIdx(0);
  }, [activePopover, mentionContext?.query, slashContext?.query]);

  const insertTokenAtCaret = (token: string) => {
    const el = textareaRef.current;
    const currentText = prompt;
    const pos = Math.min(caretPos, currentText.length);
    const activeMention = mentions.length > 0 ? findMentionQueryAtCaret(currentText, pos) : null;
    if (activeMention) {
      const before = currentText.slice(0, activeMention.start);
      const after = currentText.slice(pos);
      const next = `${before}${token} ${after}`;
      const nextPos = before.length + token.length + 1;
      setPrompt(next);
      setCaretPos(nextPos);
      setDismissedPopoverCaret(null);
      setHighlightedIdx(0);
      requestAnimationFrame(() => {
        el?.focus();
        el?.setSelectionRange(nextPos, nextPos);
      });
      return;
    }
    const prefix = currentText.length > 0 && !/\s$/.test(currentText) ? " " : "";
    const next = `${currentText}${prefix}${token} `;
    setPrompt(next);
    setCaretPos(next.length);
    setDismissedPopoverCaret(null);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(next.length, next.length);
    });
  };

  useEffect(() => {
    if (!insertTokenRef) return;
    insertTokenRef.current = insertTokenAtCaret;
    return () => {
      if (insertTokenRef.current === insertTokenAtCaret) {
        insertTokenRef.current = null;
      }
    };
  });

  const insertSkill = (skillName: string) => {
    if (!selectedSkills.includes(skillName)) {
      setSelectedSkills((prev) => [...prev, skillName]);
    }
    const el = textareaRef.current;
    if (slashContext) {
      const before = prompt.slice(0, slashContext.start);
      const after = prompt.slice(effectiveCaret);
      const next = `${before}/${skillName} ${after}`;
      const nextPos = before.length + skillName.length + 2;
      setPrompt(next);
      setCaretPos(nextPos);
      requestAnimationFrame(() => {
        el?.focus();
        el?.setSelectionRange(nextPos, nextPos);
      });
    } else if (!prompt.includes(`/${skillName}`)) {
      const next = prompt.trim() ? `${prompt.trim()} /${skillName} ` : `/${skillName} `;
      setPrompt(next);
      setCaretPos(next.length);
      requestAnimationFrame(() => {
        el?.focus();
        el?.setSelectionRange(next.length, next.length);
      });
    }
    setSkillCatalogOpen(false);
    setDismissedPopoverCaret(null);
    setHighlightedIdx(0);
  };

  const attachImageFiles = async (fileList: FileList | File[]) => {
    const added: SessionAttachmentImage[] = [];
    for (const file of Array.from(fileList)) {
      if (!file.type.startsWith("image/")) continue;
      const base64Data = await readBlobAsBase64(file);
      added.push({
        mimeType: file.type || "image/png",
        base64Data,
        name: file.name || "pasted-image.png",
        size: file.size,
      });
    }
    if (added.length > 0) {
      setImages((prev) => [...prev, ...added].slice(0, 12));
    }
  };

  const attachGeneralFiles = async (fileList: FileList | File[]) => {
    const added: SessionAttachmentFile[] = [];
    for (const file of Array.from(fileList)) {
      if (file.type.startsWith("image/")) {
        const base64Data = await readBlobAsBase64(file);
        setImages((prev) =>
          [
            ...prev,
            {
              mimeType: file.type,
              base64Data,
              name: file.name,
              size: file.size,
            },
          ].slice(0, 12),
        );
        continue;
      }
      let textContent: string | undefined;
      let base64Data: string | undefined;
      if (isLikelyTextFile(file) && file.size <= MAX_INLINE_FILE_READ_BYTES) {
        try {
          textContent = await file.text();
        } catch {
          textContent = undefined;
        }
      } else if (file.size <= MAX_BINARY_FILE_UPLOAD_BYTES) {
        try {
          base64Data = await readBlobAsBase64(file);
        } catch {
          base64Data = undefined;
        }
      }
      added.push({
        name: file.name,
        ...(file.type ? { mimeType: file.type } : {}),
        size: file.size,
        ...(textContent !== undefined ? { textContent } : {}),
        ...(base64Data !== undefined ? { base64Data } : {}),
      });
    }
    if (added.length > 0) {
      setFiles((prev) => [...prev, ...added].slice(0, 24));
    }
  };

  const handlePaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items ?? []);
    const pastedImages: File[] = [];
    for (const item of items) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const f = item.getAsFile();
        if (f) pastedImages.push(f);
      }
    }
    if (pastedImages.length > 0) {
      e.preventDefault();
      await attachImageFiles(pastedImages);
    }
  };

  const canSend =
    !disabled &&
    !submitting &&
    (prompt.trim().length > 0 || images.length > 0 || files.length > 0);

  const handleSubmit = async () => {
    if (!canSend) return;

    const req: SessionTurnRequest = {
      prompt: prompt.trim(),
      ...(images.length > 0 ? { images } : {}),
      ...(files.length > 0 ? { files } : {}),
      ...(selectedSkills.length > 0 ? { skills: selectedSkills } : {}),
      ...(showSteerToggle && isRunning && steer ? { steer: true } : {}),
    };

    // Clear composer immediately on submit so sent text never lingers in the input box
    // while a long-running turn executes or if the stream errors mid-flight.
    setPrompt("");
    setCaretPos(0);
    setImages([]);
    setFiles([]);
    setSelectedSkills([]);
    setSkillCatalogOpen(false);
    setDismissedPopoverCaret(null);

    setSubmitting(true);
    try {
      await Promise.resolve(onSend(req));
    } finally {
      setSubmitting(false);
    }
  };

  const effectivePlaceholder = placeholder ?? msg.messagePlaceholder;

  return (
    <div className={`sc-composer-dock ${fullWidth ? "is-full-width" : ""}`}>
      {quickMentions.length > 0 ? (
        <div className="plexus-group-quick-mentions">
          {quickMentions.map((qm) => (
            <button
              key={qm.token}
              type="button"
              className="plexus-btn-xs"
              disabled={disabled}
              onClick={() => insertTokenAtCaret(qm.token)}
            >
              {qm.isAll ? <AtSign size={11} /> : null}
              <span>{qm.label}</span>
            </button>
          ))}
        </div>
      ) : null}

      <div
        className={`sc-composer ${fullWidth ? "is-full-width" : ""}`}
        data-testid={composerTestId}
      >
        {activePopover === "mention" ? (
          <div
            className="sc-skill-popover"
            role="listbox"
            aria-label="Mentions"
            data-testid="composer-mention-popover"
          >
            {filteredMentions.map((opt, idx) => (
              <button
                key={opt.token}
                type="button"
                role="option"
                aria-selected={idx === highlightedIdx}
                className={`sc-skill-item ${idx === highlightedIdx ? "is-selected" : ""}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => insertTokenAtCaret(opt.token)}
              >
                <strong>{opt.label}</strong>
                {opt.meta ? (
                  <span className="plexus-mono-muted" style={{ fontSize: 11 }}>
                    {opt.meta}
                  </span>
                ) : null}
              </button>
            ))}
          </div>
        ) : activePopover === "skill" ? (
          <div className="sc-skill-popover" role="listbox" data-testid="session-skill-popover">
            {filteredSkills.map((sk, idx) => (
              <button
                key={`${sk.source}:${sk.name}`}
                type="button"
                role="option"
                aria-selected={idx === highlightedIdx}
                className={`sc-skill-item ${idx === highlightedIdx ? "is-selected" : ""}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => insertSkill(sk.name)}
              >
                <span>
                  <strong>/{sk.name}</strong>
                  {sk.description ? (
                    <span className="plexus-mono-muted" style={{ marginLeft: 8 }}>
                      {sk.description.slice(0, 80)}
                    </span>
                  ) : null}
                </span>
                <span className="plexus-badge">{sk.source}</span>
              </button>
            ))}
          </div>
        ) : null}

        {selectedSkills.length > 0 || images.length > 0 || files.length > 0 ? (
          <div className="sc-attach-strip" data-testid="session-attachments-strip">
            {selectedSkills.map((sk) => (
              <span key={`sk-${sk}`} className="sc-attach-chip">
                <Sparkles size={11} style={{ color: "var(--plexus-accent)" }} />
                <span>/{sk}</span>
                <button
                  type="button"
                  aria-label={msg.removeAttachment}
                  className="plexus-icon-btn"
                  onClick={() => setSelectedSkills((prev) => prev.filter((x) => x !== sk))}
                >
                  <X size={10} />
                </button>
              </span>
            ))}
            {images.map((img, i) => (
              <span key={`img-${i}`} className="sc-attach-chip">
                <img
                  className="sc-attach-thumb"
                  src={`data:${img.mimeType};base64,${img.base64Data}`}
                  alt={img.name ?? "image"}
                />
                <span>{img.name ?? `image-${i + 1}`}</span>
                <button
                  type="button"
                  aria-label={msg.removeAttachment}
                  className="plexus-icon-btn"
                  onClick={() => setImages((prev) => prev.filter((_, idx) => idx !== i))}
                >
                  <X size={10} />
                </button>
              </span>
            ))}
            {files.map((f, i) => (
              <span key={`file-${i}`} className="sc-attach-chip">
                <Paperclip size={11} />
                <span>{f.name}</span>
                <button
                  type="button"
                  aria-label={msg.removeAttachment}
                  className="plexus-icon-btn"
                  onClick={() => setFiles((prev) => prev.filter((_, idx) => idx !== i))}
                >
                  <X size={10} />
                </button>
              </span>
            ))}
          </div>
        ) : null}

        <textarea
          ref={textareaRef}
          aria-label={effectivePlaceholder}
          className="plexus-textarea"
          rows={2}
          disabled={disabled}
          placeholder={effectivePlaceholder}
          value={prompt}
          onChange={(e) => {
            setPrompt(e.target.value);
            setCaretPos(e.target.selectionStart ?? e.target.value.length);
            setDismissedPopoverCaret(null);
          }}
          onClick={(e) =>
            setCaretPos((e.target as HTMLTextAreaElement).selectionStart ?? prompt.length)
          }
          onKeyUp={(e) =>
            setCaretPos((e.target as HTMLTextAreaElement).selectionStart ?? prompt.length)
          }
          onPaste={(e) => void handlePaste(e)}
          onKeyDown={(e) => {
            if (activePopover === "mention" && filteredMentions.length > 0) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setHighlightedIdx((i) => (i + 1) % filteredMentions.length);
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setHighlightedIdx(
                  (i) => (i - 1 + filteredMentions.length) % filteredMentions.length,
                );
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setDismissedPopoverCaret(effectiveCaret);
                return;
              }
              if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
                const chosen = filteredMentions[highlightedIdx] ?? filteredMentions[0];
                if (chosen) {
                  e.preventDefault();
                  insertTokenAtCaret(chosen.token);
                  return;
                }
              }
            } else if (activePopover === "skill" && filteredSkills.length > 0) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setHighlightedIdx((i) => Math.min(filteredSkills.length - 1, i + 1));
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setHighlightedIdx((i) => Math.max(0, i - 1));
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setSkillCatalogOpen(false);
                setDismissedPopoverCaret(effectiveCaret);
                return;
              }
              if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
                const chosen = filteredSkills[highlightedIdx];
                if (chosen) {
                  e.preventDefault();
                  insertSkill(chosen.name);
                  return;
                }
              }
            }
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void handleSubmit();
            }
          }}
        />

        <div className="plexus-row-between" style={{ gap: 8 }}>
          <div className="plexus-row-gap" style={{ gap: 6 }}>
            <input
              ref={imageInputRef}
              type="file"
              accept="image/*"
              multiple
              style={{ display: "none" }}
              onChange={(e) => {
                if (e.target.files) void attachImageFiles(e.target.files);
                e.target.value = "";
              }}
            />
            <input
              ref={fileInputRef}
              type="file"
              multiple
              style={{ display: "none" }}
              onChange={(e) => {
                if (e.target.files) void attachGeneralFiles(e.target.files);
                e.target.value = "";
              }}
            />
            <button
              type="button"
              className="plexus-btn-xs"
              disabled={disabled}
              onClick={() => {
                setDismissedPopoverCaret(null);
                setSkillCatalogOpen((v) => !v);
              }}
              title={skills.length === 0 ? msg.skillsEmpty : msg.skillsBtn}
            >
              <Sparkles size={11} />
              <span>{msg.skillsBtn}</span>
            </button>
            <button
              type="button"
              className="plexus-btn-xs"
              disabled={disabled}
              onClick={() => imageInputRef.current?.click()}
            >
              <ImagePlus size={11} />
              <span>{msg.attachImageBtn}</span>
            </button>
            <button
              type="button"
              className="plexus-btn-xs"
              disabled={disabled}
              onClick={() => fileInputRef.current?.click()}
            >
              <Paperclip size={11} />
              <span>{msg.attachFileBtn}</span>
            </button>
            {showSteerToggle && isRunning ? (
              <label className="plexus-row-gap" style={{ gap: 4, fontSize: 11.5, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={steer}
                  onChange={(e) => setSteer(e.target.checked)}
                />
                <span>{msg.steerLabel}</span>
              </label>
            ) : null}
          </div>

          <div className="plexus-row-gap" style={{ gap: 6 }}>
            {isRunning && onCancel ? (
              <button type="button" className="plexus-btn-danger-xs" onClick={onCancel}>
                <Square size={11} />
                <span>{msg.cancelBtn}</span>
              </button>
            ) : null}
            <button
              type="button"
              className="plexus-btn-primary"
              disabled={!canSend}
              data-testid={sendTestId}
              onClick={() => void handleSubmit()}
            >
              <Send size={12} />
              <span>{sendLabel ?? msg.sendBtn}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
