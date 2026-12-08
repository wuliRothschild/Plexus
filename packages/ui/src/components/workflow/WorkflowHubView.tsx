import React, { useCallback, useMemo, useState } from "react";
import { BookmarkPlus, FolderGit2, GripVertical, Search, Trash2 } from "lucide-react";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore, type SavedWorkflowHubItem } from "../../store/plexus-store.js";
import { CollapsiblePanel } from "../layout/CollapsiblePanel.js";
import { usePersistedOrder, useSortableList } from "../layout/sortable.js";

export interface WorkflowHubViewProps {
  items: SavedWorkflowHubItem[];
  onPrepareLaunch: (item: SavedWorkflowHubItem) => void;
  onDeleteTemplate?: (item: SavedWorkflowHubItem) => void;
  onCreateTemplate?: () => void;
}

export function WorkflowHubView({
  items,
  onPrepareLaunch,
  onDeleteTemplate,
  onCreateTemplate,
}: WorkflowHubViewProps) {
  const locale = usePlexusStore((s) => s.locale);
  const msg = getMessages(locale).workflow;
  const appMsg = getMessages(locale).app;
  const [scopeFilter, setScopeFilter] = useState<"all" | "project" | "global">("all");
  const [search, setSearch] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | undefined>();

  const getItemId = useCallback((item: SavedWorkflowHubItem) => item.id, []);
  const [orderedItems, setOrderedIds] = usePersistedOrder("workflow-templates", items, getItemId);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return orderedItems.filter((item) => {
      if (scopeFilter !== "all" && item.source !== scopeFilter) return false;
      if (!q) return true;
      return (
        item.name.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        item.filePath.toLowerCase().includes(q)
      );
    });
  }, [orderedItems, scopeFilter, search]);

  const sortable = useSortableList({
    scope: "workflow-templates",
    ids: useMemo(() => filtered.map((i) => i.id), [filtered]),
    onReorder: (nextVisibleIds) => {
      const visibleSet = new Set(nextVisibleIds);
      const hidden = orderedItems.map((i) => i.id).filter((id) => !visibleSet.has(id));
      setOrderedIds([...nextVisibleIds, ...hidden]);
    },
  });

  return (
    <CollapsiblePanel
      title={msg.hubTitle}
      icon={<FolderGit2 size={14} style={{ color: "var(--plexus-accent)" }} />}
      badge={`${filtered.length} ${msg.hubCountUnit}`}
      ariaLabel={msg.hubTitle}
    >
      <div className="plexus-confirm-section" style={{ gap: 12 }}>
        <div className="plexus-row-between" style={{ gap: 8, flexWrap: "wrap" }}>
          <div className="wf-subview-seg" role="group" aria-label={msg.hubTitle}>
            {(["all", "project", "global"] as const).map((sc) => (
              <button
                key={sc}
                type="button"
                className={`wf-subview-btn${scopeFilter === sc ? " is-active" : ""}`}
                style={{ height: 24, padding: "0 10px", fontSize: 11.5 }}
                onClick={() => setScopeFilter(sc)}
              >
                {sc === "all"
                  ? msg.filterScopeAll
                  : sc === "project"
                    ? msg.filterScopeProject
                    : msg.filterScopeGlobal}
              </button>
            ))}
          </div>
          <div className="plexus-row-gap" style={{ gap: 6, flexWrap: "wrap" }}>
            <div className="plexus-row-gap" style={{ position: "relative" }}>
              <Search
                size={12}
                style={{
                  position: "absolute",
                  left: 9,
                  color: "var(--plexus-muted)",
                  pointerEvents: "none",
                }}
              />
              <input
                aria-label={appMsg.searchRunsPlaceholder}
                className="plexus-input"
                style={{ width: 196, height: 28, paddingLeft: 28 }}
                placeholder={msg.hubTitle}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
            {onCreateTemplate ? (
              <button
                type="button"
                className="plexus-btn-xs"
                style={{ height: 28 }}
                onClick={onCreateTemplate}
              >
                <BookmarkPlus size={12} />
                <span>{msg.createTemplateBtn}</span>
              </button>
            ) : null}
          </div>
        </div>

        {filtered.length === 0 ? (
          <p className="plexus-mono-muted" style={{ margin: "6px 0" }}>
            {msg.hubEmpty}
          </p>
        ) : (
          <div className="plexus-hub-grid">
            {filtered.map((item, idx) => {
              const deleting = confirmDeleteId === item.id;
              return (
                <div
                  key={item.id}
                  className="plexus-hub-card plexus-sortable-item"
                  style={{ "--stagger-i": idx } as React.CSSProperties}
                  {...sortable.getItemProps(item.id)}
                >
                  <div className="plexus-row-between" style={{ gap: 8, flexWrap: "nowrap" }}>
                    <span className="plexus-row-nowrap" style={{ flex: 1 }}>
                      <GripVertical size={12} className="plexus-drag-grip" aria-hidden="true" />
                      <strong className="plexus-row-title-ellipsis">
                        {item.name}
                      </strong>
                    </span>
                    <span className="plexus-chip" data-source={item.source}>
                      {item.source === "project"
                        ? msg.filterScopeProject
                        : item.source === "global"
                          ? msg.filterScopeGlobal
                          : item.source}
                    </span>
                  </div>
                  <p className="plexus-mono-muted plexus-hub-desc" style={{ margin: 0 }}>
                    {item.description || "—"}
                  </p>
                  <div className="plexus-row-between" style={{ gap: 6, marginTop: "auto" }}>
                    <code className="plexus-path-trunc" title={item.filePath}>
                      {item.filePath}
                    </code>
                    <div className="plexus-row-gap" style={{ gap: 4, flexShrink: 0 }}>
                      {onDeleteTemplate ? (
                        deleting ? (
                          <>
                            <button
                              type="button"
                              className="plexus-btn-danger-xs"
                              onClick={() => {
                                setConfirmDeleteId(undefined);
                                onDeleteTemplate(item);
                              }}
                            >
                              {msg.confirmDeleteTemplate}
                            </button>
                            <button
                              type="button"
                              className="plexus-btn-xs"
                              onClick={() => setConfirmDeleteId(undefined)}
                            >
                              {msg.cancelDeleteBtn}
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="plexus-btn-xs"
                            aria-label={`${msg.deleteTemplateBtn} ${item.name}`}
                            onClick={() => setConfirmDeleteId(item.id)}
                          >
                            <Trash2 size={11} />
                          </button>
                        )
                      ) : null}
                      <button
                        type="button"
                        className="plexus-btn-primary"
                        onClick={() => onPrepareLaunch(item)}
                      >
                        {msg.prepareLaunchBtn}
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </CollapsiblePanel>
  );
}
