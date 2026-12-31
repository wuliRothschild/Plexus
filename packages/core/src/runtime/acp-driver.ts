import { execFileSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type AgentCapabilities,
  type ClientConnection,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type McpServer,
  type NewSessionResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
} from "@agentclientprotocol/sdk";
import {
  classifyRuntimeError,
  detectProviderErrorBannerInText,
  extractStructuredJson,
  type AdapterCapabilities,
  type ForkSessionInput,
  type HarnessAdapter,
  type HarnessProbeResult,
  type HarnessProfile,
  type ModelTarget,
  type PermissionCeiling,
  type PermissionPolicy,
  type ResumeSessionInput,
  type RuntimeCatalogModel,
  type RuntimeDriver,
  type RuntimeEvent,
  type RuntimePermissionDecision,
  type RuntimePermissionRequest,
  type RuntimeUserInputRequest,
  type RuntimeUserInputResponse,
  type SendTurnInput,
  type SessionRecord,
  type SpawnSessionInput,
  type TurnOutcome,
} from "@plexus/protocol";
import { PLEXUS_CORE_VERSION } from "../version.js";
import type { ProviderRegistryStore } from "../config/providers.js";
import type { ModelGateway } from "../gateway/model-gateway.js";
import { resolveDshStreamIdleTimeoutMs } from "../gateway/timeout-policy.js";
import { confineWorkspacePath, evaluateEditPermission } from "../kernel/path-policy.js";
import { TYPED_ASK_SCHEMA_EPILOGUE_MARKER, buildTypedAskSchemaEpilogue } from "../modes/workflow/prompts.js";
import {
  discoverCliModels,
  extractAcpSessionModels,
  isCliModelsCapableExecutable,
  readDshConfigModels,
  readKimiConfigModels,
} from "./model-catalog.js";
import {
  buildIsolatedChildEnv,
  spawnIsolatedProcess,
  terminateIsolatedProcessTree,
} from "./process-isolation.js";
import { RuntimeProcessSupervisor } from "./process-supervisor.js";
import {
  createDshRuntimeProviderPatch,
  detectHarnessIsolationFamily,
  pruneStaleDshRuntimePatches,
  resolveHarnessSessionIsolation,
} from "./harness-session-isolation.js";
import { normalizeTokenUsage, type NormalizedTokenUsage } from "./usage.js";
import {
  buildElicitationContentFromAnswers,
  buildQuestionsFromElicitationSchema,
  buildTurnPromptWithFiles,
  extractToolOutputPreview,
  extractToolTarget,
} from "./turn-utils.js";

export interface McpInjectionResult {
  servers: McpServer[];
  cleanup?: () => void;
}

export const DEFAULT_COLD_START_RETRY_DELAYS_MS: readonly number[] = [1_500, 3_000];
export const PRE_RPC_ACQUISITION_FENCED = Symbol.for("plexus.preRpcAcquisitionFenced");

export interface AcpDriverOptions {
  profile: HarnessProfile;
  providers?: ProviderRegistryStore;
  gateway?: ModelGateway;
  getGatewayBaseUrl?: () => string | undefined;
  harnessStateDir?: string;
  getMcpServers?: (ctx: {
    sessionId: string;
    cwd: string;
    parentSessionId?: string;
    role?: string;
    agentCapabilities?: AgentCapabilities;
  }) => Promise<McpServer[] | McpInjectionResult> | McpServer[] | McpInjectionResult;
  onPermissionRequest?: (
    req: RuntimePermissionRequest,
    signal: AbortSignal,
  ) => Promise<RuntimePermissionDecision>;
  onUserInputRequest?: (
    req: RuntimeUserInputRequest,
    signal: AbortSignal,
  ) => Promise<RuntimeUserInputResponse>;
  onBeforeFileWrite?: (sessionId: string, absPath: string) => void;
  isAcquisitionAuthoritative?: (sessionId: string) => boolean;
  onRuntimeInstanceBound?: (sessionId: string, runtimeInstanceId: string) => boolean;
  onRuntimeInstanceReplaced?: (
    sessionId: string,
    expectedPreviousInstanceId: string,
    nextInstanceId: string,
  ) => boolean;
  onNativeSessionIdBound?: (
    sessionId: string,
    nativeSessionId: string,
    runtimeInstanceId: string,
  ) => void;
  onSessionClosed?: (sessionId: string, runtimeInstanceId: string) => void;
  /** Backoff schedule (ms) for tearing down and rebuilding a cold-start crippled ACP child process. */
  coldStartRetryDelaysMs?: readonly number[];
  env?: NodeJS.ProcessEnv;
}

function isAntigravityFamilyProfile(profile: HarnessProfile): boolean {
  const idLower = profile.id.toLowerCase();
  const cmdLower = basename(profile.command.trim()).toLowerCase();
  return (
    idLower === "antigravity" ||
    idLower.startsWith("antigravity-") ||
    cmdLower === "agy" ||
    cmdLower === "agy.exe" ||
    cmdLower === "agy.cmd"
  );
}

function isExecutorInitFailureBanner(text: string): boolean {
  return /\bfailed\s+to\s+construct\s+executor\b/i.test(text);
}

function hasEmptyAcpModelTable(
  profile: HarnessProfile,
  sessionRes:
    | (Partial<NewSessionResponse> & {
        models?: { availableModels?: Array<{ modelId?: string }> };
      })
    | undefined,
  extractedModels: readonly RuntimeCatalogModel[],
  stderrTail: readonly string[],
): boolean {
  const configOptions = sessionRes?.configOptions;
  if (Array.isArray(configOptions)) {
    const modelOption = configOptions.find(
      (opt) => (opt.category === "model" || opt.id === "model") && opt.type === "select",
    );
    if (modelOption && modelOption.type === "select") {
      const flatOptions = modelOption.options.flatMap((entry) =>
        "options" in entry ? entry.options : [entry],
      );
      if (flatOptions.length === 0) {
        return true;
      }
    } else if (isAntigravityFamilyProfile(profile)) {
      // Antigravity ACP always publishes a `model` select option when FetchAvailableModels succeeds.
      // When configOptions is returned without `model`, the process holds an empty model registry.
      return true;
    }
  }

  if (
    Array.isArray(sessionRes?.models?.availableModels) &&
    sessionRes.models.availableModels.length === 0
  ) {
    return true;
  }

  if (
    isAntigravityFamilyProfile(profile) &&
    extractedModels.length === 0 &&
    /\b(?:loadCodeAssist|FetchAvailableModels|failed\s+to\s+fetch\s+available\s+models)\b/i.test(
      stderrTail.join("\n"),
    )
  ) {
    return true;
  }

  return false;
}

