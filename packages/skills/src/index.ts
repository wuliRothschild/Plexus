import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface BundledSkillInfo {
  name: string;
  dir: string;
  skillMdPath: string;
  content: string;
}

export function getBundledSkillsRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, "../skills");
}

export function listBundledSkills(): BundledSkillInfo[] {
  const root = getBundledSkillsRoot();
  if (!existsSync(root)) return [];
  const out: BundledSkillInfo[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const skillMdPath = join(root, entry.name, "SKILL.md");
    if (!existsSync(skillMdPath)) continue;
    out.push({
      name: entry.name,
      dir: join(root, entry.name),
      skillMdPath,
      content: readFileSync(skillMdPath, "utf8"),
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function loadSkillMarkdown(name: string): string {
  const found = listBundledSkills().find((s) => s.name === name);
  if (!found) throw new Error(`Bundled Plexus skill "${name}" not found`);
  return found.content;
}
