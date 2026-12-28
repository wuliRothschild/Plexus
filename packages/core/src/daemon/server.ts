import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { extname, normalize, relative, resolve } from "node:path";
import {
  HarnessProfileSchema,
  InteractionDecisionSchema,
  formatModelRef,
  formatUserInputQuestionsPrompt,
  normalizeUserInputAnswers,
  type BridgeRuntimeSettings,
  type DatabaseRetentionSettings,
  type GatewayTimeoutSettings,
  type HandoffPolicy,
  type InteractionOption,
  type InteractionStatus,
  type PermissionPolicy,
  type RuntimePermissionDecision,
  type RuntimePermissionRequest,
  type RuntimeUserInputRequest,
  type RuntimeUserInputResponse,
  type SubagentRoutingPolicy,
  ProviderProfileSchema,
  type HarnessAdapter,
  type HarnessId,
  type ProviderProfile,
} from "@plexus/protocol";
import { WebSocket, WebSocketServer } from "ws";
import { EventBus } from "../bus/event-bus.js";
import {
  InteractionAlreadyResolvedError,
  InteractionReactor,
  InteractionStore,
} from "../bus/interactions.js";
import { PLEXUS_CORE_VERSION } from "../version.js";
import { MessageBroker } from "../bus/message-broker.js";
import { HarnessRegistryStore } from "../config/harnesses.js";
import { detectHostPermissionPolicy } from "../config/host-permissions.js";
import {
  disableHostIntegrations,
  inspectHostIntegrations,
  syncHostIntegrations,
} from "../config/host-integrations.js";
import { scanHostMcpConfigs } from "../config/mcp-importer.js";
import { resolvePlexusPaths, type PlexusPaths } from "../config/paths.js";
import { ProviderRegistryStore } from "../config/providers.js";
import { AppSettingsStore } from "../config/settings.js";
import { ModelGateway } from "../gateway/model-gateway.js";
import { ResourcePoolRegistry } from "../kernel/semaphore.js";
import { SessionLaneRegistry } from "../kernel/session-lane.js";
import { HostPullBridge } from "../runtime/host-pull-driver.js";
import { buildPlexusStdioMcpServer, resolvePlexusMcpEntry } from "../runtime/mcp-injection.js";
import {
  formatModelCatalogResponse,
  RuntimeModelCatalogService,
} from "../runtime/model-catalog.js";
import { ModelSwitchService } from "../runtime/model-switch-service.js";
import { createDefaultTransportRegistry, type TransportRegistry } from "../runtime/transport-registry.js";
import { PlexusDatabase } from "../storage/database.js";
import { OutboxStore } from "../storage/outbox.js";
import { SqliteJournalStore } from "../storage/sqlite-journal-store.js";
import { captureHiddenGitCheckpoint, TOPIC_GIT_CHECKPOINT } from "../workspace/git-checkpoint.js";
import { TurnRollbackManager } from "../workspace/turn-rollback.js";
import { computeDaemonBuildHash } from "./build-fingerprint.js";
import { DaemonDiagnosticLogger } from "./diagnostic-log.js";
import { acquireDaemonLock, ensureDaemonToken } from "./lock.js";
import { registerSessionRoutes } from "./session-routes.js";
import { SessionRegistryStore } from "./session-store.js";
import { SessionTranscriptStore } from "./session-transcript-store.js";
import { BridgeService } from "../modes/bridge/bridge-service.js";
import { registerBridgeRoutes } from "../modes/bridge/bridge-routes.js";

export interface DaemonRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  pathname: string;
  method: string;
  readJsonBody: <T = Record<string, unknown>>() => Promise<T>;
  sendJson: (status: number, body: unknown) => void;
}

export type DaemonRouteHandler = (ctx: DaemonRouteContext) => Promise<boolean> | boolean;

