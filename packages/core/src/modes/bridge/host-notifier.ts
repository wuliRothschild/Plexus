import type { BridgeEventRecord } from "@plexus/protocol";

export interface PendingReminderSummary {
  readonly caller: string;
  readonly count: number;
  readonly lines: string[];
  readonly hint: string;
}

const MAX_PENDING_LINE_BYTES = 400;

function clipLineBytes(text: string, maxBytes = MAX_PENDING_LINE_BYTES): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (Buffer.byteLength(clean, "utf8") <= maxBytes) return clean;
  let end = Math.min(clean.length, maxBytes);
  while (end > 20 && Buffer.byteLength(`${clean.slice(0, end)}...`, "utf8") > maxBytes) {
    end -= 8;
  }
  return `${clean.slice(0, Math.max(20, end))}...`;
}

/**
 * Formats compact, single-line reminder rows suitable for `wait`, `pending` hooks,
 * and progressive doorbell notifications without consuming caller cursors.
 */
export function buildPendingReminderSummary(
  caller: string,
  events: readonly BridgeEventRecord[],
  maxLines = 10,
): PendingReminderSummary {
  const slice = events.slice(0, maxLines);
  const lines = slice.map((evt) => {
    const refPart = evt.refId ? ` [${evt.refId}]` : "";
    const turnPart = evt.turn !== undefined ? ` turn=${evt.turn}` : "";
    return clipLineBytes(`[${evt.kind}] ${evt.taskId}${turnPart}${refPart}: ${evt.summary}`);
  });
  if (events.length > maxLines) {
    lines.push(`... (+${events.length - maxLines} more unread events)`);
  }
  return {
    caller,
    count: events.length,
    lines,
    hint: events.length > 0 ? "Run `plexus inbox` to collect full results." : "",
  };
}
