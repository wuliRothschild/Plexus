import type { SendTurnAttachmentFile, SessionTranscriptEntry } from "@plexus/protocol";
import type { RuntimeEvent } from "@plexus/protocol";
import type { SessionTranscriptStore } from "../daemon/session-transcript-store.js";

const DEFAULT_OUTPUT_LIMIT = 8_000;
const MAX_INLINE_FILE_CHARS = 32_000;

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Extracts a concise target indicator (file path, URL, or shell command) from tool inputs.
 */
export function extractToolTarget(raw: unknown): string | undefined {
  const obj = asRecord(raw);
  if (!obj) return undefined;

  const keys = [
    "path",
    "filePath",
    "file",
    "targetFile",
    "target_file",
    "TargetFile",
    "AbsolutePath",
    "absolutePath",
    "command",
    "cmd",
    "url",
    "query",
  ];
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim().slice(0, 500);
    }
  }

  if (Array.isArray(obj.locations) && obj.locations.length > 0) {
    const first = asRecord(obj.locations[0]);
    if (first && typeof first.path === "string" && first.path.trim().length > 0) {
      return first.path.trim().slice(0, 500);
    }
  }
  return undefined;
}

/**
 * Formats tool outputs/errors cleanly into bounded text for SQLite & UI inspection.
 */
export function extractToolOutputPreview(raw: unknown, maxLen = DEFAULT_OUTPUT_LIMIT): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen)}\n... [truncated]` : trimmed;
  }
  if (Array.isArray(raw)) {
    const parts = raw
      .map((item) => extractToolOutputPreview(item, maxLen))
      .filter((item): item is string => Boolean(item));
    if (parts.length === 0) return undefined;
    const joined = parts.join("\n");
    return joined.length > maxLen ? `${joined.slice(0, maxLen)}\n... [truncated]` : joined;
  }
  const obj = asRecord(raw);
  if (obj) {
    for (const key of ["text", "content", "output", "result", "stdout", "stderr", "message"]) {
      if (obj[key] !== undefined && obj[key] !== raw) {
        const nested = extractToolOutputPreview(obj[key], maxLen);
        if (nested) return nested;
      }
    }
    try {
      const serialized = JSON.stringify(obj, null, 2);
      if (!serialized || serialized === "{}") return undefined;
      return serialized.length > maxLen
        ? `${serialized.slice(0, maxLen)}\n... [truncated]`
        : serialized;
    } catch {
      return undefined;
    }
  }
  return String(raw).slice(0, maxLen);
}

/**
 * Appends attached file payloads or path references cleanly onto a prompt array.
 */
export function buildTurnPromptWithFiles(
  promptParts: string[],
  files?: readonly SendTurnAttachmentFile[],
): string {
  const parts = [...promptParts];
  if (files && files.length > 0) {
    const blocks = files.map((file) => {
      const attrs = [
        `name="${file.name.replace(/"/g, "'")}"`,
        ...(file.mimeType ? [`mime="${file.mimeType.replace(/"/g, "'")}"`] : []),
        ...(file.size !== undefined ? [`size="${file.size}"`] : []),
        ...(file.path ? [`path="${file.path.replace(/"/g, "'")}"`] : []),
      ].join(" ");
      if (typeof file.textContent === "string" && file.textContent.length > 0) {
        const content =
          file.textContent.length > MAX_INLINE_FILE_CHARS
            ? `${file.textContent.slice(0, MAX_INLINE_FILE_CHARS)}\n... [truncated]`
            : file.textContent;
        return `<attached_file ${attrs}>\n${content}\n</attached_file>`;
      }
      return `<attached_file ${attrs} />`;
    });
    parts.push(["[Attached Files]", ...blocks].join("\n\n"));
  }
  return parts.join("\n\n");
}

function toNonNegInt(val: unknown): number | undefined {
  return typeof val === "number" && Number.isFinite(val) && val >= 0 ? Math.round(val) : undefined;
}

/**
 * Persists a normalized {@link RuntimeEvent} into SQLite `SessionTranscriptStore`
 * uniformly for both workflow actor turns and standalone interactive sessions.
 */
