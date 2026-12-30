import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { auditDesktopBinaryPrivacy } from "./release-privacy.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");
const manifestPath = join(repoRoot, "apps", "desktop", "src-tauri", "Cargo.toml");
const extraArgs = process.argv.slice(2);

const RUSTFLAGS_SEP = "\x1f";

function collectBaseRustflags(env) {
  if (env.CARGO_ENCODED_RUSTFLAGS && env.CARGO_ENCODED_RUSTFLAGS.length > 0) {
    return env.CARGO_ENCODED_RUSTFLAGS.split(RUSTFLAGS_SEP).filter(Boolean);
  }
  if (env.RUSTFLAGS && env.RUSTFLAGS.trim().length > 0) {
    return env.RUSTFLAGS.trim().split(/\s+/).filter(Boolean);
  }
  return [];
}

function buildSanitizedRustflags(env) {
  const flags = collectBaseRustflags(env);
  const userHome = resolve(homedir());
  const cargoHome = env.CARGO_HOME?.trim() ? resolve(env.CARGO_HOME.trim()) : undefined;

  const remaps = [
    [userHome, "/build-user"],
    ...(cargoHome && cargoHome.toLowerCase() !== userHome.toLowerCase()
      ? [[cargoHome, "/build-cargo"]]
      : []),
    [repoRoot, "/plexus"],
  ];

  for (const [fromPath, toPath] of remaps) {
    const arg = `--remap-path-prefix=${fromPath}=${toPath}`;
    if (!flags.includes(arg)) {
      flags.push(arg);
    }
  }

  if (process.platform === "win32") {
    const pdbArg = "link-arg=/PDBALTPATH:Plexus.pdb";
    if (!flags.includes(pdbArg)) {
      flags.push("-C", pdbArg);
    }
  }

  return flags.join(RUSTFLAGS_SEP);
}

function resolveTargetDir(args) {
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--target-dir" && args[i + 1]) {
      return resolve(args[i + 1]);
    }
    if (args[i].startsWith("--target-dir=")) {
      return resolve(args[i].slice("--target-dir=".length));
    }
  }
  return join(repoRoot, "apps", "desktop", "src-tauri", "target");
}

function resolveBinaryPath(targetDir, args) {
  let triple;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--target" && args[i + 1]) {
      triple = args[i + 1];
      break;
    }
    if (args[i].startsWith("--target=")) {
      triple = args[i].slice("--target=".length);
      break;
    }
  }
  const exeName = process.platform === "win32" ? "Plexus.exe" : "Plexus";
  return triple
    ? join(targetDir, triple, "release", exeName)
    : join(targetDir, "release", exeName);
}

const nextEnv = {
  ...process.env,
  CARGO_ENCODED_RUSTFLAGS: buildSanitizedRustflags(process.env),
};
delete nextEnv.RUSTFLAGS;

const hasCustomProtocolFeature = extraArgs.some(
  (arg, idx) =>
    arg === "custom-protocol" ||
    arg.includes("custom-protocol") ||
    (arg === "--all-features" && idx >= 0),
);
const cargoArgs = [
  "build",
  "--release",
  ...(hasCustomProtocolFeature ? [] : ["--features", "custom-protocol"]),
  "--manifest-path",
  manifestPath,
  ...extraArgs,
];
const res = spawnSync("cargo", cargoArgs, {
  cwd: repoRoot,
  env: nextEnv,
  stdio: "inherit",
});

if (res.status !== 0) {
  process.exit(res.status ?? 1);
}

const targetDir = resolveTargetDir(extraArgs);
const binaryPath = resolveBinaryPath(targetDir, extraArgs);
if (!existsSync(binaryPath)) {
  console.error(`[build-desktop] Expected binary not found at: ${binaryPath}`);
  process.exit(1);
}

const audit = auditDesktopBinaryPrivacy(binaryPath, { repoRoot });
if (audit.violations.length > 0) {
  console.error(
    `[build-desktop] Privacy gate FAILED on ${binaryPath}: leaked ${audit.violations.join(", ")}`,
  );
  process.exit(1);
}

console.log(
  `[build-desktop] Clean release binary verified: ${binaryPath} (${audit.size} bytes, sha256=${audit.sha256})`,
);
