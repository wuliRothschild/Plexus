import { execSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");
const args = process.argv.slice(2);
const checkGitAuthor = args.includes("--check-git-author");
const requireBinary = args.includes("--require-binary");

const PUBLIC_ROOTS = [
  ".gitattributes",
  ".gitignore",
  "LICENSE",
  "NOTICE.md",
  "README.md",
  "README.zh-CN.md",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.base.json",
  "tsconfig.web.json",
  "adapters",
  "apps",
  "docs",
  "packages",
  "scripts",
  "tests",
];

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "dist-cards",
  "target",
  ".vite",
  "coverage",
  ".plexus",
]);

const BINARY_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".ico",
  ".webp",
  ".exe",
  ".dll",
  ".pdb",
  ".woff",
  ".woff2",
  ".ttf",
  ".zip",
  ".sqlite",
  ".db",
]);

const FORBIDDEN_FILENAMES = new Set([".env", ".plexus-paths.json", ".DS_Store", "Thumbs.db"]);
const GENERIC_USERNAMES = new Set([
  "root",
  "user",
  "runner",
  "builder",
  "admin",
  "administrator",
  "ci",
  "dev",
]);

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function collectPublicFiles() {
  const files = [];
  function walk(absPath) {
    const stat = statSync(absPath);
    if (stat.isDirectory()) {
      if (SKIP_DIRS.has(basename(absPath))) return;
      for (const child of readdirSync(absPath)) {
        walk(join(absPath, child));
      }
      return;
    }
    const rel = relative(repoRoot, absPath).replace(/\\/g, "/");
    if (rel === "packages/workflow-engine/src/compiler/libs.generated.ts") return;
    files.push(rel);
  }
  for (const rootEntry of PUBLIC_ROOTS) {
    const abs = join(repoRoot, rootEntry);
    if (existsSync(abs)) walk(abs);
  }
  return files.sort();
}

function readJsonFile(absPath) {
  return JSON.parse(readFileSync(absPath, "utf8").replace(/^\uFEFF/, ""));
}

function checkVersionParity(violations) {
  const rootPkg = readJsonFile(join(repoRoot, "package.json"));
  const expectedVersion = String(rootPkg.version ?? "").trim();
  if (!expectedVersion) {
    violations.push("version: root package.json is missing version");
    return expectedVersion;
  }

  const versionTs = readFileSync(
    join(repoRoot, "packages", "protocol", "src", "version.ts"),
    "utf8",
  );
  const tsMatch = /PLEXUS_VERSION\s*=\s*"([^"]+)"/.exec(versionTs);
  if (!tsMatch || tsMatch[1] !== expectedVersion) {
    violations.push(
      `version: packages/protocol/src/version.ts (${tsMatch?.[1] ?? "missing"}) !== ${expectedVersion}`,
    );
  }

  const jsonManifests = [
    "packages/protocol/package.json",
    "packages/workflow-engine/package.json",
    "packages/workflow-sandbox/package.json",
    "packages/core/package.json",
    "packages/mcp/package.json",
    "packages/cli/package.json",
    "packages/ui/package.json",
    "packages/skills/package.json",
    "adapters/antigravity/package.json",
    "adapters/antigravity/plugin/plugin.json",
    "adapters/kettu-plugin/package.json",
    "adapters/kettu-plugin/plugin.json",
    "adapters/hosts/plugins/plexus/plugin.json",
    "adapters/hosts/plugins/plexus/kimi.plugin.json",
    "adapters/hosts/plugins/plexus/.zcode-plugin/plugin.json",
    "apps/web/package.json",
    "apps/desktop/src-tauri/tauri.conf.json",
  ];

  for (const rel of jsonManifests) {
    const abs = join(repoRoot, rel);
    if (!existsSync(abs)) continue;
    const parsed = readJsonFile(abs);
    if (parsed.version !== expectedVersion) {
      violations.push(`version: ${rel} (${parsed.version}) !== ${expectedVersion}`);
    }
  }

  const claudeMarket = readJsonFile(
    join(repoRoot, "adapters/hosts/.claude-plugin/marketplace.json"),
  );
  const marketVersion = claudeMarket.plugins?.[0]?.version;
  if (marketVersion !== expectedVersion) {
    violations.push(
      `version: adapters/hosts/.claude-plugin/marketplace.json (${marketVersion}) !== ${expectedVersion}`,
    );
  }

  const cargoToml = readFileSync(join(repoRoot, "apps/desktop/src-tauri/Cargo.toml"), "utf8");
  const cargoMatch = /^version\s*=\s*"([^"]+)"/m.exec(cargoToml);
  if (!cargoMatch || cargoMatch[1] !== expectedVersion) {
    violations.push(
      `version: apps/desktop/src-tauri/Cargo.toml (${cargoMatch?.[1] ?? "missing"}) !== ${expectedVersion}`,
    );
  }

  for (const readmeRel of ["README.md", "README.zh-CN.md"]) {
    const content = readFileSync(join(repoRoot, readmeRel), "utf8");
    if (!content.includes(`version-v${expectedVersion}-`)) {
      violations.push(`version: ${readmeRel} badge does not match v${expectedVersion}`);
    }
  }

  return expectedVersion;
}

