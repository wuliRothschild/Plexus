import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { SkillCatalogItem } from "@plexus/protocol";
import { WorkflowError } from "@plexus/workflow-engine";

export interface ResolvedSkill {
  requested: string;
  name: string;
  filePath: string;
  content: string;
}

const ALLOWED_HIDDEN_SKILL_DIRS = new Set([".agents", ".gemini", ".claude", ".zcode", ".codex"]);
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function resolveUserHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.USERPROFILE?.trim() || env.HOME?.trim() || homedir();
}

function detectLocaleLang(env: NodeJS.ProcessEnv = process.env): string {
  const raw =
    env.LC_ALL?.trim() ||
    env.LC_MESSAGES?.trim() ||
    env.LANG?.trim() ||
    Intl.DateTimeFormat().resolvedOptions().locale ||
    "en";
  return raw.toLowerCase().split(/[-_.@]/)[0] || "en";
}

function archiveDirRank(dirName: string, localeLang: string): number {
  const norm = dirName.trim().toLowerCase();
  const isZhDir =
    norm === "zh" ||
    norm === "zh-cn" ||
    norm === "zh_cn" ||
    norm === "chinese" ||
    norm === "中文";
  const isEnDir =
    norm === "en" ||
    norm === "en-us" ||
    norm === "english" ||
    norm === "original" ||
    norm === "原版";
  if (localeLang === "zh") return isZhDir ? 0 : isEnDir ? 2 : 1;
  if (localeLang === "en") return isEnDir ? 0 : isZhDir ? 2 : 1;
  return norm === localeLang ? 0 : 1;
}

function collectAncestorDirs(startDir: string, maxLevels = 4): string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();
  let current = resolve(startDir);
  for (let i = 0; i <= maxLevels; i++) {
    const key = process.platform === "win32" ? current.toLowerCase() : current;
    if (!seen.has(key)) {
      seen.add(key);
      dirs.push(current);
    }
    const parent = dirname(current);
    if (!parent || parent === current) break;
    current = parent;
  }
  return dirs;
}

function dedupeDirs(dirs: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const dir of dirs) {
    const resolved = resolve(dir);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(resolved);
    }
  }
  return out;
}