async function sleepWithAbortSignal(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  if (ms <= 0) return true;
  return await new Promise<boolean>((resolveSleep) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolveSleep(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolveSleep(true);
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

interface ActiveAcpSession {
  readonly runtimeInstanceId: string;
  record: SessionRecord;
  child: ChildProcessWithoutNullStreams;
  connection: ClientConnection;
  agentCapabilities?: AgentCapabilities;
  nativeSessionId: string;
  cwdRoot: string;
  permission: PermissionCeiling;
  permissionPolicy: PermissionPolicy;
  nativeUnrestricted?: boolean;
  systemPrompt?: string;
  systemPromptInjectedNatively?: boolean;
  firstTurnSent: boolean;
  wasResumed: boolean;
  completedTurns: number;
  spawnInput?: SpawnSessionInput;
  resumeInput?: ResumeSessionInput;
  boundNotified?: boolean;
  closedNotified: boolean;
  suppressClosedHook?: boolean;
  suppressSessionUpdates?: boolean;
  modelResyncAttempted?: boolean;
  gatewayToken?: string;
  mcpCleanup?: () => void;
  runtimePatchCleanup?: () => void;
  stderrTail: string[];
  activeTurn?: {
    text: string;
    lastReasoning: string;
    lastReasoningMessageId?: string;
    lastReasoningResetPending?: boolean;
    toolCallCount: number;
    onEvent?: (event: RuntimeEvent) => void;
    toolNames: Map<string, string>;
    toolStartedAt: Map<string, number>;
    stepEpoch: number;
    lastUsageEpoch: number;
    lastMessageId?: string;
    stepCount: number;
    currentStepUsed: number;
    stepUsedSum: number;
    currentStepStructured?: NormalizedTokenUsage;
    structuredUsageSum?: NormalizedTokenUsage;
    hasStructuredUsage: boolean;
    gatewayUsageSum?: NormalizedTokenUsage;
    gatewayRequestCount: number;
  };
  closed: boolean;
  closingPromise?: Promise<void>;
}

function addStructuredUsage(
  base: NormalizedTokenUsage | undefined,
  delta: NormalizedTokenUsage,
  sign: 1 | -1,
): NormalizedTokenUsage {
  const prev = base ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  const inputTokens = Math.max(0, prev.inputTokens + sign * delta.inputTokens);
  const outputTokens = Math.max(0, prev.outputTokens + sign * delta.outputTokens);
  const cachedReadTokens =
    prev.cachedReadTokens !== undefined || delta.cachedReadTokens !== undefined
      ? Math.max(0, (prev.cachedReadTokens ?? 0) + sign * (delta.cachedReadTokens ?? 0))
      : undefined;
  const cachedWriteTokens =
    prev.cachedWriteTokens !== undefined || delta.cachedWriteTokens !== undefined
      ? Math.max(0, (prev.cachedWriteTokens ?? 0) + sign * (delta.cachedWriteTokens ?? 0))
      : undefined;
  const thoughtTokens =
    prev.thoughtTokens !== undefined || delta.thoughtTokens !== undefined
      ? Math.max(0, (prev.thoughtTokens ?? 0) + sign * (delta.thoughtTokens ?? 0))
      : undefined;
  const totalTokens = Math.max(0, prev.totalTokens + sign * delta.totalTokens);
  return {
    inputTokens,
    outputTokens,
    ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
    ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
    totalTokens,
  };
}

function finalizeAcpTurnUsage(
  turn: NonNullable<ActiveAcpSession["activeTurn"]> | undefined,
  resUsage: unknown,
  emitProviderEvent: boolean,
): Partial<TurnOutcome> {
  if (!turn) return {};
  const promptUsage = normalizeTokenUsage(resUsage);
  const hasGatewayUsage = Boolean(turn.gatewayRequestCount > 0 && turn.gatewayUsageSum);
  if (
    promptUsage &&
    (promptUsage.totalTokens > 0 || (turn.stepCount === 0 && !turn.hasStructuredUsage)) &&
    (!hasGatewayUsage || promptUsage.outputTokens > 0)
  ) {
    const modelRequestCount = Math.max(1, turn.stepCount, turn.gatewayRequestCount);
    if (emitProviderEvent) {
      turn.onEvent?.({
        kind: "usage",
        data: { ...promptUsage, modelRequestCount, source: "provider" },
      });
    }
    return {
      inputTokens: promptUsage.inputTokens,
      outputTokens: promptUsage.outputTokens,
      ...(promptUsage.cachedReadTokens !== undefined
        ? { cachedReadTokens: promptUsage.cachedReadTokens }
        : {}),
      ...(promptUsage.cachedWriteTokens !== undefined
        ? { cachedWriteTokens: promptUsage.cachedWriteTokens }
        : {}),
      ...(promptUsage.thoughtTokens !== undefined
        ? { thoughtTokens: promptUsage.thoughtTokens }
        : {}),
      totalTokens: promptUsage.totalTokens,
      modelRequestCount,
      usageSource: "provider",
    };
  }
  if (hasGatewayUsage && turn.gatewayUsageSum) {
    const modelRequestCount = Math.max(1, turn.gatewayRequestCount, turn.stepCount);
    return {
      inputTokens: turn.gatewayUsageSum.inputTokens,
      outputTokens: turn.gatewayUsageSum.outputTokens,
      ...(turn.gatewayUsageSum.cachedReadTokens !== undefined
        ? { cachedReadTokens: turn.gatewayUsageSum.cachedReadTokens }
        : {}),
      ...(turn.gatewayUsageSum.cachedWriteTokens !== undefined
        ? { cachedWriteTokens: turn.gatewayUsageSum.cachedWriteTokens }
        : {}),
      ...(turn.gatewayUsageSum.thoughtTokens !== undefined
        ? { thoughtTokens: turn.gatewayUsageSum.thoughtTokens }
        : {}),
      totalTokens: turn.gatewayUsageSum.totalTokens,
      modelRequestCount,
      usageSource: "provider",
    };
  }
  if (turn.hasStructuredUsage && turn.structuredUsageSum) {
    return {
      inputTokens: turn.structuredUsageSum.inputTokens,
      outputTokens: turn.structuredUsageSum.outputTokens,
      ...(turn.structuredUsageSum.cachedReadTokens !== undefined
        ? { cachedReadTokens: turn.structuredUsageSum.cachedReadTokens }
        : {}),
      ...(turn.structuredUsageSum.cachedWriteTokens !== undefined
        ? { cachedWriteTokens: turn.structuredUsageSum.cachedWriteTokens }
        : {}),
      ...(turn.structuredUsageSum.thoughtTokens !== undefined
        ? { thoughtTokens: turn.structuredUsageSum.thoughtTokens }
        : {}),
      totalTokens: turn.structuredUsageSum.totalTokens,
      modelRequestCount: Math.max(1, turn.stepCount),
      usageSource: "provider",
    };
  }
  if (turn.stepCount > 0) {
    return {
      inputTokens: turn.stepUsedSum,
      outputTokens: 0,
      totalTokens: turn.stepUsedSum,
      modelRequestCount: turn.stepCount,
      usageSource: "context_estimate",
    };
  }
  return {};
}

function compareNumericVersionTupleDesc(a: string, b: string): number {
  const pa = a.split(".").map((seg) => Number.parseInt(seg, 10) || 0);
  const pb = b.split(".").map((seg) => Number.parseInt(seg, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return b.localeCompare(a);
}

function findWindowsStoreCodexExe(
  env: NodeJS.ProcessEnv,
  isFile: (candidate: string) => boolean,
): string | undefined {
  const systemDrive = (env.SystemDrive?.trim() || "C:").replace(/[\\/]+$/, "");
  const roots = Array.from(
    new Set(
      [
        env.PLEXUS_WINDOWS_APPS_DIR?.trim(),
        env.ProgramFiles?.trim() ? join(env.ProgramFiles.trim(), "WindowsApps") : undefined,
        env.PROGRAMFILES?.trim() ? join(env.PROGRAMFILES.trim(), "WindowsApps") : undefined,
        join(`${systemDrive}\\`, "Program Files", "WindowsApps"),
      ].filter((d): d is string => Boolean(d)),
    ),
  );

  for (const appsDir of roots) {
    let entries: string[];
    try {
      entries = readdirSync(appsDir);
    } catch {
      continue;
    }
    const codexDirs = entries
      .filter((name) => /^OpenAI\.Codex_/i.test(name))
      .sort((a, b) => {
        const verA = /^OpenAI\.Codex_([^_]+)/i.exec(a)?.[1] ?? "";
        const verB = /^OpenAI\.Codex_([^_]+)/i.exec(b)?.[1] ?? "";
        return compareNumericVersionTupleDesc(verA, verB);
      });
    for (const dirName of codexDirs) {
      const candidate = join(appsDir, dirName, "app", "resources", "codex.exe");
      if (isFile(candidate)) return candidate;
    }
  }
  return undefined;
}

function queryWindowsRegistrySafe(regKey: string, valueName?: string): string | undefined {
  if (process.platform !== "win32") return undefined;
  try {
    const args = valueName ? ["query", regKey, "/v", valueName] : ["query", regKey, "/ve"];
    const out = execFileSync("reg.exe", args, {
      encoding: "utf8",
      timeout: 1_500,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      const match = /REG_(?:EXPAND_)?SZ\s+(.+)$/i.exec(line);
      if (match?.[1]?.trim()) return match[1].trim();
    }
  } catch {
    // Registry key missing or inaccessible.
  }
  return undefined;
}

function expandWindowsEnvRefs(raw: string, env: NodeJS.ProcessEnv): string {
  return raw.replace(/%([^%]+)%/g, (full, name: string) => {
    const hit = env[name] ?? env[name.toUpperCase()] ?? env[name.toLowerCase()];
    return hit ?? full;
  });
}

function extractExeRootFromCommandString(raw: string): string | undefined {
  const quoted = /"([^"]+\.exe)"/i.exec(raw);
  if (quoted?.[1]) return dirname(quoted[1]);
  const bare = /^([^\s"]+\.exe)/i.exec(raw.trim());
  if (bare?.[1]) return dirname(bare[1]);
  return undefined;
}

function findDshCliInAppRoot(
  appRoot: string,
  isFile: (candidate: string) => boolean,
  platform: NodeJS.Platform,
): string | undefined {
  const candidates =
    platform === "win32"
      ? [
          join(appRoot, "resources", "runtime", "cli", "bin", "dsh.cmd"),
          join(appRoot, "resources", "runtime", "cli", "bin", "dsh.exe"),
          join(appRoot, "resources", "runtime", "cli", "bin", "dsh.bat"),
          join(appRoot, "bin", "dsh.cmd"),
          join(appRoot, "dsh.cmd"),
        ]
      : platform === "darwin"
        ? [
            join(appRoot, "Contents", "Resources", "runtime", "cli", "bin", "dsh"),
            join(appRoot, "resources", "runtime", "cli", "bin", "dsh"),
            join(appRoot, "bin", "dsh"),
          ]
        : [
            join(appRoot, "resources", "runtime", "cli", "bin", "dsh"),
            join(appRoot, "bin", "dsh"),
            join(appRoot, "dsh"),
          ];
  for (const cand of candidates) {
    if (isFile(cand)) return resolve(cand);
  }
  return undefined;
}

/**
 * Cross-platform, zero-hardcoded auto-discovery for the managed DeepSeek Harness Desktop App CLI.
 * Checks `DSH_CLI_PATH`, live Windows registry `Environment\Path` / `dsh://` protocol / Uninstall keys,
 * and standard platform application roots.
 */
export function findManagedDshCli(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  opts?: { skipRegistry?: boolean },
): string | undefined {
  const isFile = (candidate: string): boolean => {
    try {
      return existsSync(candidate) && statSync(candidate).isFile();
    } catch {
      return false;
    }
  };

  const explicit = env.DSH_CLI_PATH?.trim();
  if (explicit && isFile(explicit)) return resolve(explicit);

  const userHome = env.USERPROFILE?.trim() || env.HOME?.trim() || homedir();

  if (platform === "win32") {
    const winExts = [".cmd", ".exe", ".bat", ".ps1"];
    // 1. Live Windows user/machine PATH from registry (handles fresh installs before shell restart).
    if (!opts?.skipRegistry && process.platform === "win32") {
      const regPaths = [
        queryWindowsRegistrySafe("HKCU\\Environment", "Path"),
        queryWindowsRegistrySafe(
          "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment",
          "Path",
        ),
      ].filter((p): p is string => Boolean(p));
      for (const rawRegPath of regPaths) {
        const expanded = expandWindowsEnvRefs(rawRegPath, env);
        for (const dir of expanded.split(";").map((d) => d.trim()).filter(Boolean)) {
          for (const ext of winExts) {
            const cand = join(dir, `dsh${ext}`);
            if (isFile(cand)) return resolve(cand);
          }
        }
      }

      // 2. Windows `dsh://` URL protocol handler & Uninstall entries.
      const protoCommands = [
        queryWindowsRegistrySafe("HKCU\\Software\\Classes\\dsh\\shell\\open\\command"),
        queryWindowsRegistrySafe("HKCR\\dsh\\shell\\open\\command"),
      ].filter((v): v is string => Boolean(v));
      for (const cmdStr of protoCommands) {
        const root = extractExeRootFromCommandString(expandWindowsEnvRefs(cmdStr, env));
        if (root) {
          const hit = findDshCliInAppRoot(root, isFile, platform);
          if (hit) return hit;
        }
      }

      for (const uninstallRoot of [
        "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
        "HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
        "HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
      ]) {
        for (const subkey of ["DeepSeek Harness", "DSH", "dsh"]) {
          const installLoc = queryWindowsRegistrySafe(`${uninstallRoot}\\${subkey}`, "InstallLocation");
          if (installLoc) {
            const hit = findDshCliInAppRoot(expandWindowsEnvRefs(installLoc, env), isFile, platform);
            if (hit) return hit;
          }
          const displayIcon = queryWindowsRegistrySafe(`${uninstallRoot}\\${subkey}`, "DisplayIcon");
          if (displayIcon) {
            const root = extractExeRootFromCommandString(expandWindowsEnvRefs(displayIcon, env));
            if (root) {
              const hit = findDshCliInAppRoot(root, isFile, platform);
              if (hit) return hit;
            }
          }
        }
      }
    }

    // 3. Dynamic standard Windows application install roots (zero hardcoded drive letters).
    const systemDrive = (env.SystemDrive?.trim() || "C:").replace(/[\\/]+$/, "");
    const localAppData = env.LOCALAPPDATA?.trim() || join(userHome, "AppData", "Local");
    const progFiles = env.ProgramFiles?.trim() || env.PROGRAMFILES?.trim() || join(`${systemDrive}\\`, "Program Files");
    const progFilesX86 = env["ProgramFiles(x86)"]?.trim();
    const candidateRoots = Array.from(
      new Set(
        [
          env.DSH_INSTALL_DIR?.trim(),
          join(`${systemDrive}\\`, "DSH"),
          join(localAppData, "Programs", "DeepSeek Harness"),
          join(localAppData, "Programs", "DSH"),
          join(localAppData, "Programs", "dsh"),
          join(localAppData, "DSH"),
          join(progFiles, "DeepSeek Harness"),
          join(progFiles, "DSH"),
          ...(progFilesX86 ? [join(progFilesX86, "DeepSeek Harness"), join(progFilesX86, "DSH")] : []),
        ].filter((r): r is string => Boolean(r)),
      ),
    );
    for (const root of candidateRoots) {
      const hit = findDshCliInAppRoot(root, isFile, platform);
      if (hit) return hit;
    }
    return undefined;
  }

  if (platform === "darwin") {
    const candidateRoots = [
      env.DSH_INSTALL_DIR?.trim(),
      "/Applications/DeepSeek Harness.app",
      "/Applications/DSH.app",
      join(userHome, "Applications", "DeepSeek Harness.app"),
      join(userHome, "Applications", "DSH.app"),
    ].filter((r): r is string => Boolean(r));
    for (const root of candidateRoots) {
      const hit = findDshCliInAppRoot(root, isFile, platform);
      if (hit) return hit;
    }
    return undefined;
  }

  // Linux / other POSIX
  const linuxRoots = [
    env.DSH_INSTALL_DIR?.trim(),
    "/opt/dsh",
    "/opt/DeepSeek Harness",
    join(userHome, ".local", "share", "dsh"),
    join(userHome, ".local"),
  ].filter((r): r is string => Boolean(r));
  for (const root of linuxRoots) {
    const hit = findDshCliInAppRoot(root, isFile, platform);
    if (hit) return hit;
  }
  return undefined;
}

function isStaleManagedDshPath(commandPath: string): boolean {
  const base = basename(commandPath).toLowerCase();
  return base === "dsh" || base === "dsh.cmd" || base === "dsh.exe" || base === "dsh.bat";
}

/**
 * Resolves Antigravity's local `language_server.exe` (`agentapi` runner) from env or standard
 * user installation directories without assuming PATH presence.
 */
export function resolveAntigravityAgentApiExe(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const explicit = env.ANTIGRAVITY_AGENTAPI_EXE?.trim();
  if (explicit && existsSync(explicit)) return explicit;

  const userHome = env.USERPROFILE?.trim() || env.HOME?.trim() || homedir();
  const candidates: string[] = [];
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim() || join(userHome, "AppData", "Local");
    candidates.push(
      join(localAppData, "Programs", "antigravity", "resources", "bin", "language_server.exe"),
      join(localAppData, "antigravity", "resources", "bin", "language_server.exe"),
    );
  } else if (platform === "darwin") {
    candidates.push(
      "/Applications/Antigravity.app/Contents/Resources/bin/language_server",
      join(userHome, "Applications", "Antigravity.app", "Contents", "Resources", "bin", "language_server"),
    );
  } else {
    candidates.push(
      join(userHome, ".local", "share", "antigravity", "resources", "bin", "language_server"),
    );
  }

  for (const cand of candidates) {
    try {
      if (existsSync(cand) && statSync(cand).isFile()) return cand;
    } catch {
      // Ignore inaccessible candidate path.
    }
  }
  return undefined;
}

export function resolveExecutableCommand(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const trimmed = command.trim();
  if (!trimmed) return undefined;

  const isFile = (candidate: string): boolean => {
    try {
      return existsSync(candidate) && statSync(candidate).isFile();
    } catch {
      return false;
    }
  };

  const winExts =
    platform === "win32"
      ? Array.from(
          new Set([
            ...(env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean),
            ".PS1",
          ]),
        )
      : [];

  if (trimmed.includes("/") || trimmed.includes("\\") || isAbsolute(trimmed)) {
    const hasExplicitExt = platform === "win32" && /\.[A-Za-z0-9]+$/.test(trimmed);
    if (hasExplicitExt && isFile(trimmed)) return resolve(trimmed);
    if (platform === "win32") {
      for (const ext of winExts) {
        if (isFile(`${trimmed}${ext}`)) return resolve(`${trimmed}${ext}`);
      }
    }
    if (!hasExplicitExt && isFile(trimmed)) return resolve(trimmed);
    // Smart fallback ONLY when a configured path points to a stale/uninstalled DSH wrapper
    // (e.g. legacy npm `dsh.cmd`); never silently hijack explicit missing custom non-DSH binaries.
    if (isStaleManagedDshPath(trimmed)) {
      const fromPath = resolveExecutableCommand("dsh", env, platform);
      if (fromPath) return fromPath;
    }
    return undefined;
  }

  const lowerBareName = trimmed.toLowerCase().replace(/\.(exe|cmd|bat|com|ps1)$/i, "");
  if (lowerBareName === "dsh") {
    const explicitDsh = env.DSH_CLI_PATH?.trim();
    if (explicitDsh && isFile(explicitDsh)) return resolve(explicitDsh);
  }

  const pathEnv = env.PATH ?? env.Path ?? "";
  const sep = platform === "win32" ? ";" : ":";
  const dirs = pathEnv.split(sep).filter(Boolean);
  const exts =
    platform === "win32"
      ? /\.[A-Za-z0-9]+$/.test(trimmed)
        ? ["", ...winExts]
        : [...winExts, ""]
      : [""];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, `${trimmed}${ext}`);
      if (isFile(candidate)) return candidate;
    }
  }

  if (lowerBareName === "dsh") {
    const managedDsh = findManagedDshCli(env, platform);
    if (managedDsh) return managedDsh;
  }

  if (platform === "win32") {
    const lowerName = lowerBareName;
    const userHome = env.USERPROFILE?.trim() || env.HOME?.trim() || homedir();
    const appData = env.APPDATA?.trim() || join(userHome, "AppData", "Roaming");
    const localAppData = env.LOCALAPPDATA?.trim() || join(userHome, "AppData", "Local");

    const fallbackDirs: string[] = [
      join(appData, "npm"),
      join(localAppData, "Microsoft", "WindowsApps"),
      join(userHome, ".local", "bin"),
    ];
    if (lowerName === "agy" || lowerName === "antigravity") {
      fallbackDirs.unshift(join(localAppData, "agy", "bin"));
    }
    if (lowerName === "kimi") {
      fallbackDirs.unshift(join(userHome, ".kimi-code", "bin"));
    }

    for (const dir of fallbackDirs) {
      for (const ext of exts) {
        const candidate = join(dir, `${trimmed}${ext}`);
        if (isFile(candidate)) return candidate;
      }
    }

    if (lowerName === "codex") {
      const storeCodex = findWindowsStoreCodexExe(env, isFile);
      if (storeCodex) return storeCodex;
    }
  }

  return undefined;
}

export function injectModelGatewayEnv(opts: {
  baseEnv: NodeJS.ProcessEnv;
  profile: HarnessProfile;
  providers?: ProviderRegistryStore;
  gateway?: ModelGateway;
  gatewayBaseUrl?: string;
  sessionId: string;
  target?: ModelTarget;
  envOverrides?: Record<string, string>;
}): { env: NodeJS.ProcessEnv; gatewayToken?: string } {
  const env: NodeJS.ProcessEnv = buildIsolatedChildEnv({
    baseEnv: opts.baseEnv,
    profileEnv: opts.profile.env,
    overrides: {
      PLEXUS_SESSION_ID: opts.sessionId,
      ...(opts.envOverrides ?? {}),
    },
  });
  const inj = opts.profile.modelInjection;
  if (!inj || inj.mode === "none" || !opts.target || !opts.providers || !opts.gateway) {
    return { env };
  }

  const provider = opts.providers.get(opts.target.providerId);
  const daemonUrl = opts.gatewayBaseUrl?.replace(/\/+$/, "");
  if (!provider || !daemonUrl) {
    return { env };
  }

  const modelId =
    opts.target.modelId.toLowerCase() === "default" ? provider.defaultModel : opts.target.modelId;
  const reasoningEffort =
    opts.target.thinking?.mode === "none" ? "off" : opts.target.thinking?.effort;
  const token = opts.gateway.issueSessionToken({
    sessionId: opts.sessionId,
    providerId: provider.id,
    modelId,
    ...(reasoningEffort ? { reasoningEffort } : {}),
  });
  const gatewayRoot = `${daemonUrl}/gateway/${encodeURIComponent(provider.id)}`;

  if (inj.mode === "openai-env") {
    env[inj.baseUrlEnv?.trim() || "OPENAI_BASE_URL"] = `${gatewayRoot}/v1`;
    env[inj.apiKeyEnv?.trim() || "OPENAI_API_KEY"] = token;
    env[inj.modelEnv?.trim() || "OPENAI_MODEL"] = modelId;
  } else if (inj.mode === "anthropic-env") {
    env[inj.baseUrlEnv?.trim() || "ANTHROPIC_BASE_URL"] = gatewayRoot;
    env[inj.apiKeyEnv?.trim() || "ANTHROPIC_API_KEY"] = token;
    env[inj.modelEnv?.trim() || "ANTHROPIC_MODEL"] = modelId;
  } else if (inj.mode === "gemini-env") {
    env[inj.baseUrlEnv?.trim() || "GEMINI_API_BASE_URL"] = gatewayRoot;
    env[inj.apiKeyEnv?.trim() || "GEMINI_API_KEY"] = token;
    env[inj.modelEnv?.trim() || "GEMINI_MODEL"] = modelId;
  }

  return { env, gatewayToken: token };
}

export function spawnAcpChild(
  resolvedCommand: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): ChildProcessWithoutNullStreams {
  return spawnIsolatedProcess(resolvedCommand, args, { cwd, env });
}

function extractAcpContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map(extractAcpContentText).join("");
  }
  if (typeof content === "object" && content !== null) {
    const obj = content as Record<string, unknown>;
    if (typeof obj.text === "string") return obj.text;
    if (obj.content !== undefined) return extractAcpContentText(obj.content);
  }
  return "";
}

