import React, { useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";

export interface CollapsiblePanelProps {
  title: React.ReactNode;
  icon?: React.ReactNode;
  badge?: React.ReactNode;
  actions?: React.ReactNode;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  ariaLabel?: string;
  className?: string;
  bodyClassName?: string;
  children: React.ReactNode;
}

/**
 * Click-to-collapse section container that cleanly shrinks when folded.
 */
export function CollapsiblePanel({
  title,
  icon,
  badge,
  actions,
  open,
  defaultOpen = true,
  onOpenChange,
  ariaLabel,
  className,
  bodyClassName,
  children,
}: CollapsiblePanelProps) {
  const [internalOpen, setInternalOpen] = useState(defaultOpen);
  const isOpen = open !== undefined ? open : internalOpen;

  const toggle = () => {
    const next = !isOpen;
    if (open === undefined) setInternalOpen(next);
    onOpenChange?.(next);
  };

  return (
    <section
      className={className ? `plexus-panel ${className}` : "plexus-panel"}
      aria-label={ariaLabel}
      data-collapsed={isOpen ? "false" : "true"}
    >
      <div className="plexus-collapsible-head">
        <button
          type="button"
          className="plexus-collapsible-toggle"
          aria-expanded={isOpen}
          onClick={toggle}
        >
          {isOpen ? (
            <ChevronDown size={13} className="plexus-collapsible-chevron" />
          ) : (
            <ChevronRight size={13} className="plexus-collapsible-chevron" />
          )}
          {icon}
          <span className="plexus-collapsible-title">{title}</span>
          {badge !== undefined ? <span className="plexus-mono-muted">{badge}</span> : null}
        </button>
        {actions ? <div className="plexus-row-gap">{actions}</div> : null}
      </div>
      {isOpen ? (
        <div
          className={
            bodyClassName ? `plexus-collapsible-body ${bodyClassName}` : "plexus-collapsible-body"
          }
        >
          {children}
        </div>
      ) : null}
    </section>
  );
}