function scanPublicFiles(files, violations) {
  const currentUser = (() => {
    try {
      return userInfo().username.trim();
    } catch {
      return "";
    }
  })();
  const currentHome = resolve(homedir());
  const computerName = (process.env.COMPUTERNAME || "").trim();

  const patterns = [
    { name: "win_user_path", re: /[A-Za-z]:[\\/]Users[\\/](?!bob|demo|alice|carol|user|test|<)[a-zA-Z0-9._-]+/gi },
    { name: "mac_user_path", re: /\/Users\/(?!alice|bob|carol|demo|dev|user|you|example|test|<|\$)[a-zA-Z0-9._-]{3,}/g },
    { name: "linux_home_path", re: /\/home\/(?!alice|bob|carol|demo|dev|user|you|example|test|builder|<|\$)[a-zA-Z0-9._-]{3,}/g },
    { name: "personal_files_dir", re: /Personal\s+Files/gi },
    { name: "personal_email", re: /[a-zA-Z0-9._%+-]+@(?:outlook\.com|gmail\.com|qq\.com|163\.com|icloud\.com|foxmail\.com)/gi },
    { name: "local_proxy_port", re: /127\.0\.0\.1:789\d/g },
    { name: "private_key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
    { name: "github_token", re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
    { name: "google_api_key", re: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
    { name: "aws_access_key", re: /\bAKIA[0-9A-Z]{16}\b/g },
    { name: "home_dir", re: new RegExp(escapeRegExp(currentHome), "i") },
  ];

  if (currentUser.length >= 3 && !GENERIC_USERNAMES.has(currentUser.toLowerCase())) {
    patterns.push({
      name: "os_username",
      re: new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(currentUser)}(?![A-Za-z0-9])`, "i"),
    });
  }
  if (computerName.length >= 4) {
    patterns.push({
      name: "computer_name",
      re: new RegExp(`\\b${escapeRegExp(computerName)}\\b`, "i"),
    });
  }

  for (const rel of files) {
    const base = basename(rel);
    if (FORBIDDEN_FILENAMES.has(base) || base.endsWith(".log")) {
      violations.push(`forbidden_file: ${rel}`);
      continue;
    }
    const ext = extname(rel).toLowerCase();
    if (BINARY_EXTS.has(ext) || base === "pnpm-lock.yaml" || base === "Cargo.lock") continue;

    const text = readFileSync(join(repoRoot, rel), "utf8");
    const lines = text.split(/\r?\n/);

    if (rel === ".gitignore") {
      for (let i = 0; i < lines.length; i += 1) {
        if (/[^\x00-\x7f]/.test(lines[i])) {
          violations.push(`gitignore_non_ascii: .gitignore:${i + 1} (${lines[i].trim()})`);
        }
      }
    }

    for (const p of patterns) {
      for (let i = 0; i < lines.length; i += 1) {
        p.re.lastIndex = 0;
        if (p.re.test(lines[i])) {
          violations.push(`${p.name}: ${rel}:${i + 1} :: ${lines[i].trim().slice(0, 120)}`);
        }
      }
    }
  }
}

function scanDesktopBinary(violations) {
  const exeName = process.platform === "win32" ? "Plexus.exe" : "Plexus";
  const binPath = join(repoRoot, "apps", "desktop", "src-tauri", "target", "release", exeName);
  if (!existsSync(binPath)) {
    if (requireBinary) {
      violations.push(`binary_missing: ${binPath}`);
    }
    return undefined;
  }

  const buf = readFileSync(binPath);
  const ascii = buf.toString("latin1");
  const utf16 = buf.toString("utf16le");
  const currentUser = (() => {
    try {
      return userInfo().username.trim();
    } catch {
      return "";
    }
  })();

  const checks = [
    { name: "binary_private_key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
    { name: "binary_github_token", re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
    { name: "binary_home_path", re: new RegExp(escapeRegExp(resolve(homedir())), "i") },
  ];
  if (currentUser.length >= 3 && !GENERIC_USERNAMES.has(currentUser.toLowerCase())) {
    checks.push({
      name: "binary_os_username",
      re: new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(currentUser)}(?![A-Za-z0-9])`, "i"),
    });
  }

  for (const check of checks) {
    if (check.re.test(ascii) || check.re.test(utf16)) {
      violations.push(`${check.name}: ${relative(repoRoot, binPath).replace(/\\/g, "/")}`);
    }
  }
  return binPath;
}

function verifyGitAuthor(violations) {
  if (!checkGitAuthor) return;
  try {
    const email = execSync("git config user.email", { cwd: repoRoot, encoding: "utf8" }).trim();
    if (!email.endsWith("@users.noreply.github.com")) {
      violations.push(
        `git_author_email: "${email}" is not a GitHub privacy noreply address (*@users.noreply.github.com)`,
      );
    }
  } catch {
    violations.push("git_author_email: unable to read git user.email");
  }
}

function verifySkillsParity(violations) {
  const syncScript = join(repoRoot, "scripts", "sync-skills.mjs");
  if (!existsSync(syncScript)) return;
  try {
    execSync(`"${process.execPath}" "${syncScript}" --check`, {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: "pipe",
    });
  } catch (err) {
    const stderr =
      err && typeof err === "object" && "stderr" in err ? String(err.stderr ?? "").trim() : "";
    violations.push(`skills_drift: ${stderr || "mirrors out of sync with packages/skills/skills"}`);
  }
}

const violations = [];
const version = checkVersionParity(violations);
verifySkillsParity(violations);
const publicFiles = collectPublicFiles();
scanPublicFiles(publicFiles, violations);
const auditedBinary = scanDesktopBinary(violations);
verifyGitAuthor(violations);

if (violations.length > 0) {
  console.error(`[audit-release] FAILED (${violations.length} violation(s)):`);
  for (const v of violations) {
    console.error(`  - ${v}`);
  }
  process.exit(1);
}

console.log(
  `[audit-release] PASSED: version=v${version}, publicFiles=${publicFiles.length}, binary=${auditedBinary ? "verified" : "skipped"}, violations=0`,
);
