import { randomUUID } from "node:crypto";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import type { McpServer } from "@agentclientprotocol/sdk";
import {
  classifyRuntimeError,
  detectProviderErrorBannerInText,
  extractStructuredJson,
  isSessionNotFoundError,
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
  type RuntimeError,
  type RuntimeEvent,
  type RuntimePermissionDecision,
  type RuntimePermissionRequest,
  type RuntimeUserInputQuestion,
  type RuntimeUserInputRequest,
  type RuntimeUserInputResponse,
  type SendTurnInput,
  type SessionRecord,
  type SpawnSessionInput,
  type TurnOutcome,
} from "@plexus/protocol";
import type { ProviderRegistryStore } from "../config/providers.js";
import type { ModelGateway } from "../gateway/model-gateway.js";
import { TYPED_ASK_SCHEMA_EPILOGUE_MARKER, buildTypedAskSchemaEpilogue } from "../modes/workflow/prompts.js";
import { PLEXUS_CORE_VERSION } from "../version.js";
import {
  injectModelGatewayEnv,
  resolveExecutableCommand as resolveExecutableOnPath,
  type AcpDriverOptions,
} from "./acp-driver.js";
import {
  buildIsolatedChildEnv,
  spawnIsolatedProcess,
  terminateIsolatedProcessTree,
} from "./process-isolation.js";
import { RuntimeProcessSupervisor } from "./process-supervisor.js";
import { resolveHarnessSessionIsolation } from "./harness-session-isolation.js";
import {
  buildElicitationContentFromAnswers,
  buildQuestionsFromElicitationSchema,
  buildTurnPromptWithFiles,
  extractToolOutputPreview,
  extractToolTarget,
} from "./turn-utils.js";

export interface CodexAppServerDriverOptions {
  profile: HarnessProfile;
  providers: ProviderRegistryStore;
  gateway: ModelGateway;
  getGatewayBaseUrl: () => string | undefined;
  harnessStateDir?: string;
  getMcpServers?: AcpDriverOptions["getMcpServers"];
  onPermissionRequest?: (
    req: RuntimePermissionRequest,
    signal: AbortSignal,
  ) => Promise<RuntimePermissionDecision>;
  onUserInputRequest?: (
    req: RuntimeUserInputRequest,
    signal: AbortSignal,
  ) => Promise<RuntimeUserInputResponse>;
  onBeforeFileWrite?: (sessionId: string, absPath: string) => void;
  isAcquisitionAuthoritative?: AcpDriverOptions["isAcquisitionAuthoritative"];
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
  env?: NodeJS.ProcessEnv;
}

interface PendingRpc {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
}

interface ActiveCodexSession {
  readonly runtimeInstanceId: string;
  record: SessionRecord;
  child: ChildProcessWithoutNullStreams;
  threadId: string;
  permission: PermissionCeiling;
  permissionPolicy: PermissionPolicy;
  nativeUnrestricted?: boolean;
  gatewayToken?: string;
  mcpCleanup?: () => void;
  closed: boolean;
  closing?: boolean;
  closingPromise?: Promise<void>;
  boundNotified?: boolean;
  closedNotified: boolean;
  suppressClosedHook?: boolean;
  finalize?: (reason: string) => void;
  nextRpcId: number;
  pendingRpc: Map<number, PendingRpc>;
  pendingApprovals: Map<string, AbortController>;
  stderrTail: string[];
  retiredTurnIds?: string[];
  activeTurn?: {
    turnId?: string;
    text: string;
    finalAgentText?: string;
    latchedBannerError?: RuntimeError;
    pendingNotifications?: Array<{
      method: string;
      params: Record<string, unknown>;
      turnId?: string;
    }>;
    cleanup?: () => void;
    onEvent?: (event: RuntimeEvent) => void;
    outputSchema?: Record<string, unknown>;
    resolve: (outcome: TurnOutcome) => void;
    settled: boolean;
    onSettledCallbacks?: Array<() => void>;
    inputTokens: number;
    outputTokens: number;
    cachedReadTokens: number;
  };
}

function asObj(val: unknown): Record<string, unknown> | undefined {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : undefined;
}

function toTomlString(val: string): string {
  return JSON.stringify(val);
}

/**
 * Converts stdio `McpServer` definitions into Codex CLI `-c mcp_servers.<name>.*` TOML
 * overrides without mutating `~/.codex/config.toml`.
 */
export function buildCodexMcpCliArgs(servers: readonly McpServer[]): string[] {
  const out: string[] = [];
  for (const srv of servers) {
    const rec = srv as unknown as {
      name?: string;
      command?: string;
      args?: readonly string[];
      env?: ReadonlyArray<{ name: string; value: string }>;
    };
    const rawName = (rec.name ?? "").trim();
    const cmd = (rec.command ?? "").trim();
    if (!rawName || !cmd) continue;
    const safeKey = rawName.replace(/[^a-zA-Z0-9_-]+/g, "_");
    out.push("-c", `mcp_servers.${safeKey}.command=${toTomlString(cmd)}`);
    const argsList = Array.isArray(rec.args) ? rec.args : [];
    out.push(
      "-c",
      `mcp_servers.${safeKey}.args=[${argsList.map((a) => toTomlString(String(a))).join(",")}]`,
    );
    if (Array.isArray(rec.env) && rec.env.length > 0) {
      const pairs = rec.env
        .filter((e) => Boolean(e?.name?.trim()))
        .map((e) => `${JSON.stringify(e.name)}=${toTomlString(String(e.value ?? ""))}`);
      if (pairs.length > 0) {
        out.push("-c", `mcp_servers.${safeKey}.env={${pairs.join(",")}}`);
      }
    }
  }
  return out;
}

function codexSandboxForPolicy(policy: PermissionPolicy): string {
  if (policy === "read-only") return "read-only";
  if (policy === "full-auto") return "danger-full-access";
  return "workspace-write";
}

function codexApprovalPolicyFor(policy: PermissionPolicy): string {
  if (policy === "read-only") return "never";
  return "on-request";
}

function writeJsonRpc(child: ChildProcessWithoutNullStreams, msg: Record<string, unknown>): void {
  if (child.stdin.destroyed || !child.stdin.writable) {
    throw new Error("Codex app-server stdin is closed");
  }
  child.stdin.write(`${JSON.stringify(msg)}\n`, (err) => {
    // EPIPE / stream-close errors are handled by child close/error listeners;
    // swallowing here prevents unhandled 'error' events from crashing the daemon.
    void err;
  });
}

function parseCodexModelsList(raw: unknown, harnessId: string): { models: RuntimeCatalogModel[]; nextCursor?: string } {
  const obj = asObj(raw);
  const items = Array.isArray(obj?.data) ? obj.data : Array.isArray(obj?.models) ? obj.models : [];
  const out: RuntimeCatalogModel[] = [];
  for (const item of items) {
    const m = asObj(item);
    const id = typeof m?.id === "string" ? m.id.trim() : typeof m?.model === "string" ? m.model.trim() : "";
    if (!id) continue;
    const label = typeof m?.displayName === "string" ? m.displayName : id;
    const rawEfforts = Array.isArray(m?.supportedReasoningEfforts)
      ? m.supportedReasoningEfforts
      : Array.isArray(m?.reasoningEfforts)
        ? m.reasoningEfforts
        : [];
    const reasoningLevels = rawEfforts
      .map((e) => (typeof e === "string" ? e : typeof asObj(e)?.reasoningEffort === "string" ? String(asObj(e)?.reasoningEffort) : ""))
      .filter(Boolean);
    out.push({
      value: `${harnessId}:${harnessId}/${id}`,
      providerId: harnessId,
      modelId: id,
      label,
      ...(reasoningLevels.length > 0 ? { reasoningLevels } : {}),
      source: "native",
    });
  }
  const nextCursor = typeof obj?.nextCursor === "string" && obj.nextCursor.trim() ? obj.nextCursor.trim() : undefined;
  return { models: out, nextCursor };
}

