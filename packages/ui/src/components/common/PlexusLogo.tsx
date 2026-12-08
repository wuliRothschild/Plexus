import React from "react";

export interface PlexusLogoProps {
  size?: number;
  framed?: boolean;
  className?: string;
}

const BLADE_PATH =
  "M49.62 30.30 L64.00 22.00 L100.37 43.00 L100.37 59.60 L86.00 51.30 L64.00 38.60 L49.62 46.90 Z";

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
      {framed ? (
        <>
          <defs>
            <linearGradient id={`plexus-bg-${uid}`} x1="0" y1="6" x2="0" y2="122" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#191d26" />
              <stop offset="100%" stopColor="#0e1117" />
            </linearGradient>
          </defs>
          <rect
            x="6"
            y="6"
            width="116"
            height="116"
            rx="28"
            fill={`url(#plexus-bg-${uid})`}
            stroke="#ffffff"
            strokeOpacity="0.11"
            strokeWidth="2"
          />
        </>
      ) : null}
      <path d={BLADE_PATH} fill="#f2f4f8" />
      <path d={BLADE_PATH} fill="#8a94a6" transform="rotate(120 64 64)" />
      <path d={BLADE_PATH} fill="#e8913a" transform="rotate(240 64 64)" />
    </svg>
  );
}
