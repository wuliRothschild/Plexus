#!/usr/bin/env node
/**
 * Single-source-of-truth skill mirror synchronizer (`packages/skills/skills/` -> host mirrors).
 * Usage:
 *   node scripts/sync-skills.mjs         # sync canonical skills into all mirror directories
 *   node scripts/sync-skills.mjs --check # fail with exit code 1 if any mirror drifts
 */
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");
const canonicalRoot = join(repoRoot, "packages", "skills", "skills");
const mirrorRoots = [
  join(repoRoot, "adapters", "antigravity", "plugin", "skills"),
  join(repoRoot, "adapters", "kettu-plugin", "skills"),
  join(repoRoot, "adapters", "hosts", "plugins", "plexus", "skills"),
];
const checkOnly = process.argv.includes("--check");

function listFilesRecursive(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  function walk(abs) {
    for (const entry of readdirSync(abs)) {
      const full = join(abs, entry);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else out.push(relative(dir, full).replace(/\\/g, "/"));
    }
  }
  walk(dir);
  return out.sort();
}

function hashFileNormalized(absPath) {
  const raw = readFileSync(absPath, "utf8").replace(/\r\n/g, "\n");
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

if (!existsSync(canonicalRoot)) {
  console.error(`[sync-skills] Canonical skills root not found: ${canonicalRoot}`);
  process.exit(1);
}

const canonicalSkills = readdirSync(canonicalRoot)
  .filter((name) => statSync(join(canonicalRoot, name)).isDirectory())
  .sort();

const diffs = [];

for (const mirrorRoot of mirrorRoots) {
  const relMirror = relative(repoRoot, mirrorRoot).replace(/\\/g, "/");
  if (checkOnly) {
    const mirrorSkills = existsSync(mirrorRoot)
      ? readdirSync(mirrorRoot)
          .filter((name) => statSync(join(mirrorRoot, name)).isDirectory())
          .sort()
      : [];
    for (const extra of mirrorSkills) {
      if (!canonicalSkills.includes(extra)) {
        diffs.push(`extra skill in ${relMirror}: ${extra}`);
      }
    }
    for (const skill of canonicalSkills) {
      const srcDir = join(canonicalRoot, skill);
      const dstDir = join(mirrorRoot, skill);
      if (!existsSync(dstDir)) {
        diffs.push(`missing skill in ${relMirror}: ${skill}`);
        continue;
      }
      const srcFiles = listFilesRecursive(srcDir);
      const dstFiles = listFilesRecursive(dstDir);
      for (const f of srcFiles) {
        if (!dstFiles.includes(f)) {
          diffs.push(`missing file in ${relMirror}/${skill}: ${f}`);
        } else if (hashFileNormalized(join(srcDir, f)) !== hashFileNormalized(join(dstDir, f))) {
          diffs.push(`drifted file in ${relMirror}/${skill}/${f}`);
        }
      }
      for (const f of dstFiles) {
        if (!srcFiles.includes(f)) {
          diffs.push(`extra file in ${relMirror}/${skill}: ${f}`);
        }
      }
    }
  } else {
    mkdirSync(mirrorRoot, { recursive: true });
    for (const existing of readdirSync(mirrorRoot)) {
      if (!canonicalSkills.includes(existing)) {
        rmSync(join(mirrorRoot, existing), { recursive: true, force: true });
      }
    }
    for (const skill of canonicalSkills) {
      const srcDir = join(canonicalRoot, skill);
      const dstDir = join(mirrorRoot, skill);
      rmSync(dstDir, { recursive: true, force: true });
      cpSync(srcDir, dstDir, { recursive: true });
    }
    console.log(`[sync-skills] Synced ${canonicalSkills.length} canonical skill(s) -> ${relMirror}`);
  }
}

if (checkOnly) {
  if (diffs.length > 0) {
    console.error(`[sync-skills] FAILED (${diffs.length} drift item(s)):`);
    for (const d of diffs) console.error(`  - ${d}`);
    console.error('Run "node scripts/sync-skills.mjs" to resynchronize from packages/skills/skills.');
    process.exit(1);
  }
  console.log(
    `[sync-skills] PASSED: ${canonicalSkills.length} skill(s) match across ${mirrorRoots.length} mirror(s).`,
  );
}
