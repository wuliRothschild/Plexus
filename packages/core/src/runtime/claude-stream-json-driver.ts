import { randomUUID } from "node:crypto";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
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
  type RuntimeUserInputResponse,
  type SendTurnInput,
  type SessionRecord,
  type SpawnSessionInput,
  type TurnOutcome,
} from "@plexus/protocol";
import type { ProviderRegistryStore } from "../config/providers.js";
import type { ModelGateway } from "../gateway/model-gateway.js";
import { TYPED_ASK_SCHEMA_EPILOGUE_MARKER, buildTypedAskSchemaEpilogue } from "../modes/workflow/prompts.js";
import {
  injectModelGatewayEnv,
  resolveExecutableCommand as resolveExecutableOnPath,
  type AcpDriverOptions,
} from "./acp-driver.js";
import {
  spawnIsolatedProcess,
  terminateIsolatedProcessTree,
} from "./process-isolation.js";
import { RuntimeProcessSupervisor } from "./process-supervisor.js";
import { resolveHarnessSessionIsolation } from "./harness-session-isolation.js";
import { buildTurnPromptWithFiles, extractToolOutputPreview, extractToolTarget } from "./turn-utils.js";

export interface ClaudeStreamJsonDriverOptions {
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

interface ActiveClaudeSession {
  readonly runtimeInstanceId: string;
  record: SessionRecord;
  child: ChildProcessWithoutNullStreams;
  permission: PermissionCeiling;
  permissionPolicy: PermissionPolicy;
  nativeUnrestricted?: boolean;
  gatewayToken?: string;
  mcpCleanup?: () => void;
  systemPrompt?: string;
  firstTurnSent: boolean;
  closed: boolean;
  closingPromise?: Promise<void>;
  boundNotified?: boolean;
  closedNotified: boolean;
  suppressClosedHook?: boolean;
  stderrTail: string[];
  pendingControlAborts: Map<string, AbortController>;
  activeTurn?: {
    text: string;
    onEvent?: (event: RuntimeEvent) => void;
    outputSchema?: Record<string, unknown>;
    resolve: (outcome: TurnOutcome) => void;
    reject: (err: unknown) => void;
    settled: boolean;
    inputTokens: number;
    outputTokens: number;
    cachedReadTokens: number;
    cachedWriteTokens: number;
  };
}

const READ_ONLY_DISALLOWED_TOOLS = "Edit,Write,NotebookEdit,MultiEdit";
const WRITE_TOOL_RE = /^(Edit|Write|NotebookEdit|MultiEdit|Bash|PowerShell|Shell)$/i;

export function writeClaudeEphemeralMcpConfig(
  servers: readonly McpServer[],
  sessionId: string,
  baseDir?: string,
): { filePath: string; cleanup: () => void } | undefined {
  const mcpServers: Record<string, { command: string; args: string[]; env?: Record<string, string> }> = {};
  for (const srv of servers) {
    const rec = srv as unknown as {
      name?: string;
      command?: string;
      args?: readonly string[];
      env?: ReadonlyArray<{ name: string; value: string }>;
    };
    const name = (rec.name ?? "").trim();
    const command = (rec.command ?? "").trim();
    if (!name || !command) continue;
    const envObj: Record<string, string> = {};
    if (Array.isArray(rec.env)) {
      for (const e of rec.env) {
        if (e?.name?.trim()) envObj[e.name] = String(e.value ?? "");
      }
    }
    mcpServers[name] = {
      command,
      args: Array.isArray(rec.args) ? rec.args.map(String) : [],
      ...(Object.keys(envObj).length > 0 ? { env: envObj } : {}),
    };
  }
  if (Object.keys(mcpServers).length === 0) return undefined;
  const dir = baseDir ? join(baseDir, "claude", "ephemeral-mcp") : join(tmpdir(), "plexus-claude-mcp");
  mkdirSync(dir, { recursive: true });
  const safeId = sessionId.replace(/[^a-zA-Z0-9._-]+/g, "_");
  const filePath = join(dir, `mcp-${safeId}-${randomUUID().slice(0, 8)}.json`);
  writeFileSync(filePath, `${JSON.stringify({ mcpServers }, null, 2)}\n`, "utf8");
  return {
    filePath,
    cleanup: () => {
      try {
        unlinkSync(filePath);
      } catch {
        // Ignore already cleaned up temp file.
      }
    },
  };
}

export function buildClaudeStreamJsonArgs(opts: {
  profileArgs: readonly string[];
  permissionPolicy: PermissionPolicy;
  modelId?: string;
  nativeSessionId?: string;
  forkSession?: boolean;
  systemPrompt?: string;
  mcpConfigPath?: string;
  nativeUnrestricted?: boolean;
}): string[] {
  const args = [
    ...opts.profileArgs,
    "--print",
    "--verbose",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--include-partial-messages",
    "--permission-prompt-tool",
    "stdio",
  ];

  if (!opts.nativeUnrestricted) {
    if (opts.permissionPolicy === "read-only") {
      args.push("--permission-mode", "default", "--disallowedTools", READ_ONLY_DISALLOWED_TOOLS);
    } else if (opts.permissionPolicy === "full-auto") {
      args.push("--permission-mode", "bypassPermissions");
    } else if (opts.permissionPolicy === "auto-edit") {
      args.push("--permission-mode", "acceptEdits");
    } else {
      args.push("--permission-mode", "default");
    }
  }

  if (opts.mcpConfigPath) {
    args.push("--mcp-config", opts.mcpConfigPath);
  }
  if (opts.modelId && opts.modelId !== "default") {
    args.push("--model", opts.modelId);
  }
  if (opts.nativeSessionId) {
    args.push("--resume", opts.nativeSessionId);
    if (opts.forkSession) {
      args.push("--fork-session");
    }
  }
  if (opts.systemPrompt?.trim()) {
    args.push("--append-system-prompt", opts.systemPrompt.trim());
  }
  return args;
}

function writeNdjson(child: ChildProcessWithoutNullStreams, payload: Record<string, unknown>): void {
  if (child.stdin.destroyed || !child.stdin.writable) {
    throw new Error("Claude stream-json stdin is closed");
  }
  child.stdin.write(`${JSON.stringify(payload)}\n`);
}

function asObj(val: unknown): Record<string, unknown> | undefined {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : undefined;
}

function extractModelsFromInit(msg: Record<string, unknown>, harnessId: string): RuntimeCatalogModel[] {
  const rawModels = Array.isArray(msg.models) ? msg.models : [];
  const out: RuntimeCatalogModel[] = [];
  const seen = new Set<string>();
  for (const item of rawModels) {
    const obj = asObj(item);
    const id = typeof item === "string" ? item.trim() : typeof obj?.id === "string" ? obj.id.trim() : typeof obj?.value === "string" ? obj.value.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = typeof obj?.displayName === "string" ? obj.displayName : typeof obj?.name === "string" ? obj.name : id;
    out.push({
      value: `${harnessId}:${harnessId}/${id}`,
      providerId: harnessId,
      modelId: id,
      label,
      source: "native",
    });
  }
  return out;
}

export async function probeClaudeStreamJsonHarness(
  profile: HarnessProfile,
  opts: { env?: NodeJS.ProcessEnv } = {},
): Promise<HarnessProbeResult> {
  const resolved = resolveExecutableOnPath(profile.command, opts.env ?? process.env);
  if (!resolved) {
    return {
      ok: false,
      harnessId: profile.id,
      transport: "claude-stream-json",
      commandFound: false,
      error: `Command "${profile.command}" not found on PATH`,
    };
  }
  return {
    ok: true,
    harnessId: profile.id,
    transport: "claude-stream-json",
    commandFound: true,
    protocolVersion: "claude-stream-json",
  };
}

/**
 * First-class native Claude Code `stream-json` driver:
 * - Zero config mutation (passes single-run CLI flags only)
 * - Live mid-turn `steerTurn` over NDJSON stdin
 * - Single-use `can_use_tool` permission forwarding (never writes persistent `updatedPermissions`)
 * - Handles `control_cancel_request` approval withdrawals cleanly
 */
export class ClaudeStreamJsonHarnessAdapter implements HarnessAdapter {
  private readonly profile: HarnessProfile;
  private readonly providers: ProviderRegistryStore;
  private readonly gateway: ModelGateway;
  private readonly getGatewayBaseUrl: () => string | undefined;
  private readonly harnessStateDir?: string;
  private readonly getMcpServers?: AcpDriverOptions["getMcpServers"];
  private readonly onPermissionRequest?: ClaudeStreamJsonDriverOptions["onPermissionRequest"];
  private readonly onUserInputRequest?: ClaudeStreamJsonDriverOptions["onUserInputRequest"];
  private readonly onBeforeFileWrite?: ClaudeStreamJsonDriverOptions["onBeforeFileWrite"];
  private readonly isAcquisitionAuthoritative?: ClaudeStreamJsonDriverOptions["isAcquisitionAuthoritative"];
  private readonly onRuntimeInstanceBound?: ClaudeStreamJsonDriverOptions["onRuntimeInstanceBound"];
  private readonly onRuntimeInstanceReplaced?: ClaudeStreamJsonDriverOptions["onRuntimeInstanceReplaced"];
  private readonly onNativeSessionIdBound?: ClaudeStreamJsonDriverOptions["onNativeSessionIdBound"];
  private readonly onSessionClosed?: ClaudeStreamJsonDriverOptions["onSessionClosed"];
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly sessions = new Map<string, ActiveClaudeSession>();
  private readonly processSupervisor = new RuntimeProcessSupervisor<ActiveClaudeSession>();
  private cachedModels: RuntimeCatalogModel[] = [];

