import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { McpServer } from "@agentclientprotocol/sdk";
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
  type RuntimeUserInputQuestion,
  type RuntimeUserInputRequest,
  type SendTurnInput,
  type SessionRecord,
  type SpawnSessionInput,
  type TurnOutcome,
} from "@plexus/protocol";
import type { ProviderRegistryStore } from "../config/providers.js";
import type { ModelGateway } from "../gateway/model-gateway.js";
import { evaluateEditPermission } from "../kernel/path-policy.js";
import { TYPED_ASK_SCHEMA_EPILOGUE_MARKER, buildTypedAskSchemaEpilogue } from "../modes/workflow/prompts.js";
import {
  buildIsolatedChildEnv,
} from "./process-isolation.js";
import { RuntimeProcessSupervisor } from "./process-supervisor.js";
import {
  injectModelGatewayEnv,
  killChildCleanly,
  waitForChildTreeTermination,
  resolveExecutableCommand,
  spawnAcpChild,
  type AcpDriverOptions,
} from "./acp-driver.js";
import { readZCodeConfigModels } from "./model-catalog.js";
import { resolveHarnessSessionIsolation } from "./harness-session-isolation.js";
import { normalizeTokenUsage, type NormalizedTokenUsage } from "./usage.js";
import {
  buildTurnPromptWithFiles,
  extractToolOutputPreview,
  extractToolTarget,
} from "./turn-utils.js";

interface ZCodeWireMessage {
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

interface ZCodeMcpStdioServer {
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
}

interface ActiveTurnWaiter {
  text: string;
  usage?: NormalizedTokenUsage;
  onEvent?: (event: RuntimeEvent) => void;
  toolNames: Map<string, string>;
  toolStartedAt: Map<string, number>;
  resolve: (result: {
    status: "completed" | "failed" | "cancelled";
    text: string;
    usage?: NormalizedTokenUsage;
    error?: string;
  }) => void;
}

interface ActiveZCodeSession {
  readonly runtimeInstanceId: string;
  record: SessionRecord;
  child: ChildProcessWithoutNullStreams;
  nativeSessionId: string;
  cwdRoot: string;
  permission: PermissionCeiling;
  permissionPolicy: PermissionPolicy;
  nativeUnrestricted?: boolean;
  systemPrompt?: string;
  firstTurnSent: boolean;
  subscribed: boolean;
  gatewayToken?: string;
  mcpCleanup?: () => void;
  stderrTail: string[];
  buffer: string;
  nextRequestId: number;
  pendingRequests: Map<
    string,
    {
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }
  >;
  pendingUserInputAborts: Map<string, AbortController>;
  activeTurn?: ActiveTurnWaiter;
  closed: boolean;
  closing?: boolean;
  closingPromise?: Promise<void>;
  boundNotified?: boolean;
  closedNotified: boolean;
  suppressClosedHook?: boolean;
}

function compareSemverDesc(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((n) => Number.parseInt(n, 10));
  const pb = b.split(/[.-]/).map((n) => Number.parseInt(n, 10));
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const na = Number.isFinite(pa[i]) ? pa[i]! : 0;
    const nb = Number.isFinite(pb[i]) ? pb[i]! : 0;
    if (na !== nb) return nb - na;
  }
  return 0;
}

function isUnderProtectedProgramDir(filePath: string): boolean {
  const normalized = resolve(filePath).toLowerCase();
  const roots = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]
    .filter((v): v is string => Boolean(v?.trim()))
    .map((v) => resolve(v).toLowerCase());
  return roots.some((root) => normalized === root || normalized.startsWith(`${root}\\`));
}

