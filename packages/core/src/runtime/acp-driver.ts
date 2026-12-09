import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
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
  type McpServer,
  type NewSessionResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
} from "@agentclientprotocol/sdk";
import {
  classifyRuntimeError,
  extractStructuredJson,
  type AdapterCapabilities,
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
  type SendTurnInput,
  type SessionRecord,
  type SpawnSessionInput,
  type TurnOutcome,
} from "@plexus/protocol";
import { PLEXUS_CORE_VERSION } from "../version.js";
import type { ProviderRegistryStore } from "../config/providers.js";
import type { ModelGateway } from "../gateway/model-gateway.js";
import { confineWorkspacePath, evaluateEditPermission } from "../kernel/path-policy.js";
import { TYPED_ASK_SCHEMA_EPILOGUE_MARKER, buildTypedAskSchemaEpilogue } from "../modes/workflow/prompts.js";
import {
  discoverCliModels,
  extractAcpSessionModels,
  isCliModelsCapableExecutable,
  readDshConfigModels,
  readKimiConfigModels,
} from "./model-catalog.js";
import { normalizeTokenUsage, type NormalizedTokenUsage } from "./usage.js";
import {
  buildTurnPromptWithFiles,
  extractToolOutputPreview,
  extractToolTarget,
} from "./turn-utils.js";

export interface McpInjectionResult {
  servers: McpServer[];
  cleanup?: () => void;
}

export interface AcpDriverOptions {
  profile: HarnessProfile;
  providers: ProviderRegistryStore;
  gateway: ModelGateway;
  getGatewayBaseUrl: () => string | undefined;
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
  onBeforeFileWrite?: (sessionId: string, absPath: string) => void;
  onSessionClosed?: (sessionId: string) => void;
  env?: NodeJS.ProcessEnv;
}