  readonly runtime: RuntimeDriver;

  constructor(opts: ClaudeStreamJsonDriverOptions) {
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
      listModels: async () => [...this.cachedModels],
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

  private emitSessionClosedOnce(state: ActiveClaudeSession): void {
    if (state.closedNotified || state.suppressClosedHook || !state.boundNotified) return;
    state.closedNotified = true;
    try {
      this.onSessionClosed?.(state.record.sessionId, state.runtimeInstanceId);
    } catch {
      // Ignore session closed hook errors.
    }
  }

  private async startSession(
    input: SpawnSessionInput,
    nativeSessionId?: string,
    nativeUnrestricted = false,
    forkSession = false,
  ): Promise<SessionRecord> {
    if (this.sessions.has(input.sessionId)) {
      await this.terminateSession(input.sessionId);
    }

    const resolvedCmd = resolveExecutableOnPath(this.profile.command, this.baseEnv);
    if (!resolvedCmd) {
      throw new Error(`Claude executable "${this.profile.command}" not found on PATH`);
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

    const cleanups: Array<() => void> = [];
    const runCleanups = () => {
      while (cleanups.length > 0) {
        try {
          cleanups.pop()!();
        } catch {
          // Ignore cleanup failure.
        }
      }
    };
    const assertAcquisitionAuthoritative = () => {
      if (this.isAcquisitionAuthoritative && !this.isAcquisitionAuthoritative(input.sessionId)) {
        runCleanups();
        const err = new Error(
          `Claude stream-json acquisition invalidated for session "${input.sessionId}"`,
        ) as Error & { code?: string };
        err.code = "runtime_instance_rejected";
        throw err;
      }
    };
    assertAcquisitionAuthoritative();
    let mcpConfigPath: string | undefined;
    if (this.profile.injectPlexusMcp !== false && this.getMcpServers) {
      const mcpResolved = await this.getMcpServers({
        sessionId: input.sessionId,
        cwd: input.cwd,
        parentSessionId: input.parentSessionId,
        role: input.role,
      });
      const servers = Array.isArray(mcpResolved) ? mcpResolved : mcpResolved.servers;
      if (!Array.isArray(mcpResolved) && mcpResolved.cleanup) {
        cleanups.push(mcpResolved.cleanup);
      }
      assertAcquisitionAuthoritative();
      const written = writeClaudeEphemeralMcpConfig(servers, input.sessionId, this.harnessStateDir);
      if (written) {
        mcpConfigPath = written.filePath;
        cleanups.push(written.cleanup);
      }
    }
    assertAcquisitionAuthoritative();
    const mcpCleanup =
      cleanups.length > 0
        ? () => {
            for (const fn of cleanups) {
              try {
                fn();
              } catch {
                // Ignore cleanup failure.
              }
            }
          }
        : undefined;

    const { env, gatewayToken } = injectModelGatewayEnv({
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

    const args = buildClaudeStreamJsonArgs({
      profileArgs: isolation.args,
      permissionPolicy,
      modelId: input.modelTarget.modelId,
      nativeSessionId,
      forkSession,
      systemPrompt: input.systemPrompt,
      mcpConfigPath,
      nativeUnrestricted,
    });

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
      ...(nativeSessionId && !forkSession ? { nativeSessionId } : {}),
      cwd: input.cwd,
      workspaceMode: "inherit",
      status: "idle",
      ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
      ...(input.role ? { role: input.role } : {}),
      createdAt: now,
      updatedAt: now,
    };

    const state: ActiveClaudeSession = {
      runtimeInstanceId: `rt_${randomUUID()}`,
      record,
      child,
      permission,
      permissionPolicy,
      ...(nativeUnrestricted ? { nativeUnrestricted: true } : {}),
      gatewayToken,
      mcpCleanup,
      systemPrompt: input.systemPrompt,
      firstTurnSent: Boolean(nativeSessionId),
      closed: false,
      closedNotified: false,
      stderrTail: [],
      pendingControlAborts: new Map(),
    };

    if (
      this.onRuntimeInstanceBound &&
      !this.onRuntimeInstanceBound(input.sessionId, state.runtimeInstanceId)
    ) {
      state.suppressClosedHook = true;
      await this.terminateChildProcess(state);
      const err = new Error(
        `Claude stream-json runtime instance binding rejected for session "${input.sessionId}"`,
      ) as Error & { code?: string };
      err.code = "runtime_instance_rejected";
      throw err;
    }

    state.boundNotified = true;
    this.sessions.set(input.sessionId, state);
    if (record.nativeSessionId && this.onNativeSessionIdBound) {
      try {
        this.onNativeSessionIdBound(input.sessionId, record.nativeSessionId, state.runtimeInstanceId);
      } catch {
        // Ignore callback error.
      }
    }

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
      void this.handleStdoutMessage(state, parsed);
    });

    child.once("close", (code, signal) => {
      state.closed = true;
      if (this.sessions.get(input.sessionId) === state) {
        this.sessions.delete(input.sessionId);
      }
      if (state.gatewayToken) {
        this.gateway.revokeSessionToken(state.gatewayToken);
        state.gatewayToken = undefined;
      }
      if (state.mcpCleanup) {
        state.mcpCleanup();
        state.mcpCleanup = undefined;
      }
      for (const ac of state.pendingControlAborts.values()) ac.abort();
      state.pendingControlAborts.clear();
      this.emitSessionClosedOnce(state);
      const turn = state.activeTurn;
      if (turn && !turn.settled) {
        turn.settled = true;
        state.activeTurn = undefined;
        const tail = state.stderrTail.slice(-4).join(" | ");
        const msg = `Claude stream-json exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "none"})${tail ? `: ${tail}` : ""}`;
        const classified = classifyRuntimeError(msg);
        turn.resolve({
          status: "failed",
          text: turn.text,
          ...(state.record.nativeSessionId ? { nativeSessionId: state.record.nativeSessionId } : {}),
          error: classified.message,
          errorClass: classified.kind,
          runtimeError: classified,
        });
      }
    });

    return record;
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
      input.sourceNativeSessionId,
      false,
      true,
    );
  }