export interface PlexusDaemonOptions {
  paths?: PlexusPaths;
  host?: string;
  port?: number;
  version?: string;
  staticUiDir?: string;
  enableLock?: boolean;
  buildHash?: string;
  /** Read active host permission preset read-only for spawned sessions (true in real CLI/Desktop daemon). */
  inheritHostPermissions?: boolean;
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function tokensMatch(expected: string, candidate: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(candidate, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function parseBearerFromRequest(req: IncomingMessage, url: URL): string | undefined {
  const header = req.headers.authorization;
  if (header && header.startsWith("Bearer ")) {
    return header.slice("Bearer ".length).trim();
  }
  const queryToken = url.searchParams.get("token");
  return queryToken?.trim() || undefined;
}

function readJsonBody(req: IncomingMessage, maxBytes = 24 * 1024 * 1024): Promise<unknown> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error(`Request body exceeded ${maxBytes} bytes`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolveBody({});
        return;
      }
      try {
        resolveBody(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function maskProviderProfile(profile: ProviderProfile): ProviderProfile {
  if (!profile.apiKey) return profile;
  return { ...profile, apiKey: "••••••••" };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

export interface ScopedSessionToken {
  token: string;
  sessionId: string;
  scope?: string;
  parentSessionId?: string;
  createdAt: number;
}

export interface HostContextEntry {
  harnessId: string;
  conversationId?: string;
  projectId?: string;
  cwd?: string;
  updatedAt: number;
}

/**
 * In-memory live runtime descriptor pushed by an attached Antigravity Sidecar.
 * Secrets (`csrfToken`, `sidecarToken`) are NEVER serialized to disk, logs, or HTTP GET responses.
 */
export interface AntigravityRuntimeContext {
  sidecarUrl?: string;
  sidecarToken?: string;
  lsAddress?: string;
  csrfToken?: string;
  agentApiExe?: string;
  appDataDir?: string;
  projectId?: string;
  updatedAt: number;
}

/**
 * Loopback-only HTTP + WebSocket + SSE orchestration daemon for Plexus.
 */
export class PlexusDaemon {
  readonly paths: PlexusPaths;
  readonly logger: DaemonDiagnosticLogger;
  readonly host: string;
  readonly version: string;
  readonly buildHash: string;
  readonly db: PlexusDatabase;
  readonly journal: SqliteJournalStore;
  readonly bus: EventBus;
  readonly outbox: OutboxStore;
  readonly interactions: InteractionStore;
  readonly interactionReactor: InteractionReactor;
  readonly broker: MessageBroker;
  readonly providers: ProviderRegistryStore;
  readonly harnesses: HarnessRegistryStore;
  readonly settings: AppSettingsStore;
  readonly gateway: ModelGateway;
  readonly hostPull: HostPullBridge;
  readonly sessions: SessionRegistryStore;
  readonly transcripts: SessionTranscriptStore;
  readonly turnRollback: TurnRollbackManager;
  readonly modelSwitch: ModelSwitchService;
  readonly modelCatalog: RuntimeModelCatalogService;
  readonly lanes: SessionLaneRegistry;
  readonly pools: ResourcePoolRegistry;
  readonly transports: TransportRegistry;
  readonly bridge: BridgeService;

  private readonly requestedPort: number;
  private readonly enableLock: boolean;
  private readonly inheritHostPermissions: boolean;
  private readonly staticUiDir?: string;
  private readonly adapters = new Map<HarnessId, HarnessAdapter>();
  private readonly builtinAdapters = new Map<HarnessId, HarnessAdapter>();
  private readonly syncedHarnessIds = new Set<string>();
  private readonly sessionTokens = new Map<string, ScopedSessionToken>();
  private readonly routes: DaemonRouteHandler[] = [];
  private readonly hostContexts = new Map<string, HostContextEntry>();
  private antigravityRuntimeContext?: AntigravityRuntimeContext;
  private readonly activeWorkCounters: Array<() => number> = [];
  private readonly beforeStopHooks: Array<() => Promise<void> | void> = [];
  private workflowActorModelSwitcher?: (
    runId: string,
    siteId: string,
    ordinal: number,
    targetModel: string,
  ) => Promise<Record<string, unknown>>;
  private readonly wsClients = new Set<WebSocket>();
  private readonly sseCleanups = new Set<() => void>();
  private antigravitySidecarSseCount = 0;
  private nonUiSseCount = 0;

  private httpServer?: Server;
  private wss?: WebSocketServer;
  private releaseLock?: () => void;
  private shutdownHandler?: () => Promise<void> | void;
  private shutdownScheduled = false;
  private tokenValue = "";
  private boundPort = 0;
  private started = false;

  constructor(options: PlexusDaemonOptions = {}) {
    this.host = options.host ?? "127.0.0.1";
    if (this.host !== "127.0.0.1" && this.host !== "::1") {
      throw new Error(
        `PlexusDaemon must bind strictly to loopback (127.0.0.1 or ::1); got "${this.host}"`,
      );
    }
    this.paths = options.paths ?? resolvePlexusPaths();
    this.logger = new DaemonDiagnosticLogger({ logsDir: this.paths.logsDir });
    this.requestedPort = options.port ?? 0;
    this.version = options.version ?? PLEXUS_CORE_VERSION;
    this.buildHash = options.buildHash ?? computeDaemonBuildHash();
    this.enableLock = options.enableLock ?? true;
    this.inheritHostPermissions = options.inheritHostPermissions === true;
    this.staticUiDir = options.staticUiDir;

    this.db = new PlexusDatabase({ dbPath: this.paths.dbPath });
    this.providers = new ProviderRegistryStore(this.paths.providersConfigPath);
    this.harnesses = new HarnessRegistryStore(this.paths.harnessesConfigPath);
    this.settings = new AppSettingsStore(this.paths.settingsConfigPath);
    this.journal = new SqliteJournalStore(this.db);
    this.bus = new EventBus(this.db, () => this.settings.get().retention);
    this.lanes = new SessionLaneRegistry();
    this.pools = new ResourcePoolRegistry();
    this.outbox = new OutboxStore(this.db);
    this.interactions = new InteractionStore(this.db, this.bus, this.outbox);
    this.broker = new MessageBroker(this.db, this.bus, this.interactions);
    this.gateway = new ModelGateway({
      providers: this.providers,
      getTimeoutSettings: () => this.settings.get().gateway,
      validateDaemonToken: (candidate) =>
        Boolean(this.tokenValue && tokensMatch(this.tokenValue, candidate)),
    });
    this.transports = createDefaultTransportRegistry();
    this.hostPull = new HostPullBridge(this.bus, this.db);
    this.sessions = new SessionRegistryStore(this.db);
    this.transcripts = new SessionTranscriptStore(
      this.db,
      this.bus,
      this.sessions,
      () => this.settings.get().retention,
    );
    this.turnRollback = new TurnRollbackManager(this.paths.homeDir);
    this.modelSwitch = new ModelSwitchService({
      listAdapters: () => [...this.adapters.values()],
      providers: this.providers,
      sessions: this.sessions,
      transcripts: this.transcripts,
      journal: this.journal,
      turnRollback: this.turnRollback,
      interactions: this.interactions,
      bus: this.bus,
      harnessStateDir: this.paths.harnessStateDir,
      getHandoffPolicy: () => this.settings.get().handoff,
    });
    this.modelCatalog = new RuntimeModelCatalogService({
      harnesses: this.harnesses,
      providers: this.providers,
      listAdapters: () => this.listAdapters(),
      readObservedModels: () => this.readObservedModelRefs(),
    });
    this.interactionReactor = new InteractionReactor({
      store: this.interactions,
      outbox: this.outbox,
      lanes: this.lanes,
      bus: this.bus,
      deliverWake: (parentSessionId, prompt) => this.wakeSession(parentSessionId, prompt),
    });
    this.interactionReactor.registerHandler(TOPIC_GIT_CHECKPOINT, async (entry) => {
      const cwd = typeof entry.payload.cwd === "string" ? entry.payload.cwd : "";
      const sessionId = typeof entry.payload.sessionId === "string" ? entry.payload.sessionId : "";
      const turnIndex =
        typeof entry.payload.turnIndex === "number" ? entry.payload.turnIndex : undefined;
      const label = typeof entry.payload.label === "string" ? entry.payload.label : undefined;
      if (!cwd || !sessionId) return;
      const res = await captureHiddenGitCheckpoint({ cwd, sessionId, turnIndex, label });
      if (res.ok && !res.skipped && this.db.isOpen) {
        this.bus.publish({
          scope: typeof entry.payload.runId === "string" ? `run:${entry.payload.runId}` : `session:${sessionId}`,
          type: "workspace.checkpoint_created",
          senderId: sessionId,
          payload: {
            sessionId,
            ref: res.ref,
            commitSha: res.commitSha,
            treeSha: res.treeSha,
            ...(turnIndex !== undefined ? { turnIndex } : {}),
          },
        });
      }
    });
    registerSessionRoutes(this);
    this.bridge = new BridgeService(this);
    registerBridgeRoutes(this, this.bridge);
  }

  /** Drains pending outbox entries (wakeups and checkpoints) serially by lane key. */
  drainOutbox(): Promise<number> {
    return this.interactionReactor.drainOnce();
  }

  issueSessionToken(meta: { sessionId: string; scope?: string; parentSessionId?: string }): string {
    const token = `psess_${randomBytes(24).toString("base64url")}`;
    this.sessionTokens.set(token, {
      token,
      sessionId: meta.sessionId,
      ...(meta.scope ? { scope: meta.scope } : {}),
      ...(meta.parentSessionId ? { parentSessionId: meta.parentSessionId } : {}),
      createdAt: Date.now(),
    });
    return token;
  }

  revokeSessionToken(token: string): boolean {
    return this.sessionTokens.delete(token);
  }

  resolveSessionToken(token: string): ScopedSessionToken | undefined {
    const entry = this.sessionTokens.get(token);
    if (!entry) return undefined;
    return tokensMatch(entry.token, token) ? entry : undefined;
  }

  async wakeSession(sessionId: string, prompt: string): Promise<boolean> {
    const rec = this.sessions.get(sessionId);
    if (!rec) return false;
    const adapter = this.getAdapter(rec.harnessId);
    if (!adapter) return false;
    const status = await adapter.runtime.getSessionStatus(sessionId);
    if (!status || status.status === "failed" || status.status === "cancelled") {
      return false;
    }
    if (adapter.runtime.steerTurn) {
      await adapter.runtime.steerTurn(sessionId, prompt);
      return true;
    }
    const outcome = await adapter.runtime.sendTurn({ sessionId, prompt });
    return outcome.status === "completed";
  }

  /** Synchronizes user-configured native harnesses into the adapter map after disposing prior instances. */
  async syncConfiguredHarnesses(): Promise<void> {
    this.modelCatalog.invalidate();
    const disposals: Array<Promise<void>> = [];
    for (const id of this.syncedHarnessIds) {
      const existing = this.adapters.get(id);
      this.adapters.delete(id);
      if (existing?.dispose) {
        disposals.push(Promise.resolve(existing.dispose()).catch(() => {}));
      }
    }
    this.syncedHarnessIds.clear();
    if (disposals.length > 0) {
      await Promise.all(disposals);
    }
    for (const [id, builtin] of this.builtinAdapters.entries()) {
      if (!this.adapters.has(id)) {
        this.adapters.set(id, builtin);
      }
    }
    for (const profile of this.harnesses.list()) {
      if (!profile.enabled) continue;
      const adapter = this.transports.create(profile, {
        providers: this.providers,
        gateway: this.gateway,
        hostPull: this.hostPull,
        getGatewayBaseUrl: () => (this.boundPort > 0 ? this.url : undefined),
        dataDir: this.paths.homeDir,
        harnessStateDir: this.paths.harnessStateDir,
        onBeforeFileWrite: (sessionId, absPath) => {
          this.turnRollback.recordBeforeWrite(sessionId, absPath);
        },
        getMcpServers: ({ sessionId, parentSessionId }) => {
          const mcpEntry = resolvePlexusMcpEntry();
          if (!mcpEntry || this.boundPort <= 0) {
            return { servers: [] };
          }
          const rec = this.sessions.get(sessionId);
          const resolvedParent = parentSessionId ?? rec?.parentSessionId;
          const scope = resolvedParent ? `session:${resolvedParent}` : `session:${sessionId}`;
          const scopedToken = this.issueSessionToken({
            sessionId,
            scope,
            ...(resolvedParent ? { parentSessionId: resolvedParent } : {}),
          });
          return {
            servers: [
              buildPlexusStdioMcpServer({
                daemonUrl: this.url,
                sessionToken: scopedToken,
                sessionId,
                scope,
                mcpEntry,
              }),
            ],
            cleanup: () => {
              this.revokeSessionToken(scopedToken);
            },
          };
        },
        onPermissionRequest: (req, signal) => this.routeRuntimePermissionRequest(req, signal),
        onUserInputRequest: (req, signal) => this.routeRuntimeUserInputRequest(req, signal),
        onSessionClosed: (sessionId) => {
          if (this.db.isOpen) {
            this.interactions.cancelBySession(sessionId);
          }
        },
      });
      this.adapters.set(profile.id, adapter);
      this.syncedHarnessIds.add(profile.id);
    }
  }

  /**
   * Single Source of Truth routing runtime permission requests from any configured or built-in
   * harness driver into either `BridgeService` (dual parent+human settlement) or `InteractionStore`.
   */
  async routeRuntimePermissionRequest(
    req: RuntimePermissionRequest,
    signal: AbortSignal,
  ): Promise<RuntimePermissionDecision> {
    const meta = this.sessions.getWithMetadata(req.sessionId);
    if (meta?.mode === "bridge" && typeof meta.metadata.bridgeTaskId === "string") {
      return this.bridge.routePermissionRequest(meta.metadata.bridgeTaskId, req, signal);
    }
    const rec = meta?.session ?? this.sessions.get(req.sessionId);
    const resolvedParent = req.parentSessionId ?? rec?.parentSessionId;
    const scope = resolvedParent ? `session:${resolvedParent}` : `session:${req.sessionId}`;
    const raised = this.interactions.raise({
      scope,
      sourceKind: "acp_permission",
      sessionId: req.sessionId,
      ...(resolvedParent ? { parentSessionId: resolvedParent } : {}),
      ...(rec?.role ? { actorName: rec.role } : {}),
      title: req.title,
      prompt: `Permission requested for tool action: ${req.title}`,
      ...(req.toolCall ? { context: JSON.stringify(req.toolCall, null, 2) } : {}),
      options: req.options.map((o, idx) => ({
        value: o.optionId,
        label: o.name,
        optionId: o.optionId,
        kind: o.kind,
        description: `${o.kind} (#${idx + 1})`,
      })),
    });
    const decision = await raised.waitForDecision(signal);
    if (decision.outcome === "selected" || decision.outcome === "answered") {
      const optionId = decision.optionId ?? decision.value ?? req.options[0]?.optionId;
      if (optionId) {
        return { outcome: "selected", optionId };
      }
    }
    return { outcome: "cancelled" };
  }

  /**
   * Single Source of Truth routing structured runtime user-input / elicitation requests from any
   * harness driver (Codex `item/tool/requestUserInput`, Claude `AskUserQuestion`, ACP `elicitation/create`,
   * ZCode `interaction/requestUserInput`) into `BridgeService` or `InteractionStore`.
   */
  async routeRuntimeUserInputRequest(
    req: RuntimeUserInputRequest,
    signal: AbortSignal,
  ): Promise<RuntimeUserInputResponse> {
    const meta = this.sessions.getWithMetadata(req.sessionId);
    if (meta?.mode === "bridge" && typeof meta.metadata.bridgeTaskId === "string") {
      return this.bridge.routeUserInputRequest(meta.metadata.bridgeTaskId, req, signal);
    }
    const rec = meta?.session ?? this.sessions.get(req.sessionId);
    const resolvedParent = req.parentSessionId ?? rec?.parentSessionId;
    const scope =
      meta?.scopeId?.trim() ||
      (resolvedParent ? `session:${resolvedParent}` : `session:${req.sessionId}`);
    const singleQuestion = req.questions.length === 1 ? req.questions[0] : undefined;
    const synthesizedOptions: InteractionOption[] | undefined =
      singleQuestion?.options && singleQuestion.options.length > 0 && !singleQuestion.multiSelect
        ? singleQuestion.options.map((o) => ({
            value: o.value ?? o.label,
            label: o.label,
            ...(o.description ? { description: o.description } : {}),
          }))
        : undefined;
    const raised = this.interactions.raise({
      scope,
      sourceKind: "user_input",
      sessionId: req.sessionId,
      ...(resolvedParent ? { parentSessionId: resolvedParent } : {}),
      ...(rec?.role ? { actorName: rec.role } : {}),
      title: req.title,
      prompt: formatUserInputQuestionsPrompt(req.questions, req.prompt),
      questions: req.questions,
      ...(synthesizedOptions ? { options: synthesizedOptions } : {}),
    });
    const decision = await raised.waitForDecision(signal);
    if (decision.outcome === "cancelled") {
      return { outcome: "cancelled" };
    }
    const answers = normalizeUserInputAnswers(req.questions, decision);
    return { outcome: "answered", answers };
  }

  /** Registers an external/native HarnessAdapter without modifying the adapter driver contract. */
  registerAdapter(adapter: HarnessAdapter, harnessId: HarnessId): void {
    this.adapters.set(harnessId, adapter);
  }

  /**
   * Registers a built-in native HarnessAdapter that remains active whenever no enabled profile
   * in `harnesses.json` overrides `harnessId`, and is restored automatically after harness resyncs.
   */
  registerBuiltinAdapter(adapter: HarnessAdapter, harnessId: HarnessId): void {
    this.builtinAdapters.set(harnessId, adapter);
    if (!this.syncedHarnessIds.has(harnessId)) {
      this.adapters.set(harnessId, adapter);
    }
  }

  /** Returns the latest in-memory Antigravity Sidecar runtime context (if registered). */
  getAntigravityRuntimeContext(): AntigravityRuntimeContext | undefined {
    return this.antigravityRuntimeContext;
  }

  /** Updates in-memory Antigravity Sidecar runtime credentials and invalidates cached model lists. */
  updateAntigravityRuntimeContext(
    patch: Partial<Omit<AntigravityRuntimeContext, "updatedAt">>,
  ): AntigravityRuntimeContext {
    const prev = this.antigravityRuntimeContext;
    const next: AntigravityRuntimeContext = {
      ...(prev ?? {}),
      ...(patch.sidecarUrl?.trim() ? { sidecarUrl: patch.sidecarUrl.trim() } : {}),
      ...(patch.sidecarToken?.trim() ? { sidecarToken: patch.sidecarToken.trim() } : {}),
      ...(patch.lsAddress?.trim() ? { lsAddress: patch.lsAddress.trim() } : {}),
      ...(patch.csrfToken?.trim() ? { csrfToken: patch.csrfToken.trim() } : {}),
      ...(patch.agentApiExe?.trim() ? { agentApiExe: patch.agentApiExe.trim() } : {}),
      ...(patch.appDataDir?.trim() ? { appDataDir: patch.appDataDir.trim() } : {}),
      ...(patch.projectId?.trim() ? { projectId: patch.projectId.trim() } : {}),
      updatedAt: Date.now(),
    };
    const changed =
      prev?.lsAddress !== next.lsAddress ||
      prev?.sidecarUrl !== next.sidecarUrl ||
      prev?.agentApiExe !== next.agentApiExe;
    this.antigravityRuntimeContext = next;
    if (changed) {
      this.modelCatalog.invalidate();
    }
    return next;
  }

  /** True when an Antigravity Sidecar (or non-Web-UI SSE bridge) is actively connected. */
  isAntigravitySidecarConnected(): boolean {
    return (
      this.antigravitySidecarSseCount > 0 ||
      this.nonUiSseCount > 0 ||
      Boolean(this.antigravityRuntimeContext?.sidecarUrl)
    );
  }

  /** True strictly when a live Sidecar (or non-Web-UI) SSE stream is currently listening on the bus. */
  hasActiveAntigravitySidecarSse(): boolean {
    return this.antigravitySidecarSseCount > 0 || this.nonUiSseCount > 0;
  }

  getAdapter(harnessId: HarnessId): HarnessAdapter | undefined {
    return this.adapters.get(harnessId);
  }

  listAdapters(): Array<{ harnessId: HarnessId; adapter: HarnessAdapter }> {
    return [...this.adapters.entries()].map(([harnessId, adapter]) => ({ harnessId, adapter }));
  }

  upsertHostContext(entry: Omit<HostContextEntry, "updatedAt">): HostContextEntry {
    const record: HostContextEntry = {
      ...entry,
      harnessId: entry.harnessId.trim() || "antigravity",
      updatedAt: Date.now(),
    };
    const key = `${record.harnessId}:${record.conversationId ?? record.cwd ?? "default"}`;
    this.hostContexts.set(key, record);
    if (this.hostContexts.size > 64) {
      const oldestKey = this.hostContexts.keys().next().value;
      if (oldestKey !== undefined) this.hostContexts.delete(oldestKey);
    }
    return record;
  }

  listHostContexts(): HostContextEntry[] {
    return [...this.hostContexts.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  getLatestHostConversationId(cwd?: string): string | undefined {
    const entries = this.listHostContexts().filter((e) => Boolean(e.conversationId));
    if (entries.length === 0) return undefined;
    if (cwd) {
      const normCwd = resolve(cwd).toLowerCase();
      const matched = entries.find((e) => e.cwd && resolve(e.cwd).toLowerCase() === normCwd);
      if (matched?.conversationId) return matched.conversationId;
    }
    return entries[0]?.conversationId;
  }

  getLatestHostWorkspaceCwd(hostHint?: string): string | undefined {
    const entries = this.listHostContexts().filter((e) => Boolean(e.cwd?.trim()));
    if (entries.length === 0) return undefined;
    const normalizedHint = hostHint?.trim().toLowerCase();
    if (normalizedHint) {
      const alias = normalizedHint === "agy" ? "antigravity" : normalizedHint === "kimi" ? "kimi-code" : normalizedHint;
      const matched = entries.find((e) => {
        const h = e.harnessId.trim().toLowerCase();
        return h === normalizedHint || h === alias;
      });
      if (matched?.cwd?.trim()) return matched.cwd.trim();
    }
    return entries[0]?.cwd?.trim();
  }

  getInheritedHostPermissionPolicy(hostHint?: string): PermissionPolicy | undefined {
    if (!this.inheritHostPermissions) return undefined;
    const effectiveHost = hostHint?.trim() || this.listHostContexts()[0]?.harnessId;
    return detectHostPermissionPolicy({ ...(effectiveHost ? { host: effectiveHost } : {}) });
  }

  /** Allows mode services (workflow/kanban/teamwork/workspace) to attach HTTP endpoints. */
  addRoute(handler: DaemonRouteHandler): void {
    this.routes.push(handler);
  }

  registerActiveWorkCounter(counter: () => number): void {
    this.activeWorkCounters.push(counter);
  }

  getActiveWorkCount(): number {
    return this.activeWorkCounters.reduce((sum, fn) => {
      try {
        const n = fn();
        return sum + (Number.isFinite(n) && n > 0 ? n : 0);
      } catch {
        return sum;
      }
    }, 0);
  }

  registerBeforeStop(hook: () => Promise<void> | void): void {
    this.beforeStopHooks.push(hook);
  }

  registerWorkflowActorModelSwitcher(
    fn: (
      runId: string,
      siteId: string,
      ordinal: number,
      targetModel: string,
    ) => Promise<Record<string, unknown>>,
  ): void {
    this.workflowActorModelSwitcher = fn;
  }

  getWorkflowActorModelSwitcher(): PlexusDaemon["workflowActorModelSwitcher"] {
    return this.workflowActorModelSwitcher;
  }

  private readObservedModelRefs(): string[] {
    if (!this.db.isOpen) return [];
    const out: string[] = [];
    try {
      const actorRows = this.db
        .prepare(`SELECT DISTINCT resolved_model FROM dwf_actor WHERE resolved_model IS NOT NULL`)
        .all() as unknown as Array<{ resolved_model?: unknown }>;
      for (const row of actorRows) {
        if (typeof row.resolved_model === "string" && row.resolved_model.trim()) {
          out.push(row.resolved_model.trim());
        }
      }
      const sessRows = this.db
        .prepare(`SELECT DISTINCT harness_id, resolved_model FROM plexus_sessions`)
        .all() as unknown as Array<{ harness_id?: unknown; resolved_model?: unknown }>;
      for (const row of sessRows) {
        if (typeof row.resolved_model !== "string" || !row.resolved_model.trim()) continue;
        try {
          const mt = JSON.parse(row.resolved_model) as {
            harnessId?: string;
            providerId?: string;
            modelId?: string;
            thinking?: { mode?: string; effort?: string };
          };
          if (!mt.modelId) continue;
          const hId = mt.harnessId || (typeof row.harness_id === "string" ? row.harness_id : undefined);
          out.push(
            formatModelRef({
              ...(hId ? { harnessId: hId } : {}),
              ...(mt.providerId ? { providerId: mt.providerId } : {}),
              modelId: mt.modelId,
              ...(mt.thinking?.mode === "effort" && mt.thinking.effort
                ? { effort: mt.thinking.effort }
                : {}),
            }),
          );
        } catch {
          // Ignore malformed JSON row cleanly.
        }
      }
    } catch {
      // Ignore query errors during DB teardown or before migrations.
    }
    return out;
  }

  setShutdownHandler(handler: () => Promise<void> | void): void {
    this.shutdownHandler = handler;
  }

  get bearerToken(): string {
    return this.tokenValue;
  }

  get port(): number {
    return this.boundPort;
  }

  get url(): string {
    return `http://${this.host}:${this.boundPort}`;
  }

  get wsUrl(): string {
    return `ws://${this.host}:${this.boundPort}/ws`;
  }

  /**
   * Reconciles any sessions stranded in `running` status from an earlier daemon process
   * before live turns exist, appending a closing `turn_status` if needed and publishing
   * converged state on the bus.
   */
  recoverOrphanSessionsOnBoot(): number {
    const now = Date.now();
    const recovered = this.sessions.recoverStaleRunningSessions(now);
    for (const { session, scopeId } of recovered) {
      const entries = this.transcripts.list(session.sessionId);
      const last = entries[entries.length - 1];
      if (last && (last.kind !== "turn_status" || last.status === "started")) {
        this.transcripts.append(
          {
            sessionId: session.sessionId,
            ...(last.turnIndex !== undefined ? { turnIndex: last.turnIndex } : {}),
            timestamp: now,
            kind: "turn_status",
            status: "cancelled",
            error: "Session interrupted before turn completed (daemon restarted)",
          },
          { scopeId },
        );
      }
      this.bus.publish({
        scope: scopeId,
        type: "session.updated",
        senderId: session.sessionId,
        payload: { session },
      });
    }
    return recovered.length;
  }

  async start(): Promise<{ url: string; wsUrl: string; port: number; token: string }> {
    if (this.started) {
      return { url: this.url, wsUrl: this.wsUrl, port: this.boundPort, token: this.tokenValue };
    }

    this.turnRollback.cleanupOrphanedBackups();
    const orphanSessionsRecovered = this.recoverOrphanSessionsOnBoot();
    this.tokenValue = ensureDaemonToken(this.paths.tokenPath);

    const server = createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });
    const wss = new WebSocketServer({ noServer: true });

    server.on("upgrade", (req, socket, head) => {
      const url = new URL(req.url ?? "/", `http://${this.host}`);
      if (url.pathname !== "/ws") {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
        socket.destroy();
        return;
      }
      const token = parseBearerFromRequest(req, url);
      if (!token || !tokensMatch(this.tokenValue, token)) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        this.handleWsConnection(ws, url);
      });
    });

    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(this.requestedPort, this.host, () => {
        server.off("error", rejectListen);
        resolveListen();
      });
    });

    const address = server.address() as AddressInfo | null;
    if (!address) {
      server.close();
      throw new Error("Failed to determine bound daemon port");
    }
    this.boundPort = address.port;
    this.httpServer = server;
    this.wss = wss;

    if (this.enableLock) {
      try {
        this.releaseLock = acquireDaemonLock(this.paths.lockPath, {
          host: this.host,
          port: this.boundPort,
          version: this.version,
          buildHash: this.buildHash,
        });
      } catch (err) {
        server.close();
        wss.close();
        throw err;
      }
    }

    this.started = true;
    this.interactionReactor.start();
    this.logger.info("daemon.started", {
      host: this.host,
      port: this.boundPort,
      version: this.version,
      buildHash: this.buildHash,
      orphanSessionsRecovered,
    });
    return { url: this.url, wsUrl: this.wsUrl, port: this.boundPort, token: this.tokenValue };
  }

  get activeSseClientCount(): number {
    return this.sseCleanups.size;
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    this.logger.info("daemon.stop.begin", {
      activeWorkCount: this.getActiveWorkCount(),
      sseClients: this.sseCleanups.size,
      wsClients: this.wsClients.size,
    });

    for (const hook of this.beforeStopHooks) {
      await Promise.resolve(hook()).catch(() => {});
    }
    await this.bridge.dispose().catch(() => {});

    // Allow final workflow.notification / session.updated SSE frames emitted by stop hooks to flush over loopback TCP before closing sockets.
    if (this.sseCleanups.size > 0) {
      await new Promise<void>((resolveFlush) => setTimeout(resolveFlush, 250));
    }

    await this.interactionReactor.dispose().catch(() => {});
    this.sessionTokens.clear();

    for (const cleanup of [...this.sseCleanups]) cleanup();
    this.sseCleanups.clear();

    for (const ws of [...this.wsClients]) {
      try {
        ws.close(1001, "Daemon stopping");
      } catch {
        ws.terminate();
      }
    }
    this.wsClients.clear();

    await new Promise<void>((resolveClose) => {
      this.wss?.close(() => resolveClose());
      if (!this.wss) resolveClose();
    });
    await new Promise<void>((resolveHttp) => {
      this.httpServer?.close(() => resolveHttp());
      if (!this.httpServer) resolveHttp();
    });

    for (const adapter of this.adapters.values()) {
      if (adapter.dispose) {
        await Promise.resolve(adapter.dispose()).catch(() => {});
      }
    }
    await this.lanes.dispose().catch(() => {});
    await this.pools.dispose().catch(() => {});

    this.releaseLock?.();
    this.releaseLock = undefined;
    this.turnRollback.cleanupOrphanedBackups();
    this.db.close();
    this.logger.info("daemon.stop.complete");
  }

  private static parseStreamAfterSeq(raw: string | null): number | undefined {
    if (raw === null) return undefined;
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed || trimmed === "latest") return undefined;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : undefined;
  }

  private handleWsConnection(ws: WebSocket, url: URL): void {
    this.wsClients.add(ws);
    const scope = url.searchParams.get("scope") ?? undefined;
    const afterSeq = PlexusDaemon.parseStreamAfterSeq(url.searchParams.get("afterSeq"));

    const unsubscribe = this.bus.subscribe(
      (event) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ kind: "bus_event", event }));
        }
      },
      {
        scope,
        afterSeq,
      },
    );

    ws.on("close", () => {
      unsubscribe();
      this.wsClients.delete(ws);
    });
    ws.on("error", () => {
      unsubscribe();
      this.wsClients.delete(ws);
    });
  }

  private handleSse(req: IncomingMessage, res: ServerResponse, url: URL): void {
    const lastEventId = req.headers["last-event-id"];
    const afterParam = url.searchParams.get("afterSeq") ?? (typeof lastEventId === "string" ? lastEventId : null);
    const parsedAfter = PlexusDaemon.parseStreamAfterSeq(afterParam);
    const scope = url.searchParams.get("scope") ?? undefined;

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(": connected\n\n");

    const unsubscribe = this.bus.subscribe(
      (event) => {
        res.write(`id: ${event.sequence}\nevent: bus\ndata: ${JSON.stringify(event)}\n\n`);
      },
      {
        scope,
        afterSeq: parsedAfter,
      },
    );

    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(": keepalive\n\n");
    }, 15_000);

    const rawClientHeader = req.headers["x-plexus-client"];
    const clientTag = (
      (Array.isArray(rawClientHeader) ? rawClientHeader[0] : rawClientHeader) ??
      url.searchParams.get("client") ??
      ""
    )
      .trim()
      .toLowerCase();
    const isAntigravitySidecar = clientTag === "antigravity-sidecar";
    const isWebUi = clientTag === "web-ui" || clientTag === "desktop-ui";

    let cleaned = false;
    if (isAntigravitySidecar) this.antigravitySidecarSseCount += 1;
    if (!isWebUi) this.nonUiSseCount += 1;

    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(heartbeat);
      unsubscribe();
      this.sseCleanups.delete(cleanup);
      if (isAntigravitySidecar) {
        this.antigravitySidecarSseCount = Math.max(0, this.antigravitySidecarSseCount - 1);
      }
      if (!isWebUi) {
        this.nonUiSseCount = Math.max(0, this.nonUiSseCount - 1);
      }
      if (!res.writableEnded) res.end();
    };
    this.sseCleanups.add(cleanup);
    req.on("close", cleanup);
  }

  private applyLocalCors(req: IncomingMessage, res: ServerResponse): void {
    const origin = req.headers.origin;
    if (
      origin &&
      (/^https?:\/\/(127\.0\.0\.1|localhost|tauri\.localhost)(:\d+)?$/i.test(origin) ||
        origin === "tauri://localhost" ||
        origin.startsWith("vscode-webview://"))
    ) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
    }
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Authorization, Content-Type, Last-Event-ID, X-Plexus-Caller",
    );
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  }

  private isAuthenticated(req: IncomingMessage, url: URL): boolean {
    const candidate = parseBearerFromRequest(req, url);
    if (!candidate) return false;
    if (this.tokenValue && tokensMatch(this.tokenValue, candidate)) return true;
    return this.resolveSessionToken(candidate) !== undefined;
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.applyLocalCors(req, res);
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", this.url);
    const pathname = url.pathname;

    if (pathname.startsWith("/gateway/")) {
      try {
        if (await this.gateway.handleHttpRequest(req, res, url, pathname, method)) {
          return;
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!res.headersSent) {
          sendJson(res, 400, { error: message });
        }
        return;
      }
    }

    const isProtected = pathname.startsWith("/api/") || pathname === "/events" || pathname === "/ws";
    if (isProtected && !this.isAuthenticated(req, url)) {
      sendJson(res, 401, { error: "Unauthorized" });
      return;
    }

    try {
      if (pathname === "/events" && method === "GET") {
        this.handleSse(req, res, url);
        return;
      }

      if (pathname === "/api/health" && method === "GET") {
        sendJson(res, 200, {
          ok: true,
          host: this.host,
          port: this.boundPort,
          version: this.version,
          buildHash: this.buildHash,
          pid: process.pid,
          activeRuns: this.getActiveWorkCount(),
          latestSequence: this.bus.latestSequence(),
        });
        return;
      }

      if (pathname === "/api/shutdown" && method === "POST") {
        const callerHeader = String(req.headers["x-plexus-caller"] ?? "").trim();
        const userAgent = String(req.headers["user-agent"] ?? "").trim();
        const remoteAddress = req.socket.remoteAddress ?? "unknown";
        const candidateToken = parseBearerFromRequest(req, url);
        const ifIdle =
          url.searchParams.get("ifIdle") === "1" || url.searchParams.get("ifIdle") === "true";
        const activeRuns = this.getActiveWorkCount();
        if (
          callerHeader.startsWith("task:") ||
          (candidateToken && (!this.tokenValue || !tokensMatch(this.tokenValue, candidateToken)))
        ) {
          this.logger.warn("daemon.shutdown.denied", {
            caller: callerHeader || "scoped-session",
            remoteAddress,
            userAgent,
            ifIdle,
            activeRuns,
          });
          sendJson(res, 403, {
            ok: false,
            error: "Bridged subagent or scoped session callers are not allowed to stop PlexusDaemon",
          });
          return;
        }
        if (ifIdle && activeRuns > 0) {
          this.logger.info("daemon.shutdown.deferred", {
            caller: callerHeader || "unknown",
            remoteAddress,
            userAgent,
            ifIdle,
            activeRuns,
          });
          sendJson(res, 409, {
            ok: false,
            reason: "active_runs",
            activeRuns,
            pid: process.pid,
          });
          return;
        }
        this.logger.info("daemon.shutdown.accepted", {
          caller: callerHeader || "unknown",
          remoteAddress,
          userAgent,
          ifIdle,
          activeRuns,
        });
        sendJson(res, 200, {
          ok: true,
          stopping: true,
          pid: process.pid,
          activeRuns,
        });
        if (!this.shutdownScheduled) {
          this.shutdownScheduled = true;
          let executed = false;
          const runStop = () => {
            if (executed) return;
            executed = true;
            const runner = this.shutdownHandler ?? (() => this.stop());
            void Promise.resolve(runner()).catch(() => {});
          };
          res.once("finish", () => setTimeout(runStop, 10));
          setTimeout(runStop, 120);
        }
        return;
      }

      if (await this.handleBuiltinApi(req, res, url, pathname, method)) {
        return;
      }

      const ctx: DaemonRouteContext = {
        req,
        res,
        url,
        pathname,
        method,
        readJsonBody: <T = Record<string, unknown>>() => readJsonBody(req) as Promise<T>,
        sendJson: (status, body) => sendJson(res, status, body),
      };
      for (const route of this.routes) {
        if (await route(ctx)) return;
      }

      if (pathname.startsWith("/api/")) {
        sendJson(res, 404, { error: `Unknown endpoint: ${method} ${pathname}` });
        return;
      }

      if (this.serveStaticUi(pathname, res)) {
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) {
        sendJson(res, 400, { error: message });
      }
    }
  }

  private async handleBuiltinApi(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    pathname: string,
    method: string,
  ): Promise<boolean> {
    if (pathname === "/api/bus/events" && method === "GET") {
      const afterSeq = url.searchParams.get("afterSeq");
      const scope = url.searchParams.get("scope") ?? undefined;
      const limit = url.searchParams.get("limit");
      const events = this.bus.list({
        afterSeq: afterSeq !== null ? Number(afterSeq) : undefined,
        scope,
        limit: limit !== null ? Number(limit) : undefined,
      });
      sendJson(res, 200, { events, latestSequence: this.bus.latestSequence() });
      return true;
    }

    if (pathname === "/api/bus/events" && method === "POST") {
      const body = (await readJsonBody(req)) as {
        scope: string;
        type: string;
        senderId?: string;
        targetIds?: string[];
        payload?: Record<string, unknown>;
      };
      const event = this.bus.publish({
        scope: body.scope,
        type: body.type,
        senderId: body.senderId,
        targetIds: body.targetIds,
        payload: body.payload ?? {},
      });
      sendJson(res, 201, { event });
      return true;
    }

    if (pathname === "/api/messages" && method === "GET") {
      const scope = url.searchParams.get("scope") ?? undefined;
      const limit = url.searchParams.get("limit");
      sendJson(res, 200, {
        messages: this.broker.listMessages({
          scope,
          limit: limit !== null ? Number(limit) : undefined,
        }),
      });
      return true;
    }

    if (pathname === "/api/messages" && method === "POST") {
      const body = (await readJsonBody(req)) as Parameters<MessageBroker["send"]>[0];
      const message = this.broker.send(body);
      sendJson(res, 201, { message });
      return true;
    }

    if (pathname === "/api/messages/wait" && method === "POST") {
      const body = (await readJsonBody(req)) as {
        scope?: string;
        target?: string;
        fromSessionId?: string;
        afterSeq?: number;
        timeoutMs?: number;
      };
      const ac = new AbortController();
      req.once("close", () => ac.abort());
      const result = await this.broker.waitRecoverable({
        scope: body.scope ?? "global",
        ...(body.target ? { target: body.target } : {}),
        ...(body.fromSessionId ? { fromSessionId: body.fromSessionId } : {}),
        ...(body.afterSeq !== undefined ? { afterSeq: body.afterSeq } : {}),
        ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs } : {}),
        signal: ac.signal,
      });
      sendJson(res, 200, result);
      return true;
    }

    if (pathname === "/api/messages/read" && method === "GET") {
      const scope = url.searchParams.get("scope") ?? undefined;
      const afterSeq = url.searchParams.get("afterSeq");
      const maxBytes = url.searchParams.get("maxBytes");
      const limit = url.searchParams.get("limit");
      const result = this.broker.readBounded({
        scope,
        afterSeq: afterSeq !== null ? Number(afterSeq) : undefined,
        maxBytes: maxBytes !== null ? Number(maxBytes) : undefined,
        limit: limit !== null ? Number(limit) : undefined,
      });
      sendJson(res, 200, result);
      return true;
    }

    if (pathname === "/api/interactions" && method === "GET") {
      const scope = url.searchParams.get("scope") ?? undefined;
      const statusParam = url.searchParams.get("status");
      const statuses = statusParam
        ? (statusParam.split(",").filter(Boolean) as InteractionStatus[])
        : undefined;
      const sessionId = url.searchParams.get("sessionId") ?? undefined;
      const limit = url.searchParams.get("limit");
      const interactions = this.interactions.list({
        scope,
        statuses,
        sessionId,
        limit: limit !== null ? Number(limit) : undefined,
      });
      sendJson(res, 200, { interactions, latestSequence: this.bus.latestSequence() });
      return true;
    }

    if (pathname === "/api/interactions" && method === "POST") {
      const body = (await readJsonBody(req)) as Parameters<InteractionStore["raise"]>[0];
      const raised = this.interactions.raise(body);
      sendJson(res, 201, { interaction: raised.record });
      return true;
    }

    if (pathname === "/api/interactions/decision" && method === "POST") {
      const body = (await readJsonBody(req)) as {
        runId?: string;
        holeSiteId?: string;
        scope?: string;
        sessionId?: string;
        parentSessionId?: string;
        actorName?: string;
        title?: string;
        prompt?: string;
        context?: string;
        options?: Array<{
          value: string;
          label: string;
          optionId?: string;
          kind?: "allow_once" | "allow_always" | "reject_once" | "reject_always";
          description?: string;
          requireReason?: boolean;
        }>;
        summaryLabel?: string;
      };
      const title = String(body.title ?? "").trim();
      const prompt = String(body.prompt ?? "").trim();
      if (!title || !prompt) {
        sendJson(res, 400, { error: "Both title and prompt are required for request_decision" });
        return true;
      }
      const runId = body.runId?.trim() || undefined;
      const holeSiteId = body.holeSiteId?.trim() || undefined;
      const run = runId ? this.journal.getRun(runId) : undefined;
      if (runId && holeSiteId && run?.status === "completed") {
        sendJson(res, 409, { error: `Workflow run "${runId}" is already completed` });
        return true;
      }
      const resolvedParent =
        body.parentSessionId?.trim() ||
        run?.parentSessionId ||
        this.getLatestHostConversationId(run?.cwd);
      const interaction = this.interactions.publishDecisionBrief({
        ...(runId ? { runId } : {}),
        ...(holeSiteId ? { holeSiteId } : {}),
        ...(body.scope?.trim()
          ? { scope: body.scope.trim() }
          : runId
            ? { scope: `run:${runId}` }
            : {}),
        ...(body.sessionId?.trim() ? { sessionId: body.sessionId.trim() } : {}),
        ...(resolvedParent ? { parentSessionId: resolvedParent } : {}),
        ...(body.actorName?.trim() ? { actorName: body.actorName.trim() } : {}),
        title,
        prompt,
        ...(body.context !== undefined ? { context: body.context } : {}),
        ...(body.options ? { options: body.options } : {}),
        ...(body.summaryLabel?.trim()
          ? { summaryLabel: body.summaryLabel.trim() }
          : run?.name
            ? { summaryLabel: run.name }
            : {}),
      });
      sendJson(res, 201, { interaction });
      return true;
    }

    const intRespondMatch = /^\/api\/interactions\/([^/]+)\/respond$/.exec(pathname);
    if (intRespondMatch && method === "POST") {
      const id = decodeURIComponent(intRespondMatch[1]!);
      try {
        const body = (await readJsonBody(req)) as {
          decision?: unknown;
          responderId?: string;
        };
        const decision = InteractionDecisionSchema.parse(body.decision ?? body);
        const updated = this.interactions.respond(id, decision, body.responderId ?? "human");
        sendJson(res, 200, { interaction: updated });
      } catch (err) {
        if (err instanceof InteractionAlreadyResolvedError) {
          sendJson(res, 409, {
            ok: false,
            code: err.code,
            error: err.message,
            message: err.message,
            interaction: err.interaction,
          });
        } else {
          const message = err instanceof Error ? err.message : String(err);
          const status = message.startsWith("Unknown interaction ") ? 404 : 400;
          sendJson(res, status, {
            ok: false,
            code: status === 404 ? "not_found" : "invalid_interaction_response",
            error: message,
            message,
          });
        }
      }
      return true;
    }

    const intEscalateMatch = /^\/api\/interactions\/([^/]+)\/escalate$/.exec(pathname);
    if (intEscalateMatch && method === "POST") {
      const id = decodeURIComponent(intEscalateMatch[1]!);
      const body = (await readJsonBody(req)) as { reason?: string };
      const updated = this.interactions.escalateToHuman(id, body.reason);
      sendJson(res, 200, { interaction: updated });
      return true;
    }

    if (pathname === "/api/escalations" && method === "GET") {
      const scope = url.searchParams.get("scope") ?? undefined;
      const status = url.searchParams.get("status") as "pending" | "resolved" | null;
      sendJson(res, 200, {
        escalations: this.broker.listEscalations({ scope, status: status ?? undefined }),
      });
      return true;
    }

    if (pathname === "/api/escalations" && method === "POST") {
      const body = (await readJsonBody(req)) as {
        scope: string;
        actorId: string;
        actorName?: string;
        question: string;
        context?: string;
      };
      const raised = this.broker.raiseEscalation(body);
      sendJson(res, 201, { qid: raised.qid, askedAt: raised.askedAt });
      return true;
    }

    const escalationReplyMatch = /^\/api\/escalations\/([^/]+)\/reply$/.exec(pathname);
    if (escalationReplyMatch && method === "POST") {
      const qid = decodeURIComponent(escalationReplyMatch[1]!);
      const body = (await readJsonBody(req)) as { answer: string; responderId?: string };
      const record = this.broker.replyEscalation(qid, body.answer, body.responderId);
      sendJson(res, 200, { escalation: record });
      return true;
    }

    const escalationDismissMatch = /^\/api\/escalations\/([^/]+)\/dismiss$/.exec(pathname);
    if (escalationDismissMatch && method === "POST") {
      const qid = decodeURIComponent(escalationDismissMatch[1]!);
      const body = (await readJsonBody(req)) as { reason?: string; runId?: string };
      const reason =
        typeof body.reason === "string" && body.reason.trim()
          ? body.reason.trim()
          : "Dismissed by user";
      const existing = this.broker.getEscalation(qid);
      const cancelled = this.broker.cancelEscalation(qid, reason);
      if (!cancelled) {
        const scope =
          existing?.scope ??
          (typeof body.runId === "string" && body.runId.trim()
            ? `run:${body.runId.trim()}`
            : "global");
        this.bus.publish({
          scope,
          type: "escalation.resolved",
          senderId: "human",
          ...(existing?.actorId ? { targetIds: [existing.actorId] } : {}),
          payload: {
            qid,
            answer: existing?.answer ?? reason,
            answeredAt: existing?.answeredAt ?? Date.now(),
            cancelled: true,
          },
        });
      }
      const record = this.broker.getEscalation(qid);
      sendJson(res, 200, {
        ok: true,
        qid,
        dismissed: true,
        ...(record ? { escalation: record } : {}),
      });
      return true;
    }

    if (pathname === "/api/artifacts" && method === "GET") {
      const scope = url.searchParams.get("scope") ?? undefined;
      const artifactId = url.searchParams.get("artifactId") ?? undefined;
      sendJson(res, 200, { artifacts: this.broker.listArtifacts({ scope, artifactId }) });
      return true;
    }

    if (pathname === "/api/artifacts" && method === "POST") {
      const body = (await readJsonBody(req)) as Parameters<MessageBroker["publishArtifact"]>[0];
      const artifact = this.broker.publishArtifact(body);
      sendJson(res, 201, { artifact });
      return true;
    }

    if (pathname === "/api/adapters" && method === "GET") {
      const adapters = await Promise.all([...this.adapters.values()].map((a) => a.capabilities()));
      sendJson(res, 200, { adapters });
      return true;
    }

    if (pathname === "/api/gateway/health" && method === "GET") {
      sendJson(res, 200, { ok: true, health: this.gateway.getHealthSnapshot() });
      return true;
    }

    if (pathname === "/api/models/catalog" && method === "GET") {
      const refreshParam = url.searchParams.get("refresh");
      const refresh = refreshParam === "1" || refreshParam === "true";
      const harnessId = url.searchParams.get("harnessId")?.trim() || undefined;
      const compactParam = url.searchParams.get("compact");
      const compact = compactParam === "1" || compactParam === "true";
      const catalog = await this.modelCatalog.getCatalog({ refresh });
      sendJson(
        res,
        200,
        formatModelCatalogResponse(catalog, this.gateway.getHealthSnapshot(), {
          ...(harnessId ? { harnessId } : {}),
          ...(compact ? { compact: true } : {}),
        }),
      );
      return true;
    }

    if (pathname === "/api/host/context" && method === "GET") {
      sendJson(res, 200, { hosts: this.listHostContexts() });
      return true;
    }

    if (pathname === "/api/host/context" && method === "POST") {
      const body = (await readJsonBody(req)) as Partial<HostContextEntry> & {
        sidecarUrl?: unknown;
        sidecarToken?: unknown;
        lsAddress?: unknown;
        csrfToken?: unknown;
        agentApiExe?: unknown;
        appDataDir?: unknown;
      };
      const harnessId = typeof body.harnessId === "string" ? body.harnessId : "antigravity";
      const record = this.upsertHostContext({
        harnessId,
        ...(typeof body.conversationId === "string" && body.conversationId.trim()
          ? { conversationId: body.conversationId.trim() }
          : {}),
        ...(typeof body.projectId === "string" && body.projectId.trim()
          ? { projectId: body.projectId.trim() }
          : {}),
        ...(typeof body.cwd === "string" && body.cwd.trim() ? { cwd: body.cwd.trim() } : {}),
      });
      if (
        harnessId.trim().toLowerCase() === "antigravity" &&
        (typeof body.sidecarUrl === "string" ||
          typeof body.sidecarToken === "string" ||
          typeof body.lsAddress === "string" ||
          typeof body.csrfToken === "string" ||
          typeof body.agentApiExe === "string" ||
          typeof body.appDataDir === "string")
      ) {
        const rawSidecarUrl = typeof body.sidecarUrl === "string" ? body.sidecarUrl.trim() : "";
        const safeSidecarUrl = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/i.test(
          rawSidecarUrl,
        )
          ? rawSidecarUrl
          : undefined;
        this.updateAntigravityRuntimeContext({
          ...(safeSidecarUrl ? { sidecarUrl: safeSidecarUrl } : {}),
          ...(typeof body.sidecarToken === "string" && body.sidecarToken.trim()
            ? { sidecarToken: body.sidecarToken.trim() }
            : {}),
          ...(typeof body.lsAddress === "string" && body.lsAddress.trim()
            ? { lsAddress: body.lsAddress.trim() }
            : {}),
          ...(typeof body.csrfToken === "string" && body.csrfToken.trim()
            ? { csrfToken: body.csrfToken.trim() }
            : {}),
          ...(typeof body.agentApiExe === "string" && body.agentApiExe.trim()
            ? { agentApiExe: body.agentApiExe.trim() }
            : {}),
          ...(typeof body.appDataDir === "string" && body.appDataDir.trim()
            ? { appDataDir: body.appDataDir.trim() }
            : {}),
          ...(typeof body.projectId === "string" && body.projectId.trim()
            ? { projectId: body.projectId.trim() }
            : {}),
        });
      }
      sendJson(res, 200, { host: record, hosts: this.listHostContexts() });
      return true;
    }

    if (pathname === "/api/providers" && method === "GET") {
      sendJson(res, 200, { providers: this.providers.list().map(maskProviderProfile) });
      return true;
    }

    const providerMatch = /^\/api\/providers\/([^/]+)$/.exec(pathname);
    if (providerMatch && method === "PUT") {
      const id = decodeURIComponent(providerMatch[1]!);
      const body = (await readJsonBody(req)) as Record<string, unknown>;
      const existing = this.providers.get(id);
      const merged: Record<string, unknown> = {
        ...(existing ?? {}),
        ...(body as Record<string, unknown>),
        id,
      };
      if (
        body.apiKey === "••••••••" ||
        body.apiKey === undefined ||
        (typeof body.apiKey === "string" && !body.apiKey.trim())
      ) {
        if (existing?.apiKey) merged.apiKey = existing.apiKey;
        else delete merged.apiKey;
      } else if (typeof body.apiKey === "string") {
        merged.apiKey = body.apiKey.trim();
      }
      if (typeof body.apiKeyEnvVar === "string" && !body.apiKeyEnvVar.trim()) {
        delete merged.apiKeyEnvVar;
      }
      const saved = this.providers.upsert(ProviderProfileSchema.parse(merged));
      this.modelCatalog.invalidate();
      sendJson(res, 200, { provider: maskProviderProfile(saved) });
      return true;
    }
    if (providerMatch && method === "DELETE") {
      const id = decodeURIComponent(providerMatch[1]!);
      const removed = this.providers.remove(id);
      this.modelCatalog.invalidate();
      sendJson(res, 200, { removed });
      return true;
    }

    if (pathname === "/api/settings/handoff" && method === "GET") {
      sendJson(res, 200, { handoff: this.settings.get().handoff });
      return true;
    }
    if (pathname === "/api/settings/handoff" && method === "PUT") {
      const body = (await readJsonBody(req)) as HandoffPolicy;
      try {
        const handoff = this.settings.updateHandoff(body);
        sendJson(res, 200, { handoff });
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    if (pathname === "/api/settings/bridge" && method === "GET") {
      sendJson(res, 200, {
        bridge: this.settings.get().bridge,
        effective: this.bridge.getEffectiveLimits(),
      });
      return true;
    }
    if (pathname === "/api/settings/bridge" && method === "PUT") {
      const callerHeader = String(req.headers["x-plexus-caller"] ?? "").trim();
      const candidateToken = parseBearerFromRequest(req, url);
      if (
        callerHeader.startsWith("task:") ||
        (candidateToken && (!this.tokenValue || !tokensMatch(this.tokenValue, candidateToken)))
      ) {
        sendJson(res, 403, {
          ok: false,
          error: "Bridged subagent or scoped session callers are not allowed to modify bridge settings",
        });
        return true;
      }
      const body = (await readJsonBody(req)) as BridgeRuntimeSettings;
      try {
        const bridge = this.settings.updateBridge(body);
        this.bridge.onLimitsUpdated();
        sendJson(res, 200, { bridge, effective: this.bridge.getEffectiveLimits() });
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    if (pathname === "/api/settings/gateway" && method === "GET") {
      sendJson(res, 200, {
        gateway: this.settings.get().gateway,
        effective: this.gateway.getEffectiveTimeouts(),
      });
      return true;
    }
    if (pathname === "/api/settings/gateway" && method === "PUT") {
      const callerHeader = String(req.headers["x-plexus-caller"] ?? "").trim();
      const candidateToken = parseBearerFromRequest(req, url);
      if (
        callerHeader.startsWith("task:") ||
        (candidateToken && (!this.tokenValue || !tokensMatch(this.tokenValue, candidateToken)))
      ) {
        sendJson(res, 403, {
          ok: false,
          error: "Bridged subagent or scoped session callers are not allowed to modify gateway settings",
        });
        return true;
      }
      const body = (await readJsonBody(req)) as GatewayTimeoutSettings;
      try {
        const gateway = this.settings.updateGateway(body);
        sendJson(res, 200, { gateway, effective: this.gateway.getEffectiveTimeouts() });
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    if (pathname === "/api/settings/retention" && method === "GET") {
      sendJson(res, 200, { retention: this.settings.get().retention });
      return true;
    }
    if (pathname === "/api/settings/retention" && method === "PUT") {
      const callerHeader = String(req.headers["x-plexus-caller"] ?? "").trim();
      const candidateToken = parseBearerFromRequest(req, url);
      if (
        callerHeader.startsWith("task:") ||
        (candidateToken && (!this.tokenValue || !tokensMatch(this.tokenValue, candidateToken)))
      ) {
        sendJson(res, 403, {
          ok: false,
          error: "Bridged subagent or scoped session callers are not allowed to modify retention settings",
        });
        return true;
      }
      const body = (await readJsonBody(req)) as DatabaseRetentionSettings;
      try {
        const retention = this.settings.updateRetention(body);
        sendJson(res, 200, { retention });
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    if (pathname === "/api/settings/subagent-routing" && method === "GET") {
      sendJson(res, 200, { subagentRouting: this.settings.get().subagentRouting });
      return true;
    }
    if (pathname === "/api/settings/subagent-routing" && method === "PUT") {
      const callerHeader = String(req.headers["x-plexus-caller"] ?? "").trim();
      const candidateToken = parseBearerFromRequest(req, url);
      if (
        callerHeader.startsWith("task:") ||
        (candidateToken && (!this.tokenValue || !tokensMatch(this.tokenValue, candidateToken)))
      ) {
        sendJson(res, 403, {
          ok: false,
          error: "Bridged subagent or scoped session callers are not allowed to modify subagent routing",
        });
        return true;
      }
      const body = (await readJsonBody(req)) as SubagentRoutingPolicy;
      try {
        const subagentRouting = this.settings.updateSubagentRouting(body);
        sendJson(res, 200, { subagentRouting });
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    if (pathname === "/api/settings/host-integrations" && method === "GET") {
      sendJson(res, 200, { hosts: inspectHostIntegrations() });
      return true;
    }
    if (pathname === "/api/settings/host-integrations/sync" && method === "POST") {
      const callerHeader = String(req.headers["x-plexus-caller"] ?? "").trim();
      const candidateToken = parseBearerFromRequest(req, url);
      if (
        callerHeader.startsWith("task:") ||
        (candidateToken && (!this.tokenValue || !tokensMatch(this.tokenValue, candidateToken)))
      ) {
        sendJson(res, 403, {
          ok: false,
          error: "Bridged subagent or scoped session callers are not allowed to modify host integrations",
        });
        return true;
      }
      const body = (await readJsonBody(req)) as { target?: string; cliEntry?: string };
      try {
        const resSync = syncHostIntegrations(body.target ?? "all", {
          ...(body.cliEntry ? { cliEntry: body.cliEntry } : {}),
        });
        sendJson(res, 200, { ok: true, ...resSync });
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }
    if (pathname === "/api/settings/host-integrations/disable" && method === "POST") {
      const callerHeader = String(req.headers["x-plexus-caller"] ?? "").trim();
      const candidateToken = parseBearerFromRequest(req, url);
      if (
        callerHeader.startsWith("task:") ||
        (candidateToken && (!this.tokenValue || !tokensMatch(this.tokenValue, candidateToken)))
      ) {
        sendJson(res, 403, {
          ok: false,
          error: "Bridged subagent or scoped session callers are not allowed to modify host integrations",
        });
        return true;
      }
      const body = (await readJsonBody(req)) as { target?: string };
      try {
        const resDisable = disableHostIntegrations(body.target ?? "all");
        sendJson(res, 200, { ok: true, ...resDisable });
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    if (pathname === "/api/harnesses" && method === "GET") {
      sendJson(res, 200, {
        harnesses: this.harnesses.list(),
        gatewayBaseUrl: this.boundPort > 0 ? `${this.url}/gateway` : "",
      });
      return true;
    }

    if (pathname === "/api/mcp/import-preview" && method === "GET") {
      const explicitPaths = url.searchParams.getAll("path").filter(Boolean);
      const preview = scanHostMcpConfigs({
        ...(explicitPaths.length > 0 ? { paths: explicitPaths } : {}),
      });
      sendJson(res, 200, preview);
      return true;
    }

    const harnessProbeMatch = /^\/api\/harnesses\/([^/]+)\/probe$/.exec(pathname);
    if (harnessProbeMatch && method === "POST") {
      const id = decodeURIComponent(harnessProbeMatch[1]!);
      const body = (await readJsonBody(req)) as Record<string, unknown>;
      const stored = this.harnesses.get(id);
      const candidate =
        stored && Object.keys(body).length === 0
          ? stored
          : HarnessProfileSchema.parse({ ...(stored ?? {}), ...body, id });
      const result = await this.transports.probe(candidate, {
        dataDir: this.paths.homeDir,
        harnessStateDir: this.paths.harnessStateDir,
      });
      sendJson(res, 200, { result });
      return true;
    }

    const harnessMatch = /^\/api\/harnesses\/([^/]+)$/.exec(pathname);
    if (harnessMatch && method === "PUT") {
      const id = decodeURIComponent(harnessMatch[1]!);
      const body = (await readJsonBody(req)) as Record<string, unknown>;
      const existing = this.harnesses.get(id);
      const validated = HarnessProfileSchema.parse({
        ...(existing ?? {}),
        ...body,
        id,
      });
      const saved = this.harnesses.upsert(validated);
      await this.syncConfiguredHarnesses();
      const adapters = await Promise.all([...this.adapters.values()].map((a) => a.capabilities()));
      sendJson(res, 200, { harness: saved, harnesses: this.harnesses.list(), adapters });
      return true;
    }
    if (harnessMatch && method === "DELETE") {
      const id = decodeURIComponent(harnessMatch[1]!);
      const removed = this.harnesses.remove(id);
      await this.syncConfiguredHarnesses();
      const adapters = await Promise.all([...this.adapters.values()].map((a) => a.capabilities()));
      sendJson(res, 200, { removed, harnesses: this.harnesses.list(), adapters });
      return true;
    }

    if (pathname === "/api/workers/jobs" && method === "GET") {
      const harnessId = url.searchParams.get("harnessId") ?? undefined;
      const status = url.searchParams.get("status") as
        | "pending"
        | "claimed"
        | "completed"
        | "failed"
        | "cancelled"
        | null;
      sendJson(res, 200, {
        jobs: this.hostPull.listJobs({ harnessId, ...(status ? { status } : {}) }),
      });
      return true;
    }

    const workerClaimMatch = /^\/api\/workers\/jobs\/([^/]+)\/claim$/.exec(pathname);
    if (workerClaimMatch && method === "POST") {
      const jobId = decodeURIComponent(workerClaimMatch[1]!);
      const body = (await readJsonBody(req)) as { workerSessionId?: string };
      const job = this.hostPull.claimJob(jobId, body.workerSessionId || "host-worker");
      sendJson(res, 200, { job });
      return true;
    }

    const workerCompleteMatch = /^\/api\/workers\/jobs\/([^/]+)\/complete$/.exec(pathname);
    if (workerCompleteMatch && method === "POST") {
      const jobId = decodeURIComponent(workerCompleteMatch[1]!);
      const body = (await readJsonBody(req)) as {
        text?: string;
        structuredResult?: unknown;
        error?: string;
        status?: "completed" | "failed";
      };
      const job = this.hostPull.completeJob(jobId, body);
      sendJson(res, 200, { job });
      return true;
    }

    return false;
  }

  private serveStaticUi(pathname: string, res: ServerResponse): boolean {
    if (!this.staticUiDir || !existsSync(this.staticUiDir)) return false;
    const root = resolve(this.staticUiDir);
    const cleaned = pathname === "/" ? "index.html" : normalize(pathname).replace(/^[/\\]+/, "");
    let candidate = resolve(root, cleaned);
    const rel = relative(root, candidate);
    if (rel.startsWith("..") || rel.includes(":\\")) {
      sendJson(res, 403, { error: "Forbidden path" });
      return true;
    }

    if (!existsSync(candidate) || !statSync(candidate).isFile()) {
      candidate = resolve(root, "index.html");
      if (!existsSync(candidate)) return false;
    }

    const mime = MIME_TYPES[extname(candidate)] ?? "application/octet-stream";
    const bytes = readFileSync(candidate);
    res.writeHead(200, {
      "Content-Type": mime,
      "Content-Length": bytes.byteLength,
      "Cache-Control": extname(candidate) === ".html" ? "no-cache" : "public, max-age=3600",
    });
    res.end(bytes);
    return true;
  }
}
