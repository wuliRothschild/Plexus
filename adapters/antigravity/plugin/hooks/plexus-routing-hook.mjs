#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

function parseHostArg(argv) {
  const idx = argv.indexOf("--host");
  if (idx !== -1 && argv[idx + 1]) return argv[idx + 1].trim();
  const eq = argv.find((a) => a.startsWith("--host="));
  if (eq) return eq.slice("--host=".length).trim();
  return "antigravity";
}

function resolveCoreEntry() {
  const here = dirname(fileURLToPath(import.meta.url));
  const pluginRoot = resolve(here, "..");
  const pathsFile = join(pluginRoot, ".plexus-paths.json");
  if (existsSync(pathsFile)) {
    try {
      const parsed = JSON.parse(readFileSync(pathsFile, "utf8"));
      if (typeof parsed.repoRoot === "string" && parsed.repoRoot) {
        const coreDist = join(parsed.repoRoot, "packages", "core", "dist", "index.js");
        if (existsSync(coreDist)) return coreDist;
      }
    } catch {
      // Ignore malformed manifest and fall through to relative lookup.
    }
  }
  const repoCoreDist = resolve(pluginRoot, "../../../packages/core/dist/index.js");
  if (existsSync(repoCoreDist)) return repoCoreDist;
  return undefined;
}

async function readStdinText() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

async function main() {
  const hostId = parseHostArg(process.argv.slice(2));
  const raw = await readStdinText();
  const payload = raw ? JSON.parse(raw) : {};
  const coreEntry = resolveCoreEntry();
  if (!coreEntry) {
    process.stdout.write("{}\n");
    return;
  }
  const core = await import(pathToFileURL(coreEntry).href);
  const output = core.evaluateRoutingHookPayload(payload, { hostId, env: process.env });
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

main().catch(() => {
  process.stdout.write("{}\n");
});