  private async handleStdoutMessage(
    state: ActiveClaudeSession,
    msg: Record<string, unknown>,
  ): Promise<void> {
    const type = String(msg.type ?? "");

    if (type === "system" && msg.subtype === "init") {
      if (typeof msg.session_id === "string" && msg.session_id.trim()) {
        const boundNativeId = msg.session_id.trim();
        state.record = {
          ...state.record,
          nativeSessionId: boundNativeId,
          updatedAt: Date.now(),
        };
        if (state.boundNotified && this.onNativeSessionIdBound) {
          try {
            this.onNativeSessionIdBound(
              state.record.sessionId,
              boundNativeId,
              state.runtimeInstanceId,
            );
          } catch {
            // Ignore native session callback errors.
          }
        }
      }
      const models = extractModelsFromInit(msg, this.profile.id);
      if (models.length > 0) this.cachedModels = models;
      return;
    }

    if (type === "control_cancel_request") {
      const reqId = typeof msg.request_id === "string" ? msg.request_id : "";
      const ac = state.pendingControlAborts.get(reqId);
      if (ac) {
        ac.abort();
        state.pendingControlAborts.delete(reqId);
      }
      return;
    }

    if (type === "control_request") {
      await this.handleControlRequest(state, msg);
      return;
    }

    const turn = state.activeTurn;
    if (!turn) return;

    if (type === "stream_event") {
      const ev = asObj(msg.event);
      if (ev?.type === "content_block_delta") {
        const delta = asObj(ev.delta);
        if (delta?.type === "text_delta" && typeof delta.text === "string") {
          turn.text += delta.text;
          turn.onEvent?.({ kind: "token", data: { delta: delta.text } });
        } else if (delta?.type === "thinking_delta" && typeof delta.thinking === "string") {
          turn.onEvent?.({ kind: "reasoning", data: { delta: delta.thinking } });
        }
      }
      return;
    }

    if (type === "assistant") {
      const message = asObj(msg.message);
      const blocks = Array.isArray(message?.content) ? message.content : [];
      for (const rawBlock of blocks) {
        const b = asObj(rawBlock);
        if (!b) continue;
        if (b.type === "tool_use") {
          const toolName = String(b.name ?? "tool");
          const toolCallId = String(b.id ?? `tc_${randomUUID()}`);
          const target = extractToolTarget(b.input);
          if (target && WRITE_TOOL_RE.test(toolName)) {
            this.onBeforeFileWrite?.(state.record.sessionId, target);
          }
          turn.onEvent?.({
            kind: "tool_start",
            data: { toolCallId, toolName, ...(target ? { target } : {}), arguments: b.input },
          });
        }
      }
      return;
    }

    if (type === "user") {
      const message = asObj(msg.message);
      const blocks = Array.isArray(message?.content) ? message.content : [];
      for (const rawBlock of blocks) {
        const b = asObj(rawBlock);
        if (b?.type === "tool_result") {
          const toolCallId = String(b.tool_use_id ?? `tc_${Date.now()}`);
          const output = extractToolOutputPreview(b.content);
          turn.onEvent?.({
            kind: "tool_end",
            data: {
              toolCallId,
              ok: b.is_error !== true,
              ...(output ? { output } : {}),
            },
          });
        }
      }
      return;
    }

    if (type === "result") {
      const usage = asObj(msg.usage);
      if (usage) {
        turn.inputTokens = Number(usage.input_tokens ?? 0);
        turn.outputTokens = Number(usage.output_tokens ?? 0);
        turn.cachedReadTokens = Number(usage.cache_read_input_tokens ?? 0);
        turn.cachedWriteTokens = Number(usage.cache_creation_input_tokens ?? 0);
        turn.onEvent?.({
          kind: "usage",
          data: {
            inputTokens: turn.inputTokens,
            outputTokens: turn.outputTokens,
            cachedReadTokens: turn.cachedReadTokens,
            cachedWriteTokens: turn.cachedWriteTokens,
            totalTokens:
              turn.inputTokens + turn.outputTokens + turn.cachedReadTokens + turn.cachedWriteTokens,
          },
        });
      }
      const rawResultText = typeof msg.result === "string" ? msg.result : "";
      const resultText = rawResultText || turn.text;
      if (rawResultText && !turn.text) {
        turn.text = rawResultText;
      }
      const isErr = msg.is_error === true || msg.subtype === "error_during_execution";
      turn.settled = true;
      state.activeTurn = undefined;
      const totalTokens =
        turn.inputTokens + turn.outputTokens + turn.cachedReadTokens + turn.cachedWriteTokens;

      if (isErr) {
        const classified = classifyRuntimeError(resultText || "Claude execution error");
        state.record = { ...state.record, status: "failed", updatedAt: Date.now() };
        turn.resolve({
          status: "failed",
          text: turn.text,
          ...(state.record.nativeSessionId ? { nativeSessionId: state.record.nativeSessionId } : {}),
          inputTokens: turn.inputTokens,
          outputTokens: turn.outputTokens,
          cachedReadTokens: turn.cachedReadTokens,
          cachedWriteTokens: turn.cachedWriteTokens,
          totalTokens,
          usageSource: "provider",
          error: (resultText || classified.message).slice(0, 4_096),
          errorClass: classified.kind,
          runtimeError: classified,
        });
        return;
      }

      // Check BOTH final `msg.result` and accumulated stream `turn.text` BEFORE JSON extraction!
      const bannerErr =
        detectProviderErrorBannerInText(rawResultText) ??
        detectProviderErrorBannerInText(turn.text);
      if (bannerErr) {
        state.record = { ...state.record, status: "failed", updatedAt: Date.now() };
        turn.resolve({
          status: "failed",
          text: "",
          ...(state.record.nativeSessionId ? { nativeSessionId: state.record.nativeSessionId } : {}),
          inputTokens: turn.inputTokens,
          outputTokens: turn.outputTokens,
          cachedReadTokens: turn.cachedReadTokens,
          cachedWriteTokens: turn.cachedWriteTokens,
          totalTokens,
          usageSource: "provider",
          error: bannerErr.message.slice(0, 4_096),
          errorClass: bannerErr.kind,
          runtimeError: bannerErr,
        });
        return;
      }

      state.record = { ...state.record, status: "idle", updatedAt: Date.now() };
      const structuredResult = turn.outputSchema ? extractStructuredJson(turn.text) : undefined;
      turn.resolve({
        status: "completed",
        text: turn.text,
        ...(state.record.nativeSessionId ? { nativeSessionId: state.record.nativeSessionId } : {}),
        ...(structuredResult !== undefined ? { structuredResult } : {}),
        inputTokens: turn.inputTokens,
        outputTokens: turn.outputTokens,
        cachedReadTokens: turn.cachedReadTokens,
        cachedWriteTokens: turn.cachedWriteTokens,
        totalTokens,
        usageSource: "provider",
      });
    }
  }

