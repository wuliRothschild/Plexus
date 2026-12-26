import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { STRIP_CHILD_HOST_ENV_VARS } from "@plexus/protocol";

export interface IsolatedChildEnvOptions {
  baseEnv?: NodeJS.ProcessEnv;
  profileEnv?: Record<string, string>;
  overrides?: Record<string, string | undefined>;
}

/**
 * Builds a sanitized child process environment:
 * - Never mutates `process.env`
 * - Strips inherited host session / notification vars (`STRIP_CHILD_HOST_ENV_VARS`) so child
 *   harnesses cannot inherit or spoof parent host identities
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

export interface SpawnIsolatedOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  windowsHide?: boolean;
}

/**
 * Spawns a child harness process with OS-appropriate process-tree isolation:
 * - POSIX: `detached: true` creates a dedicated process group (`PGID === child.pid`) so
 *   `terminateIsolatedProcessTree` can kill the entire descendant group cleanly.
 * - Windows: invokes `.cmd`/`.bat`/`.ps1` wrappers directly without `shell: true` and hides
 *   console windows (`windowsHide: true`).
 */
export function spawnIsolatedProcess(
  resolvedCommand: string,
  args: readonly string[],
  opts: SpawnIsolatedOptions,
): ChildProcessWithoutNullStreams {
  const isWin = process.platform === "win32";
  const windowsHide = opts.windowsHide ?? true;
  let child: ChildProcessWithoutNullStreams;

  if (isWin && /\.(cmd|bat)$/i.test(resolvedCommand)) {
    const comspec = opts.env.ComSpec || "cmd.exe";
    child = spawn(comspec, ["/d", "/s", "/c", resolvedCommand, ...args], {
      cwd: opts.cwd,
      env: opts.env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide,
    });
  } else if (isWin && /\.ps1$/i.test(resolvedCommand)) {
    child = spawn(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", resolvedCommand, ...args],
      {
        cwd: opts.cwd,
        env: opts.env,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide,
      },
    );
  } else {
    child = spawn(resolvedCommand, [...args], {
      cwd: opts.cwd,
      env: opts.env,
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

function signalProcessGroupOrPid(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  if (child.exitCode !== null) return;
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
 */
export function terminateIsolatedProcessTree(
  child: ChildProcessWithoutNullStreams,
  timeoutMs = 1_500,
  wasRunningBeforeClose = child.exitCode === null,
): Promise<void> {
  return new Promise<void>((resolveExit) => {
    try {
      child.stdin.end();
    } catch {
      // Ignore closed stream.
    }

    if (!wasRunningBeforeClose && child.exitCode !== null) {
      resolveExit();
      return;
    }

    let childClosed = child.exitCode !== null;
    let treeDone = process.platform !== "win32";
    let settled = false;
    let escalateTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      if (escalateTimer) clearTimeout(escalateTimer);
      resolveExit();
    };

    const maybeDone = () => {
      if (childClosed && treeDone) finish();
    };

    const hardTimer = setTimeout(() => {
      signalProcessGroupOrPid(child, "SIGKILL");
      finish();
    }, timeoutMs);
    hardTimer.unref?.();

    if (!childClosed) {
      child.once("close", () => {
        childClosed = true;
        maybeDone();
      });
    }

    if (process.platform === "win32" && typeof child.pid === "number" && child.pid > 0) {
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
