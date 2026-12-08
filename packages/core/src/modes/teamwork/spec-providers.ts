import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type {
  SpecProvider,
  SpecProviderKind,
  SpecValidationResult,
  SpecWorkItem,
} from "@plexus/protocol";

function parseMarkdownCheckboxes(content: string, sourcePath: string): SpecWorkItem[] {
  const items: SpecWorkItem[] = [];
  const lines = content.split(/\r?\n/);
  let fallbackIndex = 1;
  for (const line of lines) {
    const match = /^\s*-\s*\[([ xX])\]\s+(.+)$/.exec(line);
    if (!match) continue;
    const done = match[1]!.toLowerCase() === "x";
    const text = match[2]!.trim();
    const idMatch = /^(\d+(?:\.\d+)*)\s+(.+)$/.exec(text);
    const id = idMatch ? idMatch[1]! : `item-${fallbackIndex}`;
    const title = idMatch ? idMatch[2]!.trim() : text;
    fallbackIndex += 1;
    items.push({ id, title, done, sourcePath });
  }
  return items;
}

function updateMarkdownCheckboxes(
  content: string,
  updates: Array<{ id: string; done: boolean }>,
): string {
  if (updates.length === 0) return content;
  const byId = new Map(updates.map((u) => [u.id, u.done]));
  const lines = content.split(/\r?\n/);
  let fallbackIndex = 1;

  const updated = lines.map((line) => {
    const match = /^(\s*-\s*\[)([ xX])(\]\s+)(.+)$/.exec(line);
    if (!match) return line;
    const text = match[4]!.trim();
    const idMatch = /^(\d+(?:\.\d+)*)\s+/.exec(text);
    const id = idMatch ? idMatch[1]! : `item-${fallbackIndex}`;
    fallbackIndex += 1;
    const nextDone = byId.get(id);
    if (nextDone === undefined) return line;
    return `${match[1]}${nextDone ? "x" : " "}${match[3]}${match[4]}`;
  });
  return updated.join("\n");
}

function resolveOpenSpecChangeDir(cwd: string, changeId?: string): string | undefined {
  const changesRoot = join(resolve(cwd), "openspec", "changes");
  if (!existsSync(changesRoot)) return undefined;
  if (changeId) {
    const explicit = join(changesRoot, changeId);
    return existsSync(explicit) ? explicit : undefined;
  }
  const entries = readdirSync(changesRoot, { withFileTypes: true }).filter(
    (e) => e.isDirectory() && e.name !== "archive",
  );
  return entries[0] ? join(changesRoot, entries[0].name) : undefined;
}

/**
 * Integrates cleanly with existing OpenSpec change workspaces (`openspec/changes/*`).
 */
export class OpenSpecProvider implements SpecProvider {
  readonly kind: SpecProviderKind = "openspec";

  async detect(cwd: string): Promise<boolean> {
    return existsSync(join(resolve(cwd), "openspec"));
  }

  async listWorkItems(cwd: string, changeId?: string): Promise<SpecWorkItem[]> {
    const dir = resolveOpenSpecChangeDir(cwd, changeId);
    if (!dir) return [];
    const tasksPath = join(dir, "tasks.md");
    if (!existsSync(tasksPath)) return [];
    return parseMarkdownCheckboxes(readFileSync(tasksPath, "utf8"), tasksPath);
  }

  async syncStatus(
    cwd: string,
    updates: Array<{ id: string; done: boolean }>,
    changeId?: string,
  ): Promise<void> {
    const dir = resolveOpenSpecChangeDir(cwd, changeId);
    if (!dir) return;
    const tasksPath = join(dir, "tasks.md");
    if (!existsSync(tasksPath)) return;
    const next = updateMarkdownCheckboxes(readFileSync(tasksPath, "utf8"), updates);
    writeFileSync(tasksPath, next, "utf8");
  }

