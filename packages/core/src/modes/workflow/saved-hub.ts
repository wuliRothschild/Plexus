import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { projectSavedWorkflowsDir, type PlexusPaths } from "../../config/paths.js";
import { compileWorkflowOnce } from "./compile.js";

export interface SavedWorkflowArgField {
  type: "string" | "number" | "boolean";
  description?: string;
  required?: boolean;
  default?: string | number | boolean;
}

export interface SavedWorkflowDefinition {
  id: string;
  name: string;
  description: string;
  source: "project" | "global";
  filePath: string;
  defaultConcurrency?: number;
  argsSchema?: Record<string, SavedWorkflowArgField>;
  scriptText: string;
}

function parseMetadataComment(scriptText: string): {
  name?: string;
  description?: string;
  defaultConcurrency?: number;
  argsSchema?: Record<string, SavedWorkflowArgField>;
} {
  // Support compact JSON metadata header comment: `/* @plexus-workflow { ... } */`
  const jsonMatch = /\/\*\s*@plexus-workflow\s*([\s\S]*?)\*\//.exec(scriptText);
  if (jsonMatch?.[1]) {
    try {
      const parsed = JSON.parse(jsonMatch[1]) as {
        name?: string;
        description?: string;
        defaultConcurrency?: number;
        args?: Record<string, SavedWorkflowArgField>;
      };
      return {
        name: parsed.name,
        description: parsed.description,
        defaultConcurrency: parsed.defaultConcurrency,
        argsSchema: parsed.args,
      };
    } catch {
      // Fallback to plain JSDoc comment extraction below.
    }
  }

  const lineMatch = /^\s*\/\/\s*(.+)$/m.exec(scriptText);
  return {
    description: lineMatch?.[1]?.trim(),
  };
}

function scanDirectory(
  dir: string,
  source: "project" | "global",
  targetMap: Map<string, SavedWorkflowDefinition>,
): void {
  if (!existsSync(dir)) return;
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".dwf.ts")) continue;
    const id = basename(entry.name, ".dwf.ts");
    const filePath = join(dir, entry.name);
    const scriptText = readFileSync(filePath, "utf8");
    const meta = parseMetadataComment(scriptText);
    targetMap.set(id, {
      id,
      name: meta.name ?? id,
      description: meta.description ?? `Saved workflow ${id}`,
      source,
      filePath,
      ...(meta.defaultConcurrency !== undefined ? { defaultConcurrency: meta.defaultConcurrency } : {}),
      ...(meta.argsSchema ? { argsSchema: meta.argsSchema } : {}),
      scriptText,
    });
  }
}

/**
 * Validates and backfills defaults for declared saved-workflow args.
 */
export function resolveSavedWorkflowArgs(
  def: SavedWorkflowDefinition,
  rawArgs: Record<string, unknown> = {},
): Record<string, unknown> {
  if (!def.argsSchema) return { ...rawArgs };
  const resolved: Record<string, unknown> = { ...rawArgs };
  for (const [key, spec] of Object.entries(def.argsSchema)) {
    let val = resolved[key];
    if (val === undefined) {
      if (spec.default !== undefined) {
        val = spec.default;
        resolved[key] = val;
      } else if (spec.required) {
        throw new Error(`Missing required workflow argument "${key}" for "${def.id}"`);
      } else {
        continue;
      }
    }
    if (typeof val !== spec.type) {
      throw new Error(
        `Invalid type for workflow argument "${key}": expected ${spec.type}, got ${typeof val}`,
      );
    }
  }
  return resolved;
}

export interface SaveWorkflowTemplateInput {
  name: string;
  scriptText: string;
  scope: "project" | "global";
  cwd?: string;
  description?: string;
  defaultConcurrency?: number;
  overwrite?: boolean;
}

const VALID_TEMPLATE_STEM_RE = /^[a-zA-Z0-9\u4e00-\u9fa5][a-zA-Z0-9\u4e00-\u9fa5._-]{0,95}$/;

function sanitizeTemplateStem(rawName: string): string {
  const trimmed = rawName.trim().replace(/\.dwf\.ts$/i, "").replace(/\.ts$/i, "");
  if (
    !trimmed ||
    trimmed.includes("..") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    !VALID_TEMPLATE_STEM_RE.test(trimmed)
  ) {
    throw new Error(
      `Invalid workflow template name "${rawName}". Use letters, digits, CJK, '.', '-', or '_' without path separators.`,
    );
  }
  return trimmed;
}

