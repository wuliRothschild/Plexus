import React, { useEffect, useRef } from "react";
import {
  BookmarkPlus,
  Copy,
  FolderPlus,
  Maximize2,
  Pause,
  Pencil,
  Play,
  Trash2,
} from "lucide-react";
import {
  getWorkflowRunControlFlags,
  type ContextMenuItem,
  type PlexusMessages,
} from "@plexus/ui";
import type { WorkflowRunState } from "@plexus/workflow-engine/projections";

export interface BuildWorkflowCardMenuOptions {
  run: WorkflowRunState;
  msg: PlexusMessages;
  busy?: "pause" | "resume";
  onOpenCanvas?: () => void;
  onStartRename?: () => void;
  onStartGroup?: () => void;
  onStop?: () => void;
  onResume?: () => void;
  onSaveAsTemplate?: () => void;
  onCopyId?: () => void;
  onRequestDelete?: () => void;
}

/**
 * Shared inline title editor used by both left sidebar workflow items and center overview cards.
 */
export function InlineRenameInput({
  value,
  placeholder,
  ariaLabel,
  onChange,
  onCommit,
  onCancel,
}: {
  value: string;
  placeholder: string;
  ariaLabel: string;
  onChange: (next: string) => void;
  onCommit: () => void;
  onCancel: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const doneRef = useRef(false);

  useEffect(() => {
    doneRef.current = false;
    const el = inputRef.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    el.select();
  }, []);

  const finishCommit = () => {
    if (doneRef.current) return;
    doneRef.current = true;
    onCommit();
  };

  const finishCancel = () => {
    if (doneRef.current) return;
    doneRef.current = true;
    onCancel();
  };

  return (
    <input
      ref={inputRef}
      type="text"
      aria-label={ariaLabel}
      className="plexus-input plexus-inline-rename-input"
      placeholder={placeholder}
      value={value}
      data-no-drag="true"
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.stopPropagation()}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") {
          e.preventDefault();
          finishCommit();
        } else if (e.key === "Escape") {
          e.preventDefault();
          finishCancel();
        }
      }}
      onBlur={finishCommit}
    />
  );
}

/**
 * Builds the shared workflow card context menu across left sidebar items and center overview cards
 * so labels, icons, lifecycle enablement, and action ordering never drift apart.
 */
export function buildWorkflowCardMenuItems({
  run,
  msg,
  busy,
  onOpenCanvas,
  onStartRename,
  onStartGroup,
  onStop,
  onResume,
  onSaveAsTemplate,
  onCopyId,
  onRequestDelete,
}: BuildWorkflowCardMenuOptions): ContextMenuItem[] {
  const controls = getWorkflowRunControlFlags(run);
  const items: ContextMenuItem[] = [];

  if (onOpenCanvas) {
    items.push({
      id: "open-canvas",
      label: msg.app.openCanvas,
      icon: <Maximize2 size={13} />,
      onSelect: onOpenCanvas,
    });
  }

  if (onStartRename) {
    items.push({
      id: "rename",
      label: msg.app.rename,
      icon: <Pencil size={13} />,
      onSelect: onStartRename,
    });
  }

  if (onStartGroup) {
    items.push({
      id: "group",
      label: msg.app.groupAssign,
      icon: <FolderPlus size={13} />,
      onSelect: onStartGroup,
    });
  }

  if (onStop && controls.canPause) {
    items.push({
      id: "pause",
      label: msg.workflow.pauseBtn,
      icon: <Pause size={13} />,
      disabled: busy !== undefined,
      separatorBefore: items.length > 0,
      onSelect: onStop,
    });
  } else if (onResume) {
    items.push({
      id: "resume",
      label: msg.workflow.resumeBtn,
      icon: <Play size={13} />,
      disabled: !controls.canResume || busy !== undefined,
      separatorBefore: items.length > 0,
      onSelect: onResume,
    });
  }

  if (onSaveAsTemplate) {
    items.push({
      id: "save-template",
      label: msg.workflow.saveAsTemplateBtn,
      icon: <BookmarkPlus size={13} />,
      onSelect: onSaveAsTemplate,
    });
  }

  if (onCopyId) {
    items.push({
      id: "copy-id",
      label: msg.app.copyRunId,
      icon: <Copy size={13} />,
      onSelect: onCopyId,
    });
  }

  if (onRequestDelete) {
    items.push({
      id: "delete",
      label: controls.canPause ? msg.workflow.stopAndDeleteBtn : msg.workflow.deleteBtn,
      icon: <Trash2 size={13} />,
      danger: true,
      separatorBefore: items.length > 0,
      onSelect: onRequestDelete,
    });
  }

  return items;
}
