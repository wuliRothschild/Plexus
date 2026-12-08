import React, { useEffect, useRef } from "react";
import type { StepRunStatus } from "@plexus/workflow-engine/projections";
import { BASE_EXPRESSION, faceState, startFaceMotion } from "./workflow-face-motion.js";

/** Fixed 9-color ZCode v4 vivid squircle avatar palette. */
export const FACE_COLORS: readonly string[] = [
  "#54B9A6",
  "#F19D38",
  "#6464EF",
  "#885CF5",
  "#3C82F6",
  "#ED712E",
  "#EB4699",
  "#5BC67A",
  "#EA4045",
];

export function resolveFaceColor(avatarIndex?: number, name = ""): string {
  if (avatarIndex !== undefined) {
    return FACE_COLORS[((avatarIndex % FACE_COLORS.length) + FACE_COLORS.length) % FACE_COLORS.length]!;
  }
  let hash = 0;
  for (const ch of name) {
    hash = (hash * 31 + (ch.codePointAt(0) ?? 0)) % 360;
  }
  return FACE_COLORS[hash % FACE_COLORS.length]!;
}

const EYE_EXPRESSIONS = ["pill", "happy", "sleepy", "focused", "sad", "confused"] as const;
const EYE_X = [7, 13] as const;
const WAIT_DOT_X = [5, 10, 15] as const;

function FaceEyes() {
  return (
    <g className="wf-face-eyes">
      <g className="wf-face-bounce">
        <g className="wf-face-lids">
          <g data-eye-expression="dots" fill="var(--wf-face-eye)">
            {WAIT_DOT_X.map((cx) => (
              <circle key={cx} cx={cx} cy={10} r={1.5} />
            ))}
          </g>
          {EYE_EXPRESSIONS.map((expr) => (
            <g key={expr} data-eye-expression={expr} fill="var(--wf-face-eye)">
              {EYE_X.map((x, idx) => {
                if (expr === "pill" || expr === "confused") {
                  const smaller = expr === "confused" && idx === 1;
                  return (
                    <rect
                      key={x}
                      x={x}
                      y={smaller ? 8 : 6}
                      width={4}
                      height={smaller ? 4 : 6}
                      rx={2}
                    />
                  );
                }
                const paths: Record<"happy" | "sleepy" | "focused" | "sad", string> = {
                  happy: "M0 11 V8 A2 2 0 0 1 4 8 V11 Z",
                  sleepy:
                    idx === 0
                      ? "M0 8 L4 7 V9 A2 2 0 0 1 0 9 Z"
                      : "M0 7 L4 8 V9 A2 2 0 0 1 0 9 Z",
                  focused:
                    idx === 0
                      ? "M0 6 L4 8 V10 A2 2 0 0 1 0 10 Z"
                      : "M0 8 L4 6 V10 A2 2 0 0 1 0 10 Z",
                  sad:
                    idx === 0
                      ? "M0 8 L4 6 V10 A2 2 0 0 1 0 10 Z"
                      : "M0 6 L4 8 V10 A2 2 0 0 1 0 10 Z",
                };
                return <path key={x} transform={`translate(${x} 0)`} d={paths[expr]} />;
              })}
            </g>
          ))}
        </g>
        <g className="wf-face-closed" fill="var(--wf-face-eye)">
          {EYE_X.map((x) => (
            <rect key={x} x={x} y={8} width={4} height={2} rx={1} />
          ))}
        </g>
      </g>
    </g>
  );
}

function FaceResultBadge({ result }: { result: "completed" | "failed" | "stopped" }) {
  const fill =
    result === "completed"
      ? "var(--wf-success, var(--plexus-green, #5BC67A))"
      : result === "failed"
        ? "var(--wf-danger, var(--plexus-red, #e06c75))"
        : "var(--wf-subtle, #7e8799)";
  return (
    <g
      data-agent-result-badge={result}
      data-subagent-completion-badge={result === "completed" ? "" : undefined}
    >
      <circle cx={3} cy={17} r={5.5} fill="var(--wf-badge-cutout, var(--plexus-card, #323742))" />
      <circle
        cx={3}
        cy={17}
        r={5.5}
        fill={fill}
        stroke="var(--wf-badge-cutout, var(--plexus-card, #323742))"
        strokeWidth={1.5}
      />
      {result === "completed" ? (
        <path
          d="m0.5 17 1.7 1.7 3.3-3.4"
          fill="none"
          stroke="#ffffff"
          strokeWidth={1.5}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ) : result === "stopped" ? (
        <rect x={1} y={15} width={4} height={4} rx={0.5} fill="#ffffff" />
      ) : (
        <g fill="#ffffff">
          <rect x={2.25} y={13.7} width={1.5} height={4} rx={0.75} />
          <circle cx={3} cy={19.4} r={0.8} />
        </g>
      )}
    </g>
  );
}

export interface WorkflowAgentFaceProps {
  avatarIndex?: number;
  status?: StepRunStatus;
  size?: number;
  label?: string;
  showBadge?: boolean;
  idle?: boolean;
  motionPaused?: boolean;
  result?: "completed" | "failed" | "stopped";
  color?: string;
  outlineColor?: string;
  className?: string;
}

export function WorkflowAgentFace({
  avatarIndex = 0,
  status,
  size = 20,
  label,
  showBadge = true,
  idle = false,
  motionPaused = false,
  result,
  color,
  outlineColor,
  className,
}: WorkflowAgentFaceProps) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const fState = idle ? "idle" : faceState(status);
  const resolvedResult =
    result ?? (showBadge && (status === "done" ? "completed" : status === "failed" ? "failed" : undefined));
  const bodyColor = color ?? resolveFaceColor(avatarIndex, label);

  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    if (!resolvedResult && !motionPaused) {
      return startFaceMotion(el, fState);
    }
    el.dataset.expression = BASE_EXPRESSION[fState];
    el.dataset.motion = "idle";
    el.style.removeProperty("--wf-face-x");
    el.style.removeProperty("--wf-face-y");
    return undefined;
  }, [fState, resolvedResult, motionPaused]);

  const initialExpr = BASE_EXPRESSION[fState];
  const svgStyle = {
    "--wf-face-body": bodyColor,
    overflow: "visible",
    display: "block",
  } as React.CSSProperties;

  return (
    <span
      className="plexus-agent-face"
      data-status={status ?? "idle"}
      title={label}
      style={{
        position: "relative",
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        width: size,
        height: size,
        flexShrink: 0,
      }}
    >
      <svg
        ref={svgRef}
        aria-hidden="true"
        className={className ? `wf-face ${className}` : "wf-face"}
        width={size}
        height={size}
        viewBox="0 0 20 20"
        data-face-state={fState}
        data-expression={initialExpr}
        data-motion="idle"
        data-subagent-avatar="true"
        style={svgStyle}
      >
        <rect
          className="wf-face-body"
          width={20}
          height={20}
          rx={7}
          fill="var(--wf-face-body)"
          stroke={outlineColor}
          strokeWidth={outlineColor ? 2 : undefined}
          paintOrder="stroke fill"
          vectorEffect="non-scaling-stroke"
        />
        <FaceEyes />
        {resolvedResult ? <FaceResultBadge result={resolvedResult} /> : null}
      </svg>
    </span>
  );
}
