import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface InstallAntigravityPluginOptions {
  targetDir?: string;
  repoRoot?: string;
  env?: NodeJS.ProcessEnv;
}

export interface InstallAntigravityPluginResult {
  installedDir: string;
  copiedSkills: string[];
  pathsManifest: {
    repoRoot: string;
    mcpEntry: string;
    cliEntry: string;
    sidecarBridgeEntry: string;
    cardsDir: string;
    webDistDir: string;
    desktopExe: string;
  };
}

function detectRepoRoot(explicitRoot?: string): string {
  if (explicitRoot) return resolve(explicitRoot);
  let cursor = resolve(dirname(fileURLToPath(import.meta.url)));
  for (let i = 0; i < 6; i += 1) {
    if (
      existsSync(join(cursor, "packages", "mcp", "package.json")) &&
      existsSync(join(cursor, "adapters", "antigravity", "plugin", "plugin.json"))
    ) {
      return cursor;
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
}

function syncDirectoryInPlace(srcDir: string, dstDir: string): void {
  mkdirSync(dstDir, { recursive: true });
  cpSync(srcDir, dstDir, { recursive: true, force: true });

  const pruneStale = (srcCur: string, dstCur: string) => {
    const srcEntries = new Set(readdirSync(srcCur));
    for (const entry of readdirSync(dstCur, { withFileTypes: true })) {
      const dstPath = join(dstCur, entry.name);
      const srcPath = join(srcCur, entry.name);
      if (!srcEntries.has(entry.name)) {
        try {
          rmSync(dstPath, { recursive: true, force: true });
        } catch {
          // Ignore locked directory handles held by an active IDE watcher or sidecar process.
        }
        continue;
      }
      if (entry.isDirectory()) {
        pruneStale(srcPath, dstPath);
      }
    }
  };
  pruneStale(srcDir, dstDir);
}

/**
 * Installs the Plexus Antigravity plugin bundle into `~/.gemini/config/plugins/plexus`
 * (or a custom directory) with `.plexus-paths.json` resolved to this workspace's built artifacts.
 * Does not modify host settings or app binaries.
 */
export function installAntigravityPlugin(
  options: InstallAntigravityPluginOptions = {},
): InstallAntigravityPluginResult {
  const env = options.env ?? process.env;
  const repoRoot = detectRepoRoot(options.repoRoot);
  const defaultPluginsDir =
    env.ANTIGRAVITY_PLUGINS_DIR?.trim() || join(homedir(), ".gemini", "config", "plugins");
  const installedDir = resolve(options.targetDir || join(defaultPluginsDir, "plexus"));

  const pluginSourceDir = join(repoRoot, "adapters", "antigravity", "plugin");
  const skillsSourceDir = join(repoRoot, "packages", "skills", "skills");

  mkdirSync(installedDir, { recursive: true });

  for (const fileName of ["plugin.json", "README.md", "mcp_config.json", "hooks.json"]) {
    const src = join(pluginSourceDir, fileName);
    if (existsSync(src)) {
      cpSync(src, join(installedDir, fileName), { force: true });
    }
  }

  for (const dirName of ["assets", "hooks", "scripts", "sidecars"]) {
    const srcDir = join(pluginSourceDir, dirName);
    const dstDir = join(installedDir, dirName);
    if (existsSync(srcDir)) {
      syncDirectoryInPlace(srcDir, dstDir);
    }
  }
  // Never ship or retain plugin-managed AGENTS.md rules across any host (unified zero-AGENTS.md policy).
  const legacyRulesDir = join(installedDir, "rules");
  if (existsSync(legacyRulesDir)) {
    try {
      rmSync(legacyRulesDir, { recursive: true, force: true });
    } catch {
      // Ignore locked handles held by an active IDE watcher.
    }
  }

  const targetSkillsDir = join(installedDir, "skills");
  const canonicalSkills = existsSync(skillsSourceDir)
    ? skillsSourceDir
    : join(pluginSourceDir, "skills");
  if (existsSync(canonicalSkills)) {
    syncDirectoryInPlace(canonicalSkills, targetSkillsDir);
  }

  const copiedSkills = existsSync(targetSkillsDir)
    ? readdirSync(targetSkillsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort()
    : [];

  const pathsManifest = {
    repoRoot,
    mcpEntry: join(repoRoot, "packages", "mcp", "dist", "index.js"),
    cliEntry: join(repoRoot, "packages", "cli", "dist", "index.js"),
    sidecarBridgeEntry: join(repoRoot, "adapters", "antigravity", "dist", "sidecar-bridge.js"),
    cardsDir: join(repoRoot, "apps", "web", "dist-cards"),
    webDistDir: join(repoRoot, "apps", "web", "dist"),
    desktopExe: join(
      repoRoot,
      "apps",
      "desktop",
      "src-tauri",
      "target",
      "release",
      process.platform === "win32" ? "Plexus.exe" : "plexus-desktop",
    ),
  };

  writeFileSync(
    join(installedDir, ".plexus-paths.json"),
    `${JSON.stringify(pathsManifest, null, 2)}\n`,
    "utf8",
  );

  return {
    installedDir,
    copiedSkills,
    pathsManifest,
  };
}
