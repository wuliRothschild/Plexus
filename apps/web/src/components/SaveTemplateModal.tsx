import React, { useEffect, useState } from "react";
import { X } from "lucide-react";
import { getMessages, usePlexusStore } from "@plexus/ui";

export interface SaveTemplateModalProps {
  open: boolean;
  initialName?: string;
  initialScriptText: string;
  runId?: string;
  defaultCwd?: string;
  onSave: (input: {
    runId?: string;
    name: string;
    scriptText: string;
    scope: "project" | "global";
    cwd?: string;
    description?: string;
    overwrite: boolean;
  }) => Promise<void>;
  onClose: () => void;
}

export function SaveTemplateModal({
  open,
  initialName,
  initialScriptText,
  runId,
  defaultCwd,
  onSave,
  onClose,
}: SaveTemplateModalProps) {
  const locale = usePlexusStore((s) => s.locale);
  const msg = getMessages(locale);

  const [name, setName] = useState(initialName ?? "");
  const [scriptText, setScriptText] = useState(initialScriptText);
  const [scope, setScope] = useState<"project" | "global">("project");
  const [description, setDescription] = useState("");
  const [overwrite, setOverwrite] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setName(initialName ?? "");
    setScriptText(initialScriptText);
    setDescription("");
    setOverwrite(false);
    setError(null);
  }, [open, initialName, initialScriptText]);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = name.trim();
    const trimmedScript = scriptText.trim();
    if (!trimmedName || !trimmedScript) {
      setError(
        locale === "zh-CN"
          ? "请填写模板名称和工作流脚本内容"
          : "Template name and script text are required",
      );
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onSave({
        ...(runId ? { runId } : {}),
        name: trimmedName,
        scriptText: trimmedScript,
        scope,
        ...(defaultCwd ? { cwd: defaultCwd } : {}),
        ...(description.trim() ? { description: description.trim() } : {}),
        overwrite,
      });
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
      aria-label={msg.app.saveTemplateTitle}
      data-testid="save-template-modal"
    >
      <form className="plexus-modal-card" onSubmit={handleSubmit}>
        <div className="plexus-row-between">
          <strong>{msg.app.saveTemplateTitle}</strong>
          <button
            type="button"
            className="plexus-btn-xs"
            onClick={onClose}
            aria-label={msg.workflow.cancelBtn}
          >
            <X size={13} />
          </button>
        </div>

        <label className="plexus-field-label">
          <span>{msg.app.templateNameLabel}</span>
          <input
            type="text"
            className="plexus-input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="my-workflow"
            data-testid="save-template-name-input"
          />
        </label>

        <div className="plexus-row-gap" style={{ gap: 10 }}>
          <label className="plexus-row-gap" style={{ gap: 5, fontSize: 12.5, cursor: "pointer" }}>
            <input
              type="radio"
              name="tpl-scope"
              checked={scope === "project"}
              onChange={() => setScope("project")}
            />
            <span>{msg.app.templateScopeProject}</span>
          </label>
          <label className="plexus-row-gap" style={{ gap: 5, fontSize: 12.5, cursor: "pointer" }}>
            <input
              type="radio"
              name="tpl-scope"
              checked={scope === "global"}
              onChange={() => setScope("global")}
            />
            <span>{msg.app.templateScopeGlobal}</span>
          </label>
        </div>

        <label className="plexus-field-label">
          <span>{msg.app.templateDescLabel}</span>
          <input
            type="text"
            className="plexus-input"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </label>

        {!runId ? (
          <label className="plexus-field-label">
            <span>{msg.workflow.sourceScriptTitle}</span>
            <textarea
              className="plexus-textarea"
              rows={5}
              value={scriptText}
              onChange={(e) => setScriptText(e.target.value)}
              placeholder={msg.workflow.quickScriptPlaceholder}
            />
          </label>
        ) : null}

        <label className="plexus-row-gap" style={{ gap: 6, fontSize: 12.5, cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={overwrite}
            onChange={(e) => setOverwrite(e.target.checked)}
          />
          <span>{msg.app.templateOverwriteLabel}</span>
        </label>

        {error ? <div className="plexus-inline-error">{error}</div> : null}

        <div className="plexus-row-between" style={{ justifyContent: "flex-end", gap: 8 }}>
          <button type="button" className="plexus-btn" onClick={onClose} disabled={busy}>
            {msg.workflow.cancelBtn}
          </button>
          <button
            type="submit"
            className="plexus-btn plexus-btn-primary"
            disabled={busy}
            data-testid="save-template-submit"
          >
            {msg.app.saveTemplateBtn}
          </button>
        </div>
      </form>
    </div>
  );
}