export async function probeCodexAppServerHarness(
  profile: HarnessProfile,
  opts: { env?: NodeJS.ProcessEnv } = {},
): Promise<HarnessProbeResult> {
  const resolved = resolveExecutableOnPath(profile.command, opts.env ?? process.env);
  if (!resolved) {
    return {
      ok: false,
      harnessId: profile.id,
      transport: "codex-app-server",
      commandFound: false,
      error: `Command "${profile.command}" not found on PATH`,
    };
  }
  return {
    ok: true,
    harnessId: profile.id,
    transport: "codex-app-server",
    commandFound: true,
    protocolVersion: "codex-app-server",
  };
}

/**
 * First-class native Codex `app-server` JSON-RPC 2.0 driver:
 * - Zero config mutation (passes thread-level sandbox/approvalPolicy only)
 * - True live mid-turn `steerTurn` via `turn/steer` with `clientUserMessageId`
 * - Single-use approval forwarding (`accept` / `decline`, never persistent rules) + `serverRequest/resolved` cleanup
 * - Read-only `listModels()` via paginated `model/list` without creating throwaway threads
 */
export class CodexAppServerHarnessAdapter implements HarnessAdapter {
  private readonly profile: HarnessProfile;
  private readonly providers: ProviderRegistryStore;
  private readonly gateway: ModelGateway;
  private readonly getGatewayBaseUrl: () => string | undefined;
  private readonly harnessStateDir?: string;
  private readonly getMcpServers?: AcpDriverOptions["getMcpServers"];
  private readonly onPermissionRequest?: CodexAppServerDriverOptions["onPermissionRequest"];
  private readonly onUserInputRequest?: CodexAppServerDriverOptions["onUserInputRequest"];
  private readonly onBeforeFileWrite?: CodexAppServerDriverOptions["onBeforeFileWrite"];
  private readonly isAcquisitionAuthoritative?: CodexAppServerDriverOptions["isAcquisitionAuthoritative"];
  private readonly onRuntimeInstanceBound?: CodexAppServerDriverOptions["onRuntimeInstanceBound"];
  private readonly onRuntimeInstanceReplaced?: CodexAppServerDriverOptions["onRuntimeInstanceReplaced"];
  private readonly onNativeSessionIdBound?: CodexAppServerDriverOptions["onNativeSessionIdBound"];
  private readonly onSessionClosed?: CodexAppServerDriverOptions["onSessionClosed"];
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly sessions = new Map<string, ActiveCodexSession>();
  private readonly processSupervisor = new RuntimeProcessSupervisor<ActiveCodexSession>();
  private cachedModels: RuntimeCatalogModel[] = [];

  readonly runtime: RuntimeDriver;

  constructor(opts: CodexAppServerDriverOptions) {
    this.profile = opts.profile;
    this.providers = opts.providers;
    this.gateway = opts.gateway;
    this.getGatewayBaseUrl = opts.getGatewayBaseUrl;
    this.harnessStateDir = opts.harnessStateDir;
    this.getMcpServers = opts.getMcpServers;
    this.onPermissionRequest = opts.onPermissionRequest;
    this.onUserInputRequest = opts.onUserInputRequest;
    this.onBeforeFileWrite = opts.onBeforeFileWrite;
    this.isAcquisitionAuthoritative = opts.isAcquisitionAuthoritative;
    this.onRuntimeInstanceBound = opts.onRuntimeInstanceBound;
    this.onRuntimeInstanceReplaced = opts.onRuntimeInstanceReplaced;
    this.onNativeSessionIdBound = opts.onNativeSessionIdBound;
    this.onSessionClosed = opts.onSessionClosed;
    this.baseEnv = opts.env ?? process.env;
    (this as unknown as Record<symbol, boolean>)[Symbol.for("plexus.preRpcAcquisitionFenced")] =
      Boolean(opts.isAcquisitionAuthoritative);

    this.runtime = {
      harnessId: this.profile.id,
      tier: "L1",
      isAvailable: async () =>
        this.profile.enabled && Boolean(resolveExecutableOnPath(this.profile.command, this.baseEnv)),
      ownsModel: (target: ModelTarget) =>
        target.harnessId === this.profile.id ||
        this.profile.defaultForExternalModels ||
        target.providerId === this.profile.id,
      listModels: (opts) => this.listModelsImpl(opts),
      spawnSession: (input) => this.startSession(input),
      resumeSession: (input) => this.resumeSessionImpl(input),
      forkSession: (input) => this.forkSessionImpl(input),
      sendTurn: (input, onEvent) => this.sendTurnImpl(input, onEvent),
      steerTurn: (sessionId, prompt) => this.steerTurnImpl(sessionId, prompt),
      cancelSession: (sessionId) => this.cancelSessionImpl(sessionId),
      terminateSession: (sessionId) => this.terminateSession(sessionId),
      getSessionStatus: async (sessionId) => this.sessions.get(sessionId)?.record,
      dispose: () => this.dispose(),
    };
  }

  staticDescriptor() {
    return {
      harnessId: this.profile.id,
      displayName: this.profile.displayName,
      enabled: this.profile.enabled,
      ownedModelPrefixes: [`${this.profile.id}/`],
      ownsModel: (target: ModelTarget) => this.runtime.ownsModel(target),
    };
  }

  async capabilities(): Promise<AdapterCapabilities> {
    return {
      harnessId: this.profile.id,
      displayName: this.profile.displayName,
      tiers: ["L1"],
      nativeRuntimeAvailable: await this.runtime.isAvailable(),
      nativeUiPushAvailable: false,
      supportsNativeDeepLink: false,
      ownedModelPrefixes: [`${this.profile.id}/`],
    };
  }