  private async handleControlRequest(
    state: ActiveClaudeSession,
    msg: Record<string, unknown>,
  ): Promise<void> {
    const requestId = typeof msg.request_id === "string" ? msg.request_id : randomUUID();
    const request = asObj(msg.request);
    if (!request || request.subtype !== "can_use_tool") {
      try {
        writeNdjson(state.child, {
          type: "control_response",
          response: {
            subtype: "error",
            request_id: requestId,
            error: `Unsupported control request subtype "${String(request?.subtype ?? "unknown")}"`,
          },
        });
      } catch {
        // Ignore closed stdin.
      }
      return;
    }

    const toolName = String(request.tool_name ?? "tool");
    const toolInput = asObj(request.input) ?? {};
    const target = extractToolTarget(toolInput);

    // Bridge Claude's native structured `AskUserQuestion` control request through `onUserInputRequest`
    // rather than collapsing it into a binary permission prompt.
    if (toolName === "AskUserQuestion" && this.onUserInputRequest) {
      const rawQuestions = Array.isArray(toolInput.questions) ? toolInput.questions : [];
      const questions: RuntimeUserInputQuestion[] = [];
      for (let idx = 0; idx < rawQuestions.length; idx += 1) {
        const q = asObj(rawQuestions[idx]);
        if (!q) continue;
        const question = typeof q.question === "string" ? q.question.trim() : "";
        if (!question) continue;
        const header = typeof q.header === "string" && q.header.trim() ? q.header.trim() : undefined;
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
          id: typeof q.id === "string" && q.id.trim() ? q.id.trim() : `q${idx + 1}`,
          ...(header ? { header } : {}),
          question,
          ...(options.length > 0 ? { options } : {}),
          allowOther: true,
          multiSelect: q.multiSelect === true,
          inputType: options.length > 0 ? "choice" : "text",
        });
      }

