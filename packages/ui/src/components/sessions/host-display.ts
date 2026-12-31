import type {
  HostBridgeSummary,
  HostSessionDescriptor,
  HostSessionsHostMeta,
  OwnerHostKind,
} from "@plexus/protocol";
import type { Locale } from "../../i18n/messages.js";

export const MAX_OWNER_LABEL_CHARS = 256;

export const KNOWN_OWNER_HOSTS: OwnerHostKind[] = [
  "kettu",
  "antigravity",
  "codex",
  "claude",
  "zcode",
  "dsh",
  "kimi-code",
  "opencode",
  "hermes",
  "plexus",
  "unknown",
];

export const PREFERRED_HOST_ORDER: readonly string[] = [
  "kettu",
  "antigravity",
  "codex",
  "claude",
  "zcode",
  "dsh",
  "kimi-code",
  "opencode",
  "hermes",
  "plexus",
];

export interface HostSessionsQueryOptions {
  host?: string;
  cwd?: string;
  cwdScope?: "all" | "exact";
  originScope?: "all" | "native";
  q?: string;
  includeNative?: boolean;
}

export interface HostSessionsDirectoryFacet {
  cwd: string;
  projectName?: string;
  count: number;
}

export interface HostSessionsResponse {
  sessions: HostSessionDescriptor[];
  bridges: HostBridgeSummary[];
  total?: number;
  countsByHost?: Record<string, number>;
  directories?: HostSessionsDirectoryFacet[];
  hostMeta?: Record<string, HostSessionsHostMeta>;
}

export function clampOwnerLabel(raw?: string): string {
  if (!raw) return "";
  return raw.trim().slice(0, MAX_OWNER_LABEL_CHARS);
}

export function isWindowsStylePath(cwd: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(cwd) || /^\\\\/.test(cwd);
}

export function normalizeCwdForMatch(cwd?: string): string {
  if (!cwd) return "";
  const trimmed = cwd.trim();
  if (!trimmed) return "";
  if (isWindowsStylePath(trimmed)) {
    return trimmed.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  }
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, "") : trimmed;
}

export function projectNameFromCwd(cwd?: string): string {
  if (!cwd) return "";
  const trimmed = cwd.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? trimmed;
}

export function normalizeHarnessSlug(raw?: string): string {
  const s = (raw ?? "").trim().toLowerCase();
  if (!s) return "";
  if (s === "claude-code" || s === "claude_code") return "claude";
  if (s === "kimi" || s === "kimi_code") return "kimi-code";
  if (s === "agy") return "antigravity";
  return s;
}

export function formatOwnerHostDisplay(hostKind?: string): string {
  if (!hostKind) return "—";
  switch (normalizeHarnessSlug(hostKind)) {
    case "kettu":
      return "Kettu";
    case "antigravity":
      return "Antigravity";
    case "plexus":
      return "Plexus";
    case "codex":
      return "Codex";
    case "claude":
      return "Claude Code";
    case "dsh":
      return "DeepSeek Harness";
    case "zcode":
      return "ZCode";
    case "kimi-code":
      return "Kimi Code";
    case "opencode":
      return "OpenCode";
    case "hermes":
      return "Hermes";
    default:
      return hostKind;
  }
}

export function shortHostGlyph(hostKind?: string): string {
  switch (normalizeHarnessSlug(hostKind)) {
    case "kettu":
      return "K";
    case "antigravity":
      return "A";
    case "codex":
      return "CX";
    case "claude":
      return "CL";
    case "zcode":
      return "Z";
    case "dsh":
      return "DS";
    case "kimi-code":
      return "KM";
    case "opencode":
      return "OC";
    case "hermes":
      return "HM";
    case "plexus":
      return "PX";
    default:
      return (hostKind?.slice(0, 2) ?? "?").toUpperCase();
  }
}

export function shortSessionId(sessionId?: string): string {
  if (!sessionId) return "";
  const trimmed = sessionId.trim();
  if (trimmed.length <= 14) return trimmed;
  return `${trimmed.slice(0, 8)}…${trimmed.slice(-4)}`;
}

export function formatRelativeTime(ts: number | undefined, locale: Locale): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return "";
  const isZh = locale.toLowerCase().startsWith("zh");
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return isZh ? "刚刚" : "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return isZh ? `${diffMin} 分钟前` : `${diffMin}m ago`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return isZh ? `${diffHour} 小时前` : `${diffHour}h ago`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return isZh ? `${diffDay} 天前` : `${diffDay}d ago`;
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