function isDirWritable(filePath: string): boolean {
  if (isUnderProtectedProgramDir(filePath)) return false;
  try {
    accessSync(dirname(filePath), constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function findLatestActiveZCodeBuiltin(userHome: string): string | undefined {
  const providerRoot = join(userHome, ".zcode", "v2", "runtime", "provider");
  if (!existsSync(providerRoot)) return undefined;

  const osPrefix =
    process.platform === "win32"
      ? "windows"
      : process.platform === "darwin"
        ? "macos"
        : "linux";
  const archSuffix =
    process.arch === "arm64" ? "aarch64" : process.arch === "x64" ? "x86_64" : process.arch;
  const preferredPlatformDir = join(providerRoot, `${osPrefix}-${archSuffix}`);
  const platformDirs = existsSync(preferredPlatformDir)
    ? [preferredPlatformDir]
    : readdirSync(providerRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => join(providerRoot, d.name));

  const candidates: Array<{ version: string; mtimeMs: number; filePath: string }> = [];
  for (const pDir of platformDirs) {
    let verEntries: Array<{ name: string; isDirectory: () => boolean }> = [];
    try {
      verEntries = readdirSync(pDir, { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch {
      continue;
    }
    for (const vDir of verEntries) {
      const vPath = join(pDir, vDir.name);
      let epEntries: Array<{ name: string; isDirectory: () => boolean }> = [];
      try {
        epEntries = readdirSync(vPath, { withFileTypes: true }).filter((d) =>
          d.isDirectory() && d.name.startsWith("endpoint-"),
        );
      } catch {
        continue;
      }
      for (const epDir of epEntries) {
        const candidate = join(vPath, epDir.name, "zcode-builtin.json");
        try {
          if (existsSync(candidate) && statSync(candidate).isFile() && isDirWritable(candidate)) {
            candidates.push({
              version: vDir.name,
              mtimeMs: statSync(candidate).mtimeMs,
              filePath: candidate,
            });
          }
        } catch {
          // Skip unreadable entry cleanly.
        }
      }
    }
  }

  if (candidates.length === 0) return undefined;
  candidates.sort((a, b) => compareSemverDesc(a.version, b.version) || b.mtimeMs - a.mtimeMs);
  return candidates[0]!.filePath;
}

/**
 * Pure read-only discovery of ZCode personal + builtin provider config paths
 * (never creates directories or copies files on disk).
 */
export function inspectZCodeProviderConfigPaths(opts: {
  env: NodeJS.ProcessEnv;
  command: string;
  args: readonly string[];
  userHome?: string;
}): {
  looksLikeZCode: boolean;
  personalConfigPath?: string;
  activeBuiltinPath?: string;
  bundledBuiltinPath?: string;
} {
  const userHome = opts.userHome ?? opts.env.HOME ?? opts.env.USERPROFILE ?? homedir();
  const cmdName = basename(opts.command).toLowerCase();
  const looksLikeZCode =
    cmdName.includes("zcode") ||
    opts.args.some((a) => basename(a).toLowerCase().includes("zcode"));

  if (
    !looksLikeZCode &&
    !opts.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE &&
    !opts.env.ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE
  ) {
    return { looksLikeZCode: false };
  }

  let personalConfigPath = opts.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE?.trim() || undefined;
  if (!personalConfigPath) {
    const defaultPersonal = join(userHome, ".zcode", "v2", "provider_config.json");
    if (existsSync(defaultPersonal)) {
      personalConfigPath = defaultPersonal;
    }
  }

  const explicitBuiltin = opts.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE?.trim() || undefined;
  let bundledBuiltinPath = opts.env.ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE?.trim() || undefined;
  if (!bundledBuiltinPath) {
    const siblingBundled = resolve(
      dirname(opts.command),
      "resources",
      "config",
      "provider",
      "zcode-builtin.json",
    );
    if (explicitBuiltin && isUnderProtectedProgramDir(explicitBuiltin) && existsSync(explicitBuiltin)) {
      bundledBuiltinPath = explicitBuiltin;
    } else if (existsSync(siblingBundled)) {
      bundledBuiltinPath = siblingBundled;
    }
  }

  const activeBuiltinPath =
    explicitBuiltin && existsSync(explicitBuiltin) && isDirWritable(explicitBuiltin)
      ? explicitBuiltin
      : findLatestActiveZCodeBuiltin(userHome);

  return {
    looksLikeZCode: true,
    personalConfigPath,
    activeBuiltinPath,
    bundledBuiltinPath,
  };
}

/**
 * Resolves writable builtin + personal provider config paths for `zcode.cjs app-server`
 * without hardcoding installation versions. ZCode creates advisory `.lock` sibling directories
 * when reading `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`, so Program Files paths must never be passed as active.
 */
export function resolveZCodeProviderConfigEnv(opts: {
  env: NodeJS.ProcessEnv;
  command: string;
  args: readonly string[];
  dataDir?: string;
  userHome?: string;
}): NodeJS.ProcessEnv {
  const out = { ...opts.env };
  const userHome = opts.userHome ?? out.HOME ?? out.USERPROFILE ?? homedir();
  const inspected = inspectZCodeProviderConfigPaths(opts);
  if (!inspected.looksLikeZCode) {
    return out;
  }

  if (inspected.personalConfigPath) {
    out.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = inspected.personalConfigPath;
  }
  if (inspected.bundledBuiltinPath) {
    out.ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE = inspected.bundledBuiltinPath;
  }
  if (inspected.activeBuiltinPath) {
    out.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = inspected.activeBuiltinPath;
    return out;
  }

  if (inspected.bundledBuiltinPath && existsSync(inspected.bundledBuiltinPath)) {
    const fallbackDir = join(opts.dataDir ?? join(userHome, ".zcode", "v2"), "zcode-runtime");
    mkdirSync(fallbackDir, { recursive: true });
    const writableCopy = join(fallbackDir, "zcode-builtin.json");
    if (!existsSync(writableCopy)) {
      copyFileSync(inspected.bundledBuiltinPath, writableCopy);
    }
    out.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = writableCopy;
  }

  return out;
}

function slugifyProviderName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

export interface ZCodeModelSelection {
  providerId: string;
  modelId: string;
  options?: { reasoningLevel: string };
}

interface RawZCodeModelRule {
  providerId?: string;
  modelId?: string;
  modelMatch?: string;
  config?: {
    optionSpecs?: {
      reasoningLevel?: {
        values?: unknown;
      };
    };
  };
}

function splitModelReasoningSuffix(rawModelId: string): { modelId: string; requestedLevel?: string } {
  const trimmed = rawModelId.trim();
  const dollarIdx = trimmed.lastIndexOf("$");
  if (dollarIdx <= 0 || dollarIdx === trimmed.length - 1) {
    return { modelId: trimmed };
  }
  return {
    modelId: trimmed.slice(0, dollarIdx).trim(),
    requestedLevel: trimmed.slice(dollarIdx + 1).trim(),
  };
}

function readReasoningValues(rawRule: RawZCodeModelRule | undefined): string[] | undefined {
  const vals = rawRule?.config?.optionSpecs?.reasoningLevel?.values;
  if (!Array.isArray(vals)) return undefined;
  const filtered = vals.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  return filtered.length > 0 ? filtered : undefined;
}

function pickReasoningLevel(
  allowedValues: readonly string[] | undefined,
  requestedLevel?: string,
  targetThinking?: ModelTarget["thinking"],
): string | undefined {
  if (!allowedValues || allowedValues.length === 0) return undefined;
  if (requestedLevel && allowedValues.includes(requestedLevel)) {
    return requestedLevel;
  }
  if (targetThinking) {
    if (targetThinking.mode === "none") {
      const offMatch = ["disabled", "off"].find((c) => allowedValues.includes(c));
      if (offMatch) return offMatch;
    } else if (targetThinking.effort) {
      const exactMatch = allowedValues.find(
        (c) => c.toLowerCase() === targetThinking.effort!.toLowerCase(),
      );
      if (exactMatch) return exactMatch;
      const effortPreferences: Record<string, readonly string[]> = {
        minimal: ["low", "enabled"],
        low: ["low", "enabled"],
        medium: ["medium", "enabled"],
        high: ["high", "enabled", "max"],
        xhigh: ["xhigh", "max", "high", "enabled"],
        max: ["max", "xhigh", "high", "enabled"],
      };
      const prefs = effortPreferences[targetThinking.effort.toLowerCase()];
      const match = prefs?.find((c) => allowedValues.includes(c));
      if (match) return match;
    } else if (targetThinking.mode === "enabled" || targetThinking.mode === "budget") {
      const enabledMatch = ["enabled", "high", "max", "medium"].find((c) =>
        allowedValues.includes(c),
      );
      if (enabledMatch) return enabledMatch;
    }
  }
  return allowedValues[allowedValues.length - 1];
}

export function resolveZCodeModelSelection(
  target: ModelTarget,
  personalConfigPath?: string,
  builtinConfigPath?: string,
): ZCodeModelSelection | undefined {
  const { modelId, requestedLevel } = splitModelReasoningSuffix(target.modelId);
  if (!modelId || modelId.toLowerCase() === "default") {
    return undefined;
  }
  const requestedProvider = target.providerId.trim();
  let resolvedProviderId = requestedProvider;
  let reasoningValues: string[] | undefined;

  if (builtinConfigPath && existsSync(builtinConfigPath)) {
    try {
      const builtinRaw = JSON.parse(readFileSync(builtinConfigPath, "utf8")) as {
        config?: {
          modelConfigRules?: {
            modelRules?: RawZCodeModelRule[];
          };
        };
      };
      const builtinRules = builtinRaw.config?.modelConfigRules?.modelRules ?? [];
      for (const rule of builtinRules) {
        if (!rule.modelMatch) continue;
        try {
          if (new RegExp(`^(?:${rule.modelMatch})$`, "i").test(modelId)) {
            const vals = readReasoningValues(rule);
            if (vals) reasoningValues = vals;
          }
        } catch {
          // Skip invalid regex rule cleanly.
        }
      }
    } catch {
      // Ignore unreadable builtin provider config cleanly.
    }
  }

  if (personalConfigPath && existsSync(personalConfigPath)) {
    try {
      const raw = JSON.parse(readFileSync(personalConfigPath, "utf8")) as {
        config?: {
          providerConfigRules?: {
            providerRules?: Array<{
              providerId?: string;
              providerName?: string;
              config?: { personalModelIds?: string[] };
            }>;
          };
          modelConfigRules?: {
            providerModelRules?: RawZCodeModelRule[];
            manualProviderModelRules?: RawZCodeModelRule[];
          };
        };
      };
      const rules = raw.config?.providerConfigRules?.providerRules ?? [];
      const exact = rules.find((r) => r.providerId === requestedProvider);
      if (exact?.providerId) {
        resolvedProviderId = exact.providerId;
      } else {
        const reqSlug = slugifyProviderName(requestedProvider);
        const byName = rules.find(
          (r) =>
            (r.providerName && slugifyProviderName(r.providerName) === reqSlug) ||
            (r.providerId && slugifyProviderName(r.providerId) === reqSlug),
        );
        if (byName?.providerId) {
          resolvedProviderId = byName.providerId;
        } else {
          const byModel = rules.find((r) => r.config?.personalModelIds?.includes(modelId));
          if (byModel?.providerId) {
            resolvedProviderId = byModel.providerId;
          }
        }
      }

      const personalModelRules = [
        ...(raw.config?.modelConfigRules?.providerModelRules ?? []),
        ...(raw.config?.modelConfigRules?.manualProviderModelRules ?? []),
      ];
      for (const rule of personalModelRules) {
        if (rule.providerId === resolvedProviderId && rule.modelId === modelId) {
          const vals = readReasoningValues(rule);
          if (vals) reasoningValues = vals;
        }
      }
    } catch {
      // Fall through cleanly with explicit target identifiers.
    }
  }

  const reasoningLevel = pickReasoningLevel(reasoningValues, requestedLevel, target.thinking);
  return {
    providerId: resolvedProviderId,
    modelId,
    ...(reasoningLevel ? { options: { reasoningLevel } } : {}),
  };
}

function toZCodeMcpServers(servers: readonly McpServer[]): ZCodeMcpStdioServer[] {
  const out: ZCodeMcpStdioServer[] = [];
  for (const srv of servers) {
    const rec = srv as unknown as {
      name?: string;
      command?: string;
      args?: unknown;
      env?: unknown;
    };
    if (typeof rec.name !== "string" || !rec.name.trim()) continue;
    if (typeof rec.command !== "string" || !rec.command.trim()) continue;
    const args = Array.isArray(rec.args)
      ? rec.args.filter((a): a is string => typeof a === "string")
      : [];
    const env: Array<{ name: string; value: string }> = [];
    if (Array.isArray(rec.env)) {
      for (const item of rec.env) {
        if (
          item &&
          typeof item === "object" &&
          typeof (item as { name?: unknown }).name === "string" &&
          typeof (item as { value?: unknown }).value === "string"
        ) {
          env.push({
            name: (item as { name: string }).name,
            value: (item as { value: string }).value,
          });
        }
      }
    } else if (rec.env && typeof rec.env === "object") {
      for (const [k, v] of Object.entries(rec.env as Record<string, unknown>)) {
        if (typeof v === "string") env.push({ name: k, value: v });
      }
    }
    out.push({ name: rec.name.trim(), command: rec.command.trim(), args, env });
  }
  return out;
}

function writeZCodeMessage(child: ChildProcessWithoutNullStreams, msg: ZCodeWireMessage): void {
  if (!child.stdin.writable) {
    throw new Error("ZCode app-server stdin is not writable");
  }
  child.stdin.write(`${JSON.stringify(msg)}\n`);
}

function requestZCodeRpc(
  state: ActiveZCodeSession,
  method: string,
  params: Record<string, unknown>,
  timeoutMs = 20_000,
  opts?: { allowWhileClosing?: boolean },
): Promise<unknown> {
  if (state.closed || (state.closing && !opts?.allowWhileClosing)) {
    return Promise.reject(new Error(`ZCode session "${state.record.sessionId}" is closed`));
  }
  const id = `plexus-zc-${++state.nextRequestId}`;
  return new Promise((resolveReq, rejectReq) => {
    const timer = setTimeout(() => {
      state.pendingRequests.delete(id);
      rejectReq(new Error(`ZCode RPC "${method}" timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    state.pendingRequests.set(id, { resolve: resolveReq, reject: rejectReq, timer });
    try {
      writeZCodeMessage(state.child, { id, method, params });
    } catch (err) {
      clearTimeout(timer);
      state.pendingRequests.delete(id);
      rejectReq(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

function extractUsageTokens(usage: unknown, tokenCount?: unknown): NormalizedTokenUsage | undefined {
  const normalized = normalizeTokenUsage(usage, { cacheIncludedInInput: true });
  if (normalized) return normalized;
  if (typeof tokenCount === "number" && Number.isFinite(tokenCount) && tokenCount > 0) {
    const rounded = Math.round(tokenCount);
    return { inputTokens: 0, outputTokens: rounded, totalTokens: rounded };
  }
  return undefined;
}

export async function probeZCodeAppServerHarness(
  profile: HarnessProfile,
  opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number; dataDir?: string; harnessStateDir?: string } = {},
): Promise<HarnessProbeResult> {
  const baseEnv = opts.env ?? process.env;
  const resolved = resolveExecutableCommand(profile.command, baseEnv);
  if (!resolved) {
    return {
      ok: false,
      harnessId: profile.id,
      transport: "zcode-app-server",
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
  const env = resolveZCodeProviderConfigEnv({
    env: buildIsolatedChildEnv({
      baseEnv,
      profileEnv: profile.env,
      overrides: isolation.envOverrides,
    }),
    command: resolved,
    args: isolation.args,
    dataDir: opts.dataDir,
  });

  const child = spawnAcpChild(resolved, isolation.args, cwd, env);
  const timeoutMs = opts.timeoutMs ?? 12_000;
  let settled = false;
  let buffer = "";
  let stderr = "";

  return new Promise<HarnessProbeResult>((resolveProbe) => {
    const finish = (res: HarnessProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killChildCleanly(child);
      resolveProbe(res);
    };

    const timer = setTimeout(() => {
      finish({
        ok: false,
        harnessId: profile.id,
        transport: "zcode-app-server",
        commandFound: true,
        error: `Probe timed out after ${timeoutMs}ms${stderr ? `: ${stderr.slice(-300)}` : ""}`,
      });
    }, timeoutMs);

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d: string) => {
      stderr += d;
    });

    child.once("error", (err) => {
      finish({
        ok: false,
        harnessId: profile.id,
        transport: "zcode-app-server",
        commandFound: true,
        error: err.message,
      });
    });

    child.once("close", (code) => {
      finish({
        ok: false,
        harnessId: profile.id,
        transport: "zcode-app-server",
        commandFound: true,
        error: `Exited (code=${code}) before capabilities reply${stderr ? `: ${stderr.slice(-300)}` : ""}`,
      });
    });

    const reqId = "plexus-probe-1";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      let nl = buffer.indexOf("\n");
      while (nl >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf("\n");
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as ZCodeWireMessage;
          if (msg.id === reqId) {
            if (msg.error) {
              finish({
                ok: false,
                harnessId: profile.id,
                transport: "zcode-app-server",
                commandFound: true,
                error: msg.error.message ?? "ZCode probe error",
              });
            } else {
              finish({
                ok: true,
                harnessId: profile.id,
                transport: "zcode-app-server",
                commandFound: true,
                protocolVersion: 1,
                agentInfo: { name: "ZCode App Server" },
              });
            }
            return;
          }
        } catch {
          // Ignore non-JSON lines if emitted during startup.
        }
      }
    });

    try {
      writeZCodeMessage(child, {
        id: reqId,
        method: "runtime/capabilities",
        params: {},
      });
    } catch (err) {
      finish({
        ok: false,
        harnessId: profile.id,
        transport: "zcode-app-server",
        commandFound: true,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}

/**
 * Native runtime adapter speaking ZCode CLI's official `app-server --stdio` NDJSON protocol
 * directly without `"jsonrpc"` envelopes or third-party bridge wrappers.
 */
export class ZCodeAppServerHarnessAdapter implements HarnessAdapter, AsyncDisposable {
  private readonly profile: HarnessProfile;
  private readonly providers: ProviderRegistryStore;
  private readonly gateway: ModelGateway;
  private readonly getGatewayBaseUrl: () => string | undefined;
  private readonly dataDir?: string;
  private readonly harnessStateDir?: string;
  private readonly getMcpServers?: AcpDriverOptions["getMcpServers"];
  private readonly onPermissionRequest?: AcpDriverOptions["onPermissionRequest"];
  private readonly onUserInputRequest?: AcpDriverOptions["onUserInputRequest"];
  private readonly isAcquisitionAuthoritative?: AcpDriverOptions["isAcquisitionAuthoritative"];
  private readonly onRuntimeInstanceBound?: AcpDriverOptions["onRuntimeInstanceBound"];
  private readonly onRuntimeInstanceReplaced?: AcpDriverOptions["onRuntimeInstanceReplaced"];
  private readonly onNativeSessionIdBound?: AcpDriverOptions["onNativeSessionIdBound"];
  private readonly onSessionClosed?: AcpDriverOptions["onSessionClosed"];
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly sessions = new Map<string, ActiveZCodeSession>();
  private readonly processSupervisor = new RuntimeProcessSupervisor<ActiveZCodeSession>();

  readonly runtime: RuntimeDriver;

  constructor(
    options: AcpDriverOptions &
      Required<Pick<AcpDriverOptions, "providers" | "gateway" | "getGatewayBaseUrl">> & {
        dataDir?: string;
      },
  ) {
    this.profile = options.profile;
    this.providers = options.providers;
    this.gateway = options.gateway;
    this.getGatewayBaseUrl = options.getGatewayBaseUrl;
    this.dataDir = options.dataDir;
    this.harnessStateDir =
      options.harnessStateDir ?? (options.dataDir ? join(options.dataDir, "harness-state") : undefined);
    this.getMcpServers = options.getMcpServers;
    this.onPermissionRequest = options.onPermissionRequest;
    this.onUserInputRequest = options.onUserInputRequest;
    this.isAcquisitionAuthoritative = options.isAcquisitionAuthoritative;
    this.onRuntimeInstanceBound = options.onRuntimeInstanceBound;
    this.onRuntimeInstanceReplaced = options.onRuntimeInstanceReplaced;
    this.onNativeSessionIdBound = options.onNativeSessionIdBound;
    this.onSessionClosed = options.onSessionClosed;
    this.baseEnv = options.env ?? process.env;
    (this as unknown as Record<symbol, boolean>)[Symbol.for("plexus.preRpcAcquisitionFenced")] =
      Boolean(options.isAcquisitionAuthoritative);

    this.runtime = {
      harnessId: this.profile.id,
      tier: "L1",
      isAvailable: async () => this.isAvailableImpl(),
      ownsModel: (target) => this.ownsModelImpl(target),
      listModels: async () => this.listModelsImpl(),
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

  private listModelsImpl(): RuntimeCatalogModel[] {
    const resolvedCmd = resolveExecutableCommand(this.profile.command, this.baseEnv) ?? this.profile.command;
    const inspected = inspectZCodeProviderConfigPaths({
      env: { ...this.baseEnv, ...(this.profile.env ?? {}) },
      command: resolvedCmd,
      args: this.profile.args,
    });
    return readZCodeConfigModels(this.profile.id, {
      personalConfigPath: inspected.personalConfigPath,
      builtinConfigPath: inspected.activeBuiltinPath ?? inspected.bundledBuiltinPath,
    });
  }

  private ownsModelImpl(target: ModelTarget): boolean {
    if (!this.profile.enabled) return false;
    if (target.harnessId === this.profile.id || target.providerId === this.profile.id) {
      return true;
    }
    if (this.profile.defaultForExternalModels) {
      return this.providers.get(target.providerId) !== undefined;
    }
    return false;
  }

  private async handlePermissionRequest(
    state: ActiveZCodeSession,
    params: Record<string, unknown>,
  ): Promise<{ decision: "allow" | "deny"; reason?: string }> {
    const policy = state.permissionPolicy;
    if (state.nativeUnrestricted) {
      if (!this.onPermissionRequest) {
        return { decision: "allow", reason: "Native unrestricted group member" };
      }
    } else if (policy === "read-only" || state.permission === "read-only") {
      return { decision: "deny", reason: "Denied under read-only permission policy" };
    } else if (policy === "full-auto") {
      return { decision: "allow", reason: "Approved under full-auto permission policy" };
    }

    const toolName = typeof params.toolName === "string" ? params.toolName : "tool";
    const inputObj =
      params.input && typeof params.input === "object"
        ? (params.input as Record<string, unknown>)
        : {};
    const lowerTool = toolName.toLowerCase();
    const looksLikeEdit =
      lowerTool.includes("edit") || lowerTool.includes("write") || lowerTool.includes("patch");

    if (!state.nativeUnrestricted && policy === "auto-edit" && looksLikeEdit) {
      const verdict = evaluateEditPermission({
        cwdRoot: state.cwdRoot,
        permissionCeiling: state.permission,
        toolCall: { kind: "edit", rawInput: inputObj },
      });
      if (verdict === "allow") {
        return { decision: "allow", reason: "Workspace edit auto-approved" };
      }
      if (verdict === "deny") {
        return { decision: "deny", reason: "Edit denied by workspace path and permission policy" };
      }
    }

    if (this.onPermissionRequest) {
      const reqId =
        typeof params.requestId === "string" && params.requestId
          ? params.requestId
          : `zc_perm_${Date.now()}`;
      const rawOptions = Array.isArray(params.options) ? params.options : [];
      const mappedOptions = rawOptions
        .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === "object"))
        .map((o) => ({
          optionId: String(o.optionId ?? "allow_once"),
          name: String(o.name ?? "Allow once"),
          kind: String(o.kind ?? "allow_once"),
        }));
      const options =
        mappedOptions.length > 0
          ? mappedOptions
          : [
              { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
              { optionId: "deny", name: "Deny", kind: "reject_once" },
            ];
      const req: RuntimePermissionRequest = {
        requestId: reqId,
        sessionId: state.record.sessionId,
        ...(state.record.parentSessionId ? { parentSessionId: state.record.parentSessionId } : {}),
        title: typeof params.reason === "string" && params.reason ? params.reason : toolName,
        toolCall: { toolName, rawInput: inputObj },
        options,
      };
      const controller = new AbortController();
      const decision: RuntimePermissionDecision = await this.onPermissionRequest(req, controller.signal);
      if (decision.outcome === "selected") {
        const chosen = options.find((o) => o.optionId === decision.optionId);
        const allow = chosen ? !chosen.kind.includes("reject") && chosen.optionId !== "deny" : false;
        return allow
          ? { decision: "allow", reason: "Approved" }
          : { decision: "deny", reason: "Denied by user or lead coordinator" };
      }
      return { decision: "deny", reason: "Cancelled" };
    }

    return { decision: "deny", reason: "Permission handler unavailable" };
  }

  private async handleUserInputRequest(
    state: ActiveZCodeSession,
    params: Record<string, unknown>,
  ): Promise<{ value?: unknown; cancelled?: boolean }> {
    const reqId =
      typeof params.requestId === "string" && params.requestId.trim()
        ? params.requestId.trim()
        : `zc_input_${Date.now()}`;
    const promptText = typeof params.prompt === "string" ? params.prompt.trim() : "Input requested";
    const rawInputType = typeof params.inputType === "string" ? params.inputType : undefined;
    const inputType: RuntimeUserInputQuestion["inputType"] =
      rawInputType === "choice" || rawInputType === "confirm" || rawInputType === "text"
        ? rawInputType
        : "text";
    const rawChoices = Array.isArray(params.choices) ? params.choices : [];
    const options =
      rawChoices.length > 0
        ? rawChoices
            .map((c) => (typeof c === "string" ? c.trim() : ""))
            .filter(Boolean)
            .map((label) => ({ label }))
        : inputType === "confirm"
          ? [{ label: "Yes", value: "true" }, { label: "No", value: "false" }]
          : undefined;

    const questions: RuntimeUserInputQuestion[] = [
      {
        id: "response",
        question: promptText || "Input requested",
        ...(options && options.length > 0 ? { options } : {}),
        allowOther: inputType !== "confirm",
        inputType,
      },
    ];

    const req: RuntimeUserInputRequest = {
      requestId: reqId,
      sessionId: state.record.sessionId,
      ...(state.record.parentSessionId ? { parentSessionId: state.record.parentSessionId } : {}),
      title: promptText.slice(0, 128) || "Input requested by ZCode",
      prompt: promptText,
      questions,
      isBlocking: true,
    };

    state.activeTurn?.onEvent?.({
      kind: "runtime_request",
      data: {
        requestId: reqId,
        kind: "user_input",
        title: req.title,
        questions: req.questions,
      },
    });

    if (!this.onUserInputRequest) {
      return { cancelled: true };
    }

    const ac = new AbortController();
    state.pendingUserInputAborts.set(reqId, ac);
    try {
      const response = await this.onUserInputRequest(req, ac.signal);
      if (ac.signal.aborted || response.outcome !== "answered") {
        return { cancelled: true };
      }
      const firstAnswers = response.answers.response?.answers ?? Object.values(response.answers)[0]?.answers ?? [];
      const firstVal = firstAnswers[0] ?? "";
      if (inputType === "confirm") {
        const lower = firstVal.toLowerCase();
        return {
          value: lower === "true" || lower === "yes" || lower === "y" || lower === "1",
          cancelled: false,
        };
      }
      return { value: firstAnswers.length > 1 ? firstAnswers.join(", ") : firstVal, cancelled: false };
    } catch {
      return { cancelled: true };
    } finally {
      state.pendingUserInputAborts.delete(reqId);
    }
  }

  private async handleServerRequest(state: ActiveZCodeSession, msg: ZCodeWireMessage): Promise<void> {
    const id = msg.id!;
    const method = msg.method!;
    const params = msg.params ?? {};

    try {
      let result: unknown;
      switch (method) {
        case "session/requestRuntimePreferences":
          result = { nativeSearchEnhancementsEnabled: false };
          break;
        case "session/readReplyLanguage":
          result = { language: null };
          break;
        case "interaction/requestOfficialMcpAuthHeaders":
          result = { ok: false, reason: "official_auth_unavailable" };
          break;
        case "interaction/requestProviderRuntimeHeaders":
          result = { headersApplied: false };
          break;
        case "interaction/requestCredentialCipher":
          result = {
            requestId: String(params.requestId ?? ""),
            result: {
              ok: false,
              error: {
                code: "CREDENTIAL_SECURE_STORAGE_UNAVAILABLE",
                message: "Credential cipher host is unavailable",
              },
            },
          };
          break;
        case "interaction/requestPermission":
          result = await this.handlePermissionRequest(state, params);
          break;
        case "interaction/requestUserInput":
          result = await this.handleUserInputRequest(state, params);
          break;
        default:
          writeZCodeMessage(state.child, {
            id,
            error: { code: -32601, message: `Unsupported client method "${method}"` },
          });
          return;
      }
      if (!state.closed) {
        writeZCodeMessage(state.child, { id, result });
      }
    } catch (err) {
      if (!state.closed) {
        writeZCodeMessage(state.child, {
          id,
          error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
        });
      }
    }
  }

  private handleSessionEventNotification(state: ActiveZCodeSession, params: Record<string, unknown>): void {
    if (params.sessionId && params.sessionId !== state.nativeSessionId) return;

    const type = String(params.type ?? "");
    const payload =
      params.payload && typeof params.payload === "object"
        ? (params.payload as Record<string, unknown>)
        : {};

    if (type === "userInput.resolved") {
      const reqId = typeof payload.requestId === "string" ? payload.requestId : "";
      const ac = reqId ? state.pendingUserInputAborts.get(reqId) : undefined;
      if (ac) {
        ac.abort();
        state.pendingUserInputAborts.delete(reqId);
      }
      return;
    }

    const turn = state.activeTurn;
    if (!turn) return;

    if (type === "model.streaming") {
      const kind = String(payload.kind ?? "");
      const delta = typeof payload.delta === "string" ? payload.delta : "";
      if (kind === "text_delta" && delta) {
        turn.text += delta;
        turn.onEvent?.({ kind: "token", data: { delta } });
      } else if (kind === "reasoning_delta" && delta) {
        turn.onEvent?.({ kind: "reasoning", data: { delta } });
      }
      return;
    }

    if (type === "part.delta") {
      const field = String(payload.field ?? "text");
      const delta = typeof payload.delta === "string" ? payload.delta : "";
      if (!delta) return;
      if (field === "text") {
        turn.text += delta;
        turn.onEvent?.({ kind: "token", data: { delta } });
      } else if (field === "reasoning") {
        turn.onEvent?.({ kind: "reasoning", data: { delta } });
      }
      return;
    }

    if (type === "tool.updated") {
      const callId = String(payload.toolCallId ?? "");
      const kind = String(payload.kind ?? "");
      const toolName = String(payload.toolName ?? (callId ? turn.toolNames.get(callId) : undefined) ?? "tool");
      if (callId && payload.toolName) turn.toolNames.set(callId, toolName);
      if (kind === "scheduled" || kind === "started") {
        const rawArgs = payload.input ?? payload.arguments ?? payload.rawInput;
        const target = extractToolTarget(rawArgs) ?? extractToolTarget(payload);
        if (callId) turn.toolStartedAt.set(callId, Date.now());
        turn.onEvent?.({
          kind: "tool_start",
          data: {
            toolCallId: callId,
            toolName,
            ...(typeof payload.title === "string" ? { title: payload.title } : {}),
            ...(typeof payload.toolKind === "string" ? { toolKind: payload.toolKind } : {}),
            ...(target ? { target } : {}),
            ...(rawArgs !== undefined ? { arguments: rawArgs } : {}),
          },
        });
      } else if (kind === "result" || kind === "error") {
        const startedAt = callId ? turn.toolStartedAt.get(callId) : undefined;
        if (callId) turn.toolStartedAt.delete(callId);
        const durationMs =
          typeof payload.durationMs === "number" && Number.isFinite(payload.durationMs)
            ? Math.max(0, Math.round(payload.durationMs))
            : startedAt !== undefined
              ? Math.max(0, Date.now() - startedAt)
              : undefined;
        const ok = kind === "result";
        const output = ok
          ? extractToolOutputPreview(payload.output ?? payload.result ?? payload.content)
          : undefined;
        const error = !ok
          ? extractToolOutputPreview(payload.error ?? payload.message ?? payload.output) ?? "Tool execution failed"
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

    if (type === "turn.completed") {
      const finalText = typeof payload.response === "string" && payload.response.length > 0
        ? payload.response
        : turn.text;
      const usage = extractUsageTokens(payload.usage, payload.tokenCount);
      if (usage) {
        turn.onEvent?.({
          kind: "usage",
          data: { ...usage, source: "provider" },
        });
      }
      state.activeTurn = undefined;
      turn.resolve({
        status: "completed",
        text: finalText,
        ...(usage ? { usage } : {}),
      });
      return;
    }

    if (type === "turn.failed") {
      const errObj =
        payload.error && typeof payload.error === "object"
          ? (payload.error as Record<string, unknown>)
          : undefined;
      const usage = extractUsageTokens(payload.usage, payload.tokenCount);
      const msg = String(errObj?.message ?? payload.message ?? "ZCode turn failed");
      state.activeTurn = undefined;
      turn.resolve({
        status: "failed",
        text: turn.text,
        ...(usage ? { usage } : {}),
        error: msg,
      });
    }
  }

  private openChildProcess(input: {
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
  }): { state: ActiveZCodeSession; personalConfigPath?: string; builtinConfigPath?: string } {
    const resolvedCmd = resolveExecutableCommand(this.profile.command, this.baseEnv);
    if (!resolvedCmd) {
      throw new Error(
        `ZCode harness "${this.profile.id}" command "${this.profile.command}" is not available`,
      );
    }

    const cwdRoot = resolve(input.cwd || this.profile.cwd || ".");
    const isolation = input.nativeUnrestricted
      ? { args: [...this.profile.args], envOverrides: {} as Record<string, string> }
      : resolveHarnessSessionIsolation({
          profile: this.profile,
          harnessStateDir: this.harnessStateDir,
          permissionPolicy: input.permissionPolicy,
          baseEnv: this.baseEnv,
        });
    const { env: injectedEnv, gatewayToken } = injectModelGatewayEnv({
      baseEnv: this.baseEnv,
      profile: this.profile,
      providers: this.providers,
      gateway: this.gateway,
      gatewayBaseUrl: this.getGatewayBaseUrl(),
      sessionId: input.sessionId,
      target: input.modelTarget,
      envOverrides: {
        ...isolation.envOverrides,
        ...(input.envOverrides ?? {}),
      },
    });
    const env = resolveZCodeProviderConfigEnv({
      env: injectedEnv,
      command: resolvedCmd,
      args: isolation.args,
      dataDir: this.dataDir,
    });

    const child = spawnAcpChild(resolvedCmd, isolation.args, cwdRoot, env);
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

    const state: ActiveZCodeSession = {
      runtimeInstanceId: `rt_${randomUUID()}`,
      record,
      child,
      nativeSessionId: "",
      cwdRoot,
      permission: input.permission,
      permissionPolicy: input.permissionPolicy,
      ...(input.nativeUnrestricted ? { nativeUnrestricted: true } : {}),
      systemPrompt: input.systemPrompt,
      firstTurnSent: false,
      subscribed: false,
      gatewayToken,
      stderrTail: [],
      buffer: "",
      nextRequestId: 0,
      pendingRequests: new Map(),
      pendingUserInputAborts: new Map(),
      closed: false,
      closedNotified: false,
    };
    this.processSupervisor.trackPendingSpawn(input.sessionId, state);

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d: string) => {
      state.stderrTail.push(d);
      if (state.stderrTail.length > 32) state.stderrTail.shift();
    });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      state.buffer += chunk;
      let nl = state.buffer.indexOf("\n");
      while (nl >= 0) {
        const line = state.buffer.slice(0, nl).trim();
        state.buffer = state.buffer.slice(nl + 1);
        nl = state.buffer.indexOf("\n");
        if (!line) continue;
        let msg: ZCodeWireMessage;
        try {
          msg = JSON.parse(line) as ZCodeWireMessage;
        } catch {
          continue;
        }
        if (msg.id !== undefined && ("result" in msg || "error" in msg)) {
          const pending = state.pendingRequests.get(String(msg.id));
          if (pending) {
            state.pendingRequests.delete(String(msg.id));
            clearTimeout(pending.timer);
            if (msg.error) {
              pending.reject(new Error(msg.error.message ?? `ZCode RPC error ${msg.error.code ?? -1}`));
            } else {
              pending.resolve(msg.result);
            }
          }
          continue;
        }
        if (msg.id !== undefined && msg.method) {
          void this.handleServerRequest(state, msg);
          continue;
        }
        if (msg.method === "session/event" && msg.params) {
          this.handleSessionEventNotification(state, msg.params);
        }
      }
    });

    child.once("close", (code) => {
      state.closed = true;
      this.processSupervisor.untrackPendingSpawn(input.sessionId, state);
      if (state.gatewayToken) {
        this.gateway.revokeSessionToken(state.gatewayToken);
        state.gatewayToken = undefined;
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
      const errMsg = `ZCode app-server "${this.profile.id}" exited (code=${code})${state.stderrTail.length ? `: ${state.stderrTail.join("").slice(-400)}` : ""}`;
      for (const [reqId, pending] of state.pendingRequests.entries()) {
        clearTimeout(pending.timer);
        pending.reject(new Error(errMsg));
        state.pendingRequests.delete(reqId);
      }
      for (const ac of state.pendingUserInputAborts.values()) ac.abort();
      state.pendingUserInputAborts.clear();
      if (state.activeTurn) {
        const turn = state.activeTurn;
        state.activeTurn = undefined;
        turn.resolve({ status: "failed", text: turn.text, error: errMsg });
      }
      if (state.record.status === "running" || state.record.status === "idle") {
        state.record = { ...state.record, status: "failed", updatedAt: Date.now() };
      }
    });

    return {
      state,
      personalConfigPath: env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE,
      builtinConfigPath:
        env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE ?? env.ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE,
    };
  }

  private mapPermissionToZCodeMode(
    ceiling: PermissionCeiling,
    policy: PermissionPolicy = this.profile.permissionPolicy,
  ): "plan" | "build" | "edit" | "yolo" | "guarded" {
    if (ceiling === "read-only") return "plan";
    if (policy === "full-auto") return "yolo";
    if (policy === "auto-edit") return "edit";
    return "build";
  }

  private emitSessionClosedOnce(state: ActiveZCodeSession): void {
    if (state.closedNotified || state.suppressClosedHook || !state.boundNotified) return;
    state.closedNotified = true;
    if (this.onSessionClosed) {
      try {
        this.onSessionClosed(state.record.sessionId, state.runtimeInstanceId);
      } catch {
        // Ignore hook errors.
      }
    }
  }

  private assertAcquisitionAuthoritative(sessionId: string): void {
    if (this.isAcquisitionAuthoritative && !this.isAcquisitionAuthoritative(sessionId)) {
      const err = new Error(
        `ZCode harness "${this.profile.id}" acquisition invalidated for session "${sessionId}"`,
      ) as Error & { code?: string };
      err.code = "runtime_instance_rejected";
      throw err;
    }
  }

  private async commitValidatedSession(sessionId: string, state: ActiveZCodeSession): Promise<void> {
    if (
      this.onRuntimeInstanceBound &&
      !this.onRuntimeInstanceBound(sessionId, state.runtimeInstanceId)
    ) {
      state.suppressClosedHook = true;
      await this.terminateChildProcess(state);
      const err = new Error(
        `ZCode harness "${this.profile.id}" runtime instance binding rejected for session "${sessionId}"`,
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
        // Ignore callback error.
      }
    }
  }

  private async spawnSessionImpl(input: SpawnSessionInput): Promise<SessionRecord> {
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

    const effectivePolicy = input.permissionPolicy ?? this.profile.permissionPolicy;
    this.assertAcquisitionAuthoritative(input.sessionId);
    const { state, personalConfigPath, builtinConfigPath } = this.openChildProcess({
      sessionId: input.sessionId,
      cwd: input.cwd,
      modelTarget: input.modelTarget,
      permission:
        input.permission ?? (effectivePolicy === "full-auto" ? "workspace-exec" : "workspace-write"),
      permissionPolicy: effectivePolicy,
      systemPrompt: input.systemPrompt,
      parentSessionId: input.parentSessionId,
      role: input.role,
      envOverrides: input.envOverrides,
    });

    try {
      this.assertAcquisitionAuthoritative(input.sessionId);
      const mcpResolved =
        this.profile.injectPlexusMcp !== false && this.getMcpServers
          ? await this.getMcpServers({
              sessionId: input.sessionId,
              cwd: state.cwdRoot,
              parentSessionId: input.parentSessionId,
              role: input.role,
            })
          : [];
      const rawMcpServers = Array.isArray(mcpResolved) ? mcpResolved : mcpResolved.servers;
      if (!Array.isArray(mcpResolved) && mcpResolved.cleanup) {
        state.mcpCleanup = mcpResolved.cleanup;
      }
      this.assertAcquisitionAuthoritative(input.sessionId);

      const modelSelection = resolveZCodeModelSelection(
        input.modelTarget,
        personalConfigPath,
        builtinConfigPath,
      );
      const res = (await requestZCodeRpc(state, "session/create", {
        workspace: { workspacePath: state.cwdRoot, workspaceKey: state.cwdRoot },
        mode: this.mapPermissionToZCodeMode(state.permission, state.permissionPolicy),
        ...(modelSelection ? { model: modelSelection } : {}),
        persistence: "deferred",
        titleGenerationEnabled: false,
        mcpServers: toZCodeMcpServers(rawMcpServers),
        ...(input.disallowedTools?.length ? { toolDenylist: [...input.disallowedTools] } : {}),
      })) as {
        session?: { sessionId?: string };
        value?: { sessionId?: string };
      };

      const nativeId = res?.session?.sessionId ?? res?.value?.sessionId;
      if (!nativeId) {
        throw new Error(`ZCode harness "${this.profile.id}" session/create returned no sessionId`);
      }

      state.nativeSessionId = nativeId;
      state.record = {
        ...state.record,
        nativeSessionId: nativeId,
        updatedAt: Date.now(),
      };
      await this.commitValidatedSession(input.sessionId, state);
      return state.record;
    } catch (err) {
      state.suppressClosedHook = true;
      await this.terminateChildProcess(state);
      throw err;
    }
  }

  private async resumeSessionImpl(input: ResumeSessionInput): Promise<SessionRecord> {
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

    const target: ModelTarget = input.modelTarget ?? {
      harnessId: this.profile.id,
      providerId: this.profile.id,
      modelId: "default",
    };

    const effectivePolicy = input.permissionPolicy ?? this.profile.permissionPolicy;
    this.assertAcquisitionAuthoritative(input.sessionId);
    const { state } = this.openChildProcess({
      sessionId: input.sessionId,
      cwd: input.cwd,
      modelTarget: target,
      permission:
        input.permission ?? (effectivePolicy === "full-auto" ? "workspace-exec" : "workspace-write"),
      permissionPolicy: effectivePolicy,
      parentSessionId: input.parentSessionId,
      role: input.role,
      envOverrides: input.envOverrides,
      nativeUnrestricted: input.nativeUnrestricted,
    });

    try {
      this.assertAcquisitionAuthoritative(input.sessionId);
      const mcpResolved =
        this.profile.injectPlexusMcp !== false && this.getMcpServers
          ? await this.getMcpServers({
              sessionId: input.sessionId,
              cwd: state.cwdRoot,
              parentSessionId: input.parentSessionId,
              role: input.role,
            })
          : [];
      const rawMcpServers = Array.isArray(mcpResolved) ? mcpResolved : mcpResolved.servers;
      if (!Array.isArray(mcpResolved) && mcpResolved.cleanup) {
        state.mcpCleanup = mcpResolved.cleanup;
      }
      this.assertAcquisitionAuthoritative(input.sessionId);

      await requestZCodeRpc(state, "session/resume", {
        sessionId: input.nativeSessionId,
        workspace: { workspacePath: state.cwdRoot, workspaceKey: state.cwdRoot },
        mcpServers: toZCodeMcpServers(rawMcpServers),
      });
      state.nativeSessionId = input.nativeSessionId;
      state.firstTurnSent = true;
      state.record = {
        ...state.record,
        nativeSessionId: input.nativeSessionId,
        ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
        ...(input.role ? { role: input.role } : {}),
        status: "idle",
        updatedAt: Date.now(),
      };
      await this.commitValidatedSession(input.sessionId, state);
      return state.record;
    } catch (err) {
      state.suppressClosedHook = true;
      await this.terminateChildProcess(state);
      throw err;
    }
  }

  private async forkSessionImpl(input: ForkSessionInput): Promise<SessionRecord> {
    const target: ModelTarget = input.modelTarget ?? {
      harnessId: this.profile.id,
      providerId: this.profile.id,
      modelId: "default",
    };

    const effectivePolicy = input.permissionPolicy ?? this.profile.permissionPolicy;
    this.assertAcquisitionAuthoritative(input.newSessionId);
    const { state } = this.openChildProcess({
      sessionId: input.newSessionId,
      cwd: input.cwd,
      modelTarget: target,
      permission:
        input.permission ?? (effectivePolicy === "full-auto" ? "workspace-exec" : "workspace-write"),
      permissionPolicy: effectivePolicy,
      parentSessionId: input.parentSessionId,
      role: input.role,
      envOverrides: input.envOverrides,
    });

    try {
      this.assertAcquisitionAuthoritative(input.newSessionId);
      const mcpResolved =
        this.profile.injectPlexusMcp !== false && this.getMcpServers
          ? await this.getMcpServers({
              sessionId: input.newSessionId,
              cwd: state.cwdRoot,
              parentSessionId: input.parentSessionId,
              role: input.role,
            })
          : [];
      const rawMcpServers = Array.isArray(mcpResolved) ? mcpResolved : mcpResolved.servers;
      if (!Array.isArray(mcpResolved) && mcpResolved.cleanup) {
        state.mcpCleanup = mcpResolved.cleanup;
      }
      this.assertAcquisitionAuthoritative(input.newSessionId);

      const res = (await requestZCodeRpc(state, "session/fork", {
        sessionId: input.sourceNativeSessionId,
        workspace: { workspacePath: state.cwdRoot, workspaceKey: state.cwdRoot },
        mcpServers: toZCodeMcpServers(rawMcpServers),
      })) as {
        sessionId?: string;
        session?: { sessionId?: string };
        value?: { sessionId?: string };
      };

      const forkedNativeId = res?.session?.sessionId ?? res?.value?.sessionId ?? res?.sessionId;
      if (!forkedNativeId) {
        throw new Error(`ZCode harness "${this.profile.id}" session/fork returned no sessionId`);
      }

      state.nativeSessionId = forkedNativeId;
      state.firstTurnSent = true;
      state.record = {
        ...state.record,
        nativeSessionId: forkedNativeId,
        ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
        ...(input.role ? { role: input.role } : {}),
        status: "idle",
        updatedAt: Date.now(),
      };
      await this.commitValidatedSession(input.newSessionId, state);
      return state.record;
    } catch (err) {
      state.suppressClosedHook = true;
      await this.terminateChildProcess(state);
      throw err;
    }
  }

  private async sendTurnImpl(
    input: SendTurnInput,
    onEvent?: (event: RuntimeEvent) => void,
  ): Promise<TurnOutcome> {
    const state = this.sessions.get(input.sessionId);
    if (!state) {
      const errInfo = classifyRuntimeError(`Unknown ZCode session "${input.sessionId}"`);
      return { status: "failed", text: "", error: errInfo.message, errorClass: errInfo.kind, runtimeError: errInfo };
    }
    if (state.closed) {
      const errInfo = classifyRuntimeError(`ZCode session "${input.sessionId}" is closed`);
      return { status: "failed", text: "", error: errInfo.message, errorClass: errInfo.kind, runtimeError: errInfo };
    }
    if (input.signal?.aborted) {
      const errInfo = classifyRuntimeError("Turn aborted before dispatch", true);
      state.record = { ...state.record, status: "cancelled", updatedAt: Date.now() };
      return { status: "cancelled", text: "", error: errInfo.message, errorClass: errInfo.kind, runtimeError: errInfo };
    }

    state.record = { ...state.record, status: "running", updatedAt: Date.now() };

    const onAbort = () => {
      if (state.closed || !state.nativeSessionId) return;
      void requestZCodeRpc(state, "session/stop", { sessionId: state.nativeSessionId }).catch(() => {});
      if (state.activeTurn) {
        const turn = state.activeTurn;
        state.activeTurn = undefined;
        turn.resolve({ status: "cancelled", text: turn.text, error: "Cancelled" });
      }
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      if (!state.subscribed) {
        await requestZCodeRpc(state, "session/subscribe", {
          sessionId: state.nativeSessionId,
          deliveryKind: "desktop-continuous",
          includeSnapshot: false,
        });
        state.subscribed = true;
      }

      const promptParts: string[] = [];
      if (!state.firstTurnSent && state.systemPrompt?.trim()) {
        promptParts.push(state.systemPrompt.trim());
      }
      promptParts.push(input.prompt);
      if (input.outputSchema && !input.prompt.includes(TYPED_ASK_SCHEMA_EPILOGUE_MARKER)) {
        promptParts.push(buildTypedAskSchemaEpilogue(input.outputSchema as Record<string, unknown>));
      }
      state.firstTurnSent = true;

      if (input.images && input.images.length > 0) {
        promptParts.push(
          input.images
            .map((img, i) => `[Attached Image #${i + 1}: ${img.name ?? "image"} (${img.mimeType})]`)
            .join("\n"),
        );
      }

      const completionPromise = new Promise<{
        status: "completed" | "failed" | "cancelled";
        text: string;
        usage?: NormalizedTokenUsage;
        error?: string;
      }>((resolveTurn) => {
        state.activeTurn = {
          text: "",
          onEvent,
          toolNames: new Map(),
          toolStartedAt: new Map(),
          resolve: resolveTurn,
        };
      });

      await requestZCodeRpc(state, "session/send", {
        sessionId: state.nativeSessionId,
        content: buildTurnPromptWithFiles(promptParts, input.files),
      });

      const outcome = await completionPromise;
      const usageFields = outcome.usage
        ? {
            inputTokens: outcome.usage.inputTokens,
            outputTokens: outcome.usage.outputTokens,
            ...(outcome.usage.cachedReadTokens !== undefined
              ? { cachedReadTokens: outcome.usage.cachedReadTokens }
              : {}),
            ...(outcome.usage.cachedWriteTokens !== undefined
              ? { cachedWriteTokens: outcome.usage.cachedWriteTokens }
              : {}),
            ...(outcome.usage.thoughtTokens !== undefined
              ? { thoughtTokens: outcome.usage.thoughtTokens }
              : {}),
            totalTokens: outcome.usage.totalTokens,
            usageSource: "provider" as const,
          }
        : {};
      if (outcome.status === "cancelled" || input.signal?.aborted) {
        const errInfo = classifyRuntimeError(outcome.error ?? "ZCode turn cancelled", true);
        state.record = { ...state.record, status: "cancelled", updatedAt: Date.now() };
        return {
          status: "cancelled",
          text: outcome.text,
          error: errInfo.message,
          errorClass: errInfo.kind,
          runtimeError: errInfo,
          ...usageFields,
        };
      }
      if (outcome.status === "failed") {
        const errInfo = classifyRuntimeError(outcome.error ?? "ZCode turn failed");
        state.record = { ...state.record, status: "failed", updatedAt: Date.now() };
        return {
          status: "failed",
          text: outcome.text,
          error: errInfo.message,
          errorClass: errInfo.kind,
          runtimeError: errInfo,
          ...usageFields,
        };
      }

      const bannerErr = detectProviderErrorBannerInText(outcome.text);
      if (bannerErr) {
        state.record = { ...state.record, status: "failed", updatedAt: Date.now() };
        return {
          status: "failed",
          text: "",
          error: bannerErr.message.slice(0, 4_096),
          errorClass: bannerErr.kind,
          runtimeError: bannerErr,
          ...usageFields,
        };
      }

      const structuredResult = input.outputSchema ? extractStructuredJson(outcome.text) : undefined;
      state.record = { ...state.record, status: "completed", updatedAt: Date.now() };
      return {
        status: "completed",
        text: outcome.text,
        ...(structuredResult !== undefined ? { structuredResult } : {}),
        ...usageFields,
      };
    } catch (err) {
      state.activeTurn = undefined;
      const cancelled = Boolean(input.signal?.aborted);
      const errInfo = classifyRuntimeError(err, cancelled);
      state.record = {
        ...state.record,
        status: cancelled ? "cancelled" : "failed",
        updatedAt: Date.now(),
      };
      return {
        status: cancelled ? "cancelled" : "failed",
        text: "",
        error: errInfo.message,
        errorClass: errInfo.kind,
        runtimeError: errInfo,
      };
    } finally {
      input.signal?.removeEventListener("abort", onAbort);
    }
  }

  private async steerTurnImpl(sessionId: string, prompt: string): Promise<boolean> {
    const state = this.sessions.get(sessionId);
    if (!state || state.closed || !state.nativeSessionId) {
      return false;
    }
    await requestZCodeRpc(state, "session/send", {
      sessionId: state.nativeSessionId,
      content: prompt,
    });
    return true;
  }

  private terminateChildProcess(
    state: ActiveZCodeSession,
    opts?: { sendStop?: boolean },
  ): Promise<void> {
    if (state.closingPromise) {
      return state.closingPromise;
    }
    // Synchronously mark `closing` (not `closed`) so graceful `session/stop` / `session/close`
    // RPCs still reach the live ZCode child while blocking new turn RPCs.
    state.closing = true;
    return this.processSupervisor.closeState(state, async () => {
      if (state.gatewayToken) {
        this.gateway.revokeSessionToken(state.gatewayToken);
        state.gatewayToken = undefined;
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
        if (opts?.sendStop && state.nativeSessionId && state.child.exitCode === null) {
          await requestZCodeRpc(
            state,
            "session/stop",
            { sessionId: state.nativeSessionId },
            1_000,
            { allowWhileClosing: true },
          ).catch(() => {});
        }
        if (state.nativeSessionId && state.child.exitCode === null) {
          await requestZCodeRpc(
            state,
            "session/close",
            { sessionId: state.nativeSessionId },
            1_200,
            { allowWhileClosing: true },
          ).catch(() => {});
        }
        state.closed = true;
        await waitForChildTreeTermination(
          state.child,
          1500,
          state.child.exitCode === null && state.child.signalCode === null,
        );
        return;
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
        (s) => this.terminateChildProcess(s, { sendStop: true }),
      );
    } finally {
      if (state) {
        state.record = { ...state.record, status: "cancelled", updatedAt: Date.now() };
      }
    }
  }
}