function extractFrontmatterName(markdown: string): string | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
  if (!match?.[1]) return undefined;
  const nameLine = /^\s*name\s*:\s*(.+?)\s*$/m.exec(match[1]);
  if (!nameLine?.[1]) return undefined;
  return nameLine[1].replace(/^["']|["']$/g, "").trim() || undefined;
}

function extractFrontmatterDescription(markdown: string): string {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
  if (match?.[1]) {
    const descLine = /^\s*description\s*:\s*(.+?)\s*$/m.exec(match[1]);
    if (descLine?.[1]) {
      return descLine[1].replace(/^["']|["']$/g, "").trim().slice(0, 400);
    }
  }
  const body = markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\s*/, "").trim();
  const firstLine = body
    .split(/\r?\n/)
    .map((line) => line.replace(/^#+\s*/, "").trim())
    .find((line) => line.length > 0);
  return (firstLine ?? "").slice(0, 400);
}

function tryReadSkillFile(candidatePath: string): { filePath: string; content: string; frontmatterName?: string } | undefined {
  try {
    if (!existsSync(candidatePath) || !statSync(candidatePath).isFile()) return undefined;
    const buf = readFileSync(candidatePath);
    if (buf.length === 0 || buf.includes(0)) return undefined;
    const content = utf8Decoder.decode(buf);
    if (!content.trim()) return undefined;
    const frontmatterName = extractFrontmatterName(content);
    return { filePath: resolve(candidatePath), content, frontmatterName };
  } catch {
    return undefined;
  }
}

function tryLoadFromPath(
  rawPath: string,
  baseDirs: readonly string[],
): { filePath: string; content: string; frontmatterName?: string } | undefined {
  const candidates = isAbsolute(rawPath) ? [rawPath] : baseDirs.map((base) => resolve(base, rawPath));
  for (const resolved of candidates) {
    if (!existsSync(resolved)) continue;
    try {
      const st = statSync(resolved);
      if (st.isFile()) {
        const hit = tryReadSkillFile(resolved);
        if (hit) return hit;
      } else if (st.isDirectory()) {
        const hit = tryReadSkillFile(join(resolved, "SKILL.md"));
        if (hit) return hit;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

function findSkillInRootDir(rootDir: string, cleanName: string): { filePath: string; content: string; frontmatterName?: string } | undefined {
  if (!existsSync(rootDir)) return undefined;
  const lowerTarget = cleanName.toLowerCase();

  // 1. Exact direct layout: <root>/<name>/SKILL.md or <root>/<name>.md
  const directDirSkill = tryReadSkillFile(join(rootDir, cleanName, "SKILL.md"));
  if (directDirSkill) return directDirSkill;
  const directMd = tryReadSkillFile(join(rootDir, `${cleanName}.md`));
  if (directMd) return directMd;

  // 2. Case-insensitive directory / file match, then YAML frontmatter `name:` match
  let entries: Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }>;
  try {
    entries = readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return undefined;
  }

  for (const entry of entries) {
    if (entry.isDirectory() && entry.name.toLowerCase() === lowerTarget) {
      const hit = tryReadSkillFile(join(rootDir, entry.name, "SKILL.md"));
      if (hit) return hit;
    }
    if (entry.isFile() && entry.name.toLowerCase() === `${lowerTarget}.md`) {
      const hit = tryReadSkillFile(join(rootDir, entry.name));
      if (hit) return hit;
    }
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const hit = tryReadSkillFile(join(rootDir, entry.name, "SKILL.md"));
    if (hit?.frontmatterName && hit.frontmatterName.toLowerCase() === lowerTarget) {
      return hit;
    }
  }

  return undefined;
}

function findSkillInArchiveTree(
  archiveRoot: string,
  cleanName: string,
  localeLang: string,
  maxDepth = 6,
): { filePath: string; content: string; frontmatterName?: string } | undefined {
  if (!existsSync(archiveRoot)) return undefined;
  const lowerTarget = cleanName.toLowerCase();
  const queue: Array<{ dir: string; depth: number }> = [{ dir: archiveRoot, depth: 0 }];
  let fallbackMd: { filePath: string; content: string; frontmatterName?: string } | undefined;

  while (queue.length > 0) {
    const { dir, depth } = queue.shift()!;
    let entries: Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }>;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => {
        const ra = a.isDirectory() ? archiveDirRank(a.name, localeLang) : 1;
        const rb = b.isDirectory() ? archiveDirRank(b.name, localeLang) : 1;
        if (ra !== rb) return ra - rb;
        return a.name.localeCompare(b.name);
      });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "build") continue;
      if (
        entry.isDirectory() &&
        entry.name.startsWith(".") &&
        !ALLOWED_HIDDEN_SKILL_DIRS.has(entry.name)
      ) {
        continue;
      }
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.toLowerCase() === lowerTarget) {
          const hit = tryReadSkillFile(join(fullPath, "SKILL.md"));
          if (hit) return hit;
        }
        if (depth < maxDepth) {
          queue.push({ dir: fullPath, depth: depth + 1 });
        }
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        const stem = entry.name.slice(0, -3).toLowerCase();
        if (stem === lowerTarget) {
          const hit = tryReadSkillFile(fullPath);
          if (hit?.frontmatterName?.toLowerCase() === lowerTarget) {
            return hit;
          }
          if (hit && !fallbackMd) fallbackMd = hit;
        } else if (entry.name === "SKILL.md") {
          const hit = tryReadSkillFile(fullPath);
          if (hit?.frontmatterName && hit.frontmatterName.toLowerCase() === lowerTarget) {
            return hit;
          }
        }
      }
    }
  }

  return fallbackMd;
}

/**
 * Deterministically resolves every skill named in `AgentPersona.skills` from
 * direct paths, workspace/user skill directories, or ancestor `skillsarchive/`
 * trees, rejecting binary/encrypted payloads and failing loudly if missing.
 */
export function resolveWorkflowSkills(
  skills: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedSkill[] {
  const userHome = resolveUserHome(env);
  const localeLang = detectLocaleLang(env);
  const ancestors = collectAncestorDirs(cwd, 4);
  const standardRoots = dedupeDirs([
    ...ancestors.flatMap((dir) => [join(dir, ".agents", "skills"), join(dir, ".gemini", "skills")]),
    join(userHome, ".agents", "skills"),
    join(userHome, ".gemini", "config", "skills"),
    join(userHome, ".zcode", "skills"),
  ]);
  const archiveRoots = dedupeDirs(ancestors.map((dir) => join(dir, "skillsarchive")));
  const pathBases = dedupeDirs([...ancestors, ...archiveRoots]);

  const resolved: ResolvedSkill[] = [];
  const seenFiles = new Set<string>();

  for (const rawEntry of skills) {
    const requested = rawEntry.trim();
    if (!requested) continue;

    // Try exact path first (preserves POSIX leading `/abs/path/SKILL.md`), then strip `/` for slash-style names.
    let loaded = tryLoadFromPath(requested, pathBases);
    const cleanName = requested.replace(/^\/+/, "").trim();

    if (!loaded && cleanName !== requested) {
      loaded = tryLoadFromPath(cleanName, pathBases);
    }
    if (!loaded) {
      for (const root of standardRoots) {
        loaded = findSkillInRootDir(root, cleanName);
        if (loaded) break;
      }
    }
    if (!loaded) {
      for (const archiveRoot of archiveRoots) {
        loaded = findSkillInArchiveTree(archiveRoot, cleanName, localeLang, 6);
        if (loaded) break;
      }
    }

    if (!loaded) {
      const searched = [...standardRoots, ...archiveRoots].join(", ");
      throw new WorkflowError(
        "DriverError",
        `Required workflow skill "${requested}" not found. Searched: ${searched}`,
      );
    }

    const normKey =
      process.platform === "win32" ? loaded.filePath.toLowerCase() : loaded.filePath;
    if (seenFiles.has(normKey)) continue;
    seenFiles.add(normKey);

    resolved.push({
      requested,
      name: loaded.frontmatterName ?? cleanName ?? basename(loaded.filePath),
      filePath: loaded.filePath,
      content: loaded.content.trim(),
    });
  }

  return resolved;
}

/**
 * Formats resolved skills into a deterministic prompt section injected into the
 * subagent system prompt so all harnesses receive identical mandatory instructions.
 */
export function formatInjectedSkillsSection(skills: readonly ResolvedSkill[]): string {
  if (skills.length === 0) return "";
  const blocks = skills.map(
    (s) => `<skill name="${s.name}" source_path="${s.filePath}">\n${s.content}\n</skill>`,
  );
  return [
    "# Mandatory Skills (Preloaded)",
    "Follow the preloaded skill instructions below strictly whenever applicable. For relative scripts or reference files, resolve them relative to each skill's `source_path` directory.",
    "",
    ...blocks,
  ].join("\n\n");
}

/**
 * Enumerates readable project & global skills cleanly for interactive Composer `/skill`
 * autocomplete and skill catalog discovery. Project-local skills override global names.
 */
export function listAvailableSkills(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): SkillCatalogItem[] {
  const userHome = resolveUserHome(env);
  const ancestors = collectAncestorDirs(cwd || ".", 4);
  const projectRoots = dedupeDirs(
    ancestors.flatMap((dir) => [join(dir, ".agents", "skills"), join(dir, ".gemini", "skills")]),
  );
  const globalRoots = dedupeDirs([
    join(userHome, ".agents", "skills"),
    join(userHome, ".gemini", "config", "skills"),
    join(userHome, ".zcode", "skills"),
  ]);

  const byKey = new Map<string, SkillCatalogItem>();
  const scanRoot = (rootDir: string, source: SkillCatalogItem["source"]) => {
    if (!existsSync(rootDir)) return;
    let entries: Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }>;
    try {
      entries = readdirSync(rootDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "build") continue;
      if (entry.isDirectory() && entry.name.startsWith(".") && !ALLOWED_HIDDEN_SKILL_DIRS.has(entry.name)) {
        continue;
      }
      const fullPath = join(rootDir, entry.name);
      const hit = entry.isDirectory()
        ? tryReadSkillFile(join(fullPath, "SKILL.md"))
        : entry.isFile() && entry.name.toLowerCase().endsWith(".md")
          ? tryReadSkillFile(fullPath)
          : undefined;
      if (!hit) continue;
      const skillName =
        hit.frontmatterName ??
        (entry.isDirectory() ? entry.name : entry.name.slice(0, -3));
      const key = skillName.toLowerCase();
      if (byKey.has(key)) continue;
      byKey.set(key, {
        name: skillName,
        description: extractFrontmatterDescription(hit.content),
        source,
        filePath: hit.filePath,
      });
    }
  };

  for (const dir of projectRoots) scanRoot(dir, "project");
  for (const dir of globalRoots) scanRoot(dir, "global");

  return [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name));
}
