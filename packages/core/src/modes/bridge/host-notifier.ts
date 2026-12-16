import type { BridgeEventRecord, BridgeTaskRecord } from "@plexus/protocol";

export interface HostNotificationContext {
  readonly event: BridgeEventRecord;
  readonly task: BridgeTaskRecord;
  readonly batchId?: string;
}

export interface HostNotificationProvider {
  readonly id: string;
  matches(recipient: string): boolean;
  notify(ctx: HostNotificationContext): Promise<void> | void;
}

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

/**
 * Pluggable progressive host notification hub.
 * Baseline `wait` + `inbox` works on every host with zero plugins; optional providers
 * (Antigravity sidecar bus, Codex doorbell/push, Pi extension) accelerate delivery cleanly.
 */
export class HostNotifierRegistry {
  private readonly providers = new Map<string, HostNotificationProvider>();

  register(provider: HostNotificationProvider): void {
    this.providers.set(provider.id, provider);
  }

  unregister(id: string): boolean {
    return this.providers.delete(id);
  }

  listIds(): string[] {
    return [...this.providers.keys()];
  }

  async dispatch(ctx: HostNotificationContext): Promise<void> {
    const matching = [...this.providers.values()].filter((p) => p.matches(ctx.event.recipient));
    if (matching.length === 0) return;
    await Promise.all(
      matching.map(async (provider) => {
        try {
          await provider.notify(ctx);
        } catch {
          // Host notifications are strictly best-effort accelerators; cursor delivery remains canonical.
        }
      }),
    );
  }
}
