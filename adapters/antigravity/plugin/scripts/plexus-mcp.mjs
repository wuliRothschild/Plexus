#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pluginDir = resolve(here, "..");
const pathsFile = resolve(pluginDir, ".plexus-paths.json");

let manifest = {};
if (existsSync(pathsFile)) {
  try {
    manifest = JSON.parse(readFileSync(pathsFile, "utf8"));
  } catch {
    manifest = {};
  }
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
  resolve(here, "../../../../packages/mcp/dist/index.js"),
].filter((p) => Boolean(p));

const mcpEntry = candidates.find((p) => existsSync(p));
if (!mcpEntry) {
  throw new Error(
    `Plexus MCP server entry not found. Searched: ${candidates.join(", ")}. Re-run "plexus plugin install antigravity".`,
  );
}

const mod = await import(pathToFileURL(mcpEntry).href);
await mod.startPlexusMcpStdio();