function createChildStream(child: ChildProcessWithoutNullStreams) {
  child.stdin.on("error", () => {});
  child.stdout.on("error", () => {});
  const output = Writable.toWeb(child.stdin) as unknown as WritableStream<Uint8Array>;
  const input = Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>;
  return ndJsonStream(output, input);
}

export function killChildCleanly(child: ChildProcessWithoutNullStreams): void {
  void terminateIsolatedProcessTree(child, 1_500).catch(() => {});
}

export function waitForChildTreeTermination(
  child: ChildProcessWithoutNullStreams,
  timeoutMs: number,
  wasRunningBeforeClose = child.exitCode === null,
): Promise<void> {
  return terminateIsolatedProcessTree(child, timeoutMs, wasRunningBeforeClose);
}

export async function probeAcpHarness(
  profile: HarnessProfile,
  opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number; dataDir?: string; harnessStateDir?: string } = {},
): Promise<HarnessProbeResult> {
  if (profile.transport === "host-mcp-pull") {
    return {
      ok: profile.enabled,
      harnessId: profile.id,
      transport: "host-mcp-pull",
      commandFound: true,
    };
  }
  if (profile.transport === "zcode-app-server") {
    const { probeZCodeAppServerHarness } = await import("./zcode-app-server-driver.js");
    return probeZCodeAppServerHarness(profile, opts);
  }

  const baseEnv = opts.env ?? process.env;
  const resolved = resolveExecutableCommand(profile.command, baseEnv);
  if (!resolved) {
    return {
      ok: false,
      harnessId: profile.id,
      transport: profile.transport,
      commandFound: false,
      error: `Command not found: ${profile.command}`,
    };
  }

  const effectiveStateDir =
    opts.harnessStateDir ?? (opts.dataDir ? join(opts.dataDir, "harness-state") : undefined);
  const isolation = resolveHarnessSessionIsolation({
    profile,
    harnessStateDir: effectiveStateDir,
    baseEnv,
  });
  const cwd = profile.cwd ? resolve(profile.cwd) : process.cwd();
  const probeEnv = buildIsolatedChildEnv({
    baseEnv,
    profileEnv: profile.env,
    overrides: isolation.envOverrides,
  });
  const child = spawnAcpChild(resolved, isolation.args, cwd, probeEnv);

  const stderrLines: string[] = [];
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (d: string) => {
    if (stderrLines.length < 20) stderrLines.push(d.trim());
  });

  const app = client({ name: `plexus-probe-${profile.id}` });
  const connection = app.connect(createChildStream(child));
  connection.closed.catch(() => {});

  const timeoutMs = opts.timeoutMs ?? 8_000;
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    const initPromise = connection.agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: Boolean(profile.advertiseFsWrite) },
        terminal: false,
      },
      clientInfo: { name: "plexus", version: PLEXUS_CORE_VERSION },
    });

    const exitPromise = new Promise<never>((_, rejectExit) => {
      child.once("error", (err) => rejectExit(err));
      child.once("close", (code) => {
        rejectExit(
          new Error(
            `ACP process exited before initialize response (code=${code})${stderrLines.length ? `: ${stderrLines.join(" | ")}` : ""}`,
          ),
        );
      });
    });

    const timeoutPromise = new Promise<never>((_, rejectTimeout) => {
      timer = setTimeout(() => {
        rejectTimeout(
          new Error(
            `ACP initialize handshake timed out (${timeoutMs}ms)${stderrLines.length ? `: ${stderrLines.join(" | ")}` : ""}`,
          ),
        );
      }, timeoutMs);
    });

    const res = await Promise.race([initPromise, exitPromise, timeoutPromise]);
    return {
      ok: true,
      harnessId: profile.id,
      transport: profile.transport,
      commandFound: true,
      protocolVersion: res.protocolVersion,
      ...(res.agentInfo
        ? {
            agentInfo: {
              name: res.agentInfo.name,
              version: res.agentInfo.version,
              ...(res.agentInfo.title ? { title: res.agentInfo.title } : {}),
            },
          }
        : {}),
    };
  } catch (err) {
    return {
      ok: false,
      harnessId: profile.id,
      transport: profile.transport,
      commandFound: true,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (timer) clearTimeout(timer);
    const wasRunning = child.exitCode === null;
    try {
      connection.close();
    } catch {
      // Ignore already closed connection.
    }
    await waitForChildTreeTermination(child, 1200, wasRunning).catch(() => {});
  }
}

function supportsAntigravitySystemPromptAppend(caps?: AgentCapabilities): boolean {
  const meta = (caps as { _meta?: unknown } | undefined)?._meta;
  if (typeof meta !== "object" || meta === null) return false;
  const agy = (meta as Record<string, unknown>).antigravity;
  if (typeof agy !== "object" || agy === null) return false;
  const sp = (agy as Record<string, unknown>).systemPrompt;
  return typeof sp === "object" && sp !== null && (sp as Record<string, unknown>).append === true;
}

function isAcpCapEnabled(val: unknown): boolean {
  return val !== undefined && val !== null && val !== false;
}

function getAcpSessionCapabilities(caps?: AgentCapabilities): Record<string, unknown> | undefined {
  if (!caps || typeof caps !== "object") return undefined;
  const raw = caps as unknown as Record<string, unknown>;
  const sc = raw.sessionCapabilities ?? raw.session_capabilities;
  return typeof sc === "object" && sc !== null ? (sc as Record<string, unknown>) : undefined;
}

function supportsAcpSessionResume(caps?: AgentCapabilities): boolean {
  const sc = getAcpSessionCapabilities(caps);
  return sc ? isAcpCapEnabled(sc.resume) : false;
}

function supportsAcpSessionLoad(caps?: AgentCapabilities): boolean {
  if (!caps || typeof caps !== "object") return false;
  const raw = caps as unknown as Record<string, unknown>;
  if (isAcpCapEnabled(raw.loadSession) || isAcpCapEnabled(raw.load_session)) return true;
  const sc = getAcpSessionCapabilities(caps);
  return sc ? isAcpCapEnabled(sc.load) : false;
}

function supportsAcpSessionClose(caps?: AgentCapabilities): boolean {
  const sc = getAcpSessionCapabilities(caps);
  return sc ? isAcpCapEnabled(sc.close) : false;
}

function supportsAcpSessionFork(caps?: AgentCapabilities): boolean {
  const sc = getAcpSessionCapabilities(caps);
  return sc ? isAcpCapEnabled(sc.fork) : false;
}

/**
 * Universal Agent Client Protocol (ACP over stdio JSON-RPC 2.0) runtime adapter
 * built cleanly on `@agentclientprotocol/sdk`.
 */
export class AcpHarnessAdapter implements HarnessAdapter, AsyncDisposable {
  private readonly profile: HarnessProfile;
  private readonly providers?: ProviderRegistryStore;
  private readonly gateway?: ModelGateway;
  private readonly getGatewayBaseUrl?: () => string | undefined;
  private readonly harnessStateDir?: string;
  private readonly getMcpServers?: AcpDriverOptions["getMcpServers"];
  private readonly onPermissionRequest?: AcpDriverOptions["onPermissionRequest"];
  private readonly onUserInputRequest?: AcpDriverOptions["onUserInputRequest"];
  private readonly onBeforeFileWrite?: AcpDriverOptions["onBeforeFileWrite"];
  private readonly isAcquisitionAuthoritative?: AcpDriverOptions["isAcquisitionAuthoritative"];
  private readonly onRuntimeInstanceBound?: AcpDriverOptions["onRuntimeInstanceBound"];
  private readonly onRuntimeInstanceReplaced?: AcpDriverOptions["onRuntimeInstanceReplaced"];
  private readonly onNativeSessionIdBound?: AcpDriverOptions["onNativeSessionIdBound"];
  private readonly onSessionClosed?: AcpDriverOptions["onSessionClosed"];
  private readonly coldStartRetryDelaysMs: readonly number[];
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly sessions = new Map<string, ActiveAcpSession>();
  private readonly processSupervisor = new RuntimeProcessSupervisor<ActiveAcpSession>();
  private cachedNativeModels: RuntimeCatalogModel[] = [];

  readonly runtime: RuntimeDriver;

  constructor(options: AcpDriverOptions) {
    this.profile = options.profile;
    this.providers = options.providers;
    this.gateway = options.gateway;
    this.getGatewayBaseUrl = options.getGatewayBaseUrl;
    this.harnessStateDir = options.harnessStateDir;
    this.getMcpServers = options.getMcpServers;
    this.onPermissionRequest = options.onPermissionRequest;
    this.onUserInputRequest = options.onUserInputRequest;
    this.onBeforeFileWrite = options.onBeforeFileWrite;
    this.isAcquisitionAuthoritative = options.isAcquisitionAuthoritative;
    this.onRuntimeInstanceBound = options.onRuntimeInstanceBound;
    this.onRuntimeInstanceReplaced = options.onRuntimeInstanceReplaced;
    this.onNativeSessionIdBound = options.onNativeSessionIdBound;
    this.onSessionClosed = options.onSessionClosed;
    this.coldStartRetryDelaysMs =
      options.coldStartRetryDelaysMs ?? DEFAULT_COLD_START_RETRY_DELAYS_MS;
    this.baseEnv = options.env ?? process.env;
    (this as unknown as Record<symbol, boolean>)[PRE_RPC_ACQUISITION_FENCED] = Boolean(
      options.isAcquisitionAuthoritative,
    );

    this.runtime = {
      harnessId: this.profile.id,
      tier: "L1",
      isAvailable: async () => this.isAvailableImpl(),
      ownsModel: (target) => this.ownsModelImpl(target),
      listModels: async (opts) => this.listModelsImpl(opts),
      spawnSession: async (input) => this.spawnSessionImpl(input),
      resumeSession: async (input) => this.resumeSessionImpl(input),
      forkSession: async (input) => this.forkSessionImpl(input),
      sendTurn: async (input, onEvent) => this.sendTurnImpl(input, onEvent),
      steerTurn: async (sessionId, prompt) => this.steerTurnImpl(sessionId, prompt),
      cancelSession: async (sessionId) => this.cancelSessionImpl(sessionId),
      terminateSession: async (sessionId) => this.terminateSession(sessionId),
      getSessionStatus: async (sessionId) => this.sessions.get(sessionId)?.record,
      dispose: async () => this.dispose(),
      [Symbol.asyncDispose]: async () => this.dispose(),
    };
  }

  staticDescriptor() {
    return {
      harnessId: this.profile.id,
      displayName: this.profile.displayName,
      enabled: this.profile.enabled,
      ownedModelPrefixes: [this.profile.id],
      ownsModel: (target: ModelTarget) => this.ownsModelImpl(target),
    };
  }

  async capabilities(): Promise<AdapterCapabilities> {
    return {
      harnessId: this.profile.id,
      displayName: this.profile.displayName,
      tiers: ["L1"],
      nativeRuntimeAvailable: await this.isAvailableImpl(),
      nativeUiPushAvailable: false,
      supportsNativeDeepLink: false,
      ownedModelPrefixes: [this.profile.id],
    };
  }

  private async isAvailableImpl(): Promise<boolean> {
    if (!this.profile.enabled) return false;
    return resolveExecutableCommand(this.profile.command, this.baseEnv) !== undefined;
  }

