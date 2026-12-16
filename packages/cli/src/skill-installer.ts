import { existsSync, mkdirSync, readdirSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { loadSkillMarkdown } from "@plexus/skills";

export const BRIDGE_SKILL_NAME = "plexus-bridge";

export type BridgeSkillTarget =
  | "all"
  | "agents"
  | "claude"
  | "codex"
  | "agy"
  | "zcode"
  | "opencode"
  | "kimi"
  | "grok"
  | "codebuddy"
  | "pi";

export const KNOWN_BRIDGE_SKILL_TARGETS: readonly BridgeSkillTarget[] = [
  "all",
  "agents",
  "claude",
  "codex",
  "agy",
  "zcode",
  "opencode",
  "kimi",
  "grok",
  "codebuddy",
  "pi",
] as const;

interface TargetSpec {
  id: Exclude<BridgeSkillTarget, "all">;
  skillsDir: (home: string) => string;
  /** Parent directory that indicates this host CLI is installed when resolving `all`. */
  probeRoot: (home: string) => string;
  alwaysIncludeInAll?: boolean;
}

const TARGET_SPECS: readonly TargetSpec[] = [
  {
    id: "agents",
    skillsDir: (h) => join(h, ".agents", "skills"),
    probeRoot: (h) => join(h, ".agents"),
    alwaysIncludeInAll: true,
  },
  {
    id: "claude",
    skillsDir: (h) => join(h, ".claude", "skills"),
    probeRoot: (h) => join(h, ".claude"),
  },
  {
    id: "codex",
    skillsDir: (h) => join(h, ".codex", "skills"),
    probeRoot: (h) => join(h, ".codex"),
  },
  {
    id: "agy",
    skillsDir: (h) => join(h, ".gemini", "config", "skills"),
    probeRoot: (h) => join(h, ".gemini"),
  },
  {
    id: "zcode",
    skillsDir: (h) => join(h, ".zcode", "skills"),
    probeRoot: (h) => join(h, ".zcode"),
  },
  {
    id: "opencode",
    skillsDir: (h) => join(h, ".config", "opencode", "skills"),
    probeRoot: (h) => join(h, ".config", "opencode"),
  },
  {
    id: "kimi",
    skillsDir: (h) => join(h, ".kimi-code", "skills"),
    probeRoot: (h) => join(h, ".kimi-code"),
  },
  {
    id: "grok",
    skillsDir: (h) => join(h, ".grok", "skills"),
    probeRoot: (h) => join(h, ".grok"),
  },
  {
    id: "codebuddy",
    skillsDir: (h) => join(h, ".codebuddy", "skills"),
    probeRoot: (h) => join(h, ".codebuddy"),
  },
  {
    id: "pi",
    skillsDir: (h) => join(h, ".pi", "skills"),
    probeRoot: (h) => join(h, ".pi"),
  },
];

export interface SkillInstallResult {
  action: "install" | "remove";
  skill: string;
  target: string;
  affected: Array<{ target: string; path: string }>;
}

function resolveSpecs(
  target: string,
  home: string,
  mode: "install" | "remove",
): Array<{ target: string; skillsDir: string }> {
  const normalized = target.trim().toLowerCase();
  if (normalized === "all") {
    return TARGET_SPECS.filter((spec) => {
      if (mode === "remove") {
        return existsSync(join(spec.skillsDir(home), BRIDGE_SKILL_NAME, "SKILL.md"));
      }
      return spec.alwaysIncludeInAll || existsSync(spec.probeRoot(home));
    }).map((spec) => ({ target: spec.id, skillsDir: spec.skillsDir(home) }));
  }

  const found = TARGET_SPECS.find((s) => s.id === normalized);
  if (!found) {
    throw new Error(
      `Unsupported skill target "${target}". Valid targets: ${KNOWN_BRIDGE_SKILL_TARGETS.join(", ")}`,
    );
  }
  return [{ target: found.id, skillsDir: found.skillsDir(home) }];
}

/**
 * Non-invasively installs ONLY `<skillsDir>/plexus-bridge/SKILL.md`.
 * Never reads, patches, or modifies any host CLI configuration file.
 */
export function installBridgeSkill(
  target: string,
  opts: { homeDir?: string; customSkillsDir?: string; env?: NodeJS.ProcessEnv } = {},
): SkillInstallResult {
  const env = opts.env ?? process.env;
  if (env.PLEXUS_BRIDGE_TASK_ID?.trim()) {
    throw new Error("Bridged subagents are not permitted to install host skills");
  }

  const markdown = loadSkillMarkdown(BRIDGE_SKILL_NAME);
  const destinations = opts.customSkillsDir
    ? [{ target: target || "custom", skillsDir: resolve(opts.customSkillsDir) }]
    : resolveSpecs(target, opts.homeDir ?? homedir(), "install");

  const affected: Array<{ target: string; path: string }> = [];
  for (const dest of destinations) {
    const skillDir = join(dest.skillsDir, BRIDGE_SKILL_NAME);
    const skillFile = join(skillDir, "SKILL.md");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(skillFile, markdown, "utf8");
    affected.push({ target: dest.target, path: skillFile });
  }

  return {
    action: "install",
    skill: BRIDGE_SKILL_NAME,
    target: opts.customSkillsDir ? "custom" : target,
    affected,
  };
}

/**
 * Non-invasively removes ONLY `<skillsDir>/plexus-bridge/SKILL.md` (and empty folder).
 */
export function removeBridgeSkill(
  target: string,
  opts: { homeDir?: string; customSkillsDir?: string; env?: NodeJS.ProcessEnv } = {},
): SkillInstallResult {
  const env = opts.env ?? process.env;
  if (env.PLEXUS_BRIDGE_TASK_ID?.trim()) {
    throw new Error("Bridged subagents are not permitted to remove host skills");
  }

  const destinations = opts.customSkillsDir
    ? [{ target: target || "custom", skillsDir: resolve(opts.customSkillsDir) }]
    : resolveSpecs(target, opts.homeDir ?? homedir(), "remove");

  const affected: Array<{ target: string; path: string }> = [];
  for (const dest of destinations) {
    const skillDir = join(dest.skillsDir, BRIDGE_SKILL_NAME);
    const skillFile = join(skillDir, "SKILL.md");
    if (!existsSync(skillFile)) continue;
    rmSync(skillFile, { force: true });
    try {
      if (existsSync(skillDir) && readdirSync(skillDir).length === 0) {
        rmdirSync(skillDir);
      }
    } catch {
      // Leave directory untouched if non-empty or concurrently modified.
    }
    const affectedPath = skillFile;
    affected.push({ target: dest.target, path: affectedPath });
  }

  return {
    action: "remove",
    skill: BRIDGE_SKILL_NAME,
    target: opts.customSkillsDir ? "custom" : target,
    affected,
  };
}
