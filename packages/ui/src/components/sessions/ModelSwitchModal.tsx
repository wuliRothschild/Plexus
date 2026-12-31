import React, { useEffect, useRef, useState } from "react";
import { AlertTriangle, Cpu } from "lucide-react";
import type { RuntimeModelCatalogEntry } from "@plexus/protocol";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";
import { ModalShell } from "../layout/ModalShell.js";
import { RuntimeModelSelector } from "./RuntimeModelSelector.js";

export interface ModelSwitchModalProps {
  open: boolean;
  subjectLabel: string;
  currentModel?: string;
  runtimeCatalog?: RuntimeModelCatalogEntry[];
  availableModels?: string[];
  catalogLoading?: boolean;
  onRefreshCatalog?: () => Promise<void> | void;
  isRunning?: boolean;
  onConfirm: (targetModel: string) => Promise<void> | void;
  onClose: () => void;
}

/**
 * Clean modal for switching a session or workflow actor's model & runtime using cascading
 * `Runtime -> Available Model (+ Effort)` selection without wiping user draft on background refresh.
 */
export function ModelSwitchModal({
  open,
  subjectLabel,
  currentModel,
  runtimeCatalog,
  availableModels = [],
  catalogLoading = false,
  onRefreshCatalog,
  isRunning = false,
  onConfirm,
  onClose,
}: ModelSwitchModalProps) {
  const locale = usePlexusStore((s) => s.locale);
  const appMsg = getMessages(locale).app;
  const wfMsg = getMessages(locale).workflow;

  const initialSeed = (): string => {
    if (currentModel?.trim()) return currentModel.trim();
    if (runtimeCatalog) {
      const firstModel = runtimeCatalog.find((r) => r.models.length > 0)?.models[0]?.value;
      if (firstModel) return firstModel;
    }
    return availableModels[0] ?? "";
  };

  const [draftTarget, setDraftTarget] = useState<string>(initialSeed);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (justOpened) {
      setDraftTarget(initialSeed());
      setBusy(false);
      setError(undefined);
    }
    // Intentionally initialize only on open false -> true so background catalog refreshes never overwrite user picks.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, currentModel]);

  if (!open) return null;

  const effectiveTarget = draftTarget.trim();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!effectiveTarget || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await Promise.resolve(onConfirm(effectiveTarget));
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      ariaLabel={appMsg.switchModelTitle}
      size="md"
      busy={busy}
      icon={<Cpu size={15} style={{ color: "var(--plexus-accent)" }} />}
      title={appMsg.switchModelTitle}
      subtitle={`${subjectLabel}${currentModel ? ` · ${currentModel}` : ""}`}
      closeLabel={wfMsg.cancelBtn}
      onSubmit={(e) => void handleSubmit(e)}
      footer={
        <>
          <span />
          <div className="plexus-row-gap" style={{ gap: 8 }}>
            <button type="button" className="plexus-btn-secondary" onClick={onClose} disabled={busy}>
              {wfMsg.cancelBtn}
            </button>
            <button
              type="submit"
              className="plexus-btn-primary"
              disabled={!effectiveTarget || busy}
            >
              {isRunning ? appMsg.switchModelConfirm : appMsg.switchModelConfirmIdle}
            </button>
          </div>
        </>
      }
    >
      {isRunning ? (
        <div className="sc-notice" data-testid="model-switch-running-warning">
          <AlertTriangle size={13} style={{ marginRight: 6, verticalAlign: "middle" }} />
          <span>{appMsg.switchModelRunningWarning}</span>
        </div>
      ) : null}

      <div className="plexus-confirm-section" style={{ gap: 8 }}>
        <RuntimeModelSelector
          value={draftTarget}
          onChange={setDraftTarget}
          runtimeCatalog={runtimeCatalog}
          availableModels={availableModels}
          catalogLoading={catalogLoading}
          onRefreshCatalog={onRefreshCatalog}
          disabled={busy}
        />
      </div>

      {error ? <div className="plexus-inline-error">{error}</div> : null}
    </ModalShell>
  );
}
