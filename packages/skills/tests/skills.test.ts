import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { FACADE_DTS } from "@plexus/workflow-engine";
import { listBundledSkills, loadSkillMarkdown } from "../src/index.js";

function walkMdFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkMdFiles(full));
    else if (entry.name.endsWith(".md")) out.push(full);
  }
  return out.sort();
}

describe("@plexus/skills bundle & FACADE_DTS sync", () => {
  it("bundles all four Plexus skills cleanly with ZCode parity, zero stale ZCode tools, zero path corruption, and synced plugin mirror", () => {
    const skills = listBundledSkills();
    expect(skills.map((s) => s.name)).toEqual([
      "plexus-bridge",
      "plexus-dynamic-workflow",
      "plexus-group",
      "plexus-kanban-swarm",
      "plexus-teamwork",
    ]);

    const pkgSkillsRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../skills");
    const pluginSkillsRoot = resolve(
      dirname(fileURLToPath(import.meta.url)),
      "../../../adapters/antigravity/plugin/skills",
    );

    const mdFiles = walkMdFiles(pkgSkillsRoot);
    expect(mdFiles.length).toBeGreaterThanOrEqual(5);

    for (const file of mdFiles) {
      const content = readFileSync(file, "utf8");
      expect(content).not.toMatch(
        /\b(CreateWorkflow|AmendWorkflow|FillWorkflowHole|SaveWorkflow|EvalWorkflowSnippet|ResumeWorkflowRun)\b/,
      );
      expect(content).not.toContain(".zcode/");
      // Guard against path-separator corruption (e.g. `origin../main`, `src../**../*.ts`)
      expect(content).not.toMatch(/(origin\.\.|src\.\.|\*\*?\.\.|`?\.\.\/[^\s`])/);

      const rel = file.slice(pkgSkillsRoot.length);
      const mirrored = join(pluginSkillsRoot, rel);
      expect(existsSync(mirrored)).toBe(true);
      expect(readFileSync(mirrored, "utf8")).toBe(content);
    }

    for (const skill of skills) {
      expect(/^---\r?\n/.test(skill.content)).toBe(true);
      expect(skill.content).toContain(`name: ${skill.name}`);
    }
  });

  it("matches FACADE_DTS symbols and preserves ZCode native sections in plexus-dynamic-workflow SKILL.md", () => {
    const wfSkill = loadSkillMarkdown("plexus-dynamic-workflow");
    const facadeSymbols = [
      "agent(",
      "model(",
      "within(",
      "AskOptions",
      "phase(",
      "hole<",
      "report(",
      "artifact",
      "files",
      "git",
      "world",
      "channel",
      "future",
    ];
    for (const sym of facadeSymbols) {
      expect(wfSkill).toContain(sym);
      const token = sym.replace(/[(<]/g, "");
      expect(FACADE_DTS).toContain(token);
    }

    for (const sectionHeading of [
      "## The bar: first-class, expert-level work",
      "## 12. Anti-patterns",
      "## 15. Holes: growing the workflow as the run learns",
      "## 16. Tool reference",
    ]) {
      expect(wfSkill).toContain(sectionHeading);
    }

    const bridgeSkill = loadSkillMarkdown("plexus-bridge");
    expect(bridgeSkill.split(/\r?\n/).length).toBeLessThanOrEqual(15);
    expect(bridgeSkill).toContain("plexus guide --host");
    expect(bridgeSkill).not.toMatch(/\b(Claude|Codex|DSH|ZCode|Kimi|Antigravity)\b/);

    for (const skillName of ["plexus-group", "plexus-kanban-swarm", "plexus-teamwork"]) {
      const content = loadSkillMarkdown(skillName);
      expect(content).not.toMatch(/^##\s+\d+\./m);
      expect(content).not.toContain("—");
      expect(content).not.toMatch(/\b(Antigravity|Kimi Code|DeepSeek Harness|ZCode|Codex|Claude|DSH|kimi-code)\b/i);
      expect(content).not.toMatch(/\b(nativeUnrestricted|InteractionStore|packages\/core)\b/);
    }
  });
});