  async validateGate(cwd: string, changeId?: string): Promise<SpecValidationResult> {
    const root = resolve(cwd);
    const issues: string[] = [];
    if (!existsSync(join(root, "openspec"))) {
      return {
        ok: false,
        provider: "openspec",
        summary: "OpenSpec directory missing",
        issues: ["openspec/ directory not found"],
      };
    }

    const changeDir = resolveOpenSpecChangeDir(root, changeId);
    if (!changeDir) {
      issues.push(
        changeId
          ? `OpenSpec change "${changeId}" not found`
          : "No active change found under openspec/changes/",
      );
      return {
        ok: false,
        provider: "openspec",
        summary: issues[0]!,
        issues,
      };
    }

    for (const reqFile of ["proposal.md", "design.md", "tasks.md"]) {
      const p = join(changeDir, reqFile);
      if (!existsSync(p) || statSync(p).size === 0) {
        issues.push(`Missing or empty ${reqFile}`);
      }
    }

    const specsDir = join(changeDir, "specs");
    if (!existsSync(specsDir)) {
      issues.push("Missing specs/ directory");
    }

    return {
      ok: issues.length === 0,
      provider: "openspec",
      summary:
        issues.length === 0
          ? `OpenSpec change "${changeDir}" validated cleanly`
          : `OpenSpec validation failed (${issues.length} issue(s))`,
      issues,
    };
  }
}

/**
 * Pure built-in markdown checklist provider under `.plexus/team-specs/`, requiring zero OpenSpec.
 */
export class BuiltinMarkdownSpecProvider implements SpecProvider {
  readonly kind: SpecProviderKind = "markdown";

  private resolveSpecFile(cwd: string, changeId?: string): string {
    const dir = join(resolve(cwd), ".plexus", "team-specs");
    return join(dir, `${changeId ?? "default"}.md`);
  }

  async detect(cwd: string): Promise<boolean> {
    return existsSync(join(resolve(cwd), ".plexus", "team-specs"));
  }

  async listWorkItems(cwd: string, changeId?: string): Promise<SpecWorkItem[]> {
    const file = this.resolveSpecFile(cwd, changeId);
    if (!existsSync(file)) return [];
    return parseMarkdownCheckboxes(readFileSync(file, "utf8"), file);
  }

  async syncStatus(
    cwd: string,
    updates: Array<{ id: string; done: boolean }>,
    changeId?: string,
  ): Promise<void> {
    const file = this.resolveSpecFile(cwd, changeId);
    mkdirSync(join(resolve(cwd), ".plexus", "team-specs"), { recursive: true });
    if (!existsSync(file)) {
      const lines = updates.map((u) => `- [${u.done ? "x" : " "}] ${u.id} Task ${u.id}`);
      writeFileSync(file, `# Team Plan\n\n${lines.join("\n")}\n`, "utf8");
      return;
    }
    const next = updateMarkdownCheckboxes(readFileSync(file, "utf8"), updates);
    writeFileSync(file, next, "utf8");
  }

  async validateGate(cwd: string, changeId?: string): Promise<SpecValidationResult> {
    const file = this.resolveSpecFile(cwd, changeId);
    if (!existsSync(file)) {
      return {
        ok: false,
        provider: "markdown",
        summary: `Markdown checklist missing: ${file}`,
        issues: [`Missing ${file}`],
      };
    }
    const items = parseMarkdownCheckboxes(readFileSync(file, "utf8"), file);
    if (items.length === 0) {
      return {
        ok: false,
        provider: "markdown",
        summary: "Markdown checklist has zero tasks",
        issues: ["At least one task checkbox (- [ ]) is required"],
      };
    }
    return {
      ok: true,
      provider: "markdown",
      summary: `Markdown checklist (${items.length} items) valid`,
      issues: [],
    };
  }
}

/**
 * Pure spec-free task-list provider allowing Teamwork runs without OpenSpec or markdown spec files.
 */
export class NoSpecProvider implements SpecProvider {
  readonly kind: SpecProviderKind = "none";

  async detect(_cwd: string): Promise<boolean> {
    return true;
  }

  async listWorkItems(_cwd: string, _changeId?: string): Promise<SpecWorkItem[]> {
    return [];
  }

  async syncStatus(
    _cwd: string,
    _updates: Array<{ id: string; done: boolean }>,
    _changeId?: string,
  ): Promise<void> {}

  async validateGate(_cwd: string, _changeId?: string): Promise<SpecValidationResult> {
    return {
      ok: true,
      provider: "none",
      summary: "Spec-free mode active",
      issues: [],
    };
  }
}

export function createSpecProvider(kind: SpecProviderKind): SpecProvider {
  switch (kind) {
    case "openspec":
      return new OpenSpecProvider();
    case "markdown":
      return new BuiltinMarkdownSpecProvider();
    case "none":
      return new NoSpecProvider();
  }
}

export async function autoDetectSpecProvider(cwd: string): Promise<SpecProvider> {
  const openspec = new OpenSpecProvider();
  if (await openspec.detect(cwd)) return openspec;
  const markdown = new BuiltinMarkdownSpecProvider();
  if (await markdown.detect(cwd)) return markdown;
  return new NoSpecProvider();
}