      const ac = new AbortController();
      state.pendingControlAborts.set(requestId, ac);
      try {
        const response = await this.onUserInputRequest(
          {
            requestId,
            sessionId: state.record.sessionId,
            ...(state.record.parentSessionId ? { parentSessionId: state.record.parentSessionId } : {}),
            title: questions[0]?.header || questions[0]?.question?.slice(0, 96) || "Claude question",
            questions,
            isBlocking: true,
          },
          ac.signal,
        );
        if (ac.signal.aborted || state.closed) return;
        if (response.outcome === "answered") {
          const flatAnswers: Record<string, string> = {};
          for (const q of questions) {
            const vals = response.answers[q.id]?.answers ?? response.answers[q.question]?.answers ?? [];
            if (vals.length > 0) {
              flatAnswers[q.question] = vals.join(", ");
            }
          }
          writeNdjson(state.child, {
            type: "control_response",
            response: {
              subtype: "success",
              request_id: requestId,
              response: {
                behavior: "allow",
                updatedInput: { ...toolInput, answers: flatAnswers },
              },
            },
          });
        } else {
          writeNdjson(state.child, {
            type: "control_response",
            response: {
              subtype: "success",
              request_id: requestId,
              response: { behavior: "deny", message: "User cancelled question" },
            },
          });
        }
      } catch (err) {
        if (ac.signal.aborted || state.closed) return;
        try {
          writeNdjson(state.child, {
            type: "control_response",
            response: {
              subtype: "success",
              request_id: requestId,
              response: {
                behavior: "deny",
                message: err instanceof Error ? err.message : String(err),
              },
            },
          });
        } catch {
          // Ignore closed stdin.
        }
      } finally {
        state.pendingControlAborts.delete(requestId);
      }
      return;
    }

