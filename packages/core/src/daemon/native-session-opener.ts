import { accessSync, constants, existsSync } from "node:fs";
import { execFileSync, spawn, type SpawnOptions } from "node:child_process";
import { delimiter, isAbsolute, join } from "node:path";
import type { HarnessProfile, SessionRecord } from "@plexus/protocol";

export type NativeSessionOpenMethod = "deep_link" | "sidecar_bus" | "cli";

export interface NativeSessionOpenPlan {
  method: NativeSessionOpenMethod;
  label: string;
  uri?: string;
  command?: string;
  args?: string[];
  cwd?: string;
  sidecarConversationId?: string;
  /** Whether the native target routes directly to the exact session/conversation. */
  supportsExactSession: boolean;
  /** Optional native session ID the client can copy to clipboard when exact routing is unsupported. */
  clipboardSessionId?: string;
  /** Honest user-facing detail when a desktop URI protocol only focuses a window or workspace. */
  note?: string;
}

export interface OpenNativeSessionResult {
  ok: boolean;
  sessionId: string;
  harnessId: string;
  nativeSessionId?: string;
  method: NativeSessionOpenMethod;
  label: string;
  uri?: string;
  target?: string;
  supportsExactSession: boolean;
  clipboardSessionId?: string;
  note?: string;
  error?: string;
}

export interface SpawnInvocation {
  command: string;
  args: string[];
  options: SpawnOptions;
}

export type NativeSpawnFn = (
  command: string,
  args: string[],
  options: SpawnOptions,
) => { on?(event: string, listener: (err: Error) => void): unknown; unref?(): void };

const FORBIDDEN_CONTROL_RE = /[\r\n\0]/;
const ALLOWED_DEEP_LINK_RE =
  /^(antigravity|dsh|zcode|kimi-code|vscode|cursor|windsurf):\/\/[^\r\n\0\s]*$/i;
const WINDOWS_SCRIPT_EXTS = new Set([".cmd", ".bat"]);

const DESKTOP_HARNESS_IDS = new Set(["antigravity", "dsh", "zcode", "kimi-code"]);

function sanitizeToken(value: string | undefined, field: string): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (FORBIDDEN_CONTROL_RE.test(trimmed)) {
    throw new Error(`Invalid control character in ${field}`);
  }
  return trimmed;
}

export function extractUriScheme(uri: string): string | undefined {
  const idx = uri.indexOf("://");
  if (idx <= 0) return undefined;
  return uri.slice(0, idx).toLowerCase();
}

export function isValidNativeDeepLink(uri: string): boolean {
  return ALLOWED_DEEP_LINK_RE.test(uri) && !FORBIDDEN_CONTROL_RE.test(uri);
}

/**
 * Checks whether a desktop URI scheme is registered in the OS registry on Windows.
 * Uses `reg.exe` with `windowsHide: true` so no console window is ever created.
 */
export function isUriSchemeRegistered(
  scheme: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const safeScheme = scheme.trim().toLowerCase();
  if (!/^[a-z][a-z0-9+.-]*$/.test(safeScheme)) return false;
  if (platform !== "win32") return true;

  for (const key of [`HKCU\\Software\\Classes\\${safeScheme}`, `HKCR\\${safeScheme}`]) {
    try {
      execFileSync("reg.exe", ["query", key, "/v", "URL Protocol"], {
        windowsHide: true,
        stdio: "ignore",
        timeout: 1500,
      });
      return true;
    } catch {
      // Check next hive.
    }
  }
  return false;
}

