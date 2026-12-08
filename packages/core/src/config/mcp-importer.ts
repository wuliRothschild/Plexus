import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface ImportedMcpServer {
  name: string;
  sourcePath: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  redactedKeys: string[];
}

export interface HostMcpImportResult {
  sourcesChecked: string[];
  servers: ImportedMcpServer[];
  warnings: string[];
}

const SECRET_KEY_PATTERN = /(KEY|TOKEN|SECRET|PASSWORD|AUTH|COOKIE|CREDENTIALS)/i;
const ENV_PLACEHOLDER_PATTERN = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;

export function defaultHostMcpPaths(
  userHome: string = process.env.HOME ?? process.env.USERPROFILE ?? homedir(),
): string[] {
  return [
    join(userHome, ".claude.json"),
    join(userHome, ".cursor", "mcp.json"),
    join(userHome, ".gemini", "settings.json"),
    join(userHome, ".gemini", "antigravity", "mcp_config.json"),
    join(userHome, ".kimi-code", "mcp.json"),
    join(userHome, ".zcode", "cli", "config.json"),
  ];
}

function sanitizeEnvMap(rawEnv: unknown): {
  env: Record<string, string>;
  redactedKeys: string[];
} {
  const env: Record<string, string> = {};
  const redactedKeys: string[] = [];
  if (!rawEnv || typeof rawEnv !== "object" || Array.isArray(rawEnv)) {
    return { env, redactedKeys };
  }

  for (const [k, v] of Object.entries(rawEnv)) {
    if (typeof v !== "string") continue;
    const trimmed = v.trim();
    if (ENV_PLACEHOLDER_PATTERN.test(trimmed)) {
      env[k] = trimmed;
      continue;
    }
    if (SECRET_KEY_PATTERN.test(k) && trimmed.length > 0) {
      env[k] = `\${${k}}`;
      redactedKeys.push(k);
      continue;
    }
    env[k] = v;
  }

  return { env, redactedKeys };
}

/**
 * Strictly read-only host MCP configuration importer. Never writes or modifies any host file
 * and preserves `${ENV_VAR}` placeholders while redacting hardcoded secrets into `${KEY}` refs.
 */
export function scanHostMcpConfigs(opts: {
  paths?: readonly string[];
  userHome?: string;
} = {}): HostMcpImportResult {
  const candidates =
    opts.paths && opts.paths.length > 0
      ? opts.paths.map((p) => resolve(p))
      : defaultHostMcpPaths(opts.userHome);

  const sourcesChecked: string[] = [];
  const servers: ImportedMcpServer[] = [];
  const warnings: string[] = [];

  for (const filePath of candidates) {
    sourcesChecked.push(filePath);
    if (!existsSync(filePath)) continue;
    try {
      if (!statSync(filePath).isFile()) continue;
      const rawText = readFileSync(filePath, "utf8");
      const parsed = JSON.parse(rawText) as {
        mcpServers?: unknown;
        mcp?: { servers?: unknown };
      };
      const rawServers =
        parsed?.mcpServers && typeof parsed.mcpServers === "object"
          ? parsed.mcpServers
          : parsed?.mcp?.servers && typeof parsed.mcp.servers === "object"
            ? parsed.mcp.servers
            : undefined;
      if (!rawServers) {
        continue;
      }
      for (const [name, entry] of Object.entries(rawServers as Record<string, unknown>)) {
        if (!name || name.toLowerCase() === "plexus") continue;
        if (!entry || typeof entry !== "object") continue;
        const rec = entry as Record<string, unknown>;
        const command = typeof rec.command === "string" ? rec.command.trim() : "";
        if (!command) continue;
        const args = Array.isArray(rec.args)
          ? rec.args.filter((a): a is string => typeof a === "string")
          : [];
        const { env, redactedKeys } = sanitizeEnvMap(rec.env);
        servers.push({
          name,
          sourcePath: filePath,
          command,
          args,
          env,
          redactedKeys,
        });
      }
    } catch (err) {
      warnings.push(
        `Failed to parse host MCP config "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return { sourcesChecked, servers, warnings };
}