function upsertMetadataHeader(
  scriptText: string,
  meta: { name: string; description?: string; defaultConcurrency?: number },
): string {
  const cleaned = scriptText.replace(/^\s*\/\*\s*@plexus-workflow[\s\S]*?\*\/\s*/i, "").trimStart();
  const payload: Record<string, unknown> = { name: meta.name };
  if (meta.description?.trim()) payload.description = meta.description.trim();
  if (meta.defaultConcurrency !== undefined && meta.defaultConcurrency > 0) {
    payload.defaultConcurrency = Math.floor(meta.defaultConcurrency);
  }
  const existing = parseMetadataComment(scriptText);
  if (existing.argsSchema) {
    payload.args = existing.argsSchema;
  }
  return `/* @plexus-workflow ${JSON.stringify(payload)} */\n\n${cleaned}`;
}

function confineInsideDir(rootDir: string, filePath: string): string {
  const root = resolve(rootDir);
  const resolved = resolve(filePath);
  const rel = relative(root, resolved);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`Template path escapes root directory: ${filePath}`);
  }
  return resolved;
}

/**
 * Saved Workflow Hub loader scanning global `<PLEXUS_HOME>/workflows/*.dwf.ts`
 * first and overlaying project `<project>/.plexus/workflows/*.dwf.ts` (project wins).
 */
export class SavedWorkflowHub {
  constructor(private readonly paths: PlexusPaths) {}

  list(projectCwd?: string): SavedWorkflowDefinition[] {
    const byId = new Map<string, SavedWorkflowDefinition>();
    scanDirectory(this.paths.savedWorkflowsGlobalDir, "global", byId);
    if (projectCwd) {
      scanDirectory(projectSavedWorkflowsDir(projectCwd), "project", byId);
    }
    return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  get(id: string, projectCwd?: string): SavedWorkflowDefinition | undefined {
    return this.list(projectCwd).find((w) => w.id === id);
  }

  save(input: SaveWorkflowTemplateInput): SavedWorkflowDefinition {
    const stem = sanitizeTemplateStem(input.name);
    if (!input.scriptText.trim()) {
      throw new Error("Workflow scriptText is required");
    }
    const compiled = compileWorkflowOnce(input.scriptText);
    if (!compiled.ok) {
      const msg = compiled.diagnostics.map((d) => `L${d.line}: ${d.message}`).join("; ");
      throw new Error(`Workflow template has compilation diagnostics: ${msg || "invalid TypeScript"}`);
    }

    let targetDir: string;
    if (input.scope === "project") {
      if (!input.cwd?.trim()) {
        throw new Error("Project-scoped workflow template requires a project cwd");
      }
      targetDir = projectSavedWorkflowsDir(input.cwd.trim());
    } else {
      targetDir = this.paths.savedWorkflowsGlobalDir;
    }

    mkdirSync(targetDir, { recursive: true });
    const filePath = confineInsideDir(targetDir, join(targetDir, `${stem}.dwf.ts`));
    if (existsSync(filePath) && input.overwrite !== true) {
      throw new Error(`Template "${stem}" already exists in ${input.scope} hub`);
    }

    const finalContent = upsertMetadataHeader(input.scriptText, {
      name: stem,
      description: input.description,
      defaultConcurrency: input.defaultConcurrency,
    });

    const tmpPath = join(targetDir, `.${stem}.${randomUUID().slice(0, 8)}.tmp`);
    try {
      writeFileSync(tmpPath, finalContent, "utf8");
      renameSync(tmpPath, filePath);
    } catch (err) {
      if (existsSync(tmpPath)) {
        try {
          unlinkSync(tmpPath);
        } catch {
          // Ignore temp file cleanup failure.
        }
      }
      throw err;
    }

    const meta = parseMetadataComment(finalContent);
    return {
      id: `${input.scope}:${stem}.dwf.ts`,
      name: meta.name ?? stem,
      description: meta.description ?? "",
      source: input.scope,
      filePath,
      ...(meta.defaultConcurrency !== undefined ? { defaultConcurrency: meta.defaultConcurrency } : {}),
      ...(meta.argsSchema ? { argsSchema: meta.argsSchema } : {}),
      scriptText: finalContent,
    };
  }

  delete(idOrName: string, scope: "project" | "global", projectCwd?: string): boolean {
    const clean = idOrName.replace(/^(project|global):/, "");
    const targetDir =
      scope === "project"
        ? projectCwd?.trim()
          ? projectSavedWorkflowsDir(projectCwd.trim())
          : undefined
        : this.paths.savedWorkflowsGlobalDir;
    if (!targetDir || !existsSync(targetDir)) return false;

    const candidateNames = clean.endsWith(".dwf.ts") || clean.endsWith(".ts")
      ? [clean]
      : [`${sanitizeTemplateStem(clean)}.dwf.ts`, `${sanitizeTemplateStem(clean)}.ts`];

    for (const fileName of candidateNames) {
      const targetPath = confineInsideDir(targetDir, join(targetDir, basename(fileName)));
      if (existsSync(targetPath)) {
        unlinkSync(targetPath);
        return true;
      }
    }
    return false;
  }
}
