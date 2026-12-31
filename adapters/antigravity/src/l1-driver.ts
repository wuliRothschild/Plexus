import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  AcpHarnessAdapter,
  ANTIGRAVITY_ISOLATED_APP_DATA_NAME,
  parseCliTabModelsOutput,
  resolveAntigravityAgentApiExe,
  resolveExecutableCommand,
  resolveHarnessSessionIsolation,
  type AcpDriverOptions,
  type AntigravityRuntimeContext,
} from "@plexus/core";
import {
  classifyRuntimeError,
  detectProviderErrorBannerInText,
  type AdapterCapabilities,
  type ForkSessionInput,
  type HarnessAdapter,
  type HarnessProfile,
  type ModelTarget,
  type ResumeSessionInput,
  type RuntimeCatalogModel,
  type RuntimeDriver,
  type RuntimeEvent,
  type SendTurnInput,
  type SessionRecord,
  type SpawnSessionInput,
  type TurnOutcome,
  type UiSurfacePlugin,
} from "@plexus/protocol";
import { runAntigravityAgentApi } from "./sidecar-bridge.js";

const execFileAsync = promisify(execFile);

export type CliCommandRunner = (
  cmd: string,
  args: string[],
  opts?: { cwd?: string; signal?: AbortSignal; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

export type AgentApiCommandRunner = (
  args: string[],
  opts: { env: NodeJS.ProcessEnv; projectId?: string; signal?: AbortSignal },
) => Promise<Record<string, unknown>>;

export interface AntigravityL1Options {
  lsAddress?: string;
  csrfToken?: string;
  sidecarUrl?: string;
  sidecarToken?: string;
  agentApiExe?: string;
  appDataDir?: string;
  agyBinary?: string;
  /** Isolated harness state directory (`<PLEXUS_HOME>/harness-state`) for Plexus-owned ACP sessions. */
  harnessStateDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Optional live runtime context getter (e.g. pushed by Sidecar into PlexusDaemon memory). */
  getRuntimeContext?: () => AntigravityRuntimeContext | undefined;
  /** Optional explicit override to enable/disable official `agy acp` primary transport. */
  useAcp?: boolean;
  /** Optional injected ACP delegate for isolated Plexus-owned sessions (primarily for unit tests). */
  isolatedAcpAdapter?: HarnessAdapter;
  /** Optional injected ACP delegate for native desktop sessions (primarily for unit tests). */
  nativeAcpAdapter?: HarnessAdapter;
  getMcpServers?: AcpDriverOptions["getMcpServers"];
  onPermissionRequest?: AcpDriverOptions["onPermissionRequest"];
  onUserInputRequest?: AcpDriverOptions["onUserInputRequest"];
  onBeforeFileWrite?: AcpDriverOptions["onBeforeFileWrite"];
  onRuntimeInstanceBound?: AcpDriverOptions["onRuntimeInstanceBound"];
  onRuntimeInstanceReplaced?: AcpDriverOptions["onRuntimeInstanceReplaced"];
  onNativeSessionIdBound?: AcpDriverOptions["onNativeSessionIdBound"];
  onSessionClosed?: AcpDriverOptions["onSessionClosed"];
  cliRunner?: CliCommandRunner;
  agentApiRunner?: AgentApiCommandRunner;
  fetchImpl?: typeof fetch;
  uiSurface?: UiSurfacePlugin;
  /** Optional polling ceiling (ms) for Connect/transcript waits (`0` or omitted = wait until abort). */
  pollTimeoutMs?: number;
  /** Optional polling cadence (ms), primarily for deterministic unit tests (default `350`). */
  pollIntervalMs?: number;
}

type AntigravityTransport = "acp-isolated" | "acp-native" | "sidecar" | "connect" | "agy-cli";

interface TrackedAntigravitySession {
  record: SessionRecord;
  transport: AntigravityTransport;
  runtimeInstanceId?: string;
  closedNotified?: boolean;
  abortController?: AbortController;
}

interface TranscriptBaseline {
  lineCount: number;
  maxStepIndex: number;
}

export interface AntigravityTranscriptTurnResult {
  text: string;
  foundResponse: boolean;
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  totalTokens?: number;
}

interface RawConversationPayload {
  id?: string;
  status?: string;
  state?: {
    summary?: string;
    runState?: string;
  };
  conversation?: {
    id?: string;
    status?: string;
    state?: {
      summary?: string;
      runState?: string;
    };
  };
}

const defaultCliRunner: CliCommandRunner = async (cmd, args, opts) => {
  const res = await execFileAsync(cmd, args, {
    cwd: opts?.cwd,
    signal: opts?.signal,
    env: opts?.env,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
};

function normalizeBaseUrl(rawAddress: string): string {
  const trimmed = rawAddress.trim().replace(/\/+$/, "");
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `http://${trimmed}`;
}

/**
 * Normalizes a requested Antigravity model ID.
 * Returns `undefined` for empty or `"default"` so Antigravity uses its own valid server default
 * instead of rejecting `"default"` with `400 invalid_argument: unknown model "default"`.
 */
export function normalizeAntigravityModel(rawModelId?: string): string | undefined {
  if (!rawModelId) return undefined;
  let cleaned = rawModelId.trim();
  if (!cleaned) return undefined;
  if (/^antigravity\//i.test(cleaned)) {
    cleaned = cleaned.slice("antigravity/".length).trim();
  }
  if (!cleaned || cleaned.toLowerCase() === "default") {
    return undefined;
  }
  return cleaned;
}

function extractRpcText(payload: Record<string, unknown>): string {
  if (typeof payload.text === "string" && payload.text.trim()) return payload.text;
  if (typeof payload.result === "string" && payload.result.trim()) return payload.result;
  if (typeof payload.reply === "string" && payload.reply.trim()) return payload.reply;
  if (typeof payload.content === "string" && payload.content.trim()) return payload.content;
  const msg = payload.message as Record<string, unknown> | undefined;
  if (msg && typeof msg.text === "string" && msg.text.trim()) return msg.text;
  if (msg && typeof msg.content === "string" && msg.content.trim()) return msg.content;
  const conv = payload.conversation as { messages?: Array<{ text?: string; role?: string }> } | undefined;
  const last = conv?.messages?.[conv.messages.length - 1];
  if (last?.text) return last.text;
  return "";
}

function tryExtractJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
    if (fenced?.[1]) {
      try {
        return JSON.parse(fenced[1].trim());
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}

function resolveTranscriptPath(conversationId: string, appDataDir: string): string | undefined {
  if (!conversationId.trim() || /[/\\]|\.\./.test(conversationId)) return undefined;
  const logsDir = join(appDataDir, "brain", conversationId, ".system_generated", "logs");
  const fullPath = join(logsDir, "transcript_full.jsonl");
  if (existsSync(fullPath)) return fullPath;
  const compactPath = join(logsDir, "transcript.jsonl");
  if (existsSync(compactPath)) return compactPath;
  return undefined;
}

function readTranscriptEntries(filePath: string): Array<Record<string, unknown>> {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  const entries: Array<Record<string, unknown>> = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        entries.push(parsed as Record<string, unknown>);
      }
    } catch {
      // Skip partial/malformed JSONL lines safely while live writing is in progress.
    }
  }
  return entries;
}

/** Captures the pre-turn transcript cursor so only newly written responses are read after a turn. */
export function snapshotAntigravityTranscript(
  conversationId: string,
  appDataDir: string,
): TranscriptBaseline {
  const filePath = resolveTranscriptPath(conversationId, appDataDir);
  if (!filePath) return { lineCount: 0, maxStepIndex: -1 };
  const entries = readTranscriptEntries(filePath);
  let maxStepIndex = -1;
  for (const entry of entries) {
    if (typeof entry.step_index === "number" && Number.isFinite(entry.step_index)) {
      if (entry.step_index > maxStepIndex) maxStepIndex = entry.step_index;
    }
  }
  return { lineCount: entries.length, maxStepIndex };
}

/**
 * Extracts the latest `MODEL / PLANNER_RESPONSE` text and aggregated token usage from
 * Antigravity's local transcript JSONL (`transcript_full.jsonl`, fallback `transcript.jsonl`).
 */
export function readAntigravityTranscriptTurn(
  conversationId: string,
  appDataDir: string,
  baseline?: TranscriptBaseline,
): AntigravityTranscriptTurnResult {
  const filePath = resolveTranscriptPath(conversationId, appDataDir);
  if (!filePath) return { text: "", foundResponse: false };

  const entries = readTranscriptEntries(filePath);
  let latestText = "";
  let foundResponse = false;
  let hasUsage = false;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedReadTokens = 0;

  entries.forEach((entry, idx) => {
    if (baseline) {
      const hasStep = typeof entry.step_index === "number" && Number.isFinite(entry.step_index);
      if (hasStep && baseline.maxStepIndex >= 0) {
        if ((entry.step_index as number) <= baseline.maxStepIndex) return;
      } else if (idx < baseline.lineCount) {
        return;
      }
    }
    if (entry.source !== "MODEL" || entry.type !== "PLANNER_RESPONSE") return;

    const rawIn = entry.input_tokens;
    const rawOut = entry.output_tokens;
    const rawCache = entry.cache_read_tokens;
    if (typeof rawIn === "number" && Number.isFinite(rawIn) && rawIn >= 0) {
      inputTokens += Math.round(rawIn);
      hasUsage = true;
    }
    if (typeof rawOut === "number" && Number.isFinite(rawOut) && rawOut >= 0) {
      outputTokens += Math.round(rawOut);
      hasUsage = true;
    }
    if (typeof rawCache === "number" && Number.isFinite(rawCache) && rawCache >= 0) {
      cachedReadTokens += Math.round(rawCache);
      hasUsage = true;
    }

    if (typeof entry.content === "string" && entry.content.trim().length > 0) {
      latestText = entry.content;
      foundResponse = true;
    }
  });

  if (!hasUsage) {
    return { text: latestText, foundResponse };
  }
  const totalTokens = inputTokens + outputTokens + cachedReadTokens;
  return {
    text: latestText,
    foundResponse,
    inputTokens,
    outputTokens,
    ...(cachedReadTokens > 0 ? { cachedReadTokens } : {}),
    totalTokens,
  };
}

function unwrapConversationPayload(raw: RawConversationPayload) {
  return raw.conversation ?? raw;
}

function normalizeRunState(rawState?: string): SessionRecord["status"] | undefined {
  if (!rawState) return undefined;
  const upper = rawState.trim().toUpperCase();
  if (upper === "RUN_STATE_IDLE" || upper === "IDLE") return "idle";
  if (upper === "RUN_STATE_RUNNING" || upper === "RUNNING") return "running";
  if (upper === "RUN_STATE_WAITING" || upper === "WAITING") return "waiting";
  if (upper === "COMPLETED" || upper === "RUN_STATE_COMPLETED") return "completed";
  if (upper === "FAILED" || upper === "RUN_STATE_ERROR" || upper === "ERROR") return "failed";
  if (upper === "CANCELLED" || upper === "RUN_STATE_CANCELLED") return "cancelled";
  return undefined;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolveSleep) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolveSleep();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolveSleep();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function withAntigravityDeepLink(record: SessionRecord): SessionRecord {
  if (!record.nativeSessionId || record.nativeDeepLink) return record;
  return {
    ...record,
    nativeDeepLink: `conversation://${record.nativeSessionId}`,
  };
}

/**
 * Antigravity L1 Native Runtime Driver.
 *
 * Executes Antigravity sessions primarily over the official `agy acp` server (`AcpHarnessAdapter`):
 * - Plexus-owned sessions run inside an isolated `--gemini-dir` / `--app-data-dir antigravity-plexus`
 *   overlay under `<PLEXUS_HOME>/harness-state/antigravity/` so they never pollute Antigravity Desktop UI.
 * - Bound Desktop native conversations (`nativeUnrestricted: true`) resume strictly in place via
 *   `agy acp --app-data-dir antigravity` (`session/resume` / `session/load`) with full multi-turn memory,
 *   live streaming, images, and `turnUsage` — never creating or deleting throwaway conversations.
 */
export class AntigravityL1RuntimeDriver implements RuntimeDriver {
  readonly harnessId = "antigravity" as const;
  readonly tier = "L1" as const;

  private readonly env: NodeJS.ProcessEnv;
  private readonly hasExplicitEnv: boolean;
  private readonly explicitAgyBinary?: string;
  private readonly explicitLsAddress?: string;
  private readonly explicitCsrfToken?: string;
  private readonly explicitSidecarUrl?: string;
  private readonly explicitSidecarToken?: string;
  private readonly explicitAgentApiExe?: string;
  private readonly explicitAppDataDir?: string;
  private readonly harnessStateDir?: string;
  private readonly explicitUseAcp?: boolean;
  private readonly explicitIsolatedAcp?: HarnessAdapter;
  private readonly explicitNativeAcp?: HarnessAdapter;
  private readonly getMcpServers?: AcpDriverOptions["getMcpServers"];
  private readonly onPermissionRequest?: AcpDriverOptions["onPermissionRequest"];
  private readonly onUserInputRequest?: AcpDriverOptions["onUserInputRequest"];
  private readonly onBeforeFileWrite?: AcpDriverOptions["onBeforeFileWrite"];
  private readonly onRuntimeInstanceBound?: AcpDriverOptions["onRuntimeInstanceBound"];
  private readonly onRuntimeInstanceReplaced?: AcpDriverOptions["onRuntimeInstanceReplaced"];
  private readonly onNativeSessionIdBound?: AcpDriverOptions["onNativeSessionIdBound"];
  private readonly onSessionClosed?: AcpDriverOptions["onSessionClosed"];
  private readonly getRuntimeContext?: () => AntigravityRuntimeContext | undefined;
  private readonly cliRunner: CliCommandRunner;
  private readonly hasExplicitCliRunner: boolean;
  private readonly hasExplicitFetch: boolean;
  private readonly agentApiRunner: AgentApiCommandRunner;
  private readonly fetchImpl: typeof fetch;
  private readonly pollTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly sessions = new Map<string, TrackedAntigravitySession>();
  private isolatedAcpDelegate?: HarnessAdapter;
  private nativeAcpDelegate?: HarnessAdapter;
  private cachedModels?: { models: RuntimeCatalogModel[]; updatedAt: number };

  constructor(options: AntigravityL1Options = {}) {
    this.hasExplicitEnv = options.env !== undefined;
    this.env = options.env ?? process.env;
    this.explicitLsAddress = options.lsAddress;
    this.explicitCsrfToken = options.csrfToken;
    this.explicitSidecarUrl = options.sidecarUrl;
    this.explicitSidecarToken = options.sidecarToken;
    this.explicitAgentApiExe = options.agentApiExe;
    this.explicitAppDataDir = options.appDataDir;
    this.explicitAgyBinary = options.agyBinary;
    this.harnessStateDir = options.harnessStateDir;
    this.explicitUseAcp = options.useAcp;
    this.explicitIsolatedAcp = options.isolatedAcpAdapter;
    this.explicitNativeAcp = options.nativeAcpAdapter;
    this.getMcpServers = options.getMcpServers;
    this.onPermissionRequest = options.onPermissionRequest;
    this.onUserInputRequest = options.onUserInputRequest;
    this.onBeforeFileWrite = options.onBeforeFileWrite;
    this.onRuntimeInstanceBound = options.onRuntimeInstanceBound;
    this.onRuntimeInstanceReplaced = options.onRuntimeInstanceReplaced;
    this.onNativeSessionIdBound = options.onNativeSessionIdBound;
    this.onSessionClosed = options.onSessionClosed;
    this.getRuntimeContext = options.getRuntimeContext;
    this.hasExplicitCliRunner = options.cliRunner !== undefined;
    this.hasExplicitFetch = options.fetchImpl !== undefined;
    this.cliRunner = options.cliRunner ?? defaultCliRunner;
    this.agentApiRunner = options.agentApiRunner ?? runAntigravityAgentApi;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.pollTimeoutMs = options.pollTimeoutMs ?? 0;
    this.pollIntervalMs = Math.max(10, options.pollIntervalMs ?? 350);
  }

  private getConnectCredentials(): { baseUrl: string; csrfToken: string } | undefined {
    const ctx = this.getRuntimeContext?.();
    const lsAddress = (
      this.explicitLsAddress ??
      this.env.ANTIGRAVITY_LS_ADDRESS ??
      ctx?.lsAddress
    )?.trim();
    const csrfToken = (
      this.explicitCsrfToken ??
      this.env.ANTIGRAVITY_CSRF_TOKEN ??
      ctx?.csrfToken
    )?.trim();
    if (!lsAddress || !csrfToken) return undefined;
    return { baseUrl: normalizeBaseUrl(lsAddress), csrfToken };
  }

  private getSidecarBridge(): { url: string; token?: string; projectId?: string } | undefined {
    const ctx = this.getRuntimeContext?.();
    const rawUrl = (this.explicitSidecarUrl ?? ctx?.sidecarUrl)?.trim();
    if (!rawUrl) return undefined;
    const token = (this.explicitSidecarToken ?? ctx?.sidecarToken)?.trim();
    const projectId = (ctx?.projectId ?? this.env.ANTIGRAVITY_PROJECT_ID)?.trim();
    return {
      url: rawUrl.replace(/\/+$/, ""),
      ...(token ? { token } : {}),
      ...(projectId ? { projectId } : {}),
    };
  }

  private getAgentApiExe(): string | undefined {
    const ctx = this.getRuntimeContext?.();
    const direct = (
      this.explicitAgentApiExe ??
      ctx?.agentApiExe ??
      this.env.ANTIGRAVITY_AGENTAPI_EXE
    )?.trim();
    if (direct) return direct;
    if (!this.hasExplicitEnv && !this.hasExplicitCliRunner) {
      return resolveAntigravityAgentApiExe(this.env);
    }
    return undefined;
  }

  private getAppDataDir(): string {
    const ctx = this.getRuntimeContext?.();
    const explicit = (
      this.explicitAppDataDir ??
      ctx?.appDataDir ??
      this.env.ANTIGRAVITY_APP_DATA_DIR
    )?.trim();
    if (explicit) return explicit;
    const home = this.env.USERPROFILE?.trim() || this.env.HOME?.trim() || homedir();
    return join(home, ".gemini", "antigravity");
  }

  private getIsolatedBrainDir(): string | undefined {
    if (!this.harnessStateDir?.trim()) return undefined;
    return join(
      this.harnessStateDir,
      "antigravity",
      "gemini",
      ANTIGRAVITY_ISOLATED_APP_DATA_NAME,
      "brain",
    );
  }

  private resolveAgyBinary(): string {
    if (this.explicitAgyBinary?.trim()) return this.explicitAgyBinary.trim();
    if (!this.hasExplicitCliRunner) {
      const discovered = resolveExecutableCommand("agy", this.env);
      if (discovered) return discovered;
    }
    return "agy";
  }

  private shouldUseAcp(): boolean {
    if (this.explicitIsolatedAcp || this.explicitNativeAcp) return true;
    if (this.explicitUseAcp === false) return false;
    if (this.explicitUseAcp === true) return true;
    // Preserve explicit mock-driven Connect/Sidecar/CLI unit tests without spawning a real `agy` process.
    if (
      this.hasExplicitCliRunner ||
      this.hasExplicitFetch ||
      this.explicitLsAddress ||
      this.explicitCsrfToken ||
      this.explicitSidecarUrl
    ) {
      return false;
    }
    const candidate = this.explicitAgyBinary?.trim() || "agy";
    return resolveExecutableCommand(candidate, this.env) !== undefined;
  }

  private buildAcpProfile(args: string[]): HarnessProfile {
    return {
      id: "antigravity",
      displayName: "Google Antigravity",
      transport: "acp-stdio",
      command: this.resolveAgyBinary(),
      args,
      modelInjection: { mode: "none" },
      permissionPolicy: "auto-edit",
      advertiseFsWrite: false,
      injectPlexusMcp: Boolean(this.getMcpServers),
      enabled: true,
      defaultForExternalModels: false,
    };
  }

  private getIsolatedAcpAdapter(): HarnessAdapter {
    if (this.explicitIsolatedAcp) return this.explicitIsolatedAcp;
    if (!this.isolatedAcpDelegate) {
      this.isolatedAcpDelegate = new AcpHarnessAdapter({
        profile: this.buildAcpProfile(["acp"]),
        harnessStateDir: this.harnessStateDir,
        getMcpServers: this.getMcpServers,
        onPermissionRequest: this.onPermissionRequest,
        onUserInputRequest: this.onUserInputRequest,
        onBeforeFileWrite: this.onBeforeFileWrite,
        onRuntimeInstanceBound: this.onRuntimeInstanceBound,
        onRuntimeInstanceReplaced: this.onRuntimeInstanceReplaced,
        onNativeSessionIdBound: this.onNativeSessionIdBound,
        onSessionClosed: this.onSessionClosed,
        env: this.env,
      });
    }
    return this.isolatedAcpDelegate;
  }

  private getNativeAcpAdapter(): HarnessAdapter {
    if (this.explicitNativeAcp) return this.explicitNativeAcp;
    if (!this.nativeAcpDelegate) {
      this.nativeAcpDelegate = new AcpHarnessAdapter({
        profile: this.buildAcpProfile(["acp", "--app-data-dir", "antigravity"]),
        getMcpServers: this.getMcpServers,
        onPermissionRequest: this.onPermissionRequest,
        onUserInputRequest: this.onUserInputRequest,
        onBeforeFileWrite: this.onBeforeFileWrite,
        onRuntimeInstanceBound: this.onRuntimeInstanceBound,
        onRuntimeInstanceReplaced: this.onRuntimeInstanceReplaced,
        onNativeSessionIdBound: this.onNativeSessionIdBound,
        onSessionClosed: this.onSessionClosed,
        env: this.env,
      });
    }
    return this.nativeAcpDelegate;
  }

  private commitNonAcpSession(
    sessionId: string,
    record: SessionRecord,
    transport: Exclude<AntigravityTransport, "acp-isolated" | "acp-native">,
  ): SessionRecord {
    const runtimeInstanceId = `rt_${randomUUID()}`;
    if (
      this.onRuntimeInstanceBound &&
      !this.onRuntimeInstanceBound(sessionId, runtimeInstanceId)
    ) {
      const err = new Error(
        `Antigravity runtime instance binding rejected for session "${sessionId}"`,
      ) as Error & { code?: string };
      err.code = "runtime_instance_rejected";
      throw err;
    }
    this.sessions.set(sessionId, {
      record,
      transport,
      runtimeInstanceId,
      closedNotified: false,
    });
    if (record.nativeSessionId && this.onNativeSessionIdBound) {
      try {
        this.onNativeSessionIdBound(sessionId, record.nativeSessionId, runtimeInstanceId);
      } catch {
        // Ignore callback error.
      }
    }
    return record;
  }

  private emitNonAcpClosedOnce(entry: TrackedAntigravitySession): void {
    if (!entry.runtimeInstanceId || entry.closedNotified) return;
    entry.closedNotified = true;
    if (this.onSessionClosed) {
      try {
        this.onSessionClosed(entry.record.sessionId, entry.runtimeInstanceId);
      } catch {
        // Ignore callback error.
      }
    }
  }

  private getAcpDelegateForTransport(transport: AntigravityTransport): HarnessAdapter | undefined {
    if (transport === "acp-isolated") return this.getIsolatedAcpAdapter();
    if (transport === "acp-native") return this.getNativeAcpAdapter();
    return undefined;
  }

  private chooseAcpResumeTransport(input: ResumeSessionInput): "acp-isolated" | "acp-native" {
    if (input.nativeIsolatedOnly) return "acp-isolated";
    if (input.nativeUnrestricted) return "acp-native";
    const nativeId = input.nativeSessionId?.trim();
    if (nativeId && !/[/\\]|\.\./.test(nativeId)) {
      const isoBrain = this.getIsolatedBrainDir();
      if (isoBrain && existsSync(join(isoBrain, nativeId))) {
        return "acp-isolated";
      }
      const desktopBrain = join(this.getAppDataDir(), "brain", nativeId);
      if (existsSync(desktopBrain)) {
        return "acp-native";
      }
    }
    return "acp-isolated";
  }

  private async hasAgyCli(): Promise<boolean> {
    try {
      await this.cliRunner(this.resolveAgyBinary(), ["--version"], { env: this.env });
      return true;
    } catch {
      return false;
    }
  }

  async isAvailable(): Promise<boolean> {
    if (this.shouldUseAcp()) {
      const iso = this.explicitIsolatedAcp ?? this.isolatedAcpDelegate;
      if (iso) return iso.runtime.isAvailable();
      return true;
    }
    if (this.getConnectCredentials()) return true;
    if (this.getSidecarBridge()) return true;
    return this.hasAgyCli();
  }

  async listModels(opts?: { refresh?: boolean }): Promise<RuntimeCatalogModel[]> {
    const now = Date.now();
    if (!opts?.refresh && this.cachedModels && now - this.cachedModels.updatedAt < 60_000) {
      return this.cachedModels.models;
    }
    const merged = new Map<string, RuntimeCatalogModel>();
    try {
      const { stdout } = await this.cliRunner(this.resolveAgyBinary(), ["models"], { env: this.env });
      for (const m of parseCliTabModelsOutput(stdout, "antigravity")) {
        merged.set(m.modelId, m);
      }
    } catch {
      // Ignore CLI listing errors and fall back to ACP cached models if available.
    }
    if (this.isolatedAcpDelegate?.runtime.listModels) {
      try {
        for (const m of await this.isolatedAcpDelegate.runtime.listModels(opts)) {
          if (!merged.has(m.modelId)) merged.set(m.modelId, m);
        }
      } catch {
        // Non-fatal.
      }
    }
    const models = [...merged.values()];
    if (models.length > 0) {
      this.cachedModels = { models, updatedAt: Date.now() };
      return models;
    }
    return this.cachedModels?.models ?? [];
  }

  ownsModel(target: ModelTarget): boolean {
    const provider = target.providerId.trim();
    if (provider && provider !== "antigravity" && provider !== "default") {
      return false;
    }
    return target.harnessId === "antigravity" || provider === "antigravity";
  }

  private async callConversationService<T = Record<string, unknown>>(
    creds: { baseUrl: string; csrfToken: string },
    method: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T> {
    const res = await this.fetchImpl(
      `${creds.baseUrl}/product.v1.ConversationService/${method}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": creds.csrfToken,
        },
        body: JSON.stringify(body),
        signal,
      },
    );
    const raw = await res.text();
    if (!res.ok) {
      throw new Error(
        `Antigravity ConversationService.${method} failed (${res.status}): ${raw || res.statusText}`,
      );
    }
    return (raw ? JSON.parse(raw) : {}) as T;
  }

  private async postSidecarSendMessage(
    sidecar: { url: string; token?: string; projectId?: string },
    payload: {
      conversationId: string;
      message: string;
      model?: string;
      asUser?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<void> {
    const query = sidecar.token ? `?token=${encodeURIComponent(sidecar.token)}` : "";
    const res = await this.fetchImpl(`${sidecar.url}/_sidecar/send-message${query}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(sidecar.token ? { "X-Sidecar-Token": sidecar.token } : {}),
      },
      body: JSON.stringify({
        conversationId: payload.conversationId,
        message: payload.message,
        ...(payload.asUser ? { asUser: true } : {}),
        ...(payload.model ? { model: payload.model } : {}),
        ...(sidecar.projectId ? { projectId: sidecar.projectId } : {}),
      }),
      signal,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => res.statusText);
      throw new Error(`Antigravity Sidecar send-message failed (${res.status}): ${errText}`);
    }
  }

  private async waitForTurnCompletion(opts: {
    creds?: { baseUrl: string; csrfToken: string };
    conversationId: string;
    baseline: TranscriptBaseline;
    isInPlaceContinuation: boolean;
    signal: AbortSignal;
  }): Promise<{ summaryText: string; transcript: AntigravityTranscriptTurnResult }> {
    const { creds, conversationId, baseline, isInPlaceContinuation, signal } = opts;
    const appDataDir = this.getAppDataDir();
    const startedAt = Date.now();
    const deadline = this.pollTimeoutMs > 0 ? startedAt + this.pollTimeoutMs : Number.POSITIVE_INFINITY;
    const inPlaceStartGraceMs = Math.min(2_500, Math.max(this.pollIntervalMs * 4, 40));

    let sawRunning = !isInPlaceContinuation;
    let summaryText = "";

    while (!signal.aborted && Date.now() < deadline) {
      const transcript = readAntigravityTranscriptTurn(conversationId, appDataDir, baseline);
      if (creds) {
        const stateRes = await this.callConversationService<RawConversationPayload>(
          creds,
          "GetConversation",
          { conversationId },
          signal,
        );
        const conv = unwrapConversationPayload(stateRes);
        const rawState = conv?.state?.runState ?? conv?.status ?? "";
        const normalizedState = normalizeRunState(rawState);
        if (typeof conv?.state?.summary === "string" && conv.state.summary.trim()) {
          summaryText = conv.state.summary;
        }

        if (normalizedState === "running") {
          sawRunning = true;
        } else if (normalizedState === "failed" || normalizedState === "cancelled") {
          throw new Error(`Antigravity conversation ${conversationId} ended with ${rawState}`);
        } else if (normalizedState === "idle" || normalizedState === "completed") {
          if (sawRunning || transcript.foundResponse) {
            const finalTranscript = readAntigravityTranscriptTurn(conversationId, appDataDir, baseline);
            return { summaryText, transcript: finalTranscript };
          }
          if (Date.now() - startedAt >= inPlaceStartGraceMs) {
            const finalTranscript = readAntigravityTranscriptTurn(conversationId, appDataDir, baseline);
            return { summaryText, transcript: finalTranscript };
          }
        }
      } else if (transcript.foundResponse) {
        return { summaryText: "", transcript };
      }

      await sleepAbortable(this.pollIntervalMs, signal);
    }

    if (signal.aborted) {
      throw new Error("Antigravity turn aborted");
    }
    const finalTranscript = readAntigravityTranscriptTurn(conversationId, appDataDir, baseline);
    return { summaryText, transcript: finalTranscript };
  }

  async spawnSession(input: SpawnSessionInput): Promise<SessionRecord> {
    if (!this.ownsModel(input.modelTarget)) {
      throw new Error(
        `Antigravity L1 driver cannot execute foreign model "${input.modelTarget.providerId}/${input.modelTarget.modelId}" (Model-to-Runtime Sovereignty enforced).`,
      );
    }

    // Primary L1 path: Official `agy acp` in isolated Plexus state directory (zero desktop UI pollution).
    if (this.shouldUseAcp()) {
      const delegate = this.getIsolatedAcpAdapter();
      const rawRecord = await delegate.runtime.spawnSession(input);
      const record = withAntigravityDeepLink(rawRecord);
      this.sessions.set(input.sessionId, { record, transport: "acp-isolated" });
      return record;
    }

    const now = Date.now();
    const normalizedModel = normalizeAntigravityModel(input.modelTarget.modelId);
    const creds = this.getConnectCredentials();

    if (creds) {
      const rpcRes = await this.callConversationService<RawConversationPayload & { conversationId?: string }>(
        creds,
        "CreateConversation",
        {
          title: `Plexus ${input.role ?? "Agent"} (${input.sessionId})`,
          ...(normalizedModel ? { model: normalizedModel } : {}),
          tags: ["plexus", ...(input.role ? [input.role] : [])],
          prompt: [{ text: input.systemPrompt || "Initialized Plexus native session." }],
        },
      );

      const nativeId = rpcRes.conversation?.id ?? rpcRes.conversationId ?? rpcRes.id;
      if (!nativeId) {
        throw new Error("Antigravity CreateConversation response did not return conversation id.");
      }

      const record: SessionRecord = {
        sessionId: input.sessionId,
        harnessId: "antigravity",
        runtimeTier: "L1",
        modelTarget: input.modelTarget,
        nativeSessionId: nativeId,
        nativeDeepLink: `conversation://${nativeId}`,
        cwd: input.cwd,
        workspaceMode: "inherit",
        status: "idle",
        parentSessionId: input.parentSessionId,
        role: input.role,
        createdAt: now,
        updatedAt: now,
      };
      return this.commitNonAcpSession(input.sessionId, record, "connect");
    }

    if (await this.hasAgyCli()) {
      const args = ["--print", "--output-format", "json"];
      if (normalizedModel) args.push("--model", normalizedModel);
      args.push(input.systemPrompt || "Initialized Plexus native session.");

      const cliOut = await this.cliRunner(this.resolveAgyBinary(), args, {
        cwd: input.cwd,
        env: this.env,
      });

      let nativeId = `agy-cli-${input.sessionId}`;
      try {
        const parsed = JSON.parse(cliOut.stdout) as {
          conversationId?: string;
          conversation_id?: string;
          session_id?: string;
          id?: string;
        };
        nativeId =
          parsed.conversationId ?? parsed.conversation_id ?? parsed.session_id ?? parsed.id ?? nativeId;
      } catch {
        const line = cliOut.stdout.trim();
        if (line && /^[a-zA-Z0-9._-]+$/.test(line)) nativeId = line;
      }

      const record: SessionRecord = {
        sessionId: input.sessionId,
        harnessId: "antigravity",
        runtimeTier: "L1",
        modelTarget: input.modelTarget,
        nativeSessionId: nativeId,
        nativeDeepLink: `conversation://${nativeId}`,
        cwd: input.cwd,
        workspaceMode: "inherit",
        status: "idle",
        parentSessionId: input.parentSessionId,
        role: input.role,
        createdAt: now,
        updatedAt: now,
      };
      return this.commitNonAcpSession(input.sessionId, record, "agy-cli");
    }

    throw new Error(
      "Antigravity L1 runtime unavailable: install 'agy' CLI, connect Antigravity Sidecar, or set ANTIGRAVITY_LS_ADDRESS + ANTIGRAVITY_CSRF_TOKEN.",
    );
  }

  async resumeSession(input: ResumeSessionInput): Promise<SessionRecord> {
    const existing = this.sessions.get(input.sessionId);
    if (existing) {
      if (input.nativeIsolatedOnly && existing.transport !== "acp-isolated") {
        throw new Error(
          `Antigravity session "${input.sessionId}" is bound to non-isolated transport "${existing.transport}"; refusing nativeIsolatedOnly resume`,
        );
      }
      const acpDelegate = this.getAcpDelegateForTransport(existing.transport);
      if (!acpDelegate) {
        if (existing.record.status !== "failed" && existing.record.status !== "cancelled") {
          return existing.record;
        }
        await this.terminateSession(input.sessionId);
      } else {
        const live = await acpDelegate.runtime.getSessionStatus(input.sessionId);
        if (live && live.status !== "failed" && live.status !== "cancelled") {
          existing.record = withAntigravityDeepLink(live);
          return existing.record;
        }
        await this.terminateSession(input.sessionId);
      }
    }

    const modelTarget: ModelTarget = input.modelTarget ?? {
      harnessId: "antigravity",
      providerId: "antigravity",
      modelId: "default",
    };
    if (!this.ownsModel(modelTarget)) {
      throw new Error(
        `Antigravity L1 driver cannot resume foreign model "${modelTarget.providerId}/${modelTarget.modelId}" (Model-to-Runtime Sovereignty enforced).`,
      );
    }

    // Strict entry invariant: Plexus-owned workflow sessions (`nativeIsolatedOnly`) MUST use the
    // isolated ACP overlay and MUST NEVER degrade to desktop Sidecar/Connect/CLI transports.
    if (input.nativeIsolatedOnly) {
      if (!this.shouldUseAcp()) {
        throw new Error(
          "Antigravity isolated ACP runtime is unavailable; refusing fallback to desktop Antigravity transport for Plexus-owned session",
        );
      }
      if (!this.explicitIsolatedAcp) {
        const isolation = resolveHarnessSessionIsolation({
          profile: this.buildAcpProfile(["acp"]),
          harnessStateDir: this.harnessStateDir,
          permissionPolicy: input.permissionPolicy ?? "auto-edit",
          baseEnv: this.env,
        });
        if (isolation.kind === "none") {
          throw new Error(
            "Antigravity isolated session overlay directory is unavailable; refusing fallback to desktop Antigravity storage",
          );
        }
      }
    }

    // Primary L1 path: Official `agy acp` in-place `session/resume` / `session/load`.
    if (this.shouldUseAcp()) {
      const transport = this.chooseAcpResumeTransport(input);
      const delegate =
        transport === "acp-native" ? this.getNativeAcpAdapter() : this.getIsolatedAcpAdapter();
      if (!delegate.runtime.resumeSession) {
        throw new Error("Antigravity ACP delegate does not support resumeSession");
      }
      const rawRecord = await delegate.runtime.resumeSession({
        ...input,
        modelTarget,
        ...(transport === "acp-native" ? { nativeUnrestricted: true } : {}),
        ...(input.nativeIsolatedOnly ? { nativeIsolatedOnly: true } : {}),
      });
      const record = withAntigravityDeepLink(rawRecord);
      this.sessions.set(input.sessionId, { record, transport });
      return record;
    }

    const sidecar = this.getSidecarBridge();
    const creds = this.getConnectCredentials();
    const transport: AntigravityTransport | undefined = sidecar
      ? "sidecar"
      : creds
        ? "connect"
        : (await this.hasAgyCli())
          ? "agy-cli"
          : undefined;
    if (!transport) {
      throw new Error(
        "Antigravity L1 runtime unavailable: install 'agy' CLI, connect Antigravity Sidecar, or set ANTIGRAVITY_LS_ADDRESS + ANTIGRAVITY_CSRF_TOKEN.",
      );
    }

    const now = Date.now();
    const record: SessionRecord = {
      sessionId: input.sessionId,
      harnessId: "antigravity",
      runtimeTier: "L1",
      modelTarget,
      nativeSessionId: input.nativeSessionId,
      nativeDeepLink: `conversation://${input.nativeSessionId}`,
      cwd: input.cwd,
      workspaceMode: "inherit",
      status: "idle",
      parentSessionId: input.parentSessionId,
      role: input.role,
      createdAt: now,
      updatedAt: now,
    };
    return this.commitNonAcpSession(input.sessionId, record, transport);
  }

  async forkSession(input: ForkSessionInput): Promise<SessionRecord> {
    if (!this.shouldUseAcp()) {
      throw new Error("Antigravity native fork requires official 'agy acp' transport");
    }
    const delegate = this.getIsolatedAcpAdapter();
    if (!delegate.runtime.forkSession) {
      throw new Error("Antigravity ACP delegate does not support forkSession");
    }
    const rawRecord = await delegate.runtime.forkSession(input);
    const record = withAntigravityDeepLink(rawRecord);
    this.sessions.set(input.newSessionId, { record, transport: "acp-isolated" });
    return record;
  }

  async sendTurn(
    input: SendTurnInput,
    onEvent?: (event: RuntimeEvent) => void,
  ): Promise<TurnOutcome> {
    const entry = this.sessions.get(input.sessionId);
    if (!entry) {
      throw new Error(`Unknown Antigravity session "${input.sessionId}"`);
    }

    // Primary L1 path: Official `agy acp` streaming turn (full memory, zero throwaway chats).
    const acpDelegate = this.getAcpDelegateForTransport(entry.transport);
    if (acpDelegate) {
      entry.record = { ...entry.record, status: "running", updatedAt: Date.now() };
      const outcome = await acpDelegate.runtime.sendTurn(input, onEvent);
      entry.record = {
        ...entry.record,
        status:
          outcome.status === "completed"
            ? "idle"
            : outcome.status === "cancelled"
              ? "cancelled"
              : "failed",
        updatedAt: Date.now(),
      };
      return outcome;
    }

    const abortController = new AbortController();
    entry.abortController = abortController;
    if (input.signal) {
      input.signal.addEventListener("abort", () => abortController.abort(), { once: true });
    }
    entry.record = { ...entry.record, status: "running", updatedAt: Date.now() };

    const promptText = input.outputSchema
      ? `${input.prompt}\n\n---\nWhen you have finished, return your final result as a JSON value conforming to this JSON Schema:\n\n${JSON.stringify(input.outputSchema, null, 2)}\n\nReturn the conforming JSON directly — do not wrap it or add commentary.`
      : input.prompt;
    const normalizedModel = normalizeAntigravityModel(entry.record.modelTarget.modelId);
    const nativeConvId = entry.record.nativeSessionId;
    const appDataDir = this.getAppDataDir();
    const baseline = nativeConvId
      ? snapshotAntigravityTranscript(nativeConvId, appDataDir)
      : { lineCount: 0, maxStepIndex: -1 };

    try {
      let text = "";
      let inputTokens: number | undefined;
      let outputTokens: number | undefined;
      let cachedReadTokens: number | undefined;
      let cachedWriteTokens: number | undefined;
      let thoughtTokens: number | undefined;
      let totalTokens: number | undefined;

      const assignUsage = (rawUsage: unknown) => {
        if (!rawUsage || typeof rawUsage !== "object") return;
        const u = rawUsage as Record<string, unknown>;
        const pick = (...keys: string[]) => {
          for (const k of keys) {
            const v = u[k];
            if (typeof v === "number" && Number.isFinite(v) && v >= 0) return Math.round(v);
          }
          return undefined;
        };
        inputTokens = pick("inputTokens", "input_tokens", "promptTokens", "prompt_tokens");
        outputTokens = pick("outputTokens", "output_tokens", "completionTokens", "completion_tokens");
        cachedReadTokens = pick(
          "cachedReadTokens",
          "cacheReadTokens",
          "cache_read_tokens",
          "cache_read_input_tokens",
          "cachedTokens",
        );
        cachedWriteTokens = pick("cachedWriteTokens", "cacheWriteTokens", "cache_creation_input_tokens");
        thoughtTokens = pick("thoughtTokens", "reasoningTokens", "reasoning_tokens");
        const explicitTotal = pick("totalTokens", "total_tokens", "total");
        if (explicitTotal !== undefined) {
          totalTokens = explicitTotal;
        } else if (
          inputTokens !== undefined ||
          outputTokens !== undefined ||
          cachedReadTokens !== undefined ||
          cachedWriteTokens !== undefined
        ) {
          totalTokens =
            (inputTokens ?? 0) +
            (outputTokens ?? 0) +
            (cachedReadTokens ?? 0) +
            (cachedWriteTokens ?? 0);
        }
      };

      const applyTranscriptResult = (tr: AntigravityTranscriptTurnResult, fallbackSummary: string) => {
        text = tr.foundResponse ? tr.text : fallbackSummary;
        if (
          tr.inputTokens !== undefined ||
          tr.outputTokens !== undefined ||
          tr.totalTokens !== undefined
        ) {
          assignUsage(tr);
        }
      };

      const sidecar = this.getSidecarBridge();
      const creds = this.getConnectCredentials();
      const agentApiExe = this.getAgentApiExe();
      let handled = false;

      // Legacy fallback Priority 1: Live Antigravity Sidecar (`agentapi send-message --as-user`).
      if (sidecar && nativeConvId) {
        try {
          await this.postSidecarSendMessage(
            sidecar,
            {
              conversationId: nativeConvId,
              message: promptText,
              asUser: true,
              ...(normalizedModel ? { model: normalizedModel } : {}),
            },
            abortController.signal,
          );
          const { summaryText, transcript } = await this.waitForTurnCompletion({
            creds,
            conversationId: nativeConvId,
            baseline,
            isInPlaceContinuation: true,
            signal: abortController.signal,
          });
          applyTranscriptResult(transcript, summaryText);
          handled = true;
        } catch (err) {
          if (abortController.signal.aborted) throw err;
        }
      }

      // Legacy fallback Priority 2: Connect SendMessage -> direct agentapi -> agy --resume.
      // NEVER fakes continuation by calling CreateConversation + deleting a blank temporary chat.
      if (!handled && (entry.transport === "connect" || creds)) {
        if (!creds) {
          throw new Error("Antigravity Connect credentials lost mid-session.");
        }
        try {
          const rpcRes = await this.callConversationService<Record<string, unknown>>(
            creds,
            "SendMessage",
            {
              conversationId: nativeConvId,
              prompt: [{ text: promptText }],
              ...(input.images?.length
                ? {
                    attachments: input.images.map((img) => ({
                      mimeType: img.mimeType,
                      base64Data: img.base64Data,
                    })),
                  }
                : {}),
            },
            abortController.signal,
          );
          text = extractRpcText(rpcRes);
          const rpcMeta = rpcRes._meta as Record<string, unknown> | undefined;
          assignUsage(rpcRes.usage ?? rpcMeta?.usage);
          handled = true;
        } catch (sendErr) {
          const msg = sendErr instanceof Error ? sendErr.message : String(sendErr);
          if (!/\b(404|unimplemented)\b/i.test(msg)) {
            throw sendErr;
          }

          if (!handled && agentApiExe && nativeConvId) {
            const agentEnv: NodeJS.ProcessEnv = {
              ...this.env,
              ANTIGRAVITY_AGENTAPI_EXE: agentApiExe,
              ANTIGRAVITY_LS_ADDRESS: creds.baseUrl,
              ANTIGRAVITY_CSRF_TOKEN: creds.csrfToken,
            };
            const ctxProject = this.getRuntimeContext?.()?.projectId ?? this.env.ANTIGRAVITY_PROJECT_ID;
            const asUserArgs = ["send-message", "--as-user"];
            if (normalizedModel) asUserArgs.push(`--model=${normalizedModel}`);
            asUserArgs.push(nativeConvId, promptText);
            try {
              await this.agentApiRunner(asUserArgs, {
                env: agentEnv,
                projectId: ctxProject,
                signal: abortController.signal,
              });
              handled = true;
            } catch (asUserErr) {
              if (abortController.signal.aborted) throw asUserErr;
              try {
                await this.agentApiRunner(["send-message", nativeConvId, promptText], {
                  env: agentEnv,
                  projectId: ctxProject,
                  signal: abortController.signal,
                });
                handled = true;
              } catch (plainErr) {
                if (abortController.signal.aborted) throw plainErr;
              }
            }
            if (handled) {
              const { summaryText, transcript } = await this.waitForTurnCompletion({
                creds,
                conversationId: nativeConvId,
                baseline,
                isInPlaceContinuation: true,
                signal: abortController.signal,
              });
              applyTranscriptResult(transcript, summaryText);
            }
          }

          if (!handled && nativeConvId && (await this.hasAgyCli())) {
            const cliArgs = ["--resume", nativeConvId, "--print", "--output-format", "json"];
            if (normalizedModel) cliArgs.push("--model", normalizedModel);
            cliArgs.push(promptText);
            const res = await this.cliRunner(this.resolveAgyBinary(), cliArgs, {
              cwd: entry.record.cwd,
              signal: abortController.signal,
              env: this.env,
            });
            try {
              const parsed = JSON.parse(res.stdout) as Record<string, unknown>;
              text = extractRpcText(parsed) || res.stdout.trim();
              const parsedMeta = parsed._meta as Record<string, unknown> | undefined;
              assignUsage(parsed.usage ?? parsedMeta?.usage);
            } catch {
              text = res.stdout.trim();
            }
            handled = true;
          }

          if (!handled) {
            throw new Error(
              `Antigravity in-place continuation unavailable for conversation "${nativeConvId ?? entry.record.sessionId}": ConversationService.SendMessage is unsupported, Antigravity Sidecar is offline, and 'agy' CLI/ACP is not available. Ensure 'agy' is installed on PATH or connect the Antigravity Sidecar.`,
            );
          }
        }
      }

      // Legacy fallback Priority 3: Official `agy` CLI `--resume` when no Connect creds exist.
      if (!handled) {
        const cliArgs = [
          ...(nativeConvId ? ["--resume", nativeConvId] : []),
          "--print",
          "--output-format",
          "json",
          ...(normalizedModel ? ["--model", normalizedModel] : []),
          promptText,
        ];
        const res = await this.cliRunner(this.resolveAgyBinary(), cliArgs, {
          cwd: entry.record.cwd,
          signal: abortController.signal,
          env: this.env,
        });
        try {
          const parsed = JSON.parse(res.stdout) as Record<string, unknown>;
          text = extractRpcText(parsed) || res.stdout.trim();
          const parsedMeta = parsed._meta as Record<string, unknown> | undefined;
          assignUsage(parsed.usage ?? parsedMeta?.usage);
        } catch {
          text = res.stdout.trim();
        }
      }

      if (text) {
        onEvent?.({ kind: "token", data: { sessionId: input.sessionId, delta: text } });
      }
      if (
        inputTokens !== undefined ||
        outputTokens !== undefined ||
        totalTokens !== undefined
      ) {
        onEvent?.({
          kind: "usage",
          data: {
            inputTokens: inputTokens ?? 0,
            outputTokens: outputTokens ?? 0,
            ...(cachedReadTokens !== undefined
              ? { cachedTokens: cachedReadTokens, cachedReadTokens }
              : {}),
            ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
            ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
            ...(totalTokens !== undefined ? { totalTokens } : {}),
            source: "provider",
          },
        });
      }

      const bannerErr = detectProviderErrorBannerInText(text);
      if (bannerErr) {
        entry.record = { ...entry.record, status: "failed", updatedAt: Date.now() };
        return {
          status: "failed",
          text: "",
          error: bannerErr.message.slice(0, 4_096),
          errorClass: bannerErr.kind,
          runtimeError: bannerErr,
          ...(inputTokens !== undefined ? { inputTokens } : {}),
          ...(outputTokens !== undefined ? { outputTokens } : {}),
          ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
          ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
          ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
          ...(totalTokens !== undefined ? { totalTokens } : {}),
          ...(totalTokens !== undefined ? { usageSource: "provider" as const } : {}),
        };
      }

      const structuredResult = input.outputSchema ? tryExtractJson(text) : undefined;
      entry.record = { ...entry.record, status: "completed", updatedAt: Date.now() };
      return {
        status: "completed",
        text,
        ...(structuredResult !== undefined ? { structuredResult } : {}),
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
        ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
        ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
        ...(totalTokens !== undefined ? { totalTokens } : {}),
        ...(totalTokens !== undefined ? { usageSource: "provider" as const } : {}),
      };
    } catch (err) {
      const cancelled = abortController.signal.aborted;
      const classified = classifyRuntimeError(err, cancelled);
      entry.record = {
        ...entry.record,
        status: cancelled ? "cancelled" : "failed",
        updatedAt: Date.now(),
      };
      return {
        status: cancelled ? "cancelled" : "failed",
        text: "",
        error: classified.message.slice(0, 4_096),
        errorClass: classified.kind,
        runtimeError: classified,
      };
    } finally {
      entry.abortController = undefined;
    }
  }

  async steerTurn(sessionId: string, prompt: string): Promise<boolean> {
    const entry = this.sessions.get(sessionId);
    if (!entry) return false;
    const acpDelegate = this.getAcpDelegateForTransport(entry.transport);
    if (acpDelegate?.runtime.steerTurn) {
      const steered = await acpDelegate.runtime.steerTurn(sessionId, prompt);
      return steered !== false;
    }
    return false;
  }

  async cancelSession(sessionId: string): Promise<void> {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    const acpDelegate = this.getAcpDelegateForTransport(entry.transport);
    if (acpDelegate) {
      await acpDelegate.runtime.cancelSession(sessionId);
      entry.record = { ...entry.record, status: "cancelled", updatedAt: Date.now() };
      return;
    }
    entry.abortController?.abort();
    const creds = this.getConnectCredentials();
    if (creds && entry.record.nativeSessionId) {
      try {
        await this.callConversationService(creds, "CancelConversation", {
          conversationId: entry.record.nativeSessionId,
        });
      } catch {
        // Ignore remote cancel if session already closed.
      }
    }
    entry.record = { ...entry.record, status: "cancelled", updatedAt: Date.now() };
  }

  async terminateSession(sessionId: string): Promise<void> {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    const acpDelegate = this.getAcpDelegateForTransport(entry.transport);
    if (acpDelegate?.runtime.terminateSession) {
      await acpDelegate.runtime.terminateSession(sessionId);
    } else {
      await this.cancelSession(sessionId);
      this.emitNonAcpClosedOnce(entry);
    }
    this.sessions.delete(sessionId);
  }

  async getSessionStatus(sessionId: string): Promise<SessionRecord | undefined> {
    const entry = this.sessions.get(sessionId);
    if (!entry) return undefined;
    const acpDelegate = this.getAcpDelegateForTransport(entry.transport);
    if (acpDelegate) {
      const live = await acpDelegate.runtime.getSessionStatus(sessionId);
      if (live) {
        entry.record = withAntigravityDeepLink(live);
        return entry.record;
      }
      return undefined;
    }
    const creds = this.getConnectCredentials();
    if (creds && entry.record.nativeSessionId) {
      try {
        const res = await this.callConversationService<RawConversationPayload>(
          creds,
          "GetConversation",
          { conversationId: entry.record.nativeSessionId },
        );
        const conv = unwrapConversationPayload(res);
        const remoteStatus = normalizeRunState(conv?.state?.runState ?? conv?.status);
        if (remoteStatus) {
          entry.record = { ...entry.record, status: remoteStatus, updatedAt: Date.now() };
        }
      } catch {
        // Preserve last local known state on transient inspection error.
      }
    }
    return entry.record;
  }

  async dispose(): Promise<void> {
    const disposals: Array<Promise<void>> = [];
    if (this.isolatedAcpDelegate?.dispose) {
      disposals.push(Promise.resolve(this.isolatedAcpDelegate.dispose()).catch(() => {}));
    }
    if (this.nativeAcpDelegate?.dispose) {
      disposals.push(Promise.resolve(this.nativeAcpDelegate.dispose()).catch(() => {}));
    }
    this.sessions.clear();
    if (disposals.length > 0) {
      await Promise.all(disposals);
    }
  }
}

export class AntigravityHarnessAdapter implements HarnessAdapter {
  readonly runtime: AntigravityL1RuntimeDriver;
  readonly uiSurface?: UiSurfacePlugin;

  constructor(options: AntigravityL1Options = {}) {
    this.runtime = new AntigravityL1RuntimeDriver(options);
    this.uiSurface = options.uiSurface;
  }

  staticDescriptor() {
    return {
      harnessId: "antigravity" as const,
      displayName: "Google Antigravity",
      enabled: true,
      ownedModelPrefixes: ["antigravity/"],
      ownsModel: (target: ModelTarget) => this.runtime.ownsModel(target),
    };
  }

  async capabilities(): Promise<AdapterCapabilities> {
    const available = await this.runtime.isAvailable();
    return {
      harnessId: "antigravity",
      displayName: "Google Antigravity",
      tiers: ["L1", "L2"],
      nativeRuntimeAvailable: available,
      nativeUiPushAvailable: true,
      supportsNativeDeepLink: true,
      ownedModelPrefixes: ["antigravity/"],
    };
  }

  async dispose(): Promise<void> {
    await this.runtime.dispose();
  }
}
