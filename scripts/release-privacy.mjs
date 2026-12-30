import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { resolve } from "node:path";

export const GENERIC_USERNAMES = new Set([
  "root",
  "user",
  "runner",
  "builder",
  "admin",
  "administrator",
  "ci",
  "dev",
]);

export function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildPathVariants(rawPath) {
  const abs = resolve(rawPath);
  const slash = abs.replace(/\\/g, "/");
  const backslash = abs.replace(/\//g, "\\");
  return [...new Set([abs, slash, backslash])].filter((p) => p.length >= 4);
}

/**
 * Single authoritative privacy & secret byte scanner for compiled release desktop binaries,
 * shared by both `scripts/build-desktop.mjs` and `scripts/audit-release.mjs` so release build
 * gating and pre-push auditing enforce the exact same rules across ASCII/Latin1 and UTF-16LE.
 */
export function auditDesktopBinaryPrivacy(binaryPath, options = {}) {
  const buf = readFileSync(binaryPath);
  const ascii = buf.toString("latin1");
  const utf16 = buf.toString("utf16le");
  const violations = [];

  const currentUser = (() => {
    try {
      return userInfo().username.trim();
    } catch {
      return "";
    }
  })();
  const computerName = (process.env.COMPUTERNAME || "").trim();

  const checks = [
    { name: "binary_private_key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
    { name: "binary_github_token", re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
    { name: "binary_google_api_key", re: /\bAIza[0-9A-Za-z_-]{30,}\b/ },
    { name: "binary_aws_access_key", re: /\bAKIA[0-9A-Z]{16}\b/ },
    { name: "binary_personal_files_dir", re: /Personal\s+Files/i },
    {
      name: "binary_win_user_path",
      re: /[A-Za-z]:[\\/]Users[\\/](?!bob|demo|alice|carol|user|test|<)[a-zA-Z0-9._-]+/i,
    },
  ];

  for (const homeVariant of buildPathVariants(homedir())) {
    checks.push({
      name: "binary_home_path",
      re: new RegExp(escapeRegExp(homeVariant), "i"),
    });
  }

  if (options.repoRoot) {
    for (const repoVariant of buildPathVariants(options.repoRoot)) {
      checks.push({
        name: "binary_repo_root_path",
        re: new RegExp(escapeRegExp(repoVariant), "i"),
      });
    }
  }

  if (currentUser.length >= 3 && !GENERIC_USERNAMES.has(currentUser.toLowerCase())) {
    checks.push({
      name: "binary_os_username",
      re: new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(currentUser)}(?![A-Za-z0-9])`, "i"),
    });
  }

  if (computerName.length >= 4) {
    checks.push({
      name: "binary_computer_name",
      re: new RegExp(`\\b${escapeRegExp(computerName)}\\b`, "i"),
    });
  }

  const seen = new Set();
  for (const check of checks) {
    if (seen.has(check.name)) continue;
    if (check.re.test(ascii) || check.re.test(utf16)) {
      seen.add(check.name);
      violations.push(check.name);
    }
  }

  const sha256 = createHash("sha256").update(buf).digest("hex");
  return { size: buf.byteLength, sha256, violations };
}
