import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { HOST_SESSION_ENV_VARS, STRIP_CHILD_HOST_ENV_VARS } from "@plexus/protocol";

const HOST_IDENTITY_STRIP_KEYS: ReadonlySet<string> = new Set([
  ...HOST_SESSION_ENV_VARS.map(([envVar]) => envVar),
  "KETTU_MCP_SESSION",
  "KETTU_PERMISSION_MODE",
  "KETTU_HOST_URL",
  "KETTU_API_TOKEN",
  "KETTU_DAEMON_TOKEN",
  "CODEX_CLIENT_ID",
  "PI_NOTIFY_TOKEN",
]);

/** Strips host session/identity variables (including ALL `KETTU_*`) without dropping Plexus-injected tokens. */
export function stripForeignHostEnvVars(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of Object.keys(out)) {
    if (HOST_IDENTITY_STRIP_KEYS.has(key) || key.toUpperCase().startsWith("KETTU_")) {
      delete out[key];
    }
  }
  return out;
}

export interface IsolatedChildEnvOptions {
  baseEnv?: NodeJS.ProcessEnv;
  profileEnv?: Record<string, string>;
  overrides?: Record<string, string | undefined>;
}

/**
 * Builds a sanitized child process environment:
 * - Never mutates `process.env`
 * - Strips inherited host session / notification vars (`STRIP_CHILD_HOST_ENV_VARS`) and ALL `KETTU_*`
 *   host environment variables so child harnesses cannot inherit or spoof parent host identities
 * - Preserves auth / config dirs (`HOME`, `USERPROFILE`, `APPDATA`, `PATH`, etc.)
 * - Applies profile env and explicit Plexus-scoped overrides
 */
export function buildIsolatedChildEnv(opts: IsolatedChildEnvOptions = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...(opts.baseEnv ?? process.env),
    ...(opts.profileEnv ?? {}),
  };

  for (const key of STRIP_CHILD_HOST_ENV_VARS) {
    delete env[key];
  }
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith("KETTU_")) {
      delete env[key];
    }
  }

  if (opts.overrides) {
    for (const [key, value] of Object.entries(opts.overrides)) {
      if (value === undefined) {
        delete env[key];
      } else {
        env[key] = value;
      }
    }
  }

  return env;
}

export interface DirectPeLaunchSpec {
  command: string;
  args: string[];
  envPatch?: Record<string, string>;
}

