import React, { useMemo, useRef, useState } from "react";
import { ImagePlus, Paperclip, Send, Sparkles, Square, X } from "lucide-react";
import type {
  SessionAttachmentFile,
  SessionAttachmentImage,
  SessionTurnRequest,
  SkillCatalogItem,
} from "@plexus/protocol";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";

export interface SessionComposerProps {
  disabled?: boolean;
  isRunning?: boolean;
  skills?: SkillCatalogItem[];
  onSend: (req: SessionTurnRequest) => Promise<void> | void;
  onCancel?: () => void;
}

const MAX_INLINE_FILE_READ_BYTES = 200 * 1024;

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

/**
 * ZCode-style multimodal session composer supporting `/skill` autocomplete & catalog,
 * clipboard `onPaste` image capture, image file upload, and general file attachments.
 */
export function SessionComposer({
  disabled = false,
  isRunning = false,
  skills = [],
  onSend,
  onCancel,
}: SessionComposerProps) {
  const locale = usePlexusStore((s) => s.locale);
  const msg = getMessages(locale).sessions;

  const [prompt, setPrompt] = useState("");
  const [images, setImages] = useState<SessionAttachmentImage[]>([]);
  const [files, setFiles] = useState<SessionAttachmentFile[]>([]);
  const [selectedSkills, setSelectedSkills] = useState<string[]>([]);
  const [steer, setSteer] = useState(false);
  const [skillCatalogOpen, setSkillCatalogOpen] = useState(false);
  const [highlightedIdx, setHighlightedIdx] = useState(0);
  const [submitting, setSubmitting] = useState(false);

  const imageInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const slashQuery = useMemo(() => {
    const match = /(?:^|\s)\/([a-zA-Z0-9._:-]*)$/.exec(prompt);
    return match ? match[1]!.toLowerCase() : undefined;
  }, [prompt]);

  const filteredSkills = useMemo(() => {
    const q = slashQuery ?? "";
    if (!skillCatalogOpen && slashQuery === undefined) return [];
    return skills.filter(
      (s) =>
        s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q),
    );
  }, [skills, slashQuery, skillCatalogOpen]);

  const showPopover =
    filteredSkills.length > 0 && (skillCatalogOpen || slashQuery !== undefined);

  const insertSkill = (skillName: string) => {
    if (!selectedSkills.includes(skillName)) {
      setSelectedSkills((prev) => [...prev, skillName]);
    }
    if (slashQuery !== undefined) {
      setPrompt((prev) =>
        prev.replace(/(?:^|\s)\/([a-zA-Z0-9._:-]*)$/, (full) =>
          full.startsWith(" ") ? ` /${skillName} ` : `/${skillName} `,
        ),
      );
    } else if (!prompt.includes(`/${skillName}`)) {
      setPrompt((prev) => (prev.trim() ? `${prev.trim()} /${skillName}` : `/${skillName} `));
    }
    setSkillCatalogOpen(false);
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
      if (isLikelyTextFile(file) && file.size <= MAX_INLINE_FILE_READ_BYTES) {
        try {
          textContent = await file.text();
        } catch {
          textContent = undefined;
        }
      }
      added.push({
        name: file.name,
        ...(file.type ? { mimeType: file.type } : {}),
        size: file.size,
        ...(textContent !== undefined ? { textContent } : {}),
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

  const handleSubmit = async () => {
    if (disabled || submitting) return;
    if (!prompt.trim() && images.length === 0 && files.length === 0) return;

    const req: SessionTurnRequest = {
      prompt: prompt.trim(),
      ...(images.length > 0 ? { images } : {}),
      ...(files.length > 0 ? { files } : {}),
      ...(selectedSkills.length > 0 ? { skills: selectedSkills } : {}),
      ...(isRunning && steer ? { steer: true } : {}),
    };

    setSubmitting(true);
    try {
      await Promise.resolve(onSend(req));
      setPrompt("");
      setImages([]);
      setFiles([]);
      setSelectedSkills([]);
      setSkillCatalogOpen(false);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="sc-composer-dock">
      <div className="sc-composer" data-testid="session-composer">
      {showPopover ? (
        <div className="sc-skill-popover" role="listbox" data-testid="session-skill-popover">
          {filteredSkills.map((sk, idx) => (
            <button
              key={`${sk.source}:${sk.name}`}
              type="button"
              role="option"
              aria-selected={idx === highlightedIdx}
              className={`sc-skill-item ${idx === highlightedIdx ? "is-selected" : ""}`}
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
        aria-label={msg.messagePlaceholder}
        className="plexus-textarea"
        rows={2}
        disabled={disabled}
        placeholder={msg.messagePlaceholder}
        value={prompt}
        onChange={(e) => setPrompt(e.target.value)}
        onPaste={(e) => void handlePaste(e)}
        onKeyDown={(e) => {
          if (showPopover) {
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
              return;
            }
            if (e.key === "Enter" && !e.shiftKey) {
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
            onClick={() => setSkillCatalogOpen((v) => !v)}
            title={skills.length === 0 ? msg.skillsEmpty : msg.skillsBtn}
          >
            <Sparkles size={11} />
            <span>{msg.skillsBtn}</span>
          </button>
          <button
            type="button"
            className="plexus-btn-xs"
            onClick={() => imageInputRef.current?.click()}
          >
            <ImagePlus size={11} />
            <span>{msg.attachImageBtn}</span>
          </button>
          <button
            type="button"
            className="plexus-btn-xs"
            onClick={() => fileInputRef.current?.click()}
          >
            <Paperclip size={11} />
            <span>{msg.attachFileBtn}</span>
          </button>
          {isRunning ? (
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
            disabled={disabled || submitting}
            onClick={() => void handleSubmit()}
          >
            <Send size={12} />
            <span>{msg.sendBtn}</span>
          </button>
        </div>
      </div>
      </div>
    </div>
  );
}