interface ActiveAcpSession {
  record: SessionRecord;
  child: ChildProcessWithoutNullStreams;
  connection: ClientConnection;
  agentCapabilities?: AgentCapabilities;
  nativeSessionId: string;
  cwdRoot: string;
  permission: PermissionCeiling;
  permissionPolicy: PermissionPolicy;
  systemPrompt?: string;
  systemPromptInjectedNatively?: boolean;
  firstTurnSent: boolean;
  suppressSessionUpdates?: boolean;
  gatewayToken?: string;
  mcpCleanup?: () => void;
  stderrTail: string[];
  activeTurn?: {
    text: string;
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
  };
  closed: boolean;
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
  if (
    promptUsage &&
    (promptUsage.totalTokens > 0 || (turn.stepCount === 0 && !turn.hasStructuredUsage))
  ) {
    const modelRequestCount = Math.max(1, turn.stepCount);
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
    return undefined;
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
  return undefined;
}

export function injectModelGatewayEnv(opts: {
  baseEnv: NodeJS.ProcessEnv;
  profile: HarnessProfile;
  providers: ProviderRegistryStore;
  gateway: ModelGateway;
  gatewayBaseUrl?: string;
  sessionId: string;
  target?: ModelTarget;
}): { env: NodeJS.ProcessEnv; gatewayToken?: string } {
  const env: NodeJS.ProcessEnv = {
    ...opts.baseEnv,
    ...(opts.profile.env ?? {}),
  };
  const inj = opts.profile.modelInjection;
  if (!inj || inj.mode === "none" || !opts.target) {
    return { env };
  }

  const provider = opts.providers.get(opts.target.providerId);
  const daemonUrl = opts.gatewayBaseUrl?.replace(/\/+$/, "");
  if (!provider || !daemonUrl) {
    return { env };
  }

  const modelId =
    opts.target.modelId.toLowerCase() === "default" ? provider.defaultModel : opts.target.modelId;
  const token = opts.gateway.issueSessionToken({
    sessionId: opts.sessionId,
    providerId: provider.id,
    modelId,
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
  let child: ChildProcessWithoutNullStreams;
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(resolvedCommand)) {
    const comspec = env.ComSpec || "cmd.exe";
    child = spawn(comspec, ["/d", "/s", "/c", resolvedCommand, ...args], {
      cwd,
      env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
  } else if (process.platform === "win32" && /\.ps1$/i.test(resolvedCommand)) {
    child = spawn(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", resolvedCommand, ...args],
      {
        cwd,
        env,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );
  } else {
    child = spawn(resolvedCommand, [...args], {
      cwd,
      env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
  }
  child.stdin.on("error", () => {});
  child.stdout.on("error", () => {});
  return child;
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

function terminateProcessTree(
  child: ChildProcessWithoutNullStreams,
  onTreeDone?: () => void,
): void {
  const fallbackKill = () => {
    if (!child.killed && child.exitCode === null) {
      try {
        child.kill();
      } catch {
        // Ignore already exited process.
      }
    }
  };

  if (process.platform === "win32" && typeof child.pid === "number" && child.pid > 0) {
    try {
      // Terminate the full descendant tree (e.g. cmd.exe -> node.exe -> MCP children)
      // BEFORE calling child.kill() so Windows can walk the live parent PID cleanly.
      const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      let finished = false;
      const finish = (code?: number | null) => {
        if (finished) return;
        finished = true;
        if (code !== 0) fallbackKill();
        onTreeDone?.();
      };
      killer.once("error", () => finish(1));
      killer.once("close", (code) => finish(code));
      killer.unref();
      return;
    } catch {
      fallbackKill();
      onTreeDone?.();
      return;
    }
  }

  fallbackKill();
  onTreeDone?.();
}

export function killChildCleanly(child: ChildProcessWithoutNullStreams): void {
  try {
    child.stdin.end();
  } catch {
    // Ignore already closed stream.
  }
  terminateProcessTree(child);
}

export function waitForChildTreeTermination(
  child: ChildProcessWithoutNullStreams,
  timeoutMs: number,
  wasRunningBeforeClose = child.exitCode === null,
): Promise<void> {
  return new Promise<void>((resolveExit) => {
    if (!wasRunningBeforeClose && child.exitCode !== null) {
      resolveExit();
      return;
    }
    let childClosed = child.exitCode !== null;
    let treeDone = process.platform !== "win32";
    let settled = false;
    const maybeDone = () => {
      if (settled || !childClosed || !treeDone) return;
      settled = true;
      clearTimeout(timer);
      resolveExit();
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolveExit();
    }, timeoutMs);
    timer.unref?.();

    if (!childClosed) {
      child.once("close", () => {
        childClosed = true;
        maybeDone();
      });
    }
    try {
      child.stdin.end();
    } catch {
      // Ignore already closed stream.
    }
    terminateProcessTree(child, () => {
      treeDone = true;
      maybeDone();
    });
  });
}

export async function probeAcpHarness(
  profile: HarnessProfile,
  opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number; dataDir?: string } = {},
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

  const cwd = profile.cwd ? resolve(profile.cwd) : process.cwd();
  const child = spawnAcpChild(resolved, profile.args, cwd, {
    ...baseEnv,
    ...(profile.env ?? {}),
  });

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
    await waitForChildTreeTermination(child, 1200, wasRunning);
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

/**
 * Universal Agent Client Protocol (ACP over stdio JSON-RPC 2.0) runtime adapter
 * built cleanly on `@agentclientprotocol/sdk`.
 */
export class AcpHarnessAdapter implements HarnessAdapter, AsyncDisposable {
  private readonly profile: HarnessProfile;
  private readonly providers: ProviderRegistryStore;
  private readonly gateway: ModelGateway;
  private readonly getGatewayBaseUrl: () => string | undefined;
  private readonly getMcpServers?: AcpDriverOptions["getMcpServers"];
  private readonly onPermissionRequest?: AcpDriverOptions["onPermissionRequest"];
  private readonly onBeforeFileWrite?: AcpDriverOptions["onBeforeFileWrite"];
  private readonly onSessionClosed?: AcpDriverOptions["onSessionClosed"];
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly sessions = new Map<string, ActiveAcpSession>();
  private readonly closingSessions = new Map<string, Promise<void>>();
  private cachedNativeModels: RuntimeCatalogModel[] = [];

  readonly runtime: RuntimeDriver;

  constructor(options: AcpDriverOptions) {
    this.profile = options.profile;
    this.providers = options.providers;
    this.gateway = options.gateway;
    this.getGatewayBaseUrl = options.getGatewayBaseUrl;
    this.getMcpServers = options.getMcpServers;
    this.onPermissionRequest = options.onPermissionRequest;
    this.onBeforeFileWrite = options.onBeforeFileWrite;
    this.onSessionClosed = options.onSessionClosed;
    this.baseEnv = options.env ?? process.env;

    this.runtime = {
      harnessId: this.profile.id,
      tier: "L1",
      isAvailable: async () => this.isAvailableImpl(),
      ownsModel: (target) => this.ownsModelImpl(target),
      listModels: async (opts) => this.listModelsImpl(opts),
      spawnSession: async (input) => this.spawnSessionImpl(input),
      resumeSession: async (input) => this.resumeSessionImpl(input),
      sendTurn: async (input, onEvent) => this.sendTurnImpl(input, onEvent),
      steerTurn: async (sessionId, prompt) => this.steerTurnImpl(sessionId, prompt),
      cancelSession: async (sessionId) => this.cancelSessionImpl(sessionId),
      terminateSession: async (sessionId) => this.terminateSession(sessionId),
      getSessionStatus: async (sessionId) => this.sessions.get(sessionId)?.record,
      dispose: async () => this.dispose(),
      [Symbol.asyncDispose]: async () => this.dispose(),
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
    if (this.profile.defaultForExternalModels) {
      return this.providers.get(target.providerId) !== undefined;
    }
    return false;
  }

  private buildChildEnv(
    sessionId: string,
    target?: ModelTarget,
  ): { env: NodeJS.ProcessEnv; gatewayToken?: string } {
    return injectModelGatewayEnv({
      baseEnv: this.baseEnv,
      profile: this.profile,
      providers: this.providers,
      gateway: this.gateway,
      gatewayBaseUrl: this.getGatewayBaseUrl(),
      sessionId,
      target,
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

    app.onRequest(methods.client.fs.readTextFile, async (ctx) => {
      const state = getState();
      try {
        const allowExternalRead =
          state.permissionPolicy === "full-auto" && state.permission !== "read-only";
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
      if (state.permission === "read-only" || !this.profile.advertiseFsWrite) {
        throw new RequestError(-32001, "Workspace writes disallowed under active ACP policy");
      }
      try {
        const abs = confineWorkspacePath(state.cwdRoot, ctx.params.path);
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
    if (policy === "read-only" || state.permission === "read-only") {
      const reject = pickReject();
      return reject
        ? { outcome: { outcome: "selected", optionId: reject.optionId } }
        : { outcome: { outcome: "cancelled" } };
    }

    if (policy === "full-auto") {
      const allow = pickAllow();
      return allow
        ? { outcome: { outcome: "selected", optionId: allow.optionId } }
        : { outcome: { outcome: "cancelled" } };
    }

    if (policy === "auto-edit") {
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

  private async openChildConnection(input: {
    sessionId: string;
    cwd: string;
    modelTarget: ModelTarget;
    permission: PermissionCeiling;
    permissionPolicy: PermissionPolicy;
    systemPrompt?: string;
    parentSessionId?: string;
    role?: string;
  }): Promise<ActiveAcpSession> {
    const resolvedCmd = resolveExecutableCommand(this.profile.command, this.baseEnv);
    if (!resolvedCmd) {
      throw new Error(
        `ACP harness "${this.profile.id}" command "${this.profile.command}" is not available on PATH`,
      );
    }

    const cwdRoot = resolve(input.cwd || this.profile.cwd || ".");
    const { env, gatewayToken } = this.buildChildEnv(input.sessionId, input.modelTarget);
    const child = spawnAcpChild(resolvedCmd, this.profile.args, cwdRoot, env);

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
      record,
      child,
      connection,
      nativeSessionId: "",
      cwdRoot,
      permission: input.permission,
      permissionPolicy: input.permissionPolicy,
      systemPrompt: input.systemPrompt,
      firstTurnSent: false,
      gatewayToken,
      stderrTail: [],
      closed: false,
    };
    stateRef = state;

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d: string) => {
      state.stderrTail.push(d);
      if (state.stderrTail.length > 32) state.stderrTail.shift();
    });

    child.once("close", (code) => {
      state.closed = true;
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
      if (this.onSessionClosed) {
        try {
          this.onSessionClosed(state.record.sessionId);
        } catch {
          // Ignore session closed hook errors.
        }
      }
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
        },
        clientInfo: { name: "plexus", version: PLEXUS_CORE_VERSION },
      });
      state.agentCapabilities = initRes.agentCapabilities;
      return state;
    } catch (err) {
      if (state.gatewayToken) {
        this.gateway.revokeSessionToken(state.gatewayToken);
      }
      try {
        connection.close(err);
      } catch {
        // Ignore close error.
      }
      killChildCleanly(child);
      throw err;
    }
  }

  private async spawnSessionImpl(input: SpawnSessionInput): Promise<SessionRecord> {
    const existing = this.sessions.get(input.sessionId);
    if (existing && !existing.closed) {
      return existing.record;
    }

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
    });

    try {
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

      const appendPrompt = state.systemPrompt?.trim();
      const supportsNativeAppend = supportsAntigravitySystemPromptAppend(state.agentCapabilities);
      const sessionMeta =
        appendPrompt && supportsNativeAppend
          ? { antigravity: { systemPrompt: { append: appendPrompt } } }
          : undefined;
      if (sessionMeta) {
        state.systemPromptInjectedNatively = true;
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
      const latestConfigOptions = await this.applySessionModelIfSupported(
        state,
        sessionRes,
        input.modelTarget,
      );
      await this.applySessionModeIfSupported(state, sessionRes, latestConfigOptions);
      this.sessions.set(input.sessionId, state);
      return state.record;
    } catch (err) {
      await this.terminateChildProcess(state);
      throw err;
    }
  }

  private async resumeSessionImpl(input: ResumeSessionInput): Promise<SessionRecord> {
    const existing = this.sessions.get(input.sessionId);
    if (existing && !existing.closed) {
      return existing.record;
    }

    const closing = this.closingSessions.get(input.sessionId);
    if (closing) {
      await closing.catch(() => {});
    }

    const target: ModelTarget = input.modelTarget ?? {
      harnessId: this.profile.id,
      providerId: this.profile.id,
      modelId: "default",
    };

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
    });

    try {
      const canResume = supportsAcpSessionResume(state.agentCapabilities);
      const canLoad = supportsAcpSessionLoad(state.agentCapabilities);
      if (!canResume && !canLoad) {
        throw new Error(
          `ACP harness "${this.profile.id}" advertises neither session/resume nor session/load capability`,
        );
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

      let resumeRes:
        | (Partial<NewSessionResponse> & {
            models?: { availableModels?: Array<{ modelId?: string }> };
          })
        | undefined;
      if (canResume) {
        resumeRes = (await state.connection.agent.request(methods.agent.session.resume, {
          sessionId: input.nativeSessionId,
          cwd: state.cwdRoot,
          mcpServers,
        })) as typeof resumeRes;
      } else {
        // Guard against historical session/update chunk replays streamed during session/load.
        state.suppressSessionUpdates = true;
        try {
          resumeRes = (await state.connection.agent.request(methods.agent.session.load, {
            sessionId: input.nativeSessionId,
            cwd: state.cwdRoot,
            mcpServers,
          })) as typeof resumeRes;
        } finally {
          state.suppressSessionUpdates = false;
        }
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
      const latestConfigOptions =
        input.modelTarget && hasModelMetadata
          ? await this.applySessionModelIfSupported(state, syntheticSessionRes, target)
          : resumeRes?.configOptions ?? undefined;
      if ((latestConfigOptions?.length ?? syntheticSessionRes.configOptions?.length ?? 0) > 0) {
        await this.applySessionModeIfSupported(state, syntheticSessionRes, latestConfigOptions);
      }

      this.sessions.set(input.sessionId, state);
      return state.record;
    } catch (err) {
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
          await applyConfigOption(modelOption.id, exactOptVal);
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
        turn.onEvent?.({ kind: "reasoning", data: { delta } });
      }
      return;
    }

    if (kind === "tool_call") {
      const callId = String(rawUpdate.toolCallId ?? rawUpdate.id ?? "");
      const toolName = String(rawUpdate.title ?? rawUpdate.name ?? rawUpdate.toolName ?? rawUpdate.kind ?? "tool");
      const rawArgs = rawUpdate.rawInput ?? rawUpdate.arguments ?? rawUpdate.input;
      const target = extractToolTarget(rawArgs) ?? extractToolTarget(rawUpdate);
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

  private async sendTurnImpl(
    input: SendTurnInput,
    onEvent?: (event: RuntimeEvent) => void,
  ): Promise<TurnOutcome> {
    const state = this.sessions.get(input.sessionId);
    if (!state) {
      const errInfo = classifyRuntimeError(`Unknown ACP session "${input.sessionId}"`);
      return {
        status: "failed",
        text: "",
        error: errInfo.message,
        errorClass: errInfo.kind,
        runtimeError: errInfo,
      };
    }
    if (state.closed) {
      const errInfo = classifyRuntimeError(`ACP session "${input.sessionId}" is closed`);
      return {
        status: "failed",
        text: "",
        error: errInfo.message,
        errorClass: errInfo.kind,
        runtimeError: errInfo,
      };
    }

    if (input.signal?.aborted) {
      const errInfo = classifyRuntimeError("Turn aborted before dispatch", true);
      state.record = { ...state.record, status: "cancelled", updatedAt: Date.now() };
      return {
        status: "cancelled",
        text: "",
        error: errInfo.message,
        errorClass: errInfo.kind,
        runtimeError: errInfo,
      };
    }

    state.record = { ...state.record, status: "running", updatedAt: Date.now() };
    state.activeTurn = {
      text: "",
      onEvent,
      toolNames: new Map(),
      toolStartedAt: new Map(),
      stepEpoch: 0,
      lastUsageEpoch: -1,
      stepCount: 0,
      currentStepUsed: 0,
      stepUsedSum: 0,
      hasStructuredUsage: false,
    };

    let promptDispatched = false;
    const onAbort = () => {
      if (!promptDispatched || state.closed || !state.nativeSessionId) return;
      void state.connection.agent
        .notify(methods.agent.session.cancel, { sessionId: state.nativeSessionId })
        .catch(() => {});
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const promptParts: string[] = [];
      if (!state.firstTurnSent && !state.systemPromptInjectedNatively && state.systemPrompt?.trim()) {
        promptParts.push(state.systemPrompt.trim());
      }
      promptParts.push(input.prompt);
      if (input.outputSchema && !input.prompt.includes(TYPED_ASK_SCHEMA_EPILOGUE_MARKER)) {
        promptParts.push(buildTypedAskSchemaEpilogue(input.outputSchema as Record<string, unknown>));
      }
      state.firstTurnSent = true;

      const blocks: Array<{ type: "text"; text: string } | { type: "image"; mimeType: string; data: string }> = [
        { type: "text", text: buildTurnPromptWithFiles(promptParts, input.files) },
      ];
      for (const img of input.images ?? []) {
        blocks.push({ type: "image", mimeType: img.mimeType, data: img.base64Data });
      }

      promptDispatched = true;
      const res = (await state.connection.agent.request(methods.agent.session.prompt, {
        sessionId: state.nativeSessionId,
        prompt: blocks,
      })) as {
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

      const rawText = state.activeTurn.text || (typeof res.text === "string" ? res.text : "");
      const usageMeta = res.usage ?? res._meta?.usage;
      const usageOutcome = finalizeAcpTurnUsage(state.activeTurn, usageMeta, true);

      if (res.stopReason === "cancelled" || input.signal?.aborted) {
        const errInfo = classifyRuntimeError("ACP turn cancelled", true);
        state.record = { ...state.record, status: "cancelled", updatedAt: Date.now() };
        return {
          status: "cancelled",
          text: rawText,
          errorClass: errInfo.kind,
          runtimeError: errInfo,
          ...usageOutcome,
        };
      }

      const structuredResult = input.outputSchema ? extractStructuredJson(rawText) : undefined;
      state.record = { ...state.record, status: "completed", updatedAt: Date.now() };
      return {
        status: "completed",
        text: rawText,
        ...(structuredResult !== undefined ? { structuredResult } : {}),
        ...usageOutcome,
      };
    } catch (err) {
      const cancelled = Boolean(input.signal?.aborted);
      const errInfo = classifyRuntimeError(err, cancelled);
      const partialUsage = finalizeAcpTurnUsage(state.activeTurn, undefined, false);
      state.record = {
        ...state.record,
        status: cancelled ? "cancelled" : "failed",
        updatedAt: Date.now(),
      };
      return {
        status: cancelled ? "cancelled" : "failed",
        text: state.activeTurn?.text ?? "",
        error: errInfo.message,
        errorClass: errInfo.kind,
        runtimeError: errInfo,
        ...partialUsage,
      };
    } finally {
      input.signal?.removeEventListener("abort", onAbort);
      state.activeTurn = undefined;
    }
  }

  private async steerTurnImpl(sessionId: string, prompt: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state || state.closed || !state.nativeSessionId) {
      throw new Error(`Cannot steer closed or unknown ACP session "${sessionId}"`);
    }
    await state.connection.agent.request(methods.agent.session.prompt, {
      sessionId: state.nativeSessionId,
      prompt: [{ type: "text", text: prompt }],
    });
  }

  private async terminateChildProcess(state: ActiveAcpSession): Promise<void> {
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
    if (this.onSessionClosed) {
      try {
        this.onSessionClosed(state.record.sessionId);
      } catch {
        // Ignore session closed hook errors.
      }
    }
    if (state.closed) return;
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
    const wasRunning = state.child.exitCode === null;
    try {
      state.connection.close();
    } catch {
      // Ignore already closed connection.
    }
    await waitForChildTreeTermination(state.child, 1500, wasRunning);
  }

  async terminateSession(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) {
      const inflightClose = this.closingSessions.get(sessionId);
      if (inflightClose) await inflightClose.catch(() => {});
      return;
    }
    this.sessions.delete(sessionId);
    const closePromise = this.terminateChildProcess(state).finally(() => {
      if (this.closingSessions.get(sessionId) === closePromise) {
        this.closingSessions.delete(sessionId);
      }
    });
    this.closingSessions.set(sessionId, closePromise);
    await closePromise;
  }

  async dispose(): Promise<void> {
    const activeStates = [...this.sessions.values()];
    this.sessions.clear();
    const inflightClosings = [...this.closingSessions.values()];
    await Promise.all([
      ...activeStates.map((s) => this.terminateChildProcess(s)),
      ...inflightClosings.map((p) => p.catch(() => {})),
    ]);
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose();
  }

  private async cancelSessionImpl(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    await this.terminateChildProcess(state);
    state.record = { ...state.record, status: "cancelled", updatedAt: Date.now() };
  }
}