function isFileSafe(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Validates either a plain script file on disk or a virtual Electron script entry inside an
 * existing `.asar` archive (e.g. `...\resources\app.asar\dsh\...\cli.js`).
 */
function isScriptEntrySafe(scriptPath: string): boolean {
  if (isFileSafe(scriptPath)) return true;
  const asarMatch = /^(.+\.asar)[\\/].+$/i.exec(scriptPath);
  if (asarMatch?.[1]) {
    return isFileSafe(asarMatch[1]);
  }
  return false;
}

/**
 * Resolves a Windows DSH Desktop App `.cmd` shim (e.g. `<install>/resources/runtime/cli/bin/dsh.cmd`)
 * directly onto its underlying native PE executable (`node.exe` / `DeepSeek Harness.exe` + optional
 * Electron flags such as `--expose-internals` + JS or `app.asar/.../cli.js` entry) so we launch
 * cleanly with `shell: false` and completely avoid `cmd.exe` BatBadBut / quoting hazards.
 */
export function resolveWindowsDirectPeForCmd(
  resolvedCmdPath: string,
  args: readonly string[],
): DirectPeLaunchSpec | undefined {
  if (!/\.(cmd|bat)$/i.test(resolvedCmdPath) || !isFileSafe(resolvedCmdPath)) {
    return undefined;
  }
  const base = basename(resolvedCmdPath).toLowerCase();
  if (base !== "dsh.cmd" && base !== "dsh.bat") {
    return undefined;
  }
  try {
    const content = readFileSync(resolvedCmdPath, "utf8");
    const cmdDir = dirname(resolvedCmdPath);
    const lines = content.split(/\r?\n/);

    // Pattern 1: Managed DSH Desktop App wrapper invoking Electron binary with ELECTRON_RUN_AS_NODE=1
    // or bundled node.exe + optional flags + cli JS / app.asar JS script via `%~dp0`.
    const runAsNode = /ELECTRON_RUN_AS_NODE\s*=\s*1/i.test(content);
    const expandedVars = new Map<string, string>();
    for (const rawLine of lines) {
      const m = /^\s*set\s+"?([A-Za-z_][A-Za-z0-9_]*)=(.+?)"?\s*$/i.exec(rawLine.trim());
      if (m?.[1] && m[2]) {
        const val = m[2]
          .replace(/%~dp0/gi, `${cmdDir}\\`)
          .replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (_, k: string) => expandedVars.get(k.toUpperCase()) ?? "");
        expandedVars.set(m[1].toUpperCase(), val.replace(/^"|"$/g, ""));
      }
    }

    const expandTokens = (text: string): string =>
      text
        .replace(/%~dp0/gi, `${cmdDir}\\`)
        .replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (_, k: string) => expandedVars.get(k.toUpperCase()) ?? "");

    // Look for an explicit quoted executable + optional runtime flags + quoted js entry line
    // e.g. `"...\DeepSeek Harness.exe" --expose-internals "...\app.asar\...\cli.js" %*`
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith("::") || /^@?rem\b/i.test(line)) continue;
      const expanded = expandTokens(line);
      const peJsMatch =
        /"([^"]+\.exe)"((?:\s+--?[A-Za-z0-9._=-]+)*)\s+"([^"]+\.(?:m?js|cjs))"/i.exec(expanded);
      if (peJsMatch?.[1] && peJsMatch[3]) {
        const pePath = resolve(peJsMatch[1]);
        const intermediateFlags = peJsMatch[2]
          ? peJsMatch[2]
              .trim()
              .split(/\s+/)
              .filter(Boolean)
          : [];
        const jsPath = resolve(peJsMatch[3]);
        if (isFileSafe(pePath) && isScriptEntrySafe(jsPath)) {
          return {
            command: pePath,
            args: [...intermediateFlags, jsPath, ...args],
            ...(runAsNode ? { envPatch: { ELECTRON_RUN_AS_NODE: "1" } } : {}),
          };
        }
      }
    }

    // Fallback structural probe for standard Electron-packaged DSH Desktop App layout:
    // <root>/resources/runtime/cli/bin/dsh.cmd -> <root>/DeepSeek Harness.exe + <root>/resources/runtime/cli/dist/cli.js
    const cliRoot = resolve(cmdDir, "..");
    const appRoot = resolve(cmdDir, "..", "..", "..", "..");
    const candidateExes = [
      resolve(cliRoot, "node.exe"),
      resolve(appRoot, "DeepSeek Harness.exe"),
      resolve(appRoot, "dsh.exe"),
    ];
    const candidateEntries = [
      resolve(cliRoot, "dist", "cli.js"),
      resolve(cliRoot, "dist", "index.js"),
      resolve(cliRoot, "bin", "dsh.js"),
      resolve(cliRoot, "cli.mjs"),
      resolve(cliRoot, "cli.js"),
    ];
    const foundExe = candidateExes.find(isFileSafe);
    const foundEntry = candidateEntries.find(isFileSafe);
    if (foundExe && foundEntry) {
      const isElectronExe = !basename(foundExe).toLowerCase().startsWith("node");
      return {
        command: foundExe,
        args: [foundEntry, ...args],
        ...(isElectronExe ? { envPatch: { ELECTRON_RUN_AS_NODE: "1" } } : {}),
      };
    }
  } catch {
    // Fall back safely to hardened cmd.exe quoting below.
  }
  return undefined;
}

