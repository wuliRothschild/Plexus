import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const TRACKED_DIST_DIRS: readonly string[] = [
  "packages/protocol/dist",
  "packages/workflow-engine/dist",
  "packages/workflow-sandbox/dist",
  "packages/core/dist",
  "packages/mcp/dist",
  "packages/cli/dist",
  "adapters/antigravity/dist",
];

function findWorkspaceRoot(startDir: string): string | undefined {
  let current = resolve(startDir);
  for (let i = 0; i < 8; i += 1) {
    if (
      existsSync(join(current, "pnpm-workspace.yaml")) ||
      (existsSync(join(current, "packages", "core", "dist")) &&
        existsSync(join(current, "packages", "cli", "dist")))
    ) {
      return current;
    }
    const parent = dirname(current);
    if (!parent || parent === current) break;
    current = parent;
  }
  return undefined;
}

function collectJsFiles(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  let entries: Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }>;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === "node_modules") continue;
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectJsFiles(fullPath, out);
    } else if (entry.isFile() && (entry.name.endsWith(".js") || entry.name.endsWith(".mjs"))) {
      out.push(fullPath);
    }
  }
}

/**
 * Computes a deterministic SHA-256 fingerprint across all compiled runtime backend `.js`/`.mjs`
 * outputs so MCP clients, CLI commands, and the Desktop shell detect stale daemons reliably.
 */
export function computeDaemonBuildHash(rootDir?: string): string {
  const originDir = rootDir ? resolve(rootDir) : dirname(fileURLToPath(import.meta.url));
  const workspaceRoot = findWorkspaceRoot(originDir);

  const hash = createHash("sha256");
  const files: Array<{ relPosix: string; absPath: string }> = [];

  if (workspaceRoot) {
    for (const relDir of TRACKED_DIST_DIRS) {
      const absDir = join(workspaceRoot, ...relDir.split("/"));
      const discovered: string[] = [];
      collectJsFiles(absDir, discovered);
      for (const absPath of discovered) {
        const rel = relative(workspaceRoot, absPath);
        const relPosix = sep === "/" ? rel : rel.split(sep).join("/");
        files.push({ relPosix, absPath });
      }
    }
  } else {
    const fallbackRoot = existsSync(originDir) && statSync(originDir).isDirectory() ? originDir : dirname(originDir);
    const discovered: string[] = [];
    collectJsFiles(fallbackRoot, discovered);
    for (const absPath of discovered) {
      const rel = relative(fallbackRoot, absPath);
      const relPosix = sep === "/" ? rel : rel.split(sep).join("/");
      files.push({ relPosix, absPath });
    }
  }

  files.sort((a, b) => (a.relPosix < b.relPosix ? -1 : a.relPosix > b.relPosix ? 1 : 0));

  for (const item of files) {
    hash.update(item.relPosix, "utf8");
    hash.update("\0");
    hash.update(readFileSync(item.absPath));
    hash.update("\0");
  }

  return hash.digest("hex");
}
