import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, normalize, relative, resolve } from "node:path";
import { WORLD_READ_CAPS, type WorldReadOp } from "@plexus/workflow-engine";

export function assertInsideWorkspace(rootDir: string, targetPath: string): string {
  const root = resolve(rootDir);
  const candidate = isAbsolute(targetPath) ? resolve(targetPath) : resolve(root, targetPath);
  const rel = relative(root, candidate);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
    return candidate;
  }
  throw new Error(`Path escapes workspace root (${root}): ${targetPath}`);
}

function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, "/");
  let regex = "^";
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]!;
    if (ch === "*" && normalized[i + 1] === "*") {
      regex += normalized[i + 2] === "/" ? "(?:.*/)?" : ".*";
      i += normalized[i + 2] === "/" ? 2 : 1;
    } else if (ch === "*") {
      regex += "[^/]*";
    } else if (ch === "?") {
      regex += "[^/]";
    } else if (".+^${}()|[]\\".includes(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
  }
  regex += "$";
  return new RegExp(regex);
}

function walkFiles(root: string, dir: string, out: string[], maxFiles: number): void {
  if (out.length >= maxFiles || !existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (out.length >= maxFiles) break;
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(root, full, out, maxFiles);
    } else if (entry.isFile()) {
      out.push(relative(root, full).replace(/\\/g, "/"));
    }
  }
}

function runSubprocess(
  command: string,
  args: readonly string[],
  cwd: string,
  timeoutMs = 15_000,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, [...args], {
      cwd,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const cap = 64 * 1024;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes < cap) {
        const remaining = cap - stdoutBytes;
        stdoutChunks.push(chunk.subarray(0, remaining));
        stdoutBytes += chunk.length;
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes < cap) {
        const remaining = cap - stderrBytes;
        stderrChunks.push(chunk.subarray(0, remaining));
        stderrBytes += chunk.length;
      }
    });

    child.once("error", (err) => {
      clearTimeout(timer);
      rejectRun(err);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        rejectRun(new Error(`Command "${command}" timed out after ${timeoutMs}ms`));
        return;
      }
      resolveRun({
        exitCode: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

/**
 * Bounded workspace world bridge backing `files.*`, `git.*`, and `run(...)` inside workflows.
 */
export class WorkspaceWorldBridge {
  constructor(readonly cwd: string) {}

  async execute(op: WorldReadOp, args: unknown[]): Promise<unknown> {
    switch (op) {
      case "read": {
        const relPath = String(args[0] ?? "");
        const abs = assertInsideWorkspace(this.cwd, relPath);
        const stat = statSync(abs);
        if (!stat.isFile()) throw new Error(`Not a file: ${relPath}`);
        const maxBytes = (WORLD_READ_CAPS as { fileBytes?: number }).fileBytes ?? 256 * 1024;
        const buf = readFileSync(abs);
        if (buf.byteLength > maxBytes) {
          return buf.subarray(0, maxBytes).toString("utf8");
        }
        return buf.toString("utf8");
      }
      case "glob": {
        const pattern = String(args[0] ?? "**/*");
        const re = globToRegExp(pattern);
        const all: string[] = [];
        walkFiles(resolve(this.cwd), resolve(this.cwd), all, 5_000);
        return all.filter((f) => re.test(f));
      }
      case "grep": {
        const query = String(args[0] ?? "");
        const subDir = typeof args[1] === "string" ? assertInsideWorkspace(this.cwd, args[1]) : resolve(this.cwd);
        const files: string[] = [];
        walkFiles(resolve(this.cwd), subDir, files, 2_000);
        const matches: Array<{ file: string; line: number; text: string }> = [];
        for (const rel of files) {
          const full = resolve(this.cwd, normalize(rel));
          const text = readFileSync(full, "utf8");
          const lines = text.split(/\r?\n/);
          for (let i = 0; i < lines.length; i += 1) {
            if (lines[i]!.includes(query)) {
              matches.push({ file: rel, line: i + 1, text: lines[i]!.slice(0, 240) });
              if (matches.length >= 200) return matches;
            }
          }
        }
        return matches;
      }
      case "git-changed-files": {
        const res = await runSubprocess("git", ["status", "--porcelain"], this.cwd);
        return res.stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
      }
      case "git-status": {
        const res = await runSubprocess("git", ["status", "--short"], this.cwd);
        return res.stdout.trim();
      }
      case "git-diff": {
        const extra = typeof args[0] === "string" ? [args[0]] : [];
        const res = await runSubprocess("git", ["diff", ...extra], this.cwd);
        return res.stdout;
      }
      case "git-log": {
        const count = typeof args[0] === "number" && args[0] > 0 ? Math.min(args[0], 50) : 10;
        const res = await runSubprocess(
          "git",
          ["log", `-n${count}`, "--oneline"],
          this.cwd,
        );
        return res.stdout.trim();
      }
      case "run": {
        const command = String(args[0] ?? "");
        const cmdArgs = Array.isArray(args[1]) ? args[1].map(String) : [];
        const opts =
          typeof args[2] === "object" && args[2] !== null
            ? (args[2] as { timeoutMs?: number })
            : undefined;
        return runSubprocess(command, cmdArgs, this.cwd, opts?.timeoutMs ?? 20_000);
      }
      default: {
        throw new Error(`Unsupported world op: ${String(op)}`);
      }
    }
  }
}