  private sendRpc(
    state: ActiveCodexSession,
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<unknown> {
    const id = state.nextRpcId++;
    return new Promise<unknown>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const clearTimer = () => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
      };
      if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          timer = undefined;
          if (!state.pendingRpc.has(id)) return;
          state.pendingRpc.delete(id);
          reject(new Error(`Codex RPC "${method}" timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }
      state.pendingRpc.set(id, {
        resolve: (val) => {
          clearTimer();
          resolve(val);
        },
        reject: (err) => {
          clearTimer();
          reject(err);
        },
      });
      try {
        writeJsonRpc(state.child, { jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimer();
        state.pendingRpc.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private notifyTurnSettled(turn: ActiveCodexSession["activeTurn"]): void {
    const cbs = turn?.onSettledCallbacks;
    if (!cbs || cbs.length === 0) return;
    turn!.onSettledCallbacks = undefined;
    for (const cb of cbs) {
      try {
        cb();
      } catch {
        // Ignore observer errors.
      }
    }
  }

  private async listModelsImpl(opts?: { refresh?: boolean }): Promise<RuntimeCatalogModel[]> {
    if (!opts?.refresh && this.cachedModels.length > 0) {
      return [...this.cachedModels];
    }
    const resolvedCmd = resolveExecutableOnPath(this.profile.command, this.baseEnv);
    if (!resolvedCmd) return [];

    const isolation = resolveHarnessSessionIsolation({
      profile: this.profile,
      harnessStateDir: this.harnessStateDir,
      baseEnv: this.baseEnv,
    });
    const args = isolation.args.length > 0 ? [...isolation.args] : ["app-server"];
    const child = spawnIsolatedProcess(resolvedCmd, args, {
      cwd: this.profile.cwd ?? process.cwd(),
      env: buildIsolatedChildEnv({
        baseEnv: this.baseEnv,
        profileEnv: this.profile.env,
        overrides: isolation.envOverrides,
      }),
    });

    const pending = new Map<number, PendingRpc>();
    let nextId = 1;
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("error", () => {});
    child.once("error", (err) => {
      for (const entry of pending.values()) entry.reject(err);
      pending.clear();
    });
    child.once("close", (code) => {
      for (const entry of pending.values()) {
        entry.reject(new Error(`Codex model/list process closed (code=${code ?? "null"})`));
      }
      pending.clear();
    });
    rl.on("line", (line) => {
      try {
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (typeof msg.id === "number" && pending.has(msg.id)) {
          const entry = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(JSON.stringify(msg.error)));
          } else {
            entry.resolve(msg.result);
          }
        }
      } catch {
        // Ignore non-JSON lines.
      }
    });

    const rpc = (method: string, params: Record<string, unknown>, timeoutMs = 8_000) =>
      new Promise<unknown>((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Codex ${method} timed out`));
        }, timeoutMs);
        timer.unref?.();
        pending.set(id, {
          resolve: (res) => {
            clearTimeout(timer);
            resolve(res);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        });
        writeJsonRpc(child, { jsonrpc: "2.0", id, method, params });
      });

    try {
      await rpc("initialize", {
        clientInfo: { name: "plexus", version: PLEXUS_CORE_VERSION },
        capabilities: { experimentalApi: true },
      });
      writeJsonRpc(child, { jsonrpc: "2.0", method: "initialized", params: {} });

      const all: RuntimeCatalogModel[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 8; page += 1) {
        const res = await rpc("model/list", cursor ? { cursor } : {});
        const parsed = parseCodexModelsList(res, this.profile.id);
        all.push(...parsed.models);
        if (!parsed.nextCursor) break;
        cursor = parsed.nextCursor;
      }
      this.cachedModels = all;
      return [...all];
    } catch {
      return [...this.cachedModels];
    } finally {
      rl.close();
      await terminateIsolatedProcessTree(child, 1_000).catch(() => {});
    }
  }

  private async startSession(
    input: SpawnSessionInput,
    resumeThreadId?: string,
    nativeUnrestricted = false,
    forkOpts?: { sourceThreadId: string; lastTurnId?: string },
  ): Promise<SessionRecord> {
    const resolvedCmd = resolveExecutableOnPath(this.profile.command, this.baseEnv);
    if (!resolvedCmd) {
      throw new Error(`Codex executable "${this.profile.command}" not found on PATH`);
    }

    const permissionPolicy: PermissionPolicy =
      input.permissionPolicy ??
      (input.permission === "read-only"
        ? "read-only"
        : input.permission === "workspace-exec"
          ? "full-auto"
          : this.profile.permissionPolicy);
    const permission: PermissionCeiling =
      input.permission ??
      (permissionPolicy === "read-only"
        ? "read-only"
        : permissionPolicy === "full-auto"
          ? "workspace-exec"
          : "workspace-write");

    const isolation = nativeUnrestricted
      ? { args: [...this.profile.args], envOverrides: {} as Record<string, string> }
      : resolveHarnessSessionIsolation({
          profile: this.profile,
          harnessStateDir: this.harnessStateDir,
          permissionPolicy,
          baseEnv: this.baseEnv,
        });

    // Capture BOTH the same-session predecessor AND any pre-existing idle cross-session writers
    // for `resumeThreadId` BEFORE any async `getMcpServers()` boundary so a stale G1 acquisition
    // can NEVER terminate a newer G2 owner under the same or different logical session ID.
    const priorBoundBeforeSpawn = this.sessions.get(input.sessionId);
    const priorThreadOwnersBeforeSpawn = new Set<ActiveCodexSession>();
    if (resumeThreadId) {
      for (const [existingId, existingState] of this.sessions.entries()) {
        if (
          existingId !== input.sessionId &&
          existingState.threadId === resumeThreadId &&
          !existingState.activeTurn
        ) {
          priorThreadOwnersBeforeSpawn.add(existingState);
        }
      }
    }

    let mcpCleanup: (() => void) | undefined;
    let mcpCliArgs: string[] = [];
    let gatewayToken: string | undefined;
    const assertAcquisitionStillAuthoritative = (): void => {
      if (this.isAcquisitionAuthoritative && !this.isAcquisitionAuthoritative(input.sessionId)) {
        if (gatewayToken) {
          this.gateway.revokeSessionToken(gatewayToken);
          gatewayToken = undefined;
        }
        mcpCleanup?.();
        mcpCleanup = undefined;
        const err = new Error(
          `Codex app-server acquisition invalidated for session "${input.sessionId}"`,
        ) as Error & { code?: string };
        err.code = "runtime_instance_rejected";
        throw err;
      }
    };

    assertAcquisitionStillAuthoritative();
    if (this.profile.injectPlexusMcp !== false && this.getMcpServers) {
      const mcpResolved = await this.getMcpServers({
        sessionId: input.sessionId,
        cwd: input.cwd,
        parentSessionId: input.parentSessionId,
        role: input.role,
      });
      const servers = Array.isArray(mcpResolved) ? mcpResolved : mcpResolved.servers;
      if (!Array.isArray(mcpResolved) && mcpResolved.cleanup) {
        mcpCleanup = mcpResolved.cleanup;
      }
      mcpCliArgs = buildCodexMcpCliArgs(servers);
    }
    assertAcquisitionStillAuthoritative();

    const envInjected = injectModelGatewayEnv({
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
    const env = envInjected.env;
    gatewayToken = envInjected.gatewayToken;

    // If a newer cross-session writer appeared OR a pre-await captured idle writer became active
    // across any async boundary (`getMcpServers`, predecessor teardown, `initialize`), abort THIS
    // stale acquisition instead of competing for or terminating the active writer!
    const assertResumeThreadUncontested = (
      allowCapturedIdlePredecessors: boolean,
      selfState?: ActiveCodexSession,
    ): void => {
      if (!resumeThreadId) return;
      const sameState = this.sessions.get(input.sessionId);
      if (sameState && sameState === priorBoundBeforeSpawn && sameState.activeTurn) {
        if (gatewayToken) this.gateway.revokeSessionToken(gatewayToken);
        mcpCleanup?.();
        const err = new Error(
          `Codex thread "${resumeThreadId}" is actively running in session "${input.sessionId}"`,
        ) as Error & { code?: string };
        err.code = "runtime_instance_rejected";
        throw err;
      }
      for (const [existingId, existingState] of this.sessions.entries()) {
        if (existingId === input.sessionId || existingState.threadId !== resumeThreadId) continue;
        const isCapturedPredecessor = priorThreadOwnersBeforeSpawn.has(existingState);
        if (!allowCapturedIdlePredecessors || !isCapturedPredecessor || existingState.activeTurn) {
          if (gatewayToken) this.gateway.revokeSessionToken(gatewayToken);
          mcpCleanup?.();
          const err = new Error(
            existingState.activeTurn
              ? `Codex thread "${resumeThreadId}" is actively running in session "${existingId}"`
              : `Codex thread "${resumeThreadId}" is now owned by newer session "${existingId}"`,
          ) as Error & { code?: string };
          err.code = "runtime_instance_rejected";
          throw err;
        }
      }
      for (const [pendingId, pendingSet] of this.processSupervisor.entriesPendingSpawns()) {
        for (const pendingState of pendingSet) {
          if (pendingState === selfState || pendingState.closed) continue;
          if (pendingState.threadId !== resumeThreadId) continue;
          if (gatewayToken) this.gateway.revokeSessionToken(gatewayToken);
          mcpCleanup?.();
          const err = new Error(
            `Codex thread "${resumeThreadId}" is currently initializing in session "${pendingId}"`,
          ) as Error & { code?: string };
          err.code = "runtime_instance_rejected";
          throw err;
        }
      }
    };

    assertResumeThreadUncontested(true);

    // Only retire the pre-await same-session predecessor by object identity when resuming the
    // identical thread (writer-lock release). Fresh spawns rely solely on post-bind object replacement.
    if (
      resumeThreadId &&
      priorBoundBeforeSpawn &&
      this.sessions.get(input.sessionId) === priorBoundBeforeSpawn &&
      priorBoundBeforeSpawn.threadId === resumeThreadId &&
      !priorBoundBeforeSpawn.activeTurn
    ) {
      await this.terminateSpecificState(
        priorBoundBeforeSpawn,
        `Releasing prior Codex handle for thread "${resumeThreadId}" before resume`,
      ).catch(() => {});
    }

    // Retire ONLY pre-await captured idle cross-session writers by exact object identity.
    if (resumeThreadId && priorThreadOwnersBeforeSpawn.size > 0) {
      for (const prevState of priorThreadOwnersBeforeSpawn) {
        if (
          this.sessions.get(prevState.record.sessionId) === prevState &&
          prevState.threadId === resumeThreadId &&
          !prevState.activeTurn
        ) {
          await this.terminateSpecificState(
            prevState,
            `Releasing prior idle Codex writer for thread "${resumeThreadId}" before resume`,
          ).catch(() => {});
        }
      }
    }

    // Re-check authority and exclusivity after async teardown before spawning.
    assertAcquisitionStillAuthoritative();
    assertResumeThreadUncontested(false);

    const baseArgs = isolation.args.length > 0 ? [...isolation.args] : ["app-server"];
    const args = [...mcpCliArgs, ...baseArgs];
    const child = spawnIsolatedProcess(resolvedCmd, args, {
      cwd: input.cwd,
      env,
    });

    const now = Date.now();
    const record: SessionRecord = {
      sessionId: input.sessionId,
      harnessId: this.profile.id,
      runtimeTier: "L1",
      modelTarget: input.modelTarget,
      ...(resumeThreadId ? { nativeSessionId: resumeThreadId } : {}),
      cwd: input.cwd,
      workspaceMode: "inherit",
      status: "idle",
      ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
      ...(input.role ? { role: input.role } : {}),
      createdAt: now,
      updatedAt: now,
    };

    const state: ActiveCodexSession = {
      runtimeInstanceId: `rt_${randomUUID()}`,
      record,
      child,
      threadId: resumeThreadId ?? "",
      permission,
      permissionPolicy,
      ...(nativeUnrestricted ? { nativeUnrestricted: true } : {}),
      gatewayToken,
      mcpCleanup,
      closed: false,
      closedNotified: false,
      nextRpcId: 1,
      pendingRpc: new Map(),
      pendingApprovals: new Map(),
      stderrTail: [],
      retiredTurnIds: [],
    };
    // Track initializing states separately from bound `this.sessions` so a rejected or failing
    // spawn never overwrites or terminates a newer bound session handle.
    this.processSupervisor.trackPendingSpawn(input.sessionId, state);

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) {
        const t = line.trim();
        if (t) {
          state.stderrTail.push(t);
          if (state.stderrTail.length > 40) state.stderrTail.shift();
        }
      }
    });

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("error", () => {});
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: Record<string, unknown>;
      try {
        const v = JSON.parse(trimmed) as unknown;
        if (!v || typeof v !== "object" || Array.isArray(v)) return;
        parsed = v as Record<string, unknown>;
      } catch {
        return;
      }
      void this.handleIncomingMessage(state, parsed).catch((err) => {
        const detail = err instanceof Error ? err.message : String(err);
        state.stderrTail.push(`incoming-message-error: ${detail}`);
        if (state.stderrTail.length > 40) state.stderrTail.shift();
        const turn = state.activeTurn;
        if (turn && !turn.settled) {
          turn.settled = true;
          this.notifyTurnSettled(turn);
          if (state.activeTurn === turn) state.activeTurn = undefined;
          turn.cleanup?.();
          if (turn.turnId) {
            const retired = (state.retiredTurnIds ??= []);
            retired.push(turn.turnId);
            if (retired.length > 64) retired.shift();
          }
          const msg = `Codex app-server message handling failed: ${detail}`;
          const errInfo = classifyRuntimeError(msg);
          turn.resolve({
            status: "failed",
            text: turn.text,
            error: errInfo.message,
            errorClass: errInfo.kind,
            runtimeError: errInfo,
          });
        }
      });
    });

    const finalizeClosedState = (reason: string) => {
      if (state.closed) return;
      state.closed = true;
      try {
        rl.close();
      } catch {
        // Ignore readline close errors.
      }
      this.processSupervisor.untrackPendingSpawn(input.sessionId, state);
      if (this.sessions.get(input.sessionId) === state) {
        this.sessions.delete(input.sessionId);
      }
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
      for (const entry of state.pendingRpc.values()) {
        entry.reject(new Error(reason));
      }
      state.pendingRpc.clear();
      for (const ac of state.pendingApprovals.values()) ac.abort();
      state.pendingApprovals.clear();
      this.emitSessionClosedOnce(state);
      const turn = state.activeTurn;
      if (turn && !turn.settled) {
        turn.settled = true;
        this.notifyTurnSettled(turn);
        if (state.activeTurn === turn) state.activeTurn = undefined;
        turn.cleanup?.();
        if (turn.turnId) {
          const retired = (state.retiredTurnIds ??= []);
          retired.push(turn.turnId);
          if (retired.length > 64) retired.shift();
        }
        const tail = state.stderrTail.slice(-4).join(" | ");
        const msg = `${reason}${tail ? `: ${tail}` : ""}`;
        const errInfo = classifyRuntimeError(msg);
        turn.resolve({
          status: "failed",
          text: turn.text,
          error: errInfo.message,
          errorClass: errInfo.kind,
          runtimeError: errInfo,
        });
      }
    };
    state.finalize = finalizeClosedState;

    child.once("error", (err) => {
      finalizeClosedState(`Codex app-server process error: ${err.message}`);
    });

    child.once("close", (code, signal) => {
      finalizeClosedState(
        `Codex app-server exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "none"})`,
      );
    });

    try {
      await this.sendRpc(state, "initialize", {
        clientInfo: { name: "plexus", version: PLEXUS_CORE_VERSION },
        capabilities: { experimentalApi: true },
      });
      writeJsonRpc(child, { jsonrpc: "2.0", method: "initialized", params: {} });

      const sandbox = codexSandboxForPolicy(permissionPolicy);
      const approvalPolicy = codexApprovalPolicyFor(permissionPolicy);
      const modelParam =
        input.modelTarget.modelId && input.modelTarget.modelId !== "default"
          ? { model: input.modelTarget.modelId }
          : {};

      const resumeWithWriterBackoff = async () => {
        const retryDelays = [350, 750, 1_500];
        let lastErr: unknown;
        for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
          if (state.closed) {
            throw new Error(
              `Codex app-server session "${input.sessionId}" was terminated during initialization`,
            );
          }
          // Final authority & writer-exclusivity check immediately before each `thread/resume` RPC.
          assertAcquisitionStillAuthoritative();
          assertResumeThreadUncontested(false, state);
          try {
            return await this.sendRpc(state, "thread/resume", {
              threadId: resumeThreadId,
              cwd: input.cwd,
              ...(nativeUnrestricted ? {} : { sandbox, approvalPolicy }),
              ...modelParam,
            });
          } catch (err) {
            lastErr = err;
            const msg = err instanceof Error ? err.message : String(err);
            const isWriterLock = /already\s+has\s+an\s+active\s+writer/i.test(msg);
            if (!isWriterLock || attempt >= retryDelays.length || state.closed) {
              throw err;
            }
            await new Promise((r) => setTimeout(r, retryDelays[attempt]!));
          }
        }
        throw lastErr;
      };

      assertAcquisitionStillAuthoritative();
      const threadRes = asObj(
        forkOpts
          ? await this.sendRpc(state, "thread/fork", {
              threadId: forkOpts.sourceThreadId,
              ...(forkOpts.lastTurnId ? { lastTurnId: forkOpts.lastTurnId } : {}),
              cwd: input.cwd,
              sandbox,
              approvalPolicy,
              ...modelParam,
            })
          : resumeThreadId
            ? await resumeWithWriterBackoff()
            : await this.sendRpc(state, "thread/start", {
                cwd: input.cwd,
                sandbox,
                approvalPolicy,
                ...modelParam,
                ...(input.systemPrompt?.trim() ? { baseInstructions: input.systemPrompt.trim() } : {}),
              }),
      );

      const threadObj = asObj(threadRes?.thread);
      const threadId =
        (typeof threadObj?.id === "string" && threadObj.id) ||
        (typeof threadRes?.threadId === "string" && threadRes.threadId) ||
        (forkOpts ? undefined : resumeThreadId) ||
        `codex_${randomUUID()}`;

      state.threadId = threadId;
      state.record = { ...state.record, nativeSessionId: threadId, updatedAt: Date.now() };
      if (state.closed) {
        throw new Error(`Codex app-server session "${input.sessionId}" was terminated during initialization`);
      }
      if (
        this.onRuntimeInstanceBound &&
        !this.onRuntimeInstanceBound(input.sessionId, state.runtimeInstanceId)
      ) {
        state.suppressClosedHook = true;
        await this.terminateSpecificState(state, `Codex app-server runtime instance binding rejected for session "${input.sessionId}"`);
        const err = new Error(
          `Codex app-server runtime instance binding rejected for session "${input.sessionId}"`,
        ) as Error & { code?: string };
        err.code = "runtime_instance_rejected";
        throw err;
      }
      this.processSupervisor.untrackPendingSpawn(input.sessionId, state);
      const prevBound = this.sessions.get(input.sessionId);
      this.sessions.set(input.sessionId, state);
      if (prevBound && prevBound !== state) {
        prevBound.suppressClosedHook = true;
        void this.terminateSpecificState(prevBound, "Replaced by newer Codex session instance").catch(() => {});
      }
      state.boundNotified = true;
      if (threadId && this.onNativeSessionIdBound) {
        try {
          this.onNativeSessionIdBound(input.sessionId, threadId, state.runtimeInstanceId);
        } catch {
          // Ignore callback error.
        }
      }
      return state.record;
    } catch (err) {
      // Atomic object-identity teardown on initialize or thread/resume failure: never leave an
      // orphaned app-server process AND never terminate a newer bound session handle.
      state.suppressClosedHook = true;
      await this.terminateSpecificState(
        state,
        err instanceof Error ? err.message : String(err),
      ).catch(() => {});
      throw err;
    }
  }

  private async resumeSessionImpl(input: ResumeSessionInput): Promise<SessionRecord> {
    return this.startSession(
      {
        sessionId: input.sessionId,
        cwd: input.cwd,
        modelTarget: input.modelTarget ?? {
          harnessId: this.profile.id,
          providerId: this.profile.id,
          modelId: "default",
        },
        permission: input.permission,
        permissionPolicy: input.permissionPolicy,
        parentSessionId: input.parentSessionId,
        role: input.role,
        envOverrides: input.envOverrides,
      },
      input.nativeSessionId,
      input.nativeUnrestricted === true,
    );
  }

  private async forkSessionImpl(input: ForkSessionInput): Promise<SessionRecord> {
    return this.startSession(
      {
        sessionId: input.newSessionId,
        cwd: input.cwd,
        modelTarget: input.modelTarget ?? {
          harnessId: this.profile.id,
          providerId: this.profile.id,
          modelId: "default",
        },
        permission: input.permission,
        permissionPolicy: input.permissionPolicy,
        parentSessionId: input.parentSessionId,
        role: input.role,
        envOverrides: input.envOverrides,
      },
      undefined,
      false,
      {
        sourceThreadId: input.sourceNativeSessionId,
        ...(input.lastTurnId ? { lastTurnId: input.lastTurnId } : {}),
      },
    );
  }

  private async handleIncomingMessage(
    state: ActiveCodexSession,
    msg: Record<string, unknown>,
  ): Promise<void> {
    // Response to our RPC request
    if (msg.id !== undefined && msg.method === undefined) {
      const id = Number(msg.id);
      const pending = state.pendingRpc.get(id);
      if (!pending) return;
      state.pendingRpc.delete(id);
      if (msg.error) {
        const errObj = asObj(msg.error);
        pending.reject(new Error(String(errObj?.message ?? JSON.stringify(msg.error))));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    const method = String(msg.method ?? "");
    const params = asObj(msg.params) ?? {};

    // Server-initiated JSON-RPC request (approval requests)
    if (msg.id !== undefined && method) {
      await this.handleServerRequest(state, msg.id, method, params);
      return;
    }

    // Notifications
    if (method === "serverRequest/resolved") {
      const reqId = String(params.requestId ?? params.id ?? "");
      const ac = state.pendingApprovals.get(reqId);
      if (ac) {
        ac.abort();
        state.pendingApprovals.delete(reqId);
      }
      return;
    }

    const turn = state.activeTurn;
    if (!turn || turn.settled) return;

    const extractIncomingTurnId = (p: Record<string, unknown>): string | undefined => {
      const turnObj = asObj(p.turn);
      if (typeof turnObj?.id === "string" && turnObj.id.trim()) return turnObj.id.trim();
      if (typeof p.turnId === "string" && p.turnId.trim()) return p.turnId.trim();
      if (typeof p.turn_id === "string" && p.turn_id.trim()) return p.turn_id.trim();
      return undefined;
    };

    const incomingTurnId = extractIncomingTurnId(params);
    if (incomingTurnId) {
      if (state.retiredTurnIds?.includes(incomingTurnId)) {
        return;
      }
      if (turn.turnId && incomingTurnId !== turn.turnId) {
        return;
      }
      if (!turn.turnId) {
        (turn.pendingNotifications ??= []).push({ method, params, turnId: incomingTurnId });
        return;
      }
    }

    this.applyTurnNotification(state, turn, method, params);
  }

  private applyTurnNotification(
    state: ActiveCodexSession,
    turn: NonNullable<ActiveCodexSession["activeTurn"]>,
    method: string,
    params: Record<string, unknown>,
  ): void {
    if (turn.settled || state.activeTurn !== turn) return;

    if (method === "item/agentMessage/delta") {
      const delta = typeof params.delta === "string" ? params.delta : "";
      if (delta) {
        turn.text += delta;
        turn.onEvent?.({ kind: "token", data: { delta } });
      }
      return;
    }

    if (method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/textDelta") {
      const delta = typeof params.delta === "string" ? params.delta : "";
      if (delta) {
        turn.onEvent?.({ kind: "reasoning", data: { delta } });
      }
      return;
    }

    if (method === "item/started") {
      const item = asObj(params.item) ?? params;
      const itemType = String(item.type ?? "");
      if (itemType === "commandExecution" || itemType === "fileChange" || itemType === "mcpToolCall") {
        const toolCallId = String(item.id ?? `codex_item_${Date.now()}`);
        const toolName = String(item.tool ?? itemType);
        const target =
          (typeof item.command === "string" ? item.command : undefined) ?? extractToolTarget(item);
        if (itemType === "fileChange" && target) {
          this.onBeforeFileWrite?.(state.record.sessionId, target);
        }
        turn.onEvent?.({
          kind: "tool_start",
          data: { toolCallId, toolName, ...(target ? { target } : {}), arguments: item },
        });
      }
      return;
    }

    if (method === "item/completed") {
      const item = asObj(params.item) ?? params;
      const itemType = String(item.type ?? "");
      if (itemType === "commandExecution" || itemType === "fileChange" || itemType === "mcpToolCall") {
        const toolCallId = String(item.id ?? `codex_item_${Date.now()}`);
        const output = extractToolOutputPreview(item.aggregatedOutput ?? item.output ?? item.result);
        turn.onEvent?.({
          kind: "tool_end",
          data: {
            toolCallId,
            toolName: String(item.tool ?? itemType),
            ok: item.status !== "failed" && item.status !== "declined",
            ...(output ? { output } : {}),
          },
        });
      } else if (itemType === "agentMessage") {
        if (typeof item.text === "string") {
          // Always preserve final agentMessage text and latch any provider error banner without settling early.
          turn.finalAgentText = item.text;
          const latched = detectProviderErrorBannerInText(item.text);
          if (latched) {
            turn.latchedBannerError = latched;
          }
          if (!turn.text) {
            turn.text = item.text;
          }
        }
        const rawQuestions = Array.isArray(item.questions) ? item.questions : [];
        if (rawQuestions.length > 0) {
          const questions: RuntimeUserInputQuestion[] = [];
          for (let idx = 0; idx < rawQuestions.length; idx += 1) {
            const qObj = asObj(rawQuestions[idx]);
            const title = typeof qObj?.title === "string" ? qObj.title.trim() : "";
            if (!title) continue;
            const rawOpts = Array.isArray(qObj?.options) ? qObj.options : [];
            const options = rawOpts
              .map((o) => (typeof o === "string" ? o.trim() : ""))
              .filter(Boolean)
              .map((label) => ({ label }));
            questions.push({
              id: `q${idx + 1}`,
              question: title,
              ...(options.length > 0 ? { options } : {}),
              allowOther: true,
              inputType: options.length > 0 ? "choice" : "text",
            });
          }
          if (questions.length > 0) {
            turn.onEvent?.({
              kind: "user_questions",
              data: {
                ...(typeof item.id === "string" ? { itemId: item.id } : {}),
                text: typeof item.text === "string" ? item.text : turn.text,
                questions,
              },
            });
          }
        }
      }
      return;
    }

    if (method === "thread/tokenUsage/updated") {
      const usage = asObj(params.tokenUsage) ?? asObj(params.usage) ?? params;
      const last = asObj(usage.last) ?? asObj(usage.total) ?? usage;
      turn.inputTokens = Number(last.inputTokens ?? last.input_tokens ?? turn.inputTokens);
      turn.outputTokens = Number(last.outputTokens ?? last.output_tokens ?? turn.outputTokens);
      turn.cachedReadTokens = Number(
        last.cachedInputTokens ?? last.cached_input_tokens ?? turn.cachedReadTokens,
      );
      turn.onEvent?.({
        kind: "usage",
        data: {
          inputTokens: turn.inputTokens,
          outputTokens: turn.outputTokens,
          cachedReadTokens: turn.cachedReadTokens,
          totalTokens: turn.inputTokens + turn.outputTokens + turn.cachedReadTokens,
        },
      });
      return;
    }

    if (method === "turn/completed") {
      const turnObj = asObj(params.turn) ?? params;
      const statusStr = String(turnObj.status ?? "completed").toLowerCase();
      const failed = statusStr === "failed" || statusStr === "error";
      const cancelled = statusStr === "interrupted" || statusStr === "cancelled";
      const errObj = asObj(turnObj.error);
      const errText =
        typeof errObj?.message === "string"
          ? errObj.message
          : typeof turnObj.error === "string"
            ? turnObj.error
            : undefined;
      turn.settled = true;
      this.notifyTurnSettled(turn);
      if (state.activeTurn === turn) state.activeTurn = undefined;
      turn.cleanup?.();
      if (turn.turnId) {
        const retired = (state.retiredTurnIds ??= []);
        retired.push(turn.turnId);
        if (retired.length > 64) retired.shift();
      }
      const totalTokens = turn.inputTokens + turn.outputTokens + turn.cachedReadTokens;

      if (failed) {
        const classified = classifyRuntimeError(errText || turn.finalAgentText || turn.text || "Codex turn failed");
        state.record = { ...state.record, status: "failed", updatedAt: Date.now() };
        turn.resolve({
          status: "failed",
          text: turn.text,
          inputTokens: turn.inputTokens,
          outputTokens: turn.outputTokens,
          cachedReadTokens: turn.cachedReadTokens,
          totalTokens,
          usageSource: "provider",
          error: (errText || classified.message).slice(0, 4_096),
          errorClass: classified.kind,
          runtimeError: classified,
        });
        return;
      }

      if (cancelled) {
        state.record = { ...state.record, status: "cancelled", updatedAt: Date.now() };
        turn.resolve({
          status: "cancelled",
          text: turn.text,
          inputTokens: turn.inputTokens,
          outputTokens: turn.outputTokens,
          cachedReadTokens: turn.cachedReadTokens,
          totalTokens,
          usageSource: "provider",
        });
        return;
      }

      // Dual-source authoritative banner check strictly BEFORE any JSON extraction.
      const bannerErr =
        turn.latchedBannerError ??
        detectProviderErrorBannerInText(turn.finalAgentText) ??
        detectProviderErrorBannerInText(turn.text);
      if (bannerErr) {
        state.record = { ...state.record, status: "failed", updatedAt: Date.now() };
        turn.resolve({
          status: "failed",
          text: "",
          inputTokens: turn.inputTokens,
          outputTokens: turn.outputTokens,
          cachedReadTokens: turn.cachedReadTokens,
          totalTokens,
          usageSource: "provider",
          error: bannerErr.message.slice(0, 4_096),
          errorClass: bannerErr.kind,
          runtimeError: bannerErr,
        });
        return;
      }

      state.record = { ...state.record, status: "idle", updatedAt: Date.now() };
      const finalText = turn.text || turn.finalAgentText || "";
      const structuredResult = turn.outputSchema ? extractStructuredJson(finalText) : undefined;
      turn.resolve({
        status: "completed",
        text: finalText,
        ...(structuredResult !== undefined ? { structuredResult } : {}),
        inputTokens: turn.inputTokens,
        outputTokens: turn.outputTokens,
        cachedReadTokens: turn.cachedReadTokens,
        totalTokens,
        usageSource: "provider",
      });
    }
  }

  private async handleServerRequest(
    state: ActiveCodexSession,
    rpcId: unknown,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    const reqKey = String(rpcId);

    // 1. Codex native blocking structured user-input tool (`item/tool/requestUserInput`).
    if (method === "item/tool/requestUserInput") {
      const rawQuestions = Array.isArray(params.questions) ? params.questions : [];
      const questions: RuntimeUserInputQuestion[] = [];
      for (let idx = 0; idx < rawQuestions.length; idx += 1) {
        const q = asObj(rawQuestions[idx]);
        if (!q) continue;
        const id = typeof q.id === "string" && q.id.trim() ? q.id.trim() : `q${idx + 1}`;
        const header = typeof q.header === "string" && q.header.trim() ? q.header.trim() : undefined;
        const question = typeof q.question === "string" ? q.question.trim() : "";
        if (!question) continue;
        const rawOpts = Array.isArray(q.options) ? q.options : [];
        const options = rawOpts
          .map((opt) => {
            const o = asObj(opt);
            const label = typeof o?.label === "string" ? o.label.trim() : "";
            if (!label) return undefined;
            const description =
              typeof o?.description === "string" && o.description.trim()
                ? o.description.trim()
                : undefined;
            return { label, ...(description ? { description } : {}) };
          })
          .filter((o): o is { label: string; description?: string } => Boolean(o));
        questions.push({
          id,
          ...(header ? { header } : {}),
          question,
          ...(options.length > 0 ? { options } : {}),
          allowOther: q.isOther === true || options.length === 0,
          ...(q.isSecret === true ? { isSecret: true } : {}),
          inputType: options.length > 0 ? "choice" : "text",
        });
      }

      const title =
        questions[0]?.header ||
        questions[0]?.question?.slice(0, 96) ||
        "Input requested by Codex";
      const req: RuntimeUserInputRequest = {
        requestId: reqKey,
        sessionId: state.record.sessionId,
        ...(state.record.parentSessionId ? { parentSessionId: state.record.parentSessionId } : {}),
        ...(typeof params.turnId === "string" ? { turnId: params.turnId } : {}),
        ...(typeof params.itemId === "string" ? { itemId: params.itemId } : {}),
        title,
        questions,
        isBlocking: params.isBlocking !== false,
        ...(typeof params.autoResolutionMs === "number"
          ? { autoResolutionMs: params.autoResolutionMs }
          : {}),
      };

      state.activeTurn?.onEvent?.({
        kind: "runtime_request",
        data: {
          requestId: reqKey,
          kind: "user_input",
          title: req.title,
          questions: req.questions,
        },
      });

      let answers: Record<string, { answers: string[] }> = {};
      if (this.onUserInputRequest && questions.length > 0) {
        const ac = new AbortController();
        state.pendingApprovals.set(reqKey, ac);
        try {
          const response = await this.onUserInputRequest(req, ac.signal);
          if (ac.signal.aborted) return;
          if (response.outcome === "answered") {
            answers = response.answers;
          }
        } catch {
          if (ac.signal.aborted) return;
        } finally {
          state.pendingApprovals.delete(reqKey);
        }
      }

      if (state.closed) return;
      try {
        writeJsonRpc(state.child, {
          jsonrpc: "2.0",
          id: rpcId,
          result: { answers },
        });
      } catch {
        // Ignore closed stdin.
      }
      return;
    }

    // 2. Codex MCP Server form elicitation (`mcpServer/elicitation/request`).
    if (method === "mcpServer/elicitation/request") {
      const mode = typeof params.mode === "string" ? params.mode : "form";
      const message = typeof params.message === "string" ? params.message : "Input requested";
      if (mode !== "form" || !this.onUserInputRequest) {
        try {
          writeJsonRpc(state.child, {
            jsonrpc: "2.0",
            id: rpcId,
            result: { action: "decline" },
          });
        } catch {
          // Ignore closed stdin.
        }
        return;
      }
      const questions = buildQuestionsFromElicitationSchema(message, params.requestedSchema);
      const ac = new AbortController();
      state.pendingApprovals.set(reqKey, ac);
      let reply: Record<string, unknown> = { action: "cancel" };
      try {
        const response = await this.onUserInputRequest(
          {
            requestId: reqKey,
            sessionId: state.record.sessionId,
            ...(state.record.parentSessionId ? { parentSessionId: state.record.parentSessionId } : {}),
            title: message.slice(0, 128) || "MCP elicitation",
            prompt: message,
            questions,
            isBlocking: true,
          },
          ac.signal,
        );
        if (ac.signal.aborted) return;
        if (response.outcome === "answered") {
          reply = {
            action: "accept",
            content: buildElicitationContentFromAnswers(
              params.requestedSchema,
              response.answers,
              questions,
            ),
          };
        }
      } catch {
        if (ac.signal.aborted) return;
      } finally {
        state.pendingApprovals.delete(reqKey);
      }
      if (state.closed) return;
      try {
        writeJsonRpc(state.child, { jsonrpc: "2.0", id: rpcId, result: reply });
      } catch {
        // Ignore closed stdin.
      }
      return;
    }

    // 3. Codex tool/command/file/permission approval requests.
    const isApproval =
      method === "item/commandExecution/requestApproval" ||
      method === "item/fileChange/requestApproval" ||
      method === "item/permissions/requestApproval";

    if (!isApproval) {
      try {
        writeJsonRpc(state.child, {
          jsonrpc: "2.0",
          id: rpcId,
          error: { code: -32601, message: `Unsupported server request method "${method}"` },
        });
      } catch {
        // Ignore closed stdin.
      }
      return;
    }

    if (!state.nativeUnrestricted && state.permissionPolicy === "read-only") {
      try {
        writeJsonRpc(state.child, { jsonrpc: "2.0", id: rpcId, result: { decision: "decline" } });
      } catch {
        // Ignore closed stdin.
      }
      return;
    }

    let accepted =
      state.permissionPolicy === "full-auto" ||
      (state.nativeUnrestricted === true && !this.onPermissionRequest);
    if (!accepted && this.onPermissionRequest) {
      const ac = new AbortController();
      state.pendingApprovals.set(reqKey, ac);
      const cmdOrTarget =
        (typeof params.command === "string" ? params.command : undefined) ??
        extractToolTarget(params) ??
        method;
      try {
        const decision = await this.onPermissionRequest(
          {
            requestId: reqKey,
            sessionId: state.record.sessionId,
            parentSessionId: state.record.parentSessionId,
            title: `Approve ${method.split("/")[1] ?? "action"}: ${cmdOrTarget}`,
            toolCall: { method, ...params },
            options: [
              { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject_once", name: "Decline", kind: "reject_once" },
            ],
          },
          ac.signal,
        );
        if (ac.signal.aborted) return;
        accepted = decision.outcome === "selected" && decision.optionId === "allow_once";
      } catch {
        if (ac.signal.aborted) return;
        accepted = false;
      } finally {
        state.pendingApprovals.delete(reqKey);
      }
    }

    if (state.closed) return;
    try {
      // Strictly single-use accept/decline (never persistent rules).
      writeJsonRpc(state.child, {
        jsonrpc: "2.0",
        id: rpcId,
        result: { decision: accepted ? "accept" : "decline" },
      });
    } catch {
      // Ignore closed stdin.
    }
  }

  private async sendTurnImpl(
    input: SendTurnInput,
    onEvent?: (event: RuntimeEvent) => void,
  ): Promise<TurnOutcome> {
    const state = this.sessions.get(input.sessionId);
    if (!state || state.closed || state.closing) {
      throw new Error(`Codex app-server session "${input.sessionId}" is not active`);
    }
    // Never mutate `state.record` or overwrite `state.activeTurn` if caller signal already aborted.
    if (input.signal?.aborted) {
      return { status: "cancelled", text: "" };
    }

    let prompt = buildTurnPromptWithFiles([input.prompt], input.files);
    if (input.outputSchema && !prompt.includes(TYPED_ASK_SCHEMA_EPILOGUE_MARKER)) {
      prompt = `${prompt}\n\n${buildTypedAskSchemaEpilogue(input.outputSchema)}`;
    }
    state.record = { ...state.record, status: "running", updatedAt: Date.now() };

    return new Promise<TurnOutcome>((resolve, reject) => {
      const turnRef: NonNullable<ActiveCodexSession["activeTurn"]> = {
        text: "",
        pendingNotifications: [],
        onEvent,
        outputSchema: input.outputSchema,
        resolve,
        settled: false,
        inputTokens: 0,
        outputTokens: 0,
        cachedReadTokens: 0,
      };
      state.activeTurn = turnRef;

      const retireTurnId = (tid?: string) => {
        if (!tid) return;
        const retired = (state.retiredTurnIds ??= []);
        if (!retired.includes(tid)) {
          retired.push(tid);
          if (retired.length > 64) retired.shift();
        }
      };

      const onAbort = () => {
        if (turnRef.settled || state.activeTurn !== turnRef) return;
        turnRef.settled = true;
        this.notifyTurnSettled(turnRef);
        state.activeTurn = undefined;
        turnRef.cleanup?.();
        retireTurnId(turnRef.turnId);
        if (turnRef.turnId) {
          void this.sendRpc(
            state,
            "turn/interrupt",
            {
              threadId: state.threadId,
              turnId: turnRef.turnId,
            },
            1_000,
          ).catch(() => {});
        }
        resolve({ status: "cancelled", text: turnRef.text });
      };

      turnRef.cleanup = () => {
        input.signal?.removeEventListener("abort", onAbort);
      };

      if (input.signal) {
        if (input.signal.aborted) {
          onAbort();
          return;
        }
        input.signal.addEventListener("abort", onAbort, { once: true });
      }

      const effort = state.record.modelTarget.thinking?.effort;
      void this.sendRpc(state, "turn/start", {
        threadId: state.threadId,
        input: [{ type: "text", text: prompt }],
        ...(effort ? { effort } : {}),
        clientUserMessageId: `plexus:${randomUUID().replace(/-/g, "").slice(0, 12)}`,
      })
        .then((res) => {
          const obj = asObj(res);
          const turnObj = asObj(obj?.turn);
          const tid =
            (typeof turnObj?.id === "string" && turnObj.id.trim()) ||
            (typeof obj?.turnId === "string" && obj.turnId.trim()) ||
            undefined;
          if (turnRef.settled || state.activeTurn !== turnRef) {
            retireTurnId(tid);
            return;
          }
          if (tid) {
            turnRef.turnId = tid;
            const queued = turnRef.pendingNotifications?.splice(0) ?? [];
            for (const item of queued) {
              if (turnRef.settled || state.activeTurn !== turnRef) break;
              if (!item.turnId || item.turnId === tid) {
                this.applyTurnNotification(state, turnRef, item.method, item.params);
              }
            }
          }
        })
        .catch((err) => {
          if (turnRef.settled || state.activeTurn !== turnRef) return;
          turnRef.settled = true;
          this.notifyTurnSettled(turnRef);
          state.activeTurn = undefined;
          turnRef.cleanup?.();
          retireTurnId(turnRef.turnId);
          if (isSessionNotFoundError(err)) {
            void this.terminateSession(input.sessionId)
              .catch(() => {})
              .finally(() => reject(err));
            return;
          }
          reject(err);
        });
    });
  }

  private emitSessionClosedOnce(state: ActiveCodexSession): void {
    if (state.closedNotified || state.suppressClosedHook || !state.boundNotified) return;
    state.closedNotified = true;
    try {
      this.onSessionClosed?.(state.record.sessionId, state.runtimeInstanceId);
    } catch {
      // Ignore session closed hook errors.
    }
  }

  private async steerTurnImpl(sessionId: string, prompt: string): Promise<boolean> {
    const state = this.sessions.get(sessionId);
    if (!state || state.closed || state.closing || !state.threadId || !state.activeTurn) {
      return false;
    }
    await this.sendRpc(state, "turn/steer", {
      threadId: state.threadId,
      ...(state.activeTurn?.turnId ? { turnId: state.activeTurn.turnId } : {}),
      input: [{ type: "text", text: prompt }],
      clientUserMessageId: `plexus:${randomUUID().replace(/-/g, "").slice(0, 12)}`,
    });
    return true;
  }

  private terminateSpecificState(
    state: ActiveCodexSession,
    reason: string,
    opts?: {
      interruptTurnId?: string;
      interruptTimeoutMs?: number;
      targetTurn?: ActiveCodexSession["activeTurn"];
    },
  ): Promise<void> {
    if (state.closingPromise) {
      return state.closingPromise;
    }
    // Synchronously mark `closing` and detach from `this.sessions` before any await so no
    // successor turn binds onto this state and late interrupts never hit a replacement.
    state.closing = true;
    if (this.sessions.get(state.record.sessionId) === state) {
      this.sessions.delete(state.record.sessionId);
    }
    return this.processSupervisor.closeState(state, async () => {
      if (
        opts?.interruptTurnId &&
        !state.closed &&
        (!opts.targetTurn || !opts.targetTurn.settled) &&
        state.child.exitCode === null &&
        state.child.signalCode === null
      ) {
        let onTurnSettled: (() => void) | undefined;
        let onChildClose: (() => void) | undefined;
        const interruptRace = new Promise<void>((resolveRace) => {
          onTurnSettled = () => resolveRace();
          onChildClose = () => resolveRace();
          state.child.once("close", onChildClose);
          if (opts.targetTurn) {
            if (opts.targetTurn.settled) {
              resolveRace();
              return;
            }
            (opts.targetTurn.onSettledCallbacks ??= []).push(onTurnSettled);
          }
          void this.sendRpc(
            state,
            "turn/interrupt",
            { threadId: state.threadId, turnId: opts.interruptTurnId },
            opts.interruptTimeoutMs ?? 1_000,
          )
            .catch(() => {})
            .finally(() => resolveRace());
        });
        try {
          await interruptRace;
        } finally {
          if (onChildClose) state.child.removeListener("close", onChildClose);
          if (opts.targetTurn?.onSettledCallbacks && onTurnSettled) {
            opts.targetTurn.onSettledCallbacks = opts.targetTurn.onSettledCallbacks.filter(
              (cb) => cb !== onTurnSettled,
            );
          }
        }
      }
      const wasClosed = state.closed;
      if (state.finalize) {
        // Idempotently reject pending RPCs, settle outstanding turns, clear maps, revoke tokens,
        // and emit close before awaiting child process exit so cancellation never hangs.
        state.finalize(reason);
      } else if (!state.closed) {
        state.closed = true;
        if (this.sessions.get(state.record.sessionId) === state) {
          this.sessions.delete(state.record.sessionId);
        }
        for (const entry of state.pendingRpc.values()) {
          entry.reject(new Error(reason));
        }
        state.pendingRpc.clear();
        for (const ac of state.pendingApprovals.values()) ac.abort();
        state.pendingApprovals.clear();
        this.emitSessionClosedOnce(state);
      }
      if (!wasClosed || (state.child.exitCode === null && state.child.signalCode === null)) {
        await terminateIsolatedProcessTree(state.child, 1_500);
      }
    });
  }

  async terminateSession(sessionId: string): Promise<void> {
    const bound = this.sessions.get(sessionId);
    await this.processSupervisor.closeSessionTargets(
      sessionId,
      bound ? [bound] : [],
      (s) => this.terminateSpecificState(s, `Codex session "${sessionId}" terminated`),
    );
  }

  private async cancelSessionImpl(sessionId: string): Promise<void> {
    // Synchronously snapshot target state and turn so delayed interrupts never touch a successor.
    const targetState = this.sessions.get(sessionId);
    const targetTurn = targetState?.activeTurn;
    const interruptTurnId = targetTurn?.turnId;
    try {
      await this.processSupervisor.closeSessionTargets(
        sessionId,
        targetState ? [targetState] : [],
        (s) =>
          this.terminateSpecificState(
            s,
            `Codex session "${sessionId}" cancelled`,
            s === targetState
              ? { interruptTurnId, interruptTimeoutMs: 1_000, targetTurn }
              : undefined,
          ),
      );
    } finally {
      if (targetState) {
        targetState.record = { ...targetState.record, status: "cancelled", updatedAt: Date.now() };
      }
    }
  }

  async dispose(): Promise<void> {
    const activeStates = [...this.sessions.values()];
    this.sessions.clear();
    await this.processSupervisor.disposeAll(activeStates, (s) =>
      this.terminateSpecificState(s, `Codex driver disposed`),
    );
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose();
  }
}
