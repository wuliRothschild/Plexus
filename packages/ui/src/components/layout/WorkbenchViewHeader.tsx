import React from "react";

export interface WorkbenchViewHeaderProps {
  icon: React.ReactNode;
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  badge?: React.ReactNode;
  meta?: React.ReactNode;
  actions?: React.ReactNode;
  accent?: "copper" | "slate" | "green";
  className?: string;
}

/**
 * Unified frosted-glass view header shared across all primary workbench modes
 * (Models & Runtimes, Kanban, Teamwork, Needs You, Settings, and standalone Sessions).
 */
export function WorkbenchViewHeader({
  icon,
  title,
  subtitle,
  badge,
  meta,
  actions,
  accent = "copper",
  className,
}: WorkbenchViewHeaderProps) {
  return (
    <header
      className={className ? `plexus-stage-head ${className}` : "plexus-stage-head"}
      data-testid="workbench-view-header"
      data-accent={accent}
    >
      <div className="plexus-stage-head-main">
        <span className="plexus-stage-head-icon" aria-hidden="true">
          {icon}
        </span>
        <div className="plexus-stage-head-copy">
          <div className="plexus-stage-head-title-row">
            <h2 className="plexus-stage-head-title">{title}</h2>
            {badge !== undefined ? (
              React.isValidElement(badge) ? (
                badge
              ) : (
                <span className="plexus-badge plexus-num">{badge}</span>
              )
            ) : null}
            {meta ? <div className="plexus-stage-head-meta">{meta}</div> : null}
          </div>
          {subtitle ? <div className="plexus-stage-head-sub">{subtitle}</div> : null}
        </div>
      </div>
      {actions ? <div className="plexus-stage-head-actions">{actions}</div> : null}
    </header>
  );
}