export function resolveExecutableOnPath(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const safe = sanitizeToken(command, "command");
  if (!safe) return undefined;

  const isExecutable = (candidate: string): boolean => {
    if (!existsSync(candidate)) return false;
    if (platform === "win32") return true;
    try {
      accessSync(candidate, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };

  if (safe.includes("/") || safe.includes("\\") || isAbsolute(safe)) {
    return isExecutable(safe) ? safe : undefined;
  }

  const pathVar = env.PATH ?? env.Path ?? "";
  const dirs = pathVar.split(delimiter).filter(Boolean);
  const rawPathext =
    platform === "win32"
      ? (env.PATHEXT ?? ".EXE;.COM;.CMD;.BAT;.PS1")
          .split(";")
          .map((e) => e.trim())
          .filter(Boolean)
      : [""];
  const pathext =
    platform === "win32" && !rawPathext.some((e) => e.toLowerCase() === ".ps1")
      ? [...rawPathext, ".ps1"]
      : rawPathext;

  const hasKnownExt =
    platform === "win32" && pathext.some((ext) => safe.toLowerCase().endsWith(ext.toLowerCase()));

  for (const dir of dirs) {
    if (hasKnownExt || platform !== "win32") {
      const candidate = join(dir, safe);
      if (isExecutable(candidate)) return candidate;
    } else {
      const direct = join(dir, safe);
      if (isExecutable(direct)) return direct;
      for (const ext of pathext) {
        const candidate = join(dir, `${safe}${ext}`);
        if (isExecutable(candidate)) return candidate;
      }
    }
  }
  return undefined;
}

function getFileExtLower(filePath: string): string {
  const dotIdx = filePath.lastIndexOf(".");
  return dotIdx >= 0 ? filePath.slice(dotIdx).toLowerCase() : "";
}

function buildDirectExecutableInvocation(
  resolvedBin: string,
  args: string[],
  cwd: string | undefined,
  platform: NodeJS.Platform,
  extraEnv?: NodeJS.ProcessEnv,
): SpawnInvocation {
  const ext = platform === "win32" ? getFileExtLower(resolvedBin) : "";
  if (platform === "win32" && WINDOWS_SCRIPT_EXTS.has(ext)) {
    return {
      command: "cmd.exe",
      args: ["/d", "/c", resolvedBin, ...args],
      options: { cwd, env: extraEnv, detached: true, windowsHide: true, stdio: "ignore" },
    };
  }
  return {
    command: resolvedBin,
    args,
    options: { cwd, env: extraEnv, detached: true, windowsHide: true, stdio: "ignore" },
  };
}

/**
 * Protocol-first native session open planner using verified OS-registered desktop URI schemes.
 * Never invents non-existent CLI subcommands (e.g. `dsh tui`) or spawns PowerShell console popups.
 */
export function buildNativeSessionOpenPlan(
  session: Pick<
    SessionRecord,
    "sessionId" | "harnessId" | "nativeSessionId" | "nativeDeepLink" | "cwd"
  >,
  harnessProfile?: Pick<HarnessProfile, "id" | "command" | "transport">,
): NativeSessionOpenPlan | null {
  const harnessId = session.harnessId.toLowerCase();
  const rawNativeId = sanitizeToken(session.nativeSessionId, "nativeSessionId");
  const deepLink = sanitizeToken(session.nativeDeepLink, "nativeDeepLink");
  const cwd = sanitizeToken(session.cwd, "cwd");
  const nativeId =
    rawNativeId ??
    (deepLink && /^conversation:\/\//i.test(deepLink)
      ? sanitizeToken(deepLink.slice("conversation://".length), "nativeDeepLink")
      : undefined);

  if (deepLink && isValidNativeDeepLink(deepLink)) {
    return {
      method: "deep_link",
      label: `Open ${session.harnessId}`,
      uri: deepLink,
      cwd,
      supportsExactSession: true,
      ...(harnessId === "antigravity" && nativeId ? { sidecarConversationId: nativeId } : {}),
    };
  }

  if (harnessId === "antigravity") {
    return {
      method: "deep_link",
      label: nativeId ? "Open Antigravity conversation" : "Open Antigravity",
      uri: "antigravity://",
      cwd,
      supportsExactSession: false,
      ...(nativeId
        ? {
            sidecarConversationId: nativeId,
            clipboardSessionId: nativeId,
            note: "Antigravity window focused; session ID copied if Sidecar panel is inactive.",
          }
        : {}),
    };
  }

  if (harnessId === "dsh") {
    return {
      method: "deep_link",
      label: "Open DeepSeek Harness",
      uri: "dsh://open",
      cwd,
      supportsExactSession: false,
      ...(nativeId
        ? {
            clipboardSessionId: nativeId,
            note: "DeepSeek Harness focuses the primary window (no session-ID URI route); session ID copied.",
          }
        : {}),
    };
  }

  if (harnessId === "zcode") {
    if (!cwd) return null;
    return {
      method: "deep_link",
      label: "Open ZCode workspace",
      uri: `zcode://workspace/open?path=${encodeURIComponent(cwd)}`,
      cwd,
      supportsExactSession: false,
      ...(nativeId
        ? {
            clipboardSessionId: nativeId,
            note: "ZCode opens the workspace window (no session-ID URI route); session ID copied.",
          }
        : {}),
    };
  }

  if (harnessId === "kimi-code") {
    if (!cwd) return null;
    return {
      method: "deep_link",
      label: "Open Kimi Code workspace",
      uri: `kimi-code://open?root=${encodeURIComponent(cwd)}`,
      cwd,
      supportsExactSession: false,
      ...(nativeId
        ? {
            clipboardSessionId: nativeId,
            note: "Kimi Code opens the workspace window (no session-ID URI route); session ID copied.",
          }
        : {}),
    };
  }

  // Only launch custom non-headless GUI harness executables directly; never wrap headless acp-stdio in PowerShell.
  const profileCommand = sanitizeToken(harnessProfile?.command, "harness.command");
  if (
    profileCommand &&
    !DESKTOP_HARNESS_IDS.has(harnessId) &&
    harnessProfile?.transport !== "acp-stdio"
  ) {
    return {
      method: "cli",
      label: `Open ${session.harnessId}`,
      command: profileCommand,
      args: nativeId ? ["--resume", nativeId] : [],
      cwd,
      supportsExactSession: Boolean(nativeId),
    };
  }

  return null;
}

export function executeNativeSessionOpenPlan(
  session: Pick<SessionRecord, "sessionId" | "harnessId" | "nativeSessionId" | "cwd">,
  plan: NativeSessionOpenPlan | null,
  deps: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    spawnFn?: NativeSpawnFn;
    checkSchemeRegistered?: (scheme: string) => boolean;
    /** When the foreground desktop shell (Tauri ShellExecuteW) opens the URI directly, skip daemon spawn. */
    skipLaunch?: boolean;
  } = {},
): OpenNativeSessionResult {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const spawnFn: NativeSpawnFn =
    deps.spawnFn ?? ((cmd, args, opts) => spawn(cmd, args, opts));

  const spawnDetached = (invocation: SpawnInvocation): void => {
    const child = spawnFn(invocation.command, invocation.args, invocation.options);
    child.on?.("error", () => {});
    child.unref?.();
  };

  if (!plan) {
    return {
      ok: false,
      sessionId: session.sessionId,
      harnessId: session.harnessId,
      ...(session.nativeSessionId ? { nativeSessionId: session.nativeSessionId } : {}),
      method: "deep_link",
      label: "Open native session",
      supportsExactSession: false,
      error: `No native desktop window protocol is available for harness "${session.harnessId}"`,
    };
  }

  const cwd = plan.cwd && existsSync(plan.cwd) ? plan.cwd : undefined;

  if (plan.method === "deep_link") {
    const uri = plan.uri;
    const scheme = uri ? extractUriScheme(uri) : undefined;
    if (!uri || !scheme || !isValidNativeDeepLink(uri)) {
      return {
        ok: false,
        sessionId: session.sessionId,
        harnessId: session.harnessId,
        ...(session.nativeSessionId ? { nativeSessionId: session.nativeSessionId } : {}),
        method: plan.method,
        label: plan.label,
        supportsExactSession: false,
        error: "Invalid native deep-link URI",
      };
    }

    const shouldVerifyRegistry = Boolean(deps.checkSchemeRegistered) || !deps.spawnFn;
    const registered = shouldVerifyRegistry
      ? (deps.checkSchemeRegistered ?? ((s: string) => isUriSchemeRegistered(s, platform)))(scheme)
      : true;
    if (!registered) {
      return {
        ok: false,
        sessionId: session.sessionId,
        harnessId: session.harnessId,
        ...(session.nativeSessionId ? { nativeSessionId: session.nativeSessionId } : {}),
        method: plan.method,
        label: plan.label,
        uri,
        supportsExactSession: false,
        error: `Desktop URI protocol "${scheme}://" is not registered on this device`,
      };
    }

    if (!deps.skipLaunch) {
      if (platform === "win32") {
        // GUI-subsystem Win32 protocol handler: zero console/PowerShell window flash, no shell metachar parsing.
        spawnDetached({
          command: "rundll32.exe",
          args: ["url.dll,FileProtocolHandler", uri],
          options: {
            cwd,
            env,
            detached: true,
            windowsHide: true,
            stdio: "ignore",
          },
        });
      } else if (platform === "darwin") {
        spawnDetached({
          command: "open",
          args: [uri],
          options: { cwd, env, detached: true, stdio: "ignore" },
        });
      } else {
        spawnDetached({
          command: "xdg-open",
          args: [uri],
          options: { cwd, env, detached: true, stdio: "ignore" },
        });
      }
    }

    return {
      ok: true,
      sessionId: session.sessionId,
      harnessId: session.harnessId,
      ...(session.nativeSessionId ? { nativeSessionId: session.nativeSessionId } : {}),
      method: plan.method,
      label: plan.label,
      uri,
      target: uri,
      supportsExactSession: plan.supportsExactSession,
      ...(plan.clipboardSessionId ? { clipboardSessionId: plan.clipboardSessionId } : {}),
      ...(plan.note ? { note: plan.note } : {}),
    };
  }

  if (plan.method === "sidecar_bus") {
    return {
      ok: true,
      sessionId: session.sessionId,
      harnessId: session.harnessId,
      ...(session.nativeSessionId ? { nativeSessionId: session.nativeSessionId } : {}),
      method: plan.method,
      label: plan.label,
      ...(plan.uri ? { uri: plan.uri } : {}),
      target: plan.sidecarConversationId ?? session.nativeSessionId ?? session.sessionId,
      supportsExactSession: true,
    };
  }

  const rawCommand = plan.command;
  const resolvedBin = rawCommand ? resolveExecutableOnPath(rawCommand, env, platform) : undefined;
  if (!resolvedBin) {
    return {
      ok: false,
      sessionId: session.sessionId,
      harnessId: session.harnessId,
      ...(session.nativeSessionId ? { nativeSessionId: session.nativeSessionId } : {}),
      method: plan.method,
      label: plan.label,
      supportsExactSession: false,
      error: `Native executable "${rawCommand ?? "unknown"}" was not found on PATH`,
    };
  }

  const args = (plan.args ?? []).map((arg, idx) => sanitizeToken(arg, `arg[${idx}]`) ?? arg);
  if (!deps.skipLaunch) {
    const invocation = buildDirectExecutableInvocation(resolvedBin, args, cwd, platform, env);
    spawnDetached(invocation);
  }

  return {
    ok: true,
    sessionId: session.sessionId,
    harnessId: session.harnessId,
    ...(session.nativeSessionId ? { nativeSessionId: session.nativeSessionId } : {}),
    method: plan.method,
    label: plan.label,
    target: [resolvedBin, ...args].join(" "),
    supportsExactSession: plan.supportsExactSession,
  };
}
