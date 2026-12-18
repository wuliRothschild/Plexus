import React, { useEffect, useRef, useState } from "react";
import { Terminal, X } from "lucide-react";
import type { RuntimeModelCatalogEntry } from "@plexus/protocol";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";
import { RuntimeModelSelector } from "./RuntimeModelSelector.js";

export interface CreateSessionModalProps {
  open: boolean;
  defaultCwd?: string;
  runtimeCatalog?: RuntimeModelCatalogEntry[];
  availableModels?: string[];
  catalogLoading?: boolean;
  onRefreshCatalog?: () => Promise<void> | void;
  onCreate: (input: {
    model?: string;
    title?: string;
    cwd?: string;
    systemPrompt?: string;
  }) => Promise<void> | void;
  onClose: () => void;
}

/**
 * Unified modal for creating a standalone interactive session using the shared
 * cascading `Runtime -> Model (+ Effort)` selector.
 */
export function CreateSessionModal({
  open,
  defaultCwd = ".",
  runtimeCatalog,
  availableModels = [],
  catalogLoading = false,
  onRefreshCatalog,
  onCreate,
  onClose,
}: CreateSessionModalProps) {
  const locale = usePlexusStore((s) => s.locale);
  const msg = getMessages(locale).sessions;
  const wfMsg = getMessages(locale).workflow;

  const initialSeed = (): string => {
    if (runtimeCatalog) {
      const firstAvail = runtimeCatalog.find((r) => r.available && r.models.length > 0)?.models[0]?.value;
      if (firstAvail) return firstAvail;
      const firstAny = runtimeCatalog.find((r) => r.models.length > 0)?.models[0]?.value;
      if (firstAny) return firstAny;
    }
    return availableModels[0] ?? "";
  };

  const [modelTarget, setModelTarget] = useState<string>(initialSeed);
  const [title, setTitle] = useState("");
  const [cwd, setCwd] = useState(defaultCwd);
  const [systemPrompt, setSystemPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (justOpened) {
      setModelTarget(initialSeed());
      setTitle("");
      setCwd(defaultCwd || ".");
      setSystemPrompt("");
      setBusy(false);
      setError(undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, defaultCwd]);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await Promise.resolve(
        onCreate({
          ...(modelTarget.trim() ? { model: modelTarget.trim() } : {}),
          ...(title.trim() ? { title: title.trim() } : {}),
          ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
          ...(systemPrompt.trim() ? { systemPrompt: systemPrompt.trim() } : {}),
        }),
      );
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="plexus-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={msg.newSessionTitle}
      data-testid="create-session-modal"
    >
      <form className="plexus-modal-card" onSubmit={(e) => void handleSubmit(e)}>
        <div className="plexus-row-between">
          <div className="plexus-row-gap" style={{ gap: 6 }}>
            <Terminal size={15} style={{ color: "var(--plexus-accent)" }} />
            <strong>{msg.newSessionTitle}</strong>
          </div>
          <button
            type="button"
            className="plexus-icon-btn"
            onClick={onClose}
            aria-label={wfMsg.cancelBtn}
          >
            <X size={14} />
          </button>
        </div>

        <div className="plexus-confirm-section" style={{ gap: 10 }}>
          <RuntimeModelSelector
            value={modelTarget}
            onChange={setModelTarget}
            runtimeCatalog={runtimeCatalog}
            availableModels={availableModels}
            catalogLoading={catalogLoading}
            onRefreshCatalog={onRefreshCatalog}
            disabled={busy}
          />

          <label className="plexus-field">
            <span className="plexus-field-label">{msg.sessionNameLabel}</span>
            <input
              type="text"
              className="plexus-input"
              data-testid="create-session-title-input"
              placeholder={msg.sessionNamePlaceholder}
              value={title}
              disabled={busy}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>

          <label className="plexus-field">
            <span className="plexus-field-label">{msg.sessionCwdLabel}</span>
            <input
              type="text"
              className="plexus-input"
              data-testid="create-session-cwd-input"
              value={cwd}
              disabled={busy}
              onChange={(e) => setCwd(e.target.value)}
            />
          </label>

          <label className="plexus-field">
            <span className="plexus-field-label">{msg.sessionSystemPromptLabel}</span>
            <textarea
              className="plexus-input"
              rows={2}
              style={{ height: "auto", minHeight: 54, paddingTop: 6, paddingBottom: 6, resize: "vertical" }}
              value={systemPrompt}
              disabled={busy}
              onChange={(e) => setSystemPrompt(e.target.value)}
            />
          </label>
        </div>

        {error ? <div className="plexus-inline-error">{error}</div> : null}

        <div className="plexus-row-between" style={{ justifyContent: "flex-end", gap: 8 }}>
          <button type="button" className="plexus-btn-xs" onClick={onClose} disabled={busy}>
            {wfMsg.cancelBtn}
          </button>
          <button
            type="submit"
            className="plexus-btn-primary"
            data-testid="create-session-submit-btn"
            disabled={busy}
          >
            {msg.createSessionBtn}
          </button>
        </div>
      </form>
    </div>
  );
}
