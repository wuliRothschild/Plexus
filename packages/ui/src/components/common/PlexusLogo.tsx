import React from "react";

export interface PlexusLogoProps {
  size?: number;
  framed?: boolean;
  className?: string;
}

export const PLEXUS_LOGO_BLADE_PATH =
  "M49.62 30.30 L64.00 22.00 L100.37 43.00 L100.37 59.60 L86.00 51.30 L64.00 38.60 L49.62 46.90 Z";

export const PLEXUS_LOGO_GRADIENTS = {
  bg: ["#232936", "#161b24", "#0e1219"],
  light: ["#ffffff", "#e5eaf2"],
  slate: ["#9aa5b9", "#7a8498"],
  amber: ["#f5a650", "#de8028"],
} as const;

export function PlexusLogo({ size = 20, framed = true, className }: PlexusLogoProps) {
  const uid = React.useId().replace(/:/g, "");
  return (
    <svg
      width={size}
      height={size}
      viewBox={framed ? "0 0 128 128" : "24 20 80 88"}
      fill="none"
      aria-hidden="true"
      className={className}
      style={{ flexShrink: 0, display: "block" }}
    >
      <defs>
        {framed ? (
          <>
            <linearGradient id={`plexus-bg-${uid}`} x1="64" y1="6" x2="64" y2="122" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor={PLEXUS_LOGO_GRADIENTS.bg[0]} />
              <stop offset="52%" stopColor={PLEXUS_LOGO_GRADIENTS.bg[1]} />
              <stop offset="100%" stopColor={PLEXUS_LOGO_GRADIENTS.bg[2]} />
            </linearGradient>
            <linearGradient id={`plexus-sheen-${uid}`} x1="64" y1="6" x2="64" y2="62" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#ffffff" stopOpacity="0.09" />
              <stop offset="100%" stopColor="#ffffff" stopOpacity="0" />
            </linearGradient>
            <linearGradient id={`plexus-rim-${uid}`} x1="64" y1="6" x2="64" y2="122" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#ffffff" stopOpacity="0.24" />
              <stop offset="45%" stopColor="#ffffff" stopOpacity="0.12" />
              <stop offset="100%" stopColor="#ffffff" stopOpacity="0.07" />
            </linearGradient>
          </>
        ) : null}
        <linearGradient id={`plexus-blade-light-${uid}`} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor={PLEXUS_LOGO_GRADIENTS.light[0]} />
          <stop offset="100%" stopColor={PLEXUS_LOGO_GRADIENTS.light[1]} />
        </linearGradient>
        <linearGradient id={`plexus-blade-slate-${uid}`} x1="100%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stopColor={PLEXUS_LOGO_GRADIENTS.slate[0]} />
          <stop offset="100%" stopColor={PLEXUS_LOGO_GRADIENTS.slate[1]} />
        </linearGradient>
        <linearGradient id={`plexus-blade-amber-${uid}`} x1="100%" y1="100%" x2="0%" y2="0%">
          <stop offset="0%" stopColor={PLEXUS_LOGO_GRADIENTS.amber[0]} />
          <stop offset="100%" stopColor={PLEXUS_LOGO_GRADIENTS.amber[1]} />
        </linearGradient>
      </defs>
      {framed ? (
        <>
          <rect x="6" y="6" width="116" height="116" rx="28" fill={`url(#plexus-bg-${uid})`} />
          <rect x="6" y="6" width="116" height="116" rx="28" fill={`url(#plexus-sheen-${uid})`} />
          <rect
            x="6.75"
            y="6.75"
            width="114.5"
            height="114.5"
            rx="27.25"
            stroke={`url(#plexus-rim-${uid})`}
            strokeWidth="1.5"
          />
        </>
      ) : null}
      <path d={PLEXUS_LOGO_BLADE_PATH} fill={`url(#plexus-blade-light-${uid})`} />
      <path d={PLEXUS_LOGO_BLADE_PATH} fill={`url(#plexus-blade-slate-${uid})`} transform="rotate(120 64 64)" />
      <path d={PLEXUS_LOGO_BLADE_PATH} fill={`url(#plexus-blade-amber-${uid})`} transform="rotate(240 64 64)" />
    </svg>
  );
}