/**
 * Escapes a single argument safely and losslessly for Windows `cmd.exe /d /s /c` invocation:
 * - Splits around `%` using `"..."^%"..."` so `cmd.exe` NEVER expands `%VAR%` and NEVER doubles literal `%`.
 * - Escapes embedded double quotes using `""` (not `\"`) so `cmd.exe` maintains even quote parity
 *   while MSVC CRT / `CommandLineToArgvW` decodes `""` inside quotes into a single literal `"`.
 * - Doubles backslashes strictly before escaping quotes and before closing quotes.
 * - Neutralizes CR/LF line splits.
 */
export function escapeWindowsCmdArg(arg: string): string {
  if (arg.length === 0) return '""';
  const sanitized = arg.replace(/[\r\n]+/g, " ");
  const quoteSeg = (seg: string): string => {
    if (seg.length === 0) return "";
    const esc = seg.replace(/(\\*)"/g, '$1$1""').replace(/(\\+)$/, "$1$1");
    return `"${esc}"`;
  };
  return sanitized.split("%").map(quoteSeg).join("^%");
}

/**
 * Builds the exact verbatim `/d /s /c "..."` command string for `cmd.exe` with `windowsVerbatimArguments: true`.
 */
export function buildWindowsCmdVerbatimCommand(
  resolvedCommand: string,
  args: readonly string[],
): string {
  const quotedCmd = `"${resolvedCommand.replace(/"/g, '""')}"`;
  const escapedArgs = args.map(escapeWindowsCmdArg);
  const inner = escapedArgs.length > 0 ? `${quotedCmd} ${escapedArgs.join(" ")}` : quotedCmd;
  // With `cmd.exe /d /s /c "<inner>"`, cmd strips strictly the outermost pair of quotes.
  return `"${inner}"`;
}

export interface SpawnIsolatedOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  windowsHide?: boolean;
}

/**
 * Spawns a child harness process with OS-appropriate process-tree isolation:
 * - POSIX: `detached: true` creates a dedicated process group (`PGID === child.pid`) so
 *   `terminateIsolatedProcessTree` can kill the entire descendant group cleanly.
 * - Windows: launches managed DSH `.cmd` wrappers directly via their native PE executable when
 *   available (`shell: false`), or invokes `.cmd`/`.bat` with BatBadBut-hardened verbatim quoting
 *   and `.ps1` via `powershell.exe -File`, always hiding console windows (`windowsHide: true`).
 */
export function spawnIsolatedProcess(
  resolvedCommand: string,
  args: readonly string[],
  opts: SpawnIsolatedOptions,
): ChildProcessWithoutNullStreams {
  const isWin = process.platform === "win32";
  const windowsHide = opts.windowsHide ?? true;
  // Defensively strip all inherited foreign host identity vars (including KETTU_*) across every spawn & probe path.
  const cleanEnv = stripForeignHostEnvVars(opts.env);
  let child: ChildProcessWithoutNullStreams;

  if (isWin && /\.(cmd|bat)$/i.test(resolvedCommand)) {
    const directPe = resolveWindowsDirectPeForCmd(resolvedCommand, args);
    if (directPe) {
      child = spawn(directPe.command, directPe.args, {
        cwd: opts.cwd,
        env: directPe.envPatch ? { ...cleanEnv, ...directPe.envPatch } : cleanEnv,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide,
      });
    } else {
      const comspec = cleanEnv.ComSpec || "cmd.exe";
      const verbatimCmd = buildWindowsCmdVerbatimCommand(resolvedCommand, args);
      child = spawn(comspec, ["/d", "/s", "/c", verbatimCmd], {
        cwd: opts.cwd,
        env: cleanEnv,
        shell: false,
        windowsVerbatimArguments: true,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide,
      });
    }
  } else if (isWin && /\.ps1$/i.test(resolvedCommand)) {
    child = spawn(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", resolvedCommand, ...args],
      {
        cwd: opts.cwd,
        env: cleanEnv,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide,
      },
    );
  } else {
    child = spawn(resolvedCommand, [...args], {
      cwd: opts.cwd,
      env: cleanEnv,
      shell: false,
      detached: !isWin,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide,
    });
  }

  child.on("error", () => {});
  child.stdin.on("error", () => {});
  child.stdout.on("error", () => {});
  child.stderr.on("error", () => {});
  return child;
}