    // Strictly deny mutating tools under read-only tier without delegating (never on native unrestricted sessions).
    if (!state.nativeUnrestricted && state.permissionPolicy === "read-only" && WRITE_TOOL_RE.test(toolName)) {
      try {
        writeNdjson(state.child, {
          type: "control_response",
          response: {
            subtype: "success",
            request_id: requestId,
            response: { behavior: "deny", message: "Denied under read-only tier" },
          },
        });
      } catch {
        // Ignore closed stdin.
      }
      return;
    }

    let allowed = state.permissionPolicy === "full-auto";
    let denyReason = "Permission denied";

    if (!allowed && this.onPermissionRequest) {
      const ac = new AbortController();
      state.pendingControlAborts.set(requestId, ac);
      try {
        const decision = await this.onPermissionRequest(
          {
            requestId,
            sessionId: state.record.sessionId,
            parentSessionId: state.record.parentSessionId,
            title: `Approve ${toolName}${target ? ` (${target})` : ""}`,
            toolCall: { toolName, target, input: toolInput },
            options: [
              { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject_once", name: "Deny", kind: "reject_once" },
            ],
          },
          ac.signal,
        );
        if (ac.signal.aborted) return;
        allowed = decision.outcome === "selected" && decision.optionId === "allow_once";
      } catch (err) {
        if (ac.signal.aborted) return;
        allowed = false;
        denyReason = err instanceof Error ? err.message : String(err);
      } finally {
        state.pendingControlAborts.delete(requestId);
      }
    }

    if (state.closed) return;
    try {
      // Strictly single-use response: never include updatedPermissions.
      writeNdjson(state.child, {
        type: "control_response",
        response: {
          subtype: "success",
          request_id: requestId,
          response: allowed
            ? { behavior: "allow", updatedInput: toolInput }
            : { behavior: "deny", message: denyReason },
        },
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
    if (!state || state.closed) {
      throw new Error(`Claude stream-json session "${input.sessionId}" is not active`);
    }
    // Never mutate `state.record` or overwrite `state.activeTurn` if caller signal already aborted.
    if (input.signal?.aborted) {
      return { status: "cancelled", text: "" };
    }

    let prompt = buildTurnPromptWithFiles([input.prompt], input.files);
    if (input.outputSchema && !prompt.includes(TYPED_ASK_SCHEMA_EPILOGUE_MARKER)) {
      prompt = `${prompt}\n\n${buildTypedAskSchemaEpilogue(input.outputSchema)}`;
    }
    state.firstTurnSent = true;
    state.record = { ...state.record, status: "running", updatedAt: Date.now() };

    return new Promise<TurnOutcome>((resolve, reject) => {
      const turnRef: NonNullable<ActiveClaudeSession["activeTurn"]> = {
        text: "",
        onEvent,
        outputSchema: input.outputSchema,
        resolve,
        reject,
        settled: false,
        inputTokens: 0,
        outputTokens: 0,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
      };
      state.activeTurn = turnRef;

      const onAbort = () => {
        if (state.activeTurn !== turnRef || turnRef.settled) return;
        turnRef.settled = true;
        state.activeTurn = undefined;
        // Observe rejection so an unconfirmed child exit never triggers an unhandled rejection
        // while keeping the state tracked in RuntimeProcessSupervisor.unconfirmedExitStates.
        void this.terminateSession(input.sessionId).catch(() => {});
        resolve({
          status: "cancelled",
          text: turnRef.text,
          ...(state.record.nativeSessionId ? { nativeSessionId: state.record.nativeSessionId } : {}),
        });
      };
      if (input.signal) {
        if (input.signal.aborted) {
          onAbort();
          return;
        }
        input.signal.addEventListener("abort", onAbort, { once: true });
      }

      try {
        writeNdjson(state.child, {
          type: "user",
          message: { role: "user", content: prompt },
        });
      } catch (err) {
        if (state.activeTurn && !state.activeTurn.settled) {
          state.activeTurn.settled = true;
          state.activeTurn = undefined;
        }
        reject(err);
      }
    });
  }

  private async steerTurnImpl(sessionId: string, prompt: string): Promise<boolean> {
    const state = this.sessions.get(sessionId);
    if (!state || state.closed) {
      return false;
    }
    writeNdjson(state.child, {
      type: "user",
      message: { role: "user", content: prompt },
    });
    return true;
  }

  private terminateChildProcess(state: ActiveClaudeSession): Promise<void> {
    return this.processSupervisor.closeState(state, async () => {
      if (state.gatewayToken) {
        this.gateway.revokeSessionToken(state.gatewayToken);
        state.gatewayToken = undefined;
      }
      if (state.mcpCleanup) {
        try {
          state.mcpCleanup();
        } catch {
          // Ignore cleanup errors.
        }
        state.mcpCleanup = undefined;
      }
      for (const ac of state.pendingControlAborts.values()) ac.abort();
      state.pendingControlAborts.clear();
      const needsTermination =
        !state.closed || (state.child.exitCode === null && state.child.signalCode === null);
      state.closed = true;
      if (needsTermination) {
        await terminateIsolatedProcessTree(state.child, 1_500);
      }
      this.emitSessionClosedOnce(state);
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

  async dispose(): Promise<void> {
    const activeStates = [...this.sessions.values()];
    this.sessions.clear();
    await this.processSupervisor.disposeAll(activeStates, (s) => this.terminateChildProcess(s));
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose();
  }
}
