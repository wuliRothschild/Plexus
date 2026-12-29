import { existsSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@agentclientprotocol/sdk";

/**
 * Resolves the compiled `plexus-mcp` executable entry relative to this package or `PLEXUS_MCP_ENTRY`
 * so ACP child harnesses reuse the existing MCP server directly with zero bridge layers or hardcoded paths.
 */
export function resolvePlexusMcpEntry(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const override = env.PLEXUS_MCP_ENTRY?.trim();
  const candidates = [
    override,
    resolve(dirname(fileURLToPath(import.meta.url)), "../../../mcp/dist/index.js"),
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Skip inaccessible candidate cleanly.
    }
  }
  return undefined;
}

export interface BuildStdioMcpServerOptions {
  daemonUrl: string;
  sessionToken: string;
  sessionId: string;
  scope?: string;
  parentSessionId?: string;
  mcpEntry: string;
  nodeExecPath?: string;
}

/** Builds a strict ACP v1 `McpServerStdio` payload pointing at `plexus-mcp` with a scoped `psess_*` token. */
export function buildPlexusStdioMcpServer(opts: BuildStdioMcpServerOptions): McpServer {
  const env = [
    { name: "PLEXUS_URL", value: opts.daemonUrl.replace(/\/+$/, "") },
    { name: "PLEXUS_TOKEN", value: opts.sessionToken },
    { name: "PLEXUS_SESSION_ID", value: opts.sessionId },
    ...(opts.scope ? [{ name: "PLEXUS_SCOPE", value: opts.scope }] : []),
    ...(opts.parentSessionId ? [{ name: "PLEXUS_PARENT_SESSION_ID", value: opts.parentSessionId }] : []),
  ];

  return {
    name: "plexus",
    command: opts.nodeExecPath ?? process.execPath,
    args: [opts.mcpEntry],
    env,
  };
}
