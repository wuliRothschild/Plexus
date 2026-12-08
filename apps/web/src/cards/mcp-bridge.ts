import type { BusEventEnvelope } from "@plexus/protocol";

export interface McpAppBridgeCallbacks {
  onToolInput?: (payload: Record<string, unknown>) => void;
  onToolResult?: (payload: Record<string, unknown>) => void;
  onBusEvent?: (event: BusEventEnvelope) => void;
}

/**
 * SEP-1865 MCP App JSON-RPC 2.0 handshake (`ui/initialize`) plus dual live update path:
 * 1) `ui/notifications/tool-input` / `tool-result` delta messages from host CSP container
 * 2) Direct daemon SSE push via `GET /events?token=...` when `connectDomains` permits loopback
 */
export function connectMcpAppCard(callbacks: McpAppBridgeCallbacks): () => void {
  let reqId = 1;
  const hostTarget = window.parent ?? window;

  hostTarget.postMessage(
    {
      jsonrpc: "2.0",
      id: reqId++,
      method: "ui/initialize",
      params: { protocolVersion: "2025-11-21" },
    },
    "*",
  );

  let eventSource: EventSource | undefined;

  const connectDaemonIfPresent = (url?: string, token?: string, scope?: string) => {
    if (!url || !token || typeof EventSource === "undefined" || eventSource) return;
    const cleanUrl = url.replace(/\/+$/, "");
    const scopeQuery = scope ? `&scope=${encodeURIComponent(scope)}` : "";
    eventSource = new EventSource(
      `${cleanUrl}/events?token=${encodeURIComponent(token)}${scopeQuery}`,
    );
    eventSource.addEventListener("bus", (evt) => {
      try {
        const parsed = JSON.parse((evt as MessageEvent<string>).data) as BusEventEnvelope;
        callbacks.onBusEvent?.(parsed);
      } catch {
        // Ignore malformed event.
      }
    });
  };

  const params = new URLSearchParams(window.location.search);
  connectDaemonIfPresent(
    params.get("daemon") ?? undefined,
    params.get("token") ?? undefined,
    params.get("scope") ?? undefined,
  );

  const onMessage = (evt: MessageEvent) => {
    const data = evt.data as
      | { jsonrpc?: string; method?: string; params?: Record<string, unknown> }
      | undefined;
    if (!data || data.jsonrpc !== "2.0" || !data.method) return;
    if (data.method === "ui/notifications/tool-input" && data.params) {
      callbacks.onToolInput?.(data.params);
      connectDaemonIfPresent(
        data.params.daemonUrl as string | undefined,
        data.params.daemonToken as string | undefined,
        data.params.scope as string | undefined,
      );
    } else if (data.method === "ui/notifications/tool-result" && data.params) {
      callbacks.onToolResult?.(data.params);
    }
  };

  window.addEventListener("message", onMessage);

  return () => {
    window.removeEventListener("message", onMessage);
    eventSource?.close();
  };
}
