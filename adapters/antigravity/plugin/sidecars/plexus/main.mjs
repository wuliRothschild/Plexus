import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = resolve(here, "../..");

function readPathsManifest() {
  const manifestPath = join(pluginRoot, ".plexus-paths.json");
  if (!existsSync(manifestPath)) return {};
  try {
    return JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    return {};
  }
}

export function resolvePlexusHomeDir(env = process.env) {
  return (
    env.PLEXUS_HOME?.trim() ||
    (process.platform === "win32"
      ? join(env.LOCALAPPDATA?.trim() || join(homedir(), "AppData", "Local"), "Plexus")
      : join(env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share"), "plexus"))
  );
}

export function readDaemonConnectionSafe(env = process.env) {
  if (env.PLEXUS_URL && env.PLEXUS_TOKEN) {
    return { url: env.PLEXUS_URL.replace(/\/+$/, ""), token: env.PLEXUS_TOKEN };
  }
  const home = resolvePlexusHomeDir(env);
  const lockPath = join(home, "daemon.lock.json");
  const tokenPath = join(home, "daemon.token");
  if (!existsSync(lockPath) || !existsSync(tokenPath)) return undefined;
  try {
    const lock = JSON.parse(readFileSync(lockPath, "utf8"));
    const token = readFileSync(tokenPath, "utf8").trim();
    if (!lock?.host || !lock?.port || !token) return undefined;
    return { url: `http://${lock.host}:${lock.port}`, token };
  } catch {
    return undefined;
  }
}

async function ensureDaemonIfMissing(manifest) {
  if (process.env.PLEXUS_SIDECAR_NO_AUTOSTART === "1") return;
  if (readDaemonConnectionSafe(process.env)) return;

  const cliCandidates = [
    process.env.PLEXUS_CLI_ENTRY?.trim(),
    typeof manifest.cliEntry === "string" ? manifest.cliEntry : undefined,
    resolve(here, "../../../../packages/cli/dist/index.js"),
  ].filter(Boolean);
  const cliEntry = cliCandidates.find((p) => existsSync(p));
  if (!cliEntry) return;

  const child = spawn(process.execPath, [cliEntry, "daemon", "start"], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env },
    windowsHide: true,
  });
  child.unref();
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  const norm = (p) => {
    let resolved = p;
    try {
      resolved = realpathSync(p);
    } catch {}
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return norm(fileURLToPath(import.meta.url)) === norm(process.argv[1]);
})();

if (isDirectRun) {
  const manifest = readPathsManifest();
  const bridgeCandidates = [
    process.env.PLEXUS_SIDECAR_BRIDGE_ENTRY?.trim(),
    typeof manifest.sidecarBridgeEntry === "string" ? manifest.sidecarBridgeEntry : undefined,
    resolve(here, "../../../dist/sidecar-bridge.js"),
  ].filter(Boolean);
  const bridgeEntry = bridgeCandidates.find((p) => existsSync(p));
  if (!bridgeEntry) {
    throw new Error(
      `Plexus sidecar bridge not found. Searched: ${bridgeCandidates.join(", ")}`,
    );
  }
  const { startPlexusSidecarServer } = await import(pathToFileURL(bridgeEntry).href);

  const plexusHome = resolvePlexusHomeDir(process.env);
  void ensureDaemonIfMissing(manifest);
  const handle = await startPlexusSidecarServer({
    getDaemonEndpoint: () => readDaemonConnectionSafe(process.env),
    cursorFilePath: join(plexusHome, "sidecar-wakeup-cursor.json"),
    dbPath: join(plexusHome, "plexus.db"),
  });

  const watchedFiles = [
    fileURLToPath(import.meta.url),
    bridgeEntry,
    join(pluginRoot, ".plexus-paths.json"),
  ];
  const snapshotFiles = () =>
    watchedFiles
      .map((filePath) => {
        try {
          const st = statSync(filePath);
          return `${filePath}:${Math.trunc(st.mtimeMs)}:${st.size}`;
        } catch {
          return `${filePath}:missing`;
        }
      })
      .join("|");

  const initialFingerprint = snapshotFiles();
  let pendingFingerprint = "";
  let reloadTimer;
  let watchTimer;
  let shuttingDown = false;

  const stopGracefully = (reason) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (watchTimer) clearInterval(watchTimer);
    if (reloadTimer) clearTimeout(reloadTimer);
    if (reason) {
      process.stderr.write(`[plexus-sidecar] ${reason}\n`);
    }
    void handle.stop().finally(() => process.exit(0));
  };

  if (process.env.PLEXUS_SIDECAR_NO_AUTORELOAD !== "1") {
    watchTimer = setInterval(() => {
      if (shuttingDown) return;
      const current = snapshotFiles();
      if (current === initialFingerprint) {
        pendingFingerprint = "";
        return;
      }
      if (current !== pendingFingerprint) {
        pendingFingerprint = current;
        if (reloadTimer) clearTimeout(reloadTimer);
        reloadTimer = setTimeout(() => {
          if (shuttingDown) return;
          if (!existsSync(bridgeEntry) || !existsSync(fileURLToPath(import.meta.url))) return;
          if (snapshotFiles() === pendingFingerprint) {
            stopGracefully(
              "Detected updated plugin/bridge artifacts on disk; exiting cleanly for supervisor restart.",
            );
          }
        }, 400);
        reloadTimer.unref?.();
      }
    }, 3000);
    watchTimer.unref?.();
  }

  process.once("SIGINT", () => stopGracefully("Received SIGINT; shutting down."));
  process.once("SIGTERM", () => stopGracefully("Received SIGTERM; shutting down."));
}