export class ProcessExitUnconfirmedError extends Error {
  readonly code = "process_exit_unconfirmed" as const;
  readonly pid?: number;
  constructor(pid: number | undefined, timeoutMs: number) {
    super(
      `Child process${pid !== undefined ? ` (pid=${pid})` : ""} did not confirm exit within ${timeoutMs}ms`,
    );
    this.name = "ProcessExitUnconfirmedError";
    this.pid = pid;
  }
}

function isChildProcessExited(child: ChildProcessWithoutNullStreams): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function signalProcessGroupOrPid(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  if (isChildProcessExited(child)) return;
  if (process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall back to direct child kill when child is not a process-group leader.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Ignore already exited child.
  }
}

/**
 * Terminates a child harness and its entire descendant tree without leaving orphan processes:
 * - Windows: invokes `taskkill.exe /PID <pid> /T /F` before direct kill fallback.
 * - POSIX: sends `SIGTERM` to `-pid` (entire process group), escalating to `SIGKILL` after grace.
 * Rejects with `ProcessExitUnconfirmedError` if the hard deadline expires without positive exit
 * evidence (`exitCode!== null || signalCode!== null` or `"close"` event).
 */
export function terminateIsolatedProcessTree(
  child: ChildProcessWithoutNullStreams,
  timeoutMs = 1_500,
  wasRunningBeforeClose = !isChildProcessExited(child),
): Promise<void> {
  return new Promise<void>((resolveExit, rejectExit) => {
    try {
      child.stdin.end();
    } catch {
      // Ignore closed stream.
    }

    if (!wasRunningBeforeClose && isChildProcessExited(child)) {
      resolveExit();
      return;
    }

    let childClosed = isChildProcessExited(child);
    let treeDone = process.platform !== "win32";
    let settled = false;
    let escalateTimer: ReturnType<typeof setTimeout> | undefined;

    const finishOk = () => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      if (escalateTimer) clearTimeout(escalateTimer);
      resolveExit();
    };

    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      if (escalateTimer) clearTimeout(escalateTimer);
      rejectExit(err);
    };

    const maybeDone = () => {
      if (childClosed && treeDone) finishOk();
    };

    const hardTimer = setTimeout(() => {
      if (childClosed || isChildProcessExited(child)) {
        finishOk();
        return;
      }
      signalProcessGroupOrPid(child, "SIGKILL");
      if (isChildProcessExited(child)) {
        finishOk();
        return;
      }
      finishErr(new ProcessExitUnconfirmedError(child.pid, timeoutMs));
    }, timeoutMs);
    hardTimer.unref?.();

    if (!childClosed) {
      child.once("close", () => {
        childClosed = true;
        maybeDone();
      });
    }

    if (process.platform === "win32" && typeof child.pid === "number" && child.pid > 0) {
      escalateTimer = setTimeout(() => {
        if (!childClosed && !isChildProcessExited(child)) {
          signalProcessGroupOrPid(child, "SIGKILL");
        }
      }, Math.min(500, Math.max(100, Math.floor(timeoutMs / 2))));
      escalateTimer.unref?.();
      try {
        const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
        let killerDone = false;
        const onKillerDone = (code?: number | null) => {
          if (killerDone) return;
          killerDone = true;
          if (code !== 0) signalProcessGroupOrPid(child, "SIGKILL");
          treeDone = true;
          maybeDone();
        };
        killer.once("error", () => onKillerDone(1));
        killer.once("close", (code) => onKillerDone(code));
        killer.unref();
        return;
      } catch {
        signalProcessGroupOrPid(child, "SIGKILL");
        treeDone = true;
        maybeDone();
        return;
      }
    }

    signalProcessGroupOrPid(child, "SIGTERM");
    escalateTimer = setTimeout(() => {
      if (!childClosed) {
        signalProcessGroupOrPid(child, "SIGKILL");
      }
    }, Math.min(400, Math.max(100, Math.floor(timeoutMs / 3))));
    escalateTimer.unref?.();
    maybeDone();
  });
}
