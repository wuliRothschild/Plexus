import { execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, truncateSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { requestDaemonHttp } from "./http-transport.js";

export interface DaemonEndpoint {
  url: string;
  token: string;
}

export function resolvePlexusHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.PLEXUS_HOME?.trim();
  if (override) return override;
  if (process.platform === "win32") {
    return join(env.LOCALAPPDATA?.trim() || join(homedir(), "AppData", "Local"), "Plexus");
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "Plexus");
  }
  return join(env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share"), "plexus");
}

function readEndpointIfPresent(env: NodeJS.ProcessEnv): DaemonEndpoint | undefined {
  if (env.PLEXUS_URL && env.PLEXUS_TOKEN) {
    return { url: env.PLEXUS_URL.replace(/\/+$/, ""), token: env.PLEXUS_TOKEN };
  }
  const home = resolvePlexusHomeDir(env);
  const lockPath = join(home, "daemon.lock.json");
  const tokenPath = join(home, "daemon.token");
  if (!existsSync(lockPath) || !existsSync(tokenPath)) return undefined;
  try {
    const lock = JSON.parse(readFileSync(lockPath, "utf8")) as { host?: string; port?: number };
    const token = readFileSync(tokenPath, "utf8").trim();
    if (!lock.host || !lock.port || !token) return undefined;
    return { url: `http://${lock.host}:${lock.port}`, token };
  } catch {
    return undefined;
  }
}

export function discoverDaemonEndpoint(env: NodeJS.ProcessEnv = process.env): DaemonEndpoint {
  const found = readEndpointIfPresent(env);
  if (found) return found;
  throw new Error(`Plexus daemon lock/token not found under ${resolvePlexusHomeDir(env)}`);
}

async function probeDaemonHealth(
  endpoint: DaemonEndpoint,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ ok: boolean; buildHash?: string }> {
  try {
    const res = await requestDaemonHttp({
      url: endpoint.url,
      token: endpoint.token,
      method: "GET",
      path: "/api/health",
      timeoutMs: 1_500,
      env,
    });
    if (res.status < 200 || res.status >= 300) return { ok: false };
    const data = JSON.parse(res.text || "{}") as { buildHash?: string };
    return { ok: true, buildHash: data.buildHash };
  } catch {
    return { ok: false };
  }
}

function resolveCliEntry(env: NodeJS.ProcessEnv): string | undefined {
  const explicit = env.PLEXUS_CLI_ENTRY?.trim();
  if (explicit && existsSync(explicit)) return explicit;
  const monorepoCli = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../../cli/dist/index.js",
  );
  return existsSync(monorepoCli) ? monorepoCli : undefined;
}

function readLocalBuildHash(cliEntry?: string): string | undefined {
  if (!cliEntry) return undefined;
  try {
    const stdout = execFileSync(process.execPath, [cliEntry, "daemon", "fingerprint"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 4_000,
    });
    const parsed = JSON.parse(stdout.trim()) as { buildHash?: string };
    return typeof parsed.buildHash === "string" && parsed.buildHash ? parsed.buildHash : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Discovers an active PlexusDaemon (hot-restarting it safely if idle and stale vs disk builds)
 * or spawns one headless in the background so MCP tool calls stay synchronized.
 */
export async function ensureDaemonEndpoint(
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 8_000,
): Promise<DaemonEndpoint> {
  const explicitOverride = Boolean(env.PLEXUS_URL && env.PLEXUS_TOKEN);
  const cliEntry = resolveCliEntry(env);
  const existing = readEndpointIfPresent(env);
  if (existing) {
    const health = await probeDaemonHealth(existing, env);
    if (health.ok) {
      if (!explicitOverride && health.buildHash) {
        const localHash = readLocalBuildHash(cliEntry);
        if (localHash && localHash !== health.buildHash) {
          try {
            const shutdownRes = await requestDaemonHttp({
              url: existing.url,
              token: existing.token,
              method: "POST",
              path: "/api/shutdown?ifIdle=1",
              timeoutMs: 3_000,
              headers: { "X-Plexus-Caller": "mcp-auto-upgrade" },
              env,
            });
            if (shutdownRes.status === 409) {
              process.stderr.write(
                `[plexus-mcp] Active runs present on older daemon build (${health.buildHash.slice(0, 8)} != ${localHash.slice(0, 8)}); keeping existing daemon.\n`,
              );
              return existing;
            }
            if (shutdownRes.status >= 200 && shutdownRes.status < 300) {
              const exitDeadline = Date.now() + 4_000;
              while (Date.now() < exitDeadline) {
                const stillUp = await probeDaemonHealth(existing, env);
                if (!stillUp.ok && !readEndpointIfPresent(env)) break;
                await new Promise((r) => setTimeout(r, 80));
              }
            } else {
              return existing;
            }
          } catch {
            return existing;
          }
        } else {
          return existing;
        }
      } else {
        return existing;
      }
    }
  }

  let stderrFd: number | undefined;
  try {
    const logsDir = join(resolvePlexusHomeDir(env), "logs");
    mkdirSync(logsDir, { recursive: true });
    const stderrPath = join(logsDir, "daemon-stderr.log");
    if (existsSync(stderrPath) && statSync(stderrPath).size > 1_048_576) {
      truncateSync(stderrPath, 0);
    }
    stderrFd = openSync(stderrPath, "a");
  } catch {
    stderrFd = undefined;
  }

  const stdioConfig: ["ignore", "ignore", number | "ignore"] =
    stderrFd !== undefined ? ["ignore", "ignore", stderrFd] : ["ignore", "ignore", "ignore"];

  const child = cliEntry
    ? spawn(process.execPath, [cliEntry, "daemon", "start"], {
        detached: true,
        stdio: stdioConfig,
        env: { ...env },
        windowsHide: true,
      })
    : spawn("plexus", ["daemon", "start"], {
        detached: true,
        stdio: stdioConfig,
        env: { ...env },
        windowsHide: true,
        shell: process.platform === "win32",
      });
  if (stderrFd !== undefined) {
    try {
      closeSync(stderrFd);
    } catch {
      // Ignore parent FD close errors.
    }
  }
  child.unref();

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const candidate = readEndpointIfPresent(env);
    if (candidate && (await probeDaemonHealth(candidate, env)).ok) {
      return candidate;
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(
    `Timed out waiting for auto-started Plexus daemon under ${resolvePlexusHomeDir(env)}`,
  );
}
