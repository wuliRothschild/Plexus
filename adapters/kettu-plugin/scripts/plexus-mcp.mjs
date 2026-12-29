#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

function resolvePlexusHome(env = process.env) {
  const explicit = env.PLEXUS_HOME?.trim();
  if (explicit) return resolve(explicit);
  if (process.platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim() || join(homedir(), "AppData", "Local");
    return join(localAppData, "Plexus");
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "Plexus");
  }
  const xdgDataHome = env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share");
  return join(xdgDataHome, "plexus");
}

const here = dirname(fileURLToPath(import.meta.url));
const pluginDir = resolve(here, "..");
const userPathsFile = join(resolvePlexusHome(), "kettu-plugin-paths.json");

let manifest = {};
if (existsSync(userPathsFile)) {
  try {
    manifest = JSON.parse(readFileSync(userPathsFile, "utf8"));
  } catch {
    manifest = {};
  }
}

if (!process.env.KETTU_MCP_SESSION) {
  process.env.KETTU_MCP_SESSION = "1";
}
if (!process.env.PLEXUS_CLI_ENTRY && typeof manifest.cliEntry === "string") {
  process.env.PLEXUS_CLI_ENTRY = manifest.cliEntry;
}
if (!process.env.PLEXUS_CARDS_DIR && typeof manifest.cardsDir === "string") {
  process.env.PLEXUS_CARDS_DIR = manifest.cardsDir;
}

const candidates = [
  process.env.PLEXUS_MCP_ENTRY?.trim(),
  typeof manifest.mcpEntry === "string" ? manifest.mcpEntry : undefined,
  resolve(pluginDir, "../../packages/mcp/dist/index.js"),
].filter((p) => Boolean(p));

const mcpEntry = candidates.find((p) => existsSync(p));
if (!mcpEntry) {
  throw new Error(
    `Plexus MCP server entry not found. Searched: ${candidates.join(", ")}. Re-run "plexus plugin install kettu".`,
  );
}

const mod = await import(pathToFileURL(mcpEntry).href);
await mod.startPlexusMcpStdio();