  private async listModelsImpl(_opts?: { refresh?: boolean }): Promise<RuntimeCatalogModel[]> {
    const out: RuntimeCatalogModel[] = [];
    const seen = new Set<string>();
    const addUnique = (items: readonly RuntimeCatalogModel[]) => {
      for (const item of items) {
        const key = `${item.providerId.toLowerCase()}/${item.modelId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(item);
      }
    };

    const resolved = resolveExecutableCommand(this.profile.command, this.baseEnv);
    const cmdBase = basename((resolved ?? this.profile.command).trim()).toLowerCase();
    const idLower = this.profile.id.toLowerCase();
    const envHome = this.baseEnv.USERPROFILE ?? this.baseEnv.HOME;

    if (resolved && isCliModelsCapableExecutable(resolved)) {
      const cli = await discoverCliModels(resolved, this.profile.id, { env: this.baseEnv });
      addUnique(cli.models);
      addUnique(this.cachedNativeModels);
      if (out.length === 0 && cli.error) {
        throw new Error(cli.error);
      }
      return out;
    }

    if (cmdBase.includes("kimi") || idLower.includes("kimi")) {
      addUnique(readKimiConfigModels(this.profile.id, { ...(envHome ? { userHome: envHome } : {}) }));
    } else if (cmdBase.includes("dsh") || idLower.includes("dsh")) {
      addUnique(
        readDshConfigModels(this.profile.id, {
          args: this.profile.args,
          ...(envHome ? { userHome: envHome } : {}),
        }),
      );
    }

    addUnique(this.cachedNativeModels);
    return out;
  }

  private ownsModelImpl(target: ModelTarget): boolean {
    if (!this.profile.enabled) return false;
    if (target.harnessId === this.profile.id || target.providerId === this.profile.id) {
      return true;
    }
    if (this.profile.defaultForExternalModels && this.providers) {
      return this.providers.get(target.providerId) !== undefined;
    }
    return false;
  }

  private buildChildEnv(
    sessionId: string,
    target?: ModelTarget,
    envOverrides?: Record<string, string>,
  ): { env: NodeJS.ProcessEnv; gatewayToken?: string } {
    return injectModelGatewayEnv({
      baseEnv: this.baseEnv,
      profile: this.profile,
      providers: this.providers,
      gateway: this.gateway,
      gatewayBaseUrl: this.getGatewayBaseUrl?.(),
      sessionId,
      target,
      envOverrides,
    });
  }

  private createClientApp(getState: () => ActiveAcpSession) {
    const app = client({ name: `plexus-${this.profile.id}` });

    app.onNotification(
      methods.client.session.update,
      (raw) => raw as SessionNotification,
      (ctx) => {
        const state = getState();
        this.handleSessionUpdate(state, ctx.params);
      },
    );

    app.onRequest(methods.client.session.requestPermission, async (ctx) => {
      const state = getState();
      return this.handlePermissionRequest(state, ctx.params, ctx.signal, String(ctx.requestId ?? ""));
    });

    app.onRequest(methods.client.elicitation.create, async (ctx) => {
      const state = getState();
      return this.handleElicitationRequest(state, ctx.params, ctx.signal, String(ctx.requestId ?? ""));
    });

    app.onRequest(methods.client.fs.readTextFile, async (ctx) => {
      const state = getState();
      try {
        const allowExternalRead =
          state.nativeUnrestricted === true ||
          (state.permissionPolicy === "full-auto" && state.permission !== "read-only");
        const abs = allowExternalRead
          ? isAbsolute(ctx.params.path)
            ? resolve(ctx.params.path)
            : resolve(state.cwdRoot, ctx.params.path)
          : confineWorkspacePath(state.cwdRoot, ctx.params.path);
        let content = readFileSync(abs, "utf8");
        const line = typeof ctx.params.line === "number" ? Math.max(1, ctx.params.line) : undefined;
        const limit = typeof ctx.params.limit === "number" ? Math.max(1, ctx.params.limit) : undefined;
        if (line !== undefined || limit !== undefined) {
          const lines = content.split(/\r?\n/);
          const start = (line ?? 1) - 1;
          const end = limit !== undefined ? start + limit : lines.length;
          content = lines.slice(start, end).join("\n");
        }
        return { content };
      } catch (err) {
        throw RequestError.invalidParams(undefined, err instanceof Error ? err.message : String(err));
      }
    });

    app.onRequest(methods.client.fs.writeTextFile, async (ctx) => {
      const state = getState();
      if (!state.nativeUnrestricted && (state.permission === "read-only" || !this.profile.advertiseFsWrite)) {
        throw new RequestError(-32001, "Workspace writes disallowed under active ACP policy");
      }
      try {
        const abs = state.nativeUnrestricted
          ? isAbsolute(ctx.params.path)
            ? resolve(ctx.params.path)
            : resolve(state.cwdRoot, ctx.params.path)
          : confineWorkspacePath(state.cwdRoot, ctx.params.path);
        this.onBeforeFileWrite?.(state.record.sessionId, abs);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, String(ctx.params.content ?? ""), "utf8");
        return {};
      } catch (err) {
        throw RequestError.invalidParams(undefined, err instanceof Error ? err.message : String(err));
      }
    });

    return app;
  }

  private async handlePermissionRequest(
    state: ActiveAcpSession,
    params: RequestPermissionRequest,
    signal: AbortSignal,
    requestId: string,
  ): Promise<RequestPermissionResponse> {
    const options = params.options ?? [];
    const pickAllow = () =>
      options.find((o) => o.kind === "allow_once" || o.kind === "allow_always") ?? options[0];
    const pickReject = () =>
      options.find((o) => o.kind === "reject_once" || o.kind === "reject_always");

    const policy = state.permissionPolicy;
    if (state.nativeUnrestricted) {
      if (!this.onPermissionRequest) {
        const allow = pickAllow();
        return allow
          ? { outcome: { outcome: "selected", optionId: allow.optionId } }
          : { outcome: { outcome: "cancelled" } };
      }
    } else if (policy === "read-only" || state.permission === "read-only") {
      const reject = pickReject();
      return reject
        ? { outcome: { outcome: "selected", optionId: reject.optionId } }
        : { outcome: { outcome: "cancelled" } };
    } else if (policy === "full-auto") {
      const allow = pickAllow();
      return allow
        ? { outcome: { outcome: "selected", optionId: allow.optionId } }
        : { outcome: { outcome: "cancelled" } };
    } else if (policy === "auto-edit") {
      const decision = evaluateEditPermission({
        cwdRoot: state.cwdRoot,
        permissionCeiling: state.permission,
        toolCall: params.toolCall as unknown as Record<string, unknown>,
      });
      if (decision === "allow") {
        const allow = pickAllow();
        return allow
          ? { outcome: { outcome: "selected", optionId: allow.optionId } }
          : { outcome: { outcome: "cancelled" } };
      }
      if (decision === "deny") {
        const reject = pickReject();
        return reject
          ? { outcome: { outcome: "selected", optionId: reject.optionId } }
          : { outcome: { outcome: "cancelled" } };
      }
    }

    // Policy "ask" or non-edit fallback under "auto-edit": ask upstream handler if wired, else cancel cleanly.
    const req: RuntimePermissionRequest = {
      requestId: requestId || `perm_${Date.now()}`,
      sessionId: state.record.sessionId,
      ...(state.record.parentSessionId ? { parentSessionId: state.record.parentSessionId } : {}),
      title: params.toolCall?.title || "Approve ACP tool action",
      toolCall: params.toolCall as unknown as Record<string, unknown>,
      options: options.map((o) => ({ optionId: o.optionId, name: o.name, kind: o.kind })),
    };
    state.activeTurn?.onEvent?.({
      kind: "runtime_request",
      data: {
        requestId: req.requestId,
        title: req.title,
        options: req.options,
      },
    });

    if (!this.onPermissionRequest) {
      return { outcome: { outcome: "cancelled" } };
    }
    const decision = await this.onPermissionRequest(req, signal);
    if (decision.outcome === "selected") {
      return { outcome: { outcome: "selected", optionId: decision.optionId } };
    }
    return { outcome: { outcome: "cancelled" } };
  }

  private async handleElicitationRequest(
    state: ActiveAcpSession,
    params: CreateElicitationRequest,
    signal: AbortSignal,
    requestId: string,
  ): Promise<CreateElicitationResponse> {
    if (!this.onUserInputRequest || params.mode !== "form") {
      return { action: "decline" };
    }
    const message = typeof params.message === "string" ? params.message : "Input requested";
    const questions = buildQuestionsFromElicitationSchema(message, params.requestedSchema);
    const req: RuntimeUserInputRequest = {
      requestId: requestId || `elicit_${Date.now()}`,
      sessionId: state.record.sessionId,
      ...(state.record.parentSessionId ? { parentSessionId: state.record.parentSessionId } : {}),
      title: message.slice(0, 128) || `Input requested by ${this.profile.displayName}`,
      prompt: message,
      questions,
      isBlocking: true,
    };
    state.activeTurn?.onEvent?.({
      kind: "runtime_request",
      data: {
        requestId: req.requestId,
        kind: "user_input",
        title: req.title,
        questions: req.questions,
      },
    });
    const response = await this.onUserInputRequest(req, signal);
    if (response.outcome === "answered") {
      return {
        action: "accept",
        content: buildElicitationContentFromAnswers(
          params.requestedSchema,
          response.answers,
          questions,
        ),
      };
    }
    return { action: "cancel" };
  }

  private async openChildConnection(input: {
    sessionId: string;
    cwd: string;
    modelTarget: ModelTarget;
    permission: PermissionCeiling;
    permissionPolicy: PermissionPolicy;
    systemPrompt?: string;
    parentSessionId?: string;
    role?: string;
    envOverrides?: Record<string, string>;
    nativeUnrestricted?: boolean;
    nativeIsolatedOnly?: boolean;
  }): Promise<ActiveAcpSession> {
    const resolvedCmd = resolveExecutableCommand(this.profile.command, this.baseEnv);
    if (!resolvedCmd) {
      throw new Error(
        `ACP harness "${this.profile.id}" command "${this.profile.command}" is not available on PATH`,
      );
    }

    const cwdRoot = resolve(input.cwd || this.profile.cwd || ".");
    const isolation = input.nativeUnrestricted
      ? { kind: "none" as const, args: [...this.profile.args], envOverrides: {} as Record<string, string> }
      : resolveHarnessSessionIsolation({
          profile: this.profile,
          harnessStateDir: this.harnessStateDir,
          permissionPolicy: input.permissionPolicy,
          baseEnv: this.baseEnv,
        });
    if (input.nativeIsolatedOnly && isolation.kind === "none") {
      throw new Error(
        `ACP harness "${this.profile.id}" isolated session storage is unavailable; refusing fallback to native desktop storage`,
      );
    }
    const spawnArgs = [...isolation.args];
    let runtimePatchCleanup: (() => void) | undefined;
    const extraEnvOverrides: Record<string, string> = {
      ...isolation.envOverrides,
      ...(input.envOverrides ?? {}),
    };

    const { env, gatewayToken: initialGatewayToken } = this.buildChildEnv(
      input.sessionId,
      input.modelTarget,
      extraEnvOverrides,
    );
    let gatewayToken = initialGatewayToken;

    if (
      !input.nativeUnrestricted &&
      this.harnessStateDir &&
      this.providers &&
      this.gateway &&
      detectHarnessIsolationFamily(this.profile) === "dsh"
    ) {
      pruneStaleDshRuntimePatches(this.harnessStateDir, this.profile.id);
      const targetProvider = this.providers.get(input.modelTarget.providerId);
      const gatewayBaseUrl = this.getGatewayBaseUrl?.()?.replace(/\/+$/, "");
      if (targetProvider && gatewayBaseUrl) {
        const cleanModelId =
          input.modelTarget.modelId.toLowerCase() === "default"
            ? targetProvider.defaultModel
            : input.modelTarget.modelId;
        if (!gatewayToken) {
          const reasoningEffort =
            input.modelTarget.thinking?.mode === "none" ? "off" : input.modelTarget.thinking?.effort;
          gatewayToken = this.gateway.issueSessionToken({
            sessionId: input.sessionId,
            providerId: targetProvider.id,
            modelId: cleanModelId,
            ...(reasoningEffort ? { reasoningEffort } : {}),
          });
        }
        const dshPatch = createDshRuntimeProviderPatch({
          harnessStateDir: this.harnessStateDir,
          harnessId: this.profile.id,
          sessionId: input.sessionId,
          provider: targetProvider,
          targetModelId: cleanModelId,
          gatewayBaseUrl,
          streamIdleTimeoutMs: resolveDshStreamIdleTimeoutMs(this.gateway.getEffectiveTimeouts()),
          profileArgs: this.profile.args,
          baseEnv: this.baseEnv,
        });
        spawnArgs.push("--patch", dshPatch.patchPath);
        env[dshPatch.apiKeyEnvVar] = gatewayToken;
        runtimePatchCleanup = dshPatch.cleanup;
      }
    }

    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawnAcpChild(resolvedCmd, spawnArgs, cwdRoot, env);
    } catch (err) {
      if (gatewayToken) this.gateway?.revokeSessionToken(gatewayToken);
      runtimePatchCleanup?.();
      throw err;
    }

    let stateRef: ActiveAcpSession | undefined;
    const app = this.createClientApp(() => {
      if (!stateRef) throw new Error("ACP session not yet initialized");
      return stateRef;
    });
    const connection = app.connect(createChildStream(child));
    connection.closed.catch(() => {});

    const now = Date.now();
    const record: SessionRecord = {
      sessionId: input.sessionId,
      harnessId: this.profile.id,
      runtimeTier: "L1",
      modelTarget: input.modelTarget,
      cwd: cwdRoot,
      workspaceMode: "inherit",
      status: "idle",
      ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
      ...(input.role ? { role: input.role } : {}),
      createdAt: now,
      updatedAt: now,
    };

    const state: ActiveAcpSession = {
      runtimeInstanceId: `rt_${randomUUID()}`,
      record,
      child,
      connection,
      nativeSessionId: "",
      cwdRoot,
      permission: input.permission,
      permissionPolicy: input.permissionPolicy,
      ...(input.nativeUnrestricted ? { nativeUnrestricted: true } : {}),
      systemPrompt: input.systemPrompt,
      firstTurnSent: false,
      wasResumed: false,
      completedTurns: 0,
      closedNotified: false,
      gatewayToken,
      ...(runtimePatchCleanup ? { runtimePatchCleanup } : {}),
      stderrTail: [],
      closed: false,
    };
    stateRef = state;
    // Register pending spawn before awaiting initialize so terminate/cancel/dispose can reap it.
    this.processSupervisor.trackPendingSpawn(input.sessionId, state);

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d: string) => {
      state.stderrTail.push(d);
      if (state.stderrTail.length > 32) state.stderrTail.shift();
    });

    child.once("close", (code) => {
      state.closed = true;
      this.processSupervisor.untrackPendingSpawn(input.sessionId, state);
      if (state.gatewayToken) {
        this.gateway?.revokeSessionToken(state.gatewayToken);
        state.gatewayToken = undefined;
      }
      if (state.runtimePatchCleanup) {
        try {
          state.runtimePatchCleanup();
        } catch {
          // Ignore runtime patch cleanup errors.
        }
        state.runtimePatchCleanup = undefined;
      }
      if (state.mcpCleanup) {
        try {
          state.mcpCleanup();
        } catch {
          // Ignore MCP token cleanup errors.
        }
        state.mcpCleanup = undefined;
      }
      this.emitSessionClosedOnce(state);
      const errMsg = `ACP harness "${this.profile.id}" exited (code=${code})${state.stderrTail.length ? `: ${state.stderrTail.join("").slice(-400)}` : ""}`;
      try {
        connection.close(new Error(errMsg));
      } catch {
        // Ignore already closed connection.
      }
      if (state.record.status === "running" || state.record.status === "idle") {
        state.record = { ...state.record, status: "failed", updatedAt: Date.now() };
      }
    });

    try {
      const initRes = await connection.agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {
          fs: {
            readTextFile: true,
            writeTextFile: Boolean(this.profile.advertiseFsWrite),
          },
          terminal: false,
          ...(this.onUserInputRequest ? { elicitation: { form: {} } } : {}),
        },
        clientInfo: { name: "plexus", version: PLEXUS_CORE_VERSION },
      });
      state.agentCapabilities = initRes.agentCapabilities;
      if (state.closed) {
        throw new Error(
          `ACP harness "${this.profile.id}" session "${input.sessionId}" was terminated during initialization`,
        );
      }
      return state;
    } catch (err) {
      await this.terminateChildProcess(state, err).catch(() => {});
      throw err;
    }
  }

  private emitSessionClosedOnce(state: ActiveAcpSession): void {
    if (state.closedNotified || state.suppressClosedHook || !state.boundNotified) return;
    state.closedNotified = true;
    if (this.onSessionClosed) {
      try {
        this.onSessionClosed(state.record.sessionId, state.runtimeInstanceId);
      } catch {
        // Ignore session closed hook errors.
      }
    }
  }

  private assertAcquisitionAuthoritative(sessionId: string): void {
    if (this.isAcquisitionAuthoritative && !this.isAcquisitionAuthoritative(sessionId)) {
      const err = new Error(
        `ACP harness "${this.profile.id}" acquisition invalidated for session "${sessionId}"`,
      ) as Error & { code?: string };
      err.code = "runtime_instance_rejected";
      throw err;
    }
  }

  private async commitValidatedSession(
    sessionId: string,
    state: ActiveAcpSession,
    replaceInstanceId?: string,
  ): Promise<void> {
    if (replaceInstanceId !== undefined) {
      if (
        this.onRuntimeInstanceReplaced &&
        !this.onRuntimeInstanceReplaced(sessionId, replaceInstanceId, state.runtimeInstanceId)
      ) {
        state.suppressClosedHook = true;
        await this.terminateChildProcess(state);
        const err = new Error(
          `ACP harness "${this.profile.id}" runtime instance replacement rejected for session "${sessionId}"`,
        ) as Error & { code?: string };
        err.code = "runtime_instance_rejected";
        throw err;
      }
    } else if (
      this.onRuntimeInstanceBound &&
      !this.onRuntimeInstanceBound(sessionId, state.runtimeInstanceId)
    ) {
      state.suppressClosedHook = true;
      await this.terminateChildProcess(state);
      const err = new Error(
        `ACP harness "${this.profile.id}" runtime instance binding rejected for session "${sessionId}"`,
      ) as Error & { code?: string };
      err.code = "runtime_instance_rejected";
      throw err;
    }

    this.processSupervisor.untrackPendingSpawn(sessionId, state);
    state.boundNotified = true;
    this.sessions.set(sessionId, state);
    if (state.nativeSessionId && this.onNativeSessionIdBound) {
      try {
        this.onNativeSessionIdBound(sessionId, state.nativeSessionId, state.runtimeInstanceId);
      } catch {
        // Ignore native session persistence callback errors.
      }
    }
  }

  private async spawnSessionImpl(
    input: SpawnSessionInput,
    opts?: { replaceInstanceId?: string },
  ): Promise<SessionRecord> {
    const existing = this.sessions.get(input.sessionId);
    if (
      existing &&
      !existing.closed &&
      existing.record.status !== "failed" &&
      existing.record.status !== "cancelled"
    ) {
      return existing.record;
    }
    if (existing) {
      await this.terminateSession(input.sessionId);
    }

    const maxRetries = this.coldStartRetryDelaysMs.length;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      this.assertAcquisitionAuthoritative(input.sessionId);
      const state = await this.openChildConnection({
        sessionId: input.sessionId,
        cwd: input.cwd,
        modelTarget: input.modelTarget,
        permission:
          input.permission ??
          ((input.permissionPolicy ?? this.profile.permissionPolicy) === "full-auto"
            ? "workspace-exec"
            : "workspace-write"),
        permissionPolicy: input.permissionPolicy ?? this.profile.permissionPolicy,
        systemPrompt: input.systemPrompt,
        parentSessionId: input.parentSessionId,
        role: input.role,
        envOverrides: input.envOverrides,
      });
      state.spawnInput = input;
      state.wasResumed = false;
      state.completedTurns = 0;

      try {
        this.assertAcquisitionAuthoritative(input.sessionId);
        const mcpResolved =
          this.profile.injectPlexusMcp !== false && this.getMcpServers
            ? await this.getMcpServers({
                sessionId: input.sessionId,
                cwd: state.cwdRoot,
                parentSessionId: input.parentSessionId,
                role: input.role,
                agentCapabilities: state.agentCapabilities,
              })
            : [];
        const mcpServers = Array.isArray(mcpResolved) ? mcpResolved : mcpResolved.servers;
        if (!Array.isArray(mcpResolved) && mcpResolved.cleanup) {
          state.mcpCleanup = mcpResolved.cleanup;
        }
        this.assertAcquisitionAuthoritative(input.sessionId);

        const appendPrompt = state.systemPrompt?.trim();
        const supportsNativeAppend = supportsAntigravitySystemPromptAppend(state.agentCapabilities);
        const sessionMeta =
          appendPrompt && supportsNativeAppend
            ? { antigravity: { systemPrompt: { append: appendPrompt } } }
            : undefined;
        if (sessionMeta) {
          state.systemPromptInjectedNatively = true;
        }
        if (state.closed) {
          throw new Error(
            `ACP harness "${this.profile.id}" session "${input.sessionId}" was terminated before session/new`,
          );
        }
        const sessionRes = (await state.connection.agent.request(methods.agent.session.new, {
          cwd: state.cwdRoot,
          mcpServers,
          ...(sessionMeta ? { _meta: sessionMeta } : {}),
        })) as NewSessionResponse & {
          models?: { availableModels?: Array<{ modelId?: string }> };
        };

        if (!sessionRes.sessionId) {
          throw new Error(`ACP harness "${this.profile.id}" session/new returned no sessionId`);
        }

        state.nativeSessionId = sessionRes.sessionId;
        state.record = {
          ...state.record,
          nativeSessionId: sessionRes.sessionId,
          updatedAt: Date.now(),
        };

        const extractedModels = extractAcpSessionModels(this.profile.id, sessionRes);
        if (extractedModels.length > 0) {
          this.cachedNativeModels = extractedModels;
        }

        if (hasEmptyAcpModelTable(this.profile, sessionRes, extractedModels, state.stderrTail)) {
          state.suppressClosedHook = true;
          await this.terminateChildProcess(state);
          if (attempt < maxRetries) {
            await sleepWithAbortSignal(this.coldStartRetryDelaysMs[attempt] ?? 1_500);
            continue;
          }
          throw new Error(
            `ACP harness "${this.profile.id}" cold-start initialized with empty model table (loadCodeAssist: EOF) after ${attempt + 1} attempts`,
          );
        }

        const latestConfigOptions = await this.applySessionModelIfSupported(
          state,
          sessionRes,
          input.modelTarget,
        );
        await this.applySessionModeIfSupported(state, sessionRes, latestConfigOptions);
        await this.commitValidatedSession(input.sessionId, state, opts?.replaceInstanceId);
        return state.record;
      } catch (err) {
        state.suppressClosedHook = true;
        await this.terminateChildProcess(state);
        throw err;
      }
    }

    throw new Error(
      `ACP harness "${this.profile.id}" failed to initialize model table (loadCodeAssist: EOF)`,
    );
  }

  private async resumeSessionImpl(
    input: ResumeSessionInput,
    opts?: { replaceInstanceId?: string },
  ): Promise<SessionRecord> {
    const existing = this.sessions.get(input.sessionId);
    if (
      existing &&
      !existing.closed &&
      existing.record.status !== "failed" &&
      existing.record.status !== "cancelled"
    ) {
      return existing.record;
    }
    if (existing) {
      await this.terminateSession(input.sessionId);
    }

    await this.processSupervisor.awaitClosingSessions(input.sessionId, { swallowErrors: true });

    const target: ModelTarget = input.modelTarget ?? {
      harnessId: this.profile.id,
      providerId: this.profile.id,
      modelId: "default",
    };

    const maxRetries = this.coldStartRetryDelaysMs.length;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      this.assertAcquisitionAuthoritative(input.sessionId);
      const state = await this.openChildConnection({
        sessionId: input.sessionId,
        cwd: input.cwd,
        modelTarget: target,
        permission:
          input.permission ??
          ((input.permissionPolicy ?? this.profile.permissionPolicy) === "full-auto"
            ? "workspace-exec"
            : "workspace-write"),
        permissionPolicy: input.permissionPolicy ?? this.profile.permissionPolicy,
        parentSessionId: input.parentSessionId,
        role: input.role,
        envOverrides: input.envOverrides,
        nativeUnrestricted: input.nativeUnrestricted,
        nativeIsolatedOnly: input.nativeIsolatedOnly,
      });
      state.resumeInput = input;
      state.wasResumed = true;
      state.completedTurns = 0;

      try {
        this.assertAcquisitionAuthoritative(input.sessionId);
        const canResume = supportsAcpSessionResume(state.agentCapabilities);
        const canLoad = supportsAcpSessionLoad(state.agentCapabilities);
        if (!canResume && !canLoad) {
          const err = new Error(
            `ACP harness "${this.profile.id}" advertises neither session/resume nor session/load capability`,
          ) as Error & { code?: string; kind?: string };
          err.code = "session_resume_unsupported";
          err.kind = "session_not_found";
          throw err;
        }
        const mcpResolved =
          this.profile.injectPlexusMcp !== false && this.getMcpServers
            ? await this.getMcpServers({
                sessionId: input.sessionId,
                cwd: state.cwdRoot,
                parentSessionId: input.parentSessionId,
                role: input.role,
                agentCapabilities: state.agentCapabilities,
              })
            : [];
        const mcpServers = Array.isArray(mcpResolved) ? mcpResolved : mcpResolved.servers;
        if (!Array.isArray(mcpResolved) && mcpResolved.cleanup) {
          state.mcpCleanup = mcpResolved.cleanup;
        }
        this.assertAcquisitionAuthoritative(input.sessionId);

        let resumeRes:
          | (Partial<NewSessionResponse> & {
              models?: { availableModels?: Array<{ modelId?: string }> };
            })
          | undefined;
        const loadSessionSafely = async () => {
          if (state.closed) {
            throw new Error(
              `ACP harness "${this.profile.id}" session "${input.sessionId}" was terminated before session/load`,
            );
          }
          this.assertAcquisitionAuthoritative(input.sessionId);
          // Guard against historical session/update chunk replays streamed during session/load.
          state.suppressSessionUpdates = true;
          try {
            return (await state.connection.agent.request(methods.agent.session.load, {
              sessionId: input.nativeSessionId,
              cwd: state.cwdRoot,
              mcpServers,
            })) as typeof resumeRes;
          } finally {
            state.suppressSessionUpdates = false;
          }
        };

        if (canResume) {
          if (state.closed) {
            throw new Error(
              `ACP harness "${this.profile.id}" session "${input.sessionId}" was terminated before session/resume`,
            );
          }
          this.assertAcquisitionAuthoritative(input.sessionId);
          try {
            resumeRes = (await state.connection.agent.request(methods.agent.session.resume, {
              sessionId: input.nativeSessionId,
              cwd: state.cwdRoot,
              mcpServers,
            })) as typeof resumeRes;
          } catch (resumeErr) {
            if (!canLoad) throw resumeErr;
            resumeRes = await loadSessionSafely();
          }
        } else {
          resumeRes = await loadSessionSafely();
        }

        state.nativeSessionId = input.nativeSessionId;
        state.firstTurnSent = true;
        state.record = {
          ...state.record,
          nativeSessionId: input.nativeSessionId,
          ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
          ...(input.role ? { role: input.role } : {}),
          updatedAt: Date.now(),
        };

        const hasModelMetadata = Boolean(
          (resumeRes?.configOptions && resumeRes.configOptions.length > 0) ||
          (resumeRes?.models?.availableModels && resumeRes.models.availableModels.length > 0),
        );
        const syntheticSessionRes: NewSessionResponse & {
          models?: { availableModels?: Array<{ modelId?: string }> };
        } = {
          sessionId: input.nativeSessionId,
          ...(resumeRes?.configOptions ? { configOptions: resumeRes.configOptions } : {}),
          ...(resumeRes?.modes ? { modes: resumeRes.modes } : {}),
          ...(resumeRes?.models ? { models: resumeRes.models } : {}),
        };
        const extractedModels = extractAcpSessionModels(this.profile.id, syntheticSessionRes);
        if (extractedModels.length > 0) {
          this.cachedNativeModels = extractedModels;
        }

        if (
          hasEmptyAcpModelTable(this.profile, syntheticSessionRes, extractedModels, state.stderrTail)
        ) {
          state.suppressClosedHook = true;
          await this.terminateChildProcess(state);
          if (attempt < maxRetries) {
            await sleepWithAbortSignal(this.coldStartRetryDelaysMs[attempt] ?? 1_500);
            continue;
          }
          throw new Error(
            `ACP harness "${this.profile.id}" resume initialized with empty model table (loadCodeAssist: EOF) after ${attempt + 1} attempts`,
          );
        }

        let latestConfigOptions: NewSessionResponse["configOptions"] | undefined =
          resumeRes?.configOptions ?? undefined;
        if (input.modelTarget) {
          if (hasModelMetadata) {
            latestConfigOptions = await this.applySessionModelIfSupported(
              state,
              syntheticSessionRes,
              target,
            );
          } else if (target.modelId && target.modelId.toLowerCase() !== "default") {
            const resynced = await this.resyncSessionModelDirect(state, target, 500);
            if (resynced) {
              latestConfigOptions = resynced;
            }
          }
        }
        if (
          !state.nativeUnrestricted &&
          (latestConfigOptions?.length ?? syntheticSessionRes.configOptions?.length ?? 0) > 0
        ) {
          await this.applySessionModeIfSupported(state, syntheticSessionRes, latestConfigOptions);
        }

        await this.commitValidatedSession(input.sessionId, state, opts?.replaceInstanceId);
        return state.record;
      } catch (err) {
        state.suppressClosedHook = true;
        await this.terminateChildProcess(state);
        throw err;
      }
    }

    throw new Error(
      `ACP harness "${this.profile.id}" resume failed to initialize model table (loadCodeAssist: EOF)`,
    );
  }

  private async forkSessionImpl(input: ForkSessionInput): Promise<SessionRecord> {
    const target: ModelTarget = input.modelTarget ?? {
      harnessId: this.profile.id,
      providerId: this.profile.id,
      modelId: "default",
    };

    this.assertAcquisitionAuthoritative(input.newSessionId);
    const state = await this.openChildConnection({
      sessionId: input.newSessionId,
      cwd: input.cwd,
      modelTarget: target,
      permission:
        input.permission ??
        ((input.permissionPolicy ?? this.profile.permissionPolicy) === "full-auto"
          ? "workspace-exec"
          : "workspace-write"),
      permissionPolicy: input.permissionPolicy ?? this.profile.permissionPolicy,
      parentSessionId: input.parentSessionId,
      role: input.role,
      envOverrides: input.envOverrides,
    });
    state.wasResumed = true;
    state.completedTurns = 0;

    try {
      this.assertAcquisitionAuthoritative(input.newSessionId);
      if (!supportsAcpSessionFork(state.agentCapabilities)) {
        throw new Error(
          `ACP harness "${this.profile.id}" does not advertise native session/fork capability`,
        );
      }

      const mcpResolved =
        this.profile.injectPlexusMcp !== false && this.getMcpServers
          ? await this.getMcpServers({
              sessionId: input.newSessionId,
              cwd: state.cwdRoot,
              parentSessionId: input.parentSessionId,
              role: input.role,
              agentCapabilities: state.agentCapabilities,
            })
          : [];
      const mcpServers = Array.isArray(mcpResolved) ? mcpResolved : mcpResolved.servers;
      if (!Array.isArray(mcpResolved) && mcpResolved.cleanup) {
        state.mcpCleanup = mcpResolved.cleanup;
      }
      this.assertAcquisitionAuthoritative(input.newSessionId);
      if (state.closed) {
        throw new Error(
          `ACP harness "${this.profile.id}" session "${input.newSessionId}" was terminated before session/fork`,
        );
      }

      const forkRes = (await state.connection.agent.request("session/fork", {
        sessionId: input.sourceNativeSessionId,
        cwd: state.cwdRoot,
        mcpServers,
      })) as Partial<NewSessionResponse> & {
        sessionId?: string;
        models?: { availableModels?: Array<{ modelId?: string }> };
      };

      if (!forkRes?.sessionId) {
        throw new Error(`ACP harness "${this.profile.id}" session/fork returned no sessionId`);
      }

      state.nativeSessionId = forkRes.sessionId;
      state.firstTurnSent = true;
      state.record = {
        ...state.record,
        nativeSessionId: forkRes.sessionId,
        ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
        ...(input.role ? { role: input.role } : {}),
        updatedAt: Date.now(),
      };

      const syntheticSessionRes: NewSessionResponse & {
        models?: { availableModels?: Array<{ modelId?: string }> };
      } = {
        sessionId: forkRes.sessionId,
        ...(forkRes.configOptions ? { configOptions: forkRes.configOptions } : {}),
        ...(forkRes.modes ? { modes: forkRes.modes } : {}),
        ...(forkRes.models ? { models: forkRes.models } : {}),
      };

      const latestConfigOptions = input.modelTarget
        ? await this.applySessionModelIfSupported(state, syntheticSessionRes, target)
        : forkRes.configOptions ?? undefined;
      if ((latestConfigOptions?.length ?? syntheticSessionRes.configOptions?.length ?? 0) > 0) {
        await this.applySessionModeIfSupported(state, syntheticSessionRes, latestConfigOptions);
      }

      await this.commitValidatedSession(input.newSessionId, state);
      return state.record;
    } catch (err) {
      state.suppressClosedHook = true;
      await this.terminateChildProcess(state);
      throw err;
    }
  }

  private async applySessionModeIfSupported(
    state: ActiveAcpSession,
    sessionRes: NewSessionResponse,
    latestConfigOptions?: NewSessionResponse["configOptions"],
  ): Promise<void> {
    if (state.permissionPolicy !== "full-auto" && state.permissionPolicy !== "auto-edit") {
      return;
    }
    const configOptions = latestConfigOptions ?? sessionRes.configOptions;
    const modeOption = configOptions?.find(
      (opt) => (opt.category === "mode" || opt.id === "mode") && opt.type === "select",
    );
    if (!modeOption || modeOption.type !== "select") return;
    const flatOptions = modeOption.options.flatMap((entry) =>
      "options" in entry ? entry.options : [entry],
    );
    const preferred =
      state.permissionPolicy === "full-auto"
        ? ["bypass", "yolo", "full-auto", "accept-edits", "auto-edit"]
        : ["accept-edits", "auto-edit"];
    const matched = preferred
      .map((val) => flatOptions.find((o) => o.value.toLowerCase() === val))
      .find((o) => o !== undefined);
    if (matched) {
      await state.connection.agent
        .request(methods.agent.session.setConfigOption, {
          sessionId: sessionRes.sessionId,
          configId: modeOption.id,
          value: matched.value,
        })
        .catch(() => {});
    }
  }

  private async applySessionModelIfSupported(
    state: ActiveAcpSession,
    sessionRes: NewSessionResponse & {
      models?: { availableModels?: Array<{ modelId?: string }> };
    },
    target: ModelTarget,
  ): Promise<NewSessionResponse["configOptions"] | undefined> {
    const rawModelId = target.modelId?.trim();
    const providerId = target.providerId?.trim() || this.profile.id;
    let activeConfigOptions = sessionRes.configOptions ?? [];

    const extractReturnedOptions = (
      response: unknown,
    ): NewSessionResponse["configOptions"] | undefined => {
      if (typeof response !== "object" || response === null) return undefined;
      const candidate = (response as { configOptions?: unknown }).configOptions;
      return Array.isArray(candidate)
        ? (candidate as NewSessionResponse["configOptions"])
        : undefined;
    };

    const applyConfigOption = async (configId: string, value: string): Promise<void> => {
      const response = await state.connection.agent.request(
        methods.agent.session.setConfigOption,
        {
          sessionId: sessionRes.sessionId,
          configId,
          value,
        },
      );
      const refreshed = extractReturnedOptions(response);
      if (refreshed) {
        activeConfigOptions = refreshed;
      }
    };

    const normProviderAlias = (p: string): string => {
      const s = p.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      if (s === "kimi" || s === "kimi-code") return "kimi-code";
      if (s === "minimax" || s === "minimax-mplan") return "minimax";
      return s;
    };

    const suffixEffortMatch = rawModelId ? /-(low|medium|high|xhigh|max)$/i.exec(rawModelId) : null;
    const baseWithoutHyphenEffort =
      suffixEffortMatch && suffixEffortMatch.index > 0 && rawModelId
        ? rawModelId.slice(0, suffixEffortMatch.index)
        : undefined;
    const explicitThinkingRequested =
      target.thinking?.mode === "effort" || target.thinking?.mode === "none";
    const desiredEffort: string | undefined =
      target.thinking?.mode === "none"
        ? "off"
        : target.thinking?.effort ?? suffixEffortMatch?.[1]?.toLowerCase();

    let appliedExactModel = false;

    if (rawModelId && rawModelId.toLowerCase() !== "default") {
      const modelOption = activeConfigOptions.find(
        (opt) => (opt.category === "model" || opt.id === "model") && opt.type === "select",
      );
      let appliedModel = false;

      if (modelOption && modelOption.type === "select") {
        const flatOptions = modelOption.options.flatMap((entry) =>
          "options" in entry ? entry.options : [entry],
        );

        const findConfigMatch = (candidateModel: string): string | undefined => {
          // 1. Exact value match (`modelId` or `providerId/modelId`)
          const direct = flatOptions.find(
            (o) =>
              o.value === candidateModel || o.value === `${providerId}/${candidateModel}`,
          );
          if (direct) return direct.value;

          // 2. JSON 2-tuple (`["providerId","modelId"]`, used by DSH ACP)
          const parsedTuples: Array<{ raw: string; prov: string; mod: string }> = [];
          for (const opt of flatOptions) {
            if (!opt.value.startsWith("[")) continue;
            try {
              const parsed = JSON.parse(opt.value) as unknown;
              if (
                Array.isArray(parsed) &&
                parsed.length >= 2 &&
                typeof parsed[0] === "string" &&
                typeof parsed[1] === "string"
              ) {
                parsedTuples.push({ raw: opt.value, prov: parsed[0], mod: parsed[1] });
              }
            } catch {
              // Ignore non-JSON option strings.
            }
          }

          if (parsedTuples.length > 0) {
            const exactTuple = parsedTuples.find(
              (t) =>
                (t.prov === providerId ||
                  normProviderAlias(t.prov) === normProviderAlias(providerId)) &&
                t.mod === candidateModel,
            );
            if (exactTuple) return exactTuple.raw;

            const joinedTuple = parsedTuples.find(
              (t) => `${t.prov}/${t.mod}` === candidateModel,
            );
            if (joinedTuple) return joinedTuple.raw;

            const byModelOnly = parsedTuples.filter((t) => t.mod === candidateModel);
            if (byModelOnly.length === 1) return byModelOnly[0]!.raw;
          }

          return undefined;
        };

        const exactOptVal = findConfigMatch(rawModelId);
        if (exactOptVal) {
          if (modelOption.currentValue !== exactOptVal) {
            await applyConfigOption(modelOption.id, exactOptVal);
          }
          appliedModel = true;
          appliedExactModel = true;
        } else if (sessionRes.models?.availableModels?.some((m) => m.modelId === rawModelId)) {
          const setModelRes = await state.connection.agent.request("session/set_model", {
            sessionId: sessionRes.sessionId,
            modelId: rawModelId,
          });
          const refreshed = extractReturnedOptions(setModelRes);
          if (refreshed) {
            activeConfigOptions = refreshed;
          }
          appliedModel = true;
          appliedExactModel = true;
        } else if (baseWithoutHyphenEffort) {
          const baseOptVal = findConfigMatch(baseWithoutHyphenEffort);
          if (baseOptVal) {
            await applyConfigOption(modelOption.id, baseOptVal);
            appliedModel = true;
          }
        }
      }

      if (
        !appliedModel &&
        sessionRes.models?.availableModels?.some((m) => m.modelId === rawModelId)
      ) {
        const setModelRes = await state.connection.agent.request("session/set_model", {
          sessionId: sessionRes.sessionId,
          modelId: rawModelId,
        });
        const refreshed = extractReturnedOptions(setModelRes);
        if (refreshed) {
          activeConfigOptions = refreshed;
        }
        appliedExactModel = true;
      }
    }

    if (desiredEffort) {
      // Inspect `activeConfigOptions` refreshed from the model switch, never stale `sessionRes.configOptions`.
      const thoughtOption = activeConfigOptions.find(
        (opt) =>
          (opt.category === "thought_level" ||
            opt.id === "thought_level" ||
            opt.id === "reasoning_effort") &&
          opt.type === "select",
      );
      const flatThought =
        thoughtOption && thoughtOption.type === "select"
          ? thoughtOption.options.flatMap((entry) => ("options" in entry ? entry.options : [entry]))
          : [];
      const byValueLower = new Map(flatThought.map((o) => [o.value.toLowerCase(), o.value]));
      const lookupCandidates =
        desiredEffort === "off" ? ["off", "none", "disabled"] : [desiredEffort];
      const matchedEffort = lookupCandidates
        .map((c) => byValueLower.get(c))
        .find((v) => v !== undefined);

      if (thoughtOption && matchedEffort) {
        await applyConfigOption(thoughtOption.id, matchedEffort);
      } else if (explicitThinkingRequested || (thoughtOption !== undefined && !appliedExactModel)) {
        const modelLabel = `${providerId}/${rawModelId ?? "default"}`;
        if (!thoughtOption) {
          throw new Error(
            `Model "${modelLabel}" does not support configurable reasoning effort in harness "${this.profile.id}" (requested "${desiredEffort}")`,
          );
        }
        const supported = flatThought
          .map((o) => o.value)
          .filter((v) => v.toLowerCase() !== "default");
        throw new Error(
          `Model "${modelLabel}" does not support reasoning effort "${desiredEffort}". Supported levels: ${supported.join(", ") || "none"}`,
        );
      }
    }

    return activeConfigOptions;
  }

  /**
   * Proactively re-syncs the requested model on a resumed ACP session even when
   * `session/load` or `session/resume` omitted `configOptions` / `models` metadata
   * (e.g., Antigravity sessions carrying a stale `MODEL_PLACEHOLDER_*` key after
   * account switch or process restart).
   */
  private async resyncSessionModelDirect(
    state: ActiveAcpSession,
    target: ModelTarget,
    timeoutMs = 2_500,
  ): Promise<NewSessionResponse["configOptions"] | undefined> {
    const rawModelId = target.modelId?.trim();
    if (!rawModelId || rawModelId.toLowerCase() === "default" || !state.nativeSessionId) {
      return undefined;
    }
    const providerId = target.providerId?.trim() || this.profile.id;
    const extractReturnedOptions = (
      response: unknown,
    ): NewSessionResponse["configOptions"] | undefined => {
      if (typeof response !== "object" || response === null) return undefined;
      const candidate = (response as { configOptions?: unknown }).configOptions;
      return Array.isArray(candidate)
        ? (candidate as NewSessionResponse["configOptions"])
        : undefined;
    };

    const requestBounded = async (
      method: string,
      params: Record<string, unknown>,
    ): Promise<{ ok: true; value: unknown } | { ok: false; timedOut: boolean }> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutSentinel = Symbol("timeout");
      try {
        const result = await Promise.race([
          state.connection.agent.request(method, params),
          new Promise<typeof timeoutSentinel>((resolveTimeout) => {
            timer = setTimeout(() => resolveTimeout(timeoutSentinel), timeoutMs);
          }),
        ]);
        if (result === timeoutSentinel) {
          return { ok: false, timedOut: true };
        }
        return { ok: true, value: result };
      } catch {
        return { ok: false, timedOut: false };
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    const cachedMatch = this.cachedNativeModels.find(
      (m) =>
        m.modelId === rawModelId ||
        m.modelId === `${providerId}/${rawModelId}` ||
        (m.providerId === providerId && m.modelId === rawModelId),
    );
    const preferredValue = cachedMatch?.modelId ?? rawModelId;
    const candidateValues = [...new Set([preferredValue, rawModelId])];

    for (const candidate of candidateValues) {
      const res = await requestBounded(methods.agent.session.setConfigOption, {
        sessionId: state.nativeSessionId,
        configId: "model",
        value: candidate,
      });
      if (res.ok) {
        const refreshed = extractReturnedOptions(res.value);
        if (refreshed && refreshed.length > 0) {
          return await this.applySessionModelIfSupported(
            state,
            { sessionId: state.nativeSessionId, configOptions: refreshed },
            target,
          );
        }
        return refreshed;
      }
      // If the peer silently dropped the unknown RPC without replying, do not compound
      // speculative timeout delays across fallback methods.
      if (res.timedOut) {
        return undefined;
      }
    }

    for (const candidate of candidateValues) {
      const res = await requestBounded("session/set_model", {
        sessionId: state.nativeSessionId,
        modelId: candidate,
      });
      if (res.ok) {
        const refreshed = extractReturnedOptions(res.value);
        if (refreshed && refreshed.length > 0) {
          return await this.applySessionModelIfSupported(
            state,
            { sessionId: state.nativeSessionId, configOptions: refreshed },
            target,
          );
        }
        return refreshed;
      }
      if (res.timedOut) {
        return undefined;
      }
    }
    return undefined;
  }

  private handleSessionUpdate(state: ActiveAcpSession, params: SessionNotification): void {
    if (state.suppressSessionUpdates) return;
    const turn = state.activeTurn;
    if (!turn) return;
    const rawUpdate = params.update as unknown as Record<string, unknown>;
    const kind = String(rawUpdate.sessionUpdate ?? rawUpdate.type ?? "");

    if (kind === "agent_message_chunk" || kind === "agent_message") {
      const msgId =
        typeof rawUpdate.messageId === "string" && rawUpdate.messageId.length > 0
          ? rawUpdate.messageId
          : undefined;
      if (
        msgId &&
        turn.lastMessageId !== undefined &&
        msgId !== turn.lastMessageId &&
        turn.lastUsageEpoch === turn.stepEpoch
      ) {
        turn.stepEpoch += 1;
      }
      if (msgId) turn.lastMessageId = msgId;
      const delta = extractAcpContentText(rawUpdate.content ?? rawUpdate.text ?? rawUpdate.delta);
      if (delta) {
        turn.text += delta;
        turn.onEvent?.({ kind: "token", data: { delta } });
      }
      return;
    }

    if (kind === "agent_thought_chunk" || kind === "agent_thought") {
      const msgId =
        typeof rawUpdate.messageId === "string" && rawUpdate.messageId.length > 0
          ? rawUpdate.messageId
          : undefined;
      if (
        msgId &&
        turn.lastMessageId !== undefined &&
        msgId !== turn.lastMessageId &&
        turn.lastUsageEpoch === turn.stepEpoch
      ) {
        turn.stepEpoch += 1;
      }
      if (msgId) turn.lastMessageId = msgId;
      const delta = extractAcpContentText(rawUpdate.content ?? rawUpdate.text ?? rawUpdate.delta);
      if (delta) {
        if ((msgId && turn.lastReasoningMessageId !== msgId) || turn.lastReasoningResetPending) {
          turn.lastReasoningMessageId = msgId;
          turn.lastReasoningResetPending = false;
          turn.lastReasoning = delta;
        } else {
          turn.lastReasoning += delta;
        }
        turn.onEvent?.({ kind: "reasoning", data: { delta } });
      }
      return;
    }

    if (kind === "tool_call") {
      const callId = String(rawUpdate.toolCallId ?? rawUpdate.id ?? "");
      const toolName = String(rawUpdate.title ?? rawUpdate.name ?? rawUpdate.toolName ?? rawUpdate.kind ?? "tool");
      const rawArgs = rawUpdate.rawInput ?? rawUpdate.arguments ?? rawUpdate.input;
      const target = extractToolTarget(rawArgs) ?? extractToolTarget(rawUpdate);
      turn.toolCallCount += 1;
      if (callId) {
        turn.toolNames.set(callId, toolName);
        turn.toolStartedAt.set(callId, Date.now());
      }
      turn.onEvent?.({
        kind: "tool_start",
        data: {
          toolCallId: callId,
          toolName,
          ...(typeof rawUpdate.title === "string" ? { title: rawUpdate.title } : {}),
          ...(typeof rawUpdate.kind === "string" ? { toolKind: rawUpdate.kind } : {}),
          ...(target ? { target } : {}),
          ...(rawArgs !== undefined ? { arguments: rawArgs } : {}),
        },
      });
      return;
    }

    if (kind === "tool_call_update") {
      const callId = String(rawUpdate.toolCallId ?? rawUpdate.id ?? "");
      const status = String(rawUpdate.status ?? "");
      if (status === "completed" || status === "failed" || status === "error") {
        turn.lastReasoningResetPending = true;
        if (turn.lastUsageEpoch === turn.stepEpoch) {
          turn.stepEpoch += 1;
        }
        const toolName =
          (callId ? turn.toolNames.get(callId) : undefined) ??
          String(rawUpdate.title ?? rawUpdate.name ?? rawUpdate.toolName ?? "tool");
        const startedAt = callId ? turn.toolStartedAt.get(callId) : undefined;
        if (callId) turn.toolStartedAt.delete(callId);
        const durationMs = startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : undefined;
        const ok = status === "completed";
        const output = ok
          ? extractToolOutputPreview(
              rawUpdate.rawOutput ?? rawUpdate.content ?? rawUpdate.output ?? rawUpdate.result,
            )
          : undefined;
        const error = !ok
          ? extractToolOutputPreview(
              rawUpdate.error ?? rawUpdate.rawOutput ?? rawUpdate.content ?? rawUpdate.message,
            ) ?? "Tool execution failed"
          : undefined;
        turn.onEvent?.({
          kind: "tool_end",
          data: {
            toolCallId: callId,
            toolName,
            ok,
            ...(output ? { output } : {}),
            ...(error ? { error } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
          },
        });
      }
      return;
    }

    if (kind === "usage_update") {
      const structured = normalizeTokenUsage(
        rawUpdate.usage ?? (rawUpdate._meta as Record<string, unknown> | undefined)?.usage,
      );
      if (structured) {
        if (turn.lastUsageEpoch !== turn.stepEpoch) {
          turn.lastUsageEpoch = turn.stepEpoch;
          turn.stepCount += 1;
        } else if (turn.currentStepStructured) {
          turn.structuredUsageSum = addStructuredUsage(
            turn.structuredUsageSum,
            turn.currentStepStructured,
            -1,
          );
        }
        turn.currentStepStructured = structured;
        turn.structuredUsageSum = addStructuredUsage(turn.structuredUsageSum, structured, 1);
        turn.hasStructuredUsage = true;
        turn.onEvent?.({
          kind: "usage",
          data: {
            ...turn.structuredUsageSum,
            modelRequestCount: turn.stepCount,
            source: "provider",
          },
        });
        return;
      }

      const used =
        typeof rawUpdate.used === "number" && Number.isFinite(rawUpdate.used) && rawUpdate.used >= 0
          ? Math.round(rawUpdate.used)
          : undefined;
      if (used !== undefined) {
        const size =
          typeof rawUpdate.size === "number" && Number.isFinite(rawUpdate.size) && rawUpdate.size > 0
            ? Math.round(rawUpdate.size)
            : undefined;
        if (turn.lastUsageEpoch !== turn.stepEpoch) {
          turn.lastUsageEpoch = turn.stepEpoch;
          turn.stepCount += 1;
          turn.currentStepUsed = used;
          turn.stepUsedSum += used;
        } else {
          turn.stepUsedSum = Math.max(0, turn.stepUsedSum - turn.currentStepUsed + used);
          turn.currentStepUsed = used;
        }
        if (turn.gatewayRequestCount > 0 && turn.gatewayUsageSum) {
          turn.onEvent?.({
            kind: "usage",
            data: {
              ...turn.gatewayUsageSum,
              contextUsed: used,
              ...(size !== undefined ? { contextSize: size } : {}),
              modelRequestCount: Math.max(turn.stepCount, turn.gatewayRequestCount),
              source: "provider",
            },
          });
        } else {
          turn.onEvent?.({
            kind: "usage",
            data: {
              inputTokens: turn.stepUsedSum,
              outputTokens: 0,
              totalTokens: turn.stepUsedSum,
              contextUsed: used,
              ...(size !== undefined ? { contextSize: size } : {}),
              modelRequestCount: turn.stepCount,
              source: "context_estimate",
            },
          });
        }
      }
    }
  }

  private async sendTurnImpl(
    input: SendTurnInput,
    onEvent?: (event: RuntimeEvent) => void,
  ): Promise<TurnOutcome> {
    const initialState = this.sessions.get(input.sessionId);
    if (!initialState) {
      const errInfo = classifyRuntimeError(`Unknown ACP session "${input.sessionId}"`);
      return {
        status: "failed",
        text: "",
        error: errInfo.message,
        errorClass: errInfo.kind,
        runtimeError: errInfo,
      };
    }
    if (initialState.closed) {
      const errInfo = classifyRuntimeError(`ACP session "${input.sessionId}" is closed`);
      return {
        status: "failed",
        text: "",
        error: errInfo.message,
        errorClass: errInfo.kind,
        runtimeError: errInfo,
      };
    }

    let activeState = initialState;

    if (input.signal?.aborted) {
      const errInfo = classifyRuntimeError("Turn aborted before dispatch", true);
      activeState.record = { ...activeState.record, status: "cancelled", updatedAt: Date.now() };
      return {
        status: "cancelled",
        text: "",
        error: errInfo.message,
        errorClass: errInfo.kind,
        runtimeError: errInfo,
      };
    }

    activeState.record = { ...activeState.record, status: "running", updatedAt: Date.now() };
    const turnState: NonNullable<ActiveAcpSession["activeTurn"]> = {
      text: "",
      lastReasoning: "",
      toolCallCount: 0,
      onEvent,
      toolNames: new Map(),
      toolStartedAt: new Map(),
      stepEpoch: 0,
      lastUsageEpoch: -1,
      stepCount: 0,
      currentStepUsed: 0,
      stepUsedSum: 0,
      hasStructuredUsage: false,
      gatewayRequestCount: 0,
    };
    activeState.activeTurn = turnState;

    const unsubscribeGatewayTelemetry =
      this.gateway?.subscribeSessionTelemetry(input.sessionId, {
        onActivity: (evt) => {
          const phase =
            evt.phase === "first_byte" || evt.phase === "streaming" ? "llm_streaming" : evt.phase;
          turnState.onEvent?.({
            kind: "status",
            data: {
              phase,
              source: "gateway",
              providerId: evt.providerId,
              modelId: evt.modelId,
              ...(evt.bytesReceived !== undefined ? { bytesReceived: evt.bytesReceived } : {}),
            },
          });
        },
        onUsage: (evt) => {
          turnState.gatewayRequestCount += 1;
          turnState.gatewayUsageSum = addStructuredUsage(turnState.gatewayUsageSum, evt.usage, 1);
          turnState.onEvent?.({
            kind: "usage",
            data: {
              ...turnState.gatewayUsageSum,
              modelRequestCount: Math.max(turnState.gatewayRequestCount, turnState.stepCount),
              source: "provider",
            },
          });
        },
      }) ?? (() => {});

    let promptDispatched = false;
    const onAbort = () => {
      if (!promptDispatched || activeState.closed || !activeState.nativeSessionId) return;
      void activeState.connection.agent
        .notify(methods.agent.session.cancel, { sessionId: activeState.nativeSessionId })
        .catch(() => {});
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const buildPromptBlocks = (
        curState: ActiveAcpSession,
      ): Array<{ type: "text"; text: string } | { type: "image"; mimeType: string; data: string }> => {
        const promptParts: string[] = [];
        if (
          !curState.firstTurnSent &&
          !curState.systemPromptInjectedNatively &&
          curState.systemPrompt?.trim()
        ) {
          promptParts.push(curState.systemPrompt.trim());
        }
        promptParts.push(input.prompt);
        if (input.outputSchema && !input.prompt.includes(TYPED_ASK_SCHEMA_EPILOGUE_MARKER)) {
          promptParts.push(
            buildTypedAskSchemaEpilogue(input.outputSchema as Record<string, unknown>),
          );
        }
        const built: Array<
          { type: "text"; text: string } | { type: "image"; mimeType: string; data: string }
        > = [{ type: "text", text: buildTurnPromptWithFiles(promptParts, input.files) }];
        for (const img of input.images ?? []) {
          built.push({ type: "image", mimeType: img.mimeType, data: img.base64Data });
        }
        return built;
      };

      const resetTurnBuffer = () => {
        turnState.text = "";
        turnState.lastReasoning = "";
        turnState.lastReasoningMessageId = undefined;
        turnState.lastReasoningResetPending = false;
        turnState.toolCallCount = 0;
        turnState.lastMessageId = undefined;
        turnState.toolNames.clear();
        turnState.toolStartedAt.clear();
      };

      let blocks = buildPromptBlocks(activeState);
      activeState.firstTurnSent = true;

      promptDispatched = true;
      type PromptRpcResponse = {
        stopReason?: string;
        usage?: {
          inputTokens?: number;
          outputTokens?: number;
          input_tokens?: number;
          output_tokens?: number;
        };
        _meta?: {
          usage?: {
            inputTokens?: number;
            outputTokens?: number;
            input_tokens?: number;
            output_tokens?: number;
          };
        };
        text?: string;
      };

      const dispatchPrompt = async (): Promise<PromptRpcResponse> =>
        (await activeState.connection.agent.request(methods.agent.session.prompt, {
          sessionId: activeState.nativeSessionId,
          prompt: blocks,
        })) as PromptRpcResponse;

      let res = await dispatchPrompt();

      const detectMergedBanner = (
        streamText: string,
        finalRespText: string,
      ): ReturnType<typeof detectProviderErrorBannerInText> => {
        // Inspect BOTH the final RPC response text AND accumulated stream text unconditionally
        // before any JSON extraction (regardless of `toolCallCount`).
        return (
          detectProviderErrorBannerInText(finalRespText) ??
          detectProviderErrorBannerInText(streamText)
        );
      };

      let finalRespText = typeof res.text === "string" ? res.text : "";
      let rawText = turnState.text || finalRespText;
      let toolCallCount = turnState.toolCallCount;
      let bannerErr =
        res.stopReason !== "cancelled" && !input.signal?.aborted
          ? detectMergedBanner(turnState.text, finalRespText)
          : undefined;
      let rebuildTerminalErr: ReturnType<typeof classifyRuntimeError> | undefined;

      // Fast path: single bounded in-place model re-sync when a healthy process holds a
      // stale native model key (e.g., Antigravity's `MODEL_PLACEHOLDER_*` after account switch).
      if (
        bannerErr &&
        toolCallCount === 0 &&
        !activeState.modelResyncAttempted &&
        isExecutorInitFailureBanner(bannerErr.message) &&
        activeState.record.modelTarget.modelId.toLowerCase() !== "default"
      ) {
        activeState.modelResyncAttempted = true;
        await this.resyncSessionModelDirect(activeState, activeState.record.modelTarget, 2_500);
        if (!input.signal?.aborted) {
          resetTurnBuffer();
          res = await dispatchPrompt();
          finalRespText = typeof res.text === "string" ? res.text : "";
          rawText = turnState.text || finalRespText;
          toolCallCount = turnState.toolCallCount;
          bannerErr =
            res.stopReason !== "cancelled" && !input.signal?.aborted
              ? detectMergedBanner(turnState.text, finalRespText)
              : undefined;
        }
      }

      // Root recovery path: when an ACP child process itself initialized with an empty model
      // registry (e.g. Antigravity `loadCodeAssist: EOF` -> `plan model not specified` /
      // `unknown model key`), in-place re-sync cannot populate models inside that broken process.
      // Tear down the crippled child process, wait with backoff, rebuild a fresh process, and retry.
      if (
        bannerErr &&
        toolCallCount === 0 &&
        isExecutorInitFailureBanner(bannerErr.message) &&
        !input.signal?.aborted
      ) {
        let currentPinnedInstanceId = activeState.runtimeInstanceId;
        let pinnedInstanceAlive = true;
        for (
          let rebuildAttempt = 0;
          rebuildAttempt < this.coldStartRetryDelaysMs.length &&
          bannerErr &&
          toolCallCount === 0 &&
          isExecutorInitFailureBanner(bannerErr.message) &&
          !input.signal?.aborted;
          rebuildAttempt += 1
        ) {
          const delayMs = this.coldStartRetryDelaysMs[rebuildAttempt] ?? 1_500;
          turnState.onEvent?.({
            kind: "status",
            data: {
              phase: "rebuilding_session",
              attempt: rebuildAttempt + 1,
              maxAttempts: this.coldStartRetryDelaysMs.length,
              reason: "executor_init_failed",
            },
          });
          const waited = await sleepWithAbortSignal(delayMs, input.signal);
          if (!waited || input.signal?.aborted) break;

          const prevSpawnInput = activeState.spawnInput;
          const prevResumeInput = activeState.resumeInput;
          const prevWasResumed = activeState.wasResumed;
          const prevCompletedTurns = activeState.completedTurns;
          const prevNativeSessionId = activeState.nativeSessionId;
          const prevCwd = activeState.cwdRoot;
          const prevModelTarget = activeState.record.modelTarget;
          const prevPermission = activeState.permission;
          const prevPermissionPolicy = activeState.permissionPolicy;
          const prevParentSessionId = activeState.record.parentSessionId;
          const prevRole = activeState.record.role;
          const prevNativeUnrestricted = activeState.nativeUnrestricted;

          if (pinnedInstanceAlive) {
            activeState.activeTurn = undefined;
            activeState.suppressClosedHook = true;
            await this.terminateSession(input.sessionId);
            pinnedInstanceAlive = false;
          }

          let rebuiltRecord: SessionRecord | undefined;
          try {
            if ((prevWasResumed || prevCompletedTurns > 0) && prevNativeSessionId) {
              const resumeReq: ResumeSessionInput = prevResumeInput ?? {
                sessionId: input.sessionId,
                nativeSessionId: prevNativeSessionId,
                cwd: prevCwd,
                modelTarget: prevModelTarget,
                permission: prevPermission,
                permissionPolicy: prevPermissionPolicy,
                ...(prevParentSessionId ? { parentSessionId: prevParentSessionId } : {}),
                ...(prevRole ? { role: prevRole } : {}),
                ...(prevNativeUnrestricted ? { nativeUnrestricted: true } : {}),
              };
              try {
                rebuiltRecord = await this.resumeSessionImpl(resumeReq, {
                  replaceInstanceId: currentPinnedInstanceId,
                });
              } catch (resumeErr) {
                const classifiedResumeErr = classifyRuntimeError(resumeErr);
                const errCode = (resumeErr as { code?: string } | undefined)?.code;
                if (
                  errCode !== "runtime_instance_rejected" &&
                  prevCompletedTurns === 0 &&
                  prevSpawnInput &&
                  !prevWasResumed &&
                  classifiedResumeErr.kind !== "session_not_found"
                ) {
                  rebuiltRecord = await this.spawnSessionImpl(prevSpawnInput, {
                    replaceInstanceId: currentPinnedInstanceId,
                  });
                } else {
                  throw resumeErr;
                }
              }
            } else if (prevSpawnInput) {
              rebuiltRecord = await this.spawnSessionImpl(prevSpawnInput, {
                replaceInstanceId: currentPinnedInstanceId,
              });
            }
          } catch (rebuildErr) {
            const errCode = (rebuildErr as { code?: string } | undefined)?.code;
            const classifiedRebuild = classifyRuntimeError(rebuildErr);
            if (errCode === "runtime_instance_rejected") {
              rebuildTerminalErr = classifiedRebuild;
              break;
            }
            // Never swallow authoritative session_not_found / auth / usage_limit / content_blocked
            // errors behind the older executor banner!
            if (
              classifiedRebuild.kind === "session_not_found" ||
              classifiedRebuild.kind === "auth" ||
              classifiedRebuild.kind === "usage_limit" ||
              classifiedRebuild.kind === "content_blocked"
            ) {
              rebuildTerminalErr = classifiedRebuild;
              break;
            }
            if (rebuildAttempt + 1 < this.coldStartRetryDelaysMs.length) {
              continue;
            }
            break;
          }

          if (!rebuiltRecord) break;
          const rebuiltState = this.sessions.get(input.sessionId);
          if (!rebuiltState || rebuiltState.closed) break;

          currentPinnedInstanceId = rebuiltState.runtimeInstanceId;
          pinnedInstanceAlive = true;
          rebuiltState.completedTurns = prevCompletedTurns;
          rebuiltState.spawnInput = rebuiltState.spawnInput ?? prevSpawnInput;
          rebuiltState.resumeInput = rebuiltState.resumeInput ?? prevResumeInput;
          rebuiltState.record = { ...rebuiltState.record, status: "running", updatedAt: Date.now() };
          rebuiltState.activeTurn = turnState;
          activeState = rebuiltState;

          if (input.signal?.aborted) break;
          resetTurnBuffer();
          blocks = buildPromptBlocks(activeState);
          activeState.firstTurnSent = true;
          res = await dispatchPrompt();
          finalRespText = typeof res.text === "string" ? res.text : "";
          rawText = turnState.text || finalRespText;
          toolCallCount = turnState.toolCallCount;
          bannerErr =
            res.stopReason !== "cancelled" && !input.signal?.aborted
              ? detectMergedBanner(turnState.text, finalRespText)
              : undefined;
        }

        if (!pinnedInstanceAlive && this.onSessionClosed) {
          try {
            this.onSessionClosed(input.sessionId, currentPinnedInstanceId);
          } catch {
            // Ignore session closed hook errors.
          }
        }
      }

      const lastReasoning = turnState.lastReasoning.trim() || undefined;
      const stopReason = typeof res.stopReason === "string" ? res.stopReason : undefined;
      const usageMeta = res.usage ?? res._meta?.usage;
      const effectiveFailure = rebuildTerminalErr ?? bannerErr;
      const usageOutcome = finalizeAcpTurnUsage(turnState, usageMeta, !effectiveFailure);

      if (res.stopReason === "cancelled" || input.signal?.aborted) {
        const errInfo = classifyRuntimeError("ACP turn cancelled", true);
        activeState.record = { ...activeState.record, status: "cancelled", updatedAt: Date.now() };
        return {
          status: "cancelled",
          text: rawText,
          ...(activeState.nativeSessionId ? { nativeSessionId: activeState.nativeSessionId } : {}),
          ...(lastReasoning ? { lastReasoning } : {}),
          ...(stopReason ? { stopReason } : {}),
          ...(toolCallCount > 0 ? { toolCallCount } : {}),
          errorClass: errInfo.kind,
          runtimeError: errInfo,
          ...usageOutcome,
        };
      }

      if (effectiveFailure) {
        activeState.record = { ...activeState.record, status: "failed", updatedAt: Date.now() };
        return {
          status: "failed",
          text: "",
          ...(activeState.nativeSessionId ? { nativeSessionId: activeState.nativeSessionId } : {}),
          ...(lastReasoning ? { lastReasoning } : {}),
          ...(stopReason ? { stopReason } : {}),
          ...(toolCallCount > 0 ? { toolCallCount } : {}),
          error: effectiveFailure.message.slice(0, 4_096),
          errorClass: effectiveFailure.kind,
          runtimeError: effectiveFailure,
          ...usageOutcome,
        };
      }

      const structuredResult = input.outputSchema ? extractStructuredJson(rawText) : undefined;
      activeState.completedTurns += 1;
      activeState.record = { ...activeState.record, status: "completed", updatedAt: Date.now() };
      return {
        status: "completed",
        text: rawText,
        ...(activeState.nativeSessionId ? { nativeSessionId: activeState.nativeSessionId } : {}),
        ...(lastReasoning ? { lastReasoning } : {}),
        ...(stopReason ? { stopReason } : {}),
        ...(toolCallCount > 0 ? { toolCallCount } : {}),
        ...(structuredResult !== undefined ? { structuredResult } : {}),
        ...usageOutcome,
      };
    } catch (err) {
      const cancelled = Boolean(input.signal?.aborted);
      const errInfo = classifyRuntimeError(err, cancelled);
      const partialUsage = finalizeAcpTurnUsage(turnState, undefined, false);
      const lastReasoning = turnState.lastReasoning.trim() || undefined;
      const toolCallCount = turnState.toolCallCount;
      activeState.record = {
        ...activeState.record,
        status: cancelled ? "cancelled" : "failed",
        updatedAt: Date.now(),
      };
      return {
        status: cancelled ? "cancelled" : "failed",
        text: turnState.text,
        ...(activeState.nativeSessionId ? { nativeSessionId: activeState.nativeSessionId } : {}),
        ...(lastReasoning ? { lastReasoning } : {}),
        ...(toolCallCount > 0 ? { toolCallCount } : {}),
        error: errInfo.message,
        errorClass: errInfo.kind,
        runtimeError: errInfo,
        ...partialUsage,
      };
    } finally {
      unsubscribeGatewayTelemetry();
      input.signal?.removeEventListener("abort", onAbort);
      activeState.activeTurn = undefined;
    }
  }

  private async steerTurnImpl(sessionId: string, prompt: string): Promise<boolean> {
    const state = this.sessions.get(sessionId);
    if (!state || state.closed || !state.nativeSessionId) {
      return false;
    }
    await state.connection.agent.request(methods.agent.session.prompt, {
      sessionId: state.nativeSessionId,
      prompt: [{ type: "text", text: prompt }],
    });
    return true;
  }

  private terminateChildProcess(state: ActiveAcpSession, closeErr?: unknown): Promise<void> {
    return this.processSupervisor.closeState(state, async () => {
      if (state.gatewayToken) {
        this.gateway?.revokeSessionToken(state.gatewayToken);
        state.gatewayToken = undefined;
      }
      if (state.runtimePatchCleanup) {
        try {
          state.runtimePatchCleanup();
        } catch {
          // Ignore runtime patch cleanup errors.
        }
        state.runtimePatchCleanup = undefined;
      }
      if (state.mcpCleanup) {
        try {
          state.mcpCleanup();
        } catch {
          // Ignore MCP token cleanup errors.
        }
        state.mcpCleanup = undefined;
      }
      this.emitSessionClosedOnce(state);
      if (!state.closed) {
        state.closed = true;
        if (state.nativeSessionId && state.child.exitCode === null) {
          void state.connection.agent
            .notify(methods.agent.session.cancel, { sessionId: state.nativeSessionId })
            .catch(() => {});
          if (supportsAcpSessionClose(state.agentCapabilities)) {
            let closeTimer: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                state.connection.agent
                  .request(methods.agent.session.close, { sessionId: state.nativeSessionId })
                  .catch(() => undefined),
                new Promise<void>((resolveTimeout) => {
                  closeTimer = setTimeout(resolveTimeout, 1500);
                }),
              ]);
            } finally {
              if (closeTimer) clearTimeout(closeTimer);
            }
          }
        }
        const wasRunning = state.child.exitCode === null && state.child.signalCode === null;
        try {
          state.connection.close(closeErr);
        } catch {
          // Ignore already closed connection.
        }
        await waitForChildTreeTermination(state.child, 1500, wasRunning);
        return;
      }
      try {
        state.connection.close(closeErr);
      } catch {
        // Ignore already closed connection.
      }
      if (state.child.exitCode === null && state.child.signalCode === null) {
        await waitForChildTreeTermination(state.child, 1500, true);
      }
    });
  }

  async terminateSession(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (state) {
      this.sessions.delete(sessionId);
    }
    await this.processSupervisor.closeSessionTargets(
      sessionId,
      state ? [state] : [],
      (s) => this.terminateChildProcess(s),
    );
  }

  async dispose(): Promise<void> {
    const activeStates = [...this.sessions.values()];
    this.sessions.clear();
    await this.processSupervisor.disposeAll(activeStates, (s) => this.terminateChildProcess(s));
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose();
  }

  private async cancelSessionImpl(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    try {
      await this.processSupervisor.closeSessionTargets(
        sessionId,
        state ? [state] : [],
        (s) => this.terminateChildProcess(s),
      );
    } finally {
      if (state) {
        state.record = { ...state.record, status: "cancelled", updatedAt: Date.now() };
      }
    }
  }
}