export function recordTurnRuntimeEvent(opts: {
  transcripts?: SessionTranscriptStore;
  sessionId: string;
  turnIndex?: number;
  scopeId?: string;
  event: RuntimeEvent;
}): SessionTranscriptEntry | undefined {
  const { transcripts, sessionId, turnIndex, scopeId, event } = opts;
  if (!transcripts) return undefined;

  if (event.kind === "token") {
    const delta =
      typeof event.data.delta === "string"
        ? event.data.delta
        : typeof event.data.text === "string"
          ? event.data.text
          : "";
    return delta
      ? transcripts.appendStreamDelta(
          { sessionId, turnIndex, kind: "text", delta },
          { scopeId },
        )
      : undefined;
  }

  if (event.kind === "reasoning") {
    const delta =
      typeof event.data.delta === "string"
        ? event.data.delta
        : typeof event.data.text === "string"
          ? event.data.text
          : "";
    return delta
      ? transcripts.appendStreamDelta(
          { sessionId, turnIndex, kind: "reasoning", delta },
          { scopeId },
        )
      : undefined;
  }

  if (event.kind === "tool_start") {
    const callId = String(event.data.toolCallId ?? `call_${Date.now()}`);
    const toolName = String(event.data.toolName ?? "tool");
    return transcripts.append(
      {
        sessionId,
        ...(turnIndex !== undefined ? { turnIndex } : {}),
        timestamp: Date.now(),
        kind: "tool_call",
        callId,
        toolName,
        ...(typeof event.data.title === "string" ? { title: event.data.title } : {}),
        ...(typeof event.data.toolKind === "string" ? { toolKind: event.data.toolKind } : {}),
        ...(typeof event.data.target === "string" ? { target: event.data.target } : {}),
        ...(event.data.arguments !== undefined ? { arguments: event.data.arguments } : {}),
        status: "running",
      },
      { scopeId },
    );
  }

  if (event.kind === "tool_end") {
    const callId = String(event.data.toolCallId ?? `call_${Date.now()}`);
    const ok = event.data.ok !== false;
    return transcripts.append(
      {
        sessionId,
        ...(turnIndex !== undefined ? { turnIndex } : {}),
        timestamp: Date.now(),
        kind: "tool_result",
        callId,
        ...(typeof event.data.toolName === "string" ? { toolName: event.data.toolName } : {}),
        status: ok ? "completed" : "failed",
        ...(typeof event.data.output === "string" ? { output: event.data.output } : {}),
        ...(typeof event.data.error === "string" ? { error: event.data.error } : {}),
        ...(toNonNegInt(event.data.durationMs) !== undefined
          ? { durationMs: toNonNegInt(event.data.durationMs) }
          : {}),
      },
      { scopeId },
    );
  }

  if (event.kind === "usage") {
    const inputTokens = toNonNegInt(event.data.inputTokens) ?? 0;
    const outputTokens = toNonNegInt(event.data.outputTokens) ?? 0;
    const cachedReadTokens = toNonNegInt(event.data.cachedReadTokens ?? event.data.cachedTokens);
    const cachedWriteTokens = toNonNegInt(event.data.cachedWriteTokens);
    const thoughtTokens = toNonNegInt(event.data.thoughtTokens);
    const totalTokens =
      toNonNegInt(event.data.totalTokens) ??
      inputTokens + outputTokens + (cachedReadTokens ?? 0) + (cachedWriteTokens ?? 0);
    return transcripts.append(
      {
        sessionId,
        ...(turnIndex !== undefined ? { turnIndex } : {}),
        timestamp: Date.now(),
        kind: "usage",
        inputTokens,
        outputTokens,
        ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
        ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
        ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
        totalTokens,
        ...(typeof event.data.modelId === "string" ? { modelId: event.data.modelId } : {}),
        ...(typeof event.data.providerId === "string" ? { providerId: event.data.providerId } : {}),
      },
      { scopeId },
    );
  }

  return undefined;
}
