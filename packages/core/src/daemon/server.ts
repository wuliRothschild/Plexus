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
  normalizeOwnerHostKind,
  normalizeTurnOutcome,
  normalizeUserInputAnswers,
  type BridgeRuntimeSettings,
  type BusEventEnvelope,
  type DatabaseRetentionSettings,
  type GatewayTimeoutSettings,
  type HandoffPolicy,
  type InteractionOption,
  type InteractionStatus,
  type OwnerHostKind,
  type PermissionPolicy,
  type RuntimePermissionDecision,
  type RuntimePermissionRequest,
  type RuntimeUserInputRequest,
  type RuntimeUserInputResponse,
  type SessionRecord,
  type SubagentRoutingPolicy,
  ProviderProfileSchema,
  type HarnessAdapter,
  type HarnessId,
  type ProviderProfile,
} from "@plexus/protocol";
import { WebSocket, WebSocketServer } from "ws";
import { EventBus } from "../bus/event-bus.js";
import {
  HostWakeupDispatcher,
  TOPIC_HOST_WAKEUP,
} from "../bus/host-wakeup-dispatcher.js";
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
import { normalizeWorkspacePathKey, resolvePlexusPaths, type PlexusPaths } from "../config/paths.js";
import { ProviderRegistryStore } from "../config/providers.js";
import { AppSettingsStore } from "../config/settings.js";
import { ModelGateway } from "../gateway/model-gateway.js";
import { ResourcePoolRegistry } from "../kernel/semaphore.js";
import { SessionLaneRegistry } from "../kernel/session-lane.js";
import { HostPullBridge } from "../runtime/host-pull-driver.js";
import { buildPlexusStdioMcpServer, resolvePlexusMcpEntry } from "../runtime/mcp-injection.js";
import {
  applyHostDescriptorVisibilityProjection,
  discoverNativeHarnessSessionsDetailed,
  isPathWithin,
  readHostSessionPreview,
  type SessionVisibilityContext,
} from "../runtime/native-session-discovery.js";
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
import {
  acquireExclusiveDaemonLock,
  ensureDaemonToken,
  type ExclusiveDaemonLockHandle,
} from "./lock.js";
import { HostBridgeRegistry, type HostBridgeRegistryOptions } from "./host-bridge-registry.js";
import {
  backfillLegacyInteractionOwnership,
  resolveEffectiveOwnerHost,
} from "./owner-target.js";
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

export const DEFAULT_DAEMON_PORT = 41777;

export interface PlexusDaemonOptions {
  paths?: PlexusPaths;
  host?: string;
  port?: number;
  /** When true and `port > 0` hits EADDRINUSE, gracefully fall back to an ephemeral port `0`. */
  fallbackToEphemeralPort?: boolean;
  version?: string;
  staticUiDir?: string;
  enableLock?: boolean;
  buildHash?: string;
  /** Read active host permission preset read-only for spawned sessions (true in real CLI/Desktop daemon). */
  inheritHostPermissions?: boolean;
  /** Optional HostBridgeRegistry hooks (e.g. deterministic health probe / PID checks in tests). */
  bridgeOptions?: HostBridgeRegistryOptions;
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
  readonly bridges: HostBridgeRegistry;
  readonly wakeupDispatcher: HostWakeupDispatcher;
  readonly bridge: BridgeService;

  private readonly requestedPort: number;
  private readonly fallbackToEphemeralPort: boolean;
  private readonly enableLock: boolean;
  private readonly inheritHostPermissions: boolean;
  private readonly staticUiDir?: string;
  private readonly adapters = new Map<HarnessId, HarnessAdapter>();
  private readonly builtinAdapters = new Map<HarnessId, HarnessAdapter>();
  private readonly syncedHarnessIds = new Set<string>();
  private readonly sessionAdapterPins = new Map<string, HarnessAdapter>();
  private readonly inFlightAdapterOps = new Map<HarnessAdapter, number>();
  private readonly retiredAdapters = new Set<HarnessAdapter>();
  private readonly adapterGenerations = new WeakMap<HarnessAdapter, number>();
  private adapterGenerationSeq = 0;
  private readonly sessionTokens = new Map<string, ScopedSessionToken>();
  private readonly routes: DaemonRouteHandler[] = [];
  private readonly hostContexts = new Map<string, HostContextEntry>();
  private antigravityRuntimeContext?: AntigravityRuntimeContext;
  private readonly activeWorkCounters: Array<() => number> = [];
  private readonly beforeListenHooks: Array<() => Promise<void> | void> = [];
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
  private lockHandle?: ExclusiveDaemonLockHandle;
  private retentionTimer?: ReturnType<typeof setTimeout>;
  private retentionInterval?: ReturnType<typeof setInterval>;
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
    this.fallbackToEphemeralPort = options.fallbackToEphemeralPort === true;
    this.version = options.version ?? PLEXUS_CORE_VERSION;
    this.buildHash = options.buildHash ?? computeDaemonBuildHash();
    this.enableLock = options.enableLock ?? true;
    this.inheritHostPermissions = options.inheritHostPermissions === true;
    this.staticUiDir = options.staticUiDir;

    // Acquire OS-kernel exclusive lock on daemon.lock.db BEFORE opening business plexus.db.
    if (this.enableLock && this.paths.dbPath !== ":memory:") {
      this.lockHandle = acquireExclusiveDaemonLock(this.paths.lockDbPath, this.paths.lockPath, {
        host: this.host,
        port: this.requestedPort,
        version: this.version,
        buildHash: this.buildHash,
      });
    }

    try {
      this.db = new PlexusDatabase({ dbPath: this.paths.dbPath });
    } catch (err) {
      this.lockHandle?.release();
      this.lockHandle = undefined;
      throw err;
    }
    this.providers = new ProviderRegistryStore(this.paths.providersConfigPath);
    this.harnesses = new HarnessRegistryStore(this.paths.harnessesConfigPath);
    this.settings = new AppSettingsStore(this.paths.settingsConfigPath);
    this.journal = new SqliteJournalStore(this.db);
    this.bus = new EventBus(this.db, () => this.settings.get().retention);
    this.lanes = new SessionLaneRegistry();
    this.pools = new ResourcePoolRegistry();
    this.outbox = new OutboxStore(this.db);
    this.bridges = new HostBridgeRegistry(options.bridgeOptions);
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
      getAdapterForSession: (sid, hid) => this.getAdapterForSession(sid, hid),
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
      deliverWake: (parentSessionId, prompt) =>
        this.wakeSession(parentSessionId, prompt, { redactBusPayload: true }),
      onOutboxError: (err, context) => {
        this.logger.warn("outbox.worker.error", {
          context,
          error: err instanceof Error ? err.message : String(err),
        });
      },
    });
    this.wakeupDispatcher = new HostWakeupDispatcher({
      db: this.db,
      bus: this.bus,
      outbox: this.outbox,
      bridges: this.bridges,
      journal: this.journal,
      sessions: this.sessions,
      interactions: this.interactions,
      wakeLocalSession: (sessionId, prompt) =>
        this.wakeSession(sessionId, prompt, { redactBusPayload: true }),
      scheduleDrain: () => {
        if (this.started) {
          void this.drainOutbox().catch(() => {});
        }
      },
      onLog: (level, event, data) => {
        if (level === "warn") this.logger.warn(event, data);
        else this.logger.info(event, data);
      },
    });
    this.interactionReactor.registerHandler(TOPIC_HOST_WAKEUP, (entry) =>
      this.wakeupDispatcher.handleOutboxEntry(entry),
    );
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

  async wakeSession(
    sessionId: string,
    prompt: string,
    opts?: { redactBusPayload?: boolean },
  ): Promise<boolean> {
    const meta = this.sessions.getWithMetadata(sessionId);
    const rec = meta?.session ?? this.sessions.get(sessionId);
    if (!rec) return false;
    const adapter = this.getAdapterForSession(sessionId, rec.harnessId);
    if (!adapter) return false;
    const status = await adapter.runtime.getSessionStatus(sessionId);
    if (!status || status.status === "failed" || status.status === "cancelled") {
      return false;
    }
    this.transcripts.append(
      {
        sessionId,
        turnIndex: this.transcripts.nextTurnIndex(sessionId),
        timestamp: Date.now(),
        kind: "user_message",
        text: prompt,
      },
      {
        scopeId: meta?.scopeId ?? `session:${sessionId}`,
        redactBusPayload: opts?.redactBusPayload !== false,
      },
    );
    if (adapter.runtime.steerTurn) {
      await adapter.runtime.steerTurn(sessionId, prompt);
      return true;
    }
    const outcome = await adapter.runtime.sendTurn({ sessionId, prompt });
    return outcome.status === "completed";
  }

  private beginAdapterOp(adapter: HarnessAdapter): void {
    this.inFlightAdapterOps.set(adapter, (this.inFlightAdapterOps.get(adapter) ?? 0) + 1);
  }

  private endAdapterOp(adapter: HarnessAdapter): void {
    const next = (this.inFlightAdapterOps.get(adapter) ?? 1) - 1;
    if (next <= 0) {
      this.inFlightAdapterOps.delete(adapter);
    } else {
      this.inFlightAdapterOps.set(adapter, next);
    }
    this.maybeDisposeRetiredAdapter(adapter);
  }

  private maybeDisposeRetiredAdapter(adapter: HarnessAdapter): void {
    if (!this.retiredAdapters.has(adapter)) return;
    if ((this.inFlightAdapterOps.get(adapter) ?? 0) > 0) return;
    for (const candidate of this.sessionAdapterPins.values()) {
      if (candidate === adapter) return;
    }
    this.retiredAdapters.delete(adapter);
    if (adapter.dispose) {
      void Promise.resolve(adapter.dispose()).catch(() => {});
    }
  }

  private wrapAdapterWithSessionPinning(adapter: HarnessAdapter): HarnessAdapter {
    const self = this;
    const origRuntime = adapter.runtime;
    const wrapped: HarnessAdapter = {
      capabilities: () => adapter.capabilities(),
      ...(adapter.staticDescriptor ? { staticDescriptor: () => adapter.staticDescriptor!() } : {}),
      ...(adapter.uiSurface ? { uiSurface: adapter.uiSurface } : {}),
      ...(adapter.dispose ? { dispose: () => adapter.dispose!() } : {}),
      ...(adapter[Symbol.asyncDispose]
        ? { [Symbol.asyncDispose]: () => adapter[Symbol.asyncDispose]!() }
        : {}),
      runtime: new Proxy(origRuntime, {
        get(target, prop, receiver) {
          if (prop === "spawnSession") {
            return async (input: Parameters<typeof target.spawnSession>[0]) => {
              self.beginAdapterOp(wrapped);
              try {
                const rec = await target.spawnSession(input);
                self.pinSessionAdapter(rec.sessionId, wrapped);
                return rec;
              } finally {
                self.endAdapterOp(wrapped);
              }
            };
          }
          if (prop === "resumeSession" && target.resumeSession) {
            return async (input: Parameters<NonNullable<typeof target.resumeSession>>[0]) => {
              self.beginAdapterOp(wrapped);
              try {
                const rec = await target.resumeSession!(input);
                self.pinSessionAdapter(rec.sessionId, wrapped);
                return rec;
              } finally {
                self.endAdapterOp(wrapped);
              }
            };
          }
          if (prop === "forkSession" && target.forkSession) {
            return async (input: Parameters<NonNullable<typeof target.forkSession>>[0]) => {
              self.beginAdapterOp(wrapped);
              try {
                const rec = await target.forkSession!(input);
                self.pinSessionAdapter(rec.sessionId, wrapped);
                return rec;
              } finally {
                self.endAdapterOp(wrapped);
              }
            };
          }
          if (prop === "terminateSession" && target.terminateSession) {
            return async (sessionId: string) => {
              try {
                await target.terminateSession!(sessionId);
              } finally {
                self.unpinSessionAdapter(sessionId, wrapped);
              }
            };
          }
          if (prop === "sendTurn") {
            return async (
              input: Parameters<typeof target.sendTurn>[0],
              onEvent?: Parameters<typeof target.sendTurn>[1],
            ) => {
              const rawOutcome = await target.sendTurn(input, onEvent);
              return normalizeTurnOutcome(rawOutcome);
            };
          }
          if (prop === "retryLastTurn" && target.retryLastTurn) {
            return async (
              sessionId: Parameters<NonNullable<typeof target.retryLastTurn>>[0],
              onEvent?: Parameters<NonNullable<typeof target.retryLastTurn>>[1],
            ) => {
              const rawOutcome = await target.retryLastTurn!(sessionId, onEvent);
              return normalizeTurnOutcome(rawOutcome);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
    };
    this.adapterGenerations.set(wrapped, ++this.adapterGenerationSeq);
    return wrapped;
  }

  /**
   * Pins an active session to the exact adapter generation that spawned it (two-generation parallel safety).
   * Refuses to let a late-completing spawn from an older/retired generation overwrite a newer pin (P0-10).
   */
  pinSessionAdapter(sessionId: string, adapter: HarnessAdapter): void {
    const existing = this.sessionAdapterPins.get(sessionId);
    if (existing && existing !== adapter) {
      const existingGen = this.adapterGenerations.get(existing) ?? 0;
      const nextGen = this.adapterGenerations.get(adapter) ?? 0;
      if (
        (this.retiredAdapters.has(adapter) && !this.retiredAdapters.has(existing)) ||
        (existingGen > 0 && nextGen > 0 && nextGen < existingGen)
      ) {
        return;
      }
    }
    this.sessionAdapterPins.set(sessionId, adapter);
  }

  /**
   * Releases a session's adapter pin (strictly matching `expectedAdapter` when supplied so another
   * generation can never evict an active pin) and disposes any retired adapter once unreferenced.
   */
  unpinSessionAdapter(sessionId: string, expectedAdapter?: HarnessAdapter): void {
    const pinned = this.sessionAdapterPins.get(sessionId);
    if (!pinned) return;
    if (expectedAdapter && pinned !== expectedAdapter) return;
    this.sessionAdapterPins.delete(sessionId);
    this.maybeDisposeRetiredAdapter(pinned);
  }

  /** Returns the pinned adapter for an existing session or the latest registered adapter for `harnessId`. */
  getAdapterForSession(sessionId: string, harnessId: HarnessId): HarnessAdapter | undefined {
    return this.sessionAdapterPins.get(sessionId) ?? this.adapters.get(harnessId);
  }

  /**
   * Acquires the session's adapter and holds an `inFlightAdapterOps` reference across the entire
   * async operation (`isAvailable` / `getSessionStatus` / `spawnSession` / `resumeSession`), so a
   * concurrent hot reload retires the generation safely instead of disposing it mid-use (P0-10).
   */
  async withSessionAdapter<T>(
    sessionId: string,
    harnessId: HarnessId,
    fn: (adapter: HarnessAdapter | undefined) => Promise<T>,
  ): Promise<T> {
    const adapter = this.getAdapterForSession(sessionId, harnessId);
    if (!adapter) {
      return fn(undefined);
    }
    this.beginAdapterOp(adapter);
    try {
      return await fn(adapter);
    } finally {
      this.endAdapterOp(adapter);
    }
  }

  /** Hot-reloads `harnesses.json` when changed on disk (preserving Last-Known-Good on parse error) and returns adapter. */
  async getAdapterWithHotReload(harnessId: HarnessId): Promise<HarnessAdapter | undefined> {
    await this.maybeHotReloadHarnesses();
    return this.adapters.get(harnessId);
  }

  /** Checks `harnesses.json` mtime and resyncs adapters cleanly while keeping active sessions pinned to prior generation. */
  async maybeHotReloadHarnesses(): Promise<boolean> {
    const res = this.harnesses.reloadIfChanged();
    if (res.error) {
      this.logger.warn("harnesses.hot_reload.error", { error: res.error });
      return false;
    }
    if (res.changed) {
      await this.syncConfiguredHarnesses();
      return true;
    }
    return false;
  }

  /** Synchronizes user-configured native harnesses into the adapter map without killing pinned in-flight sessions. */
  async syncConfiguredHarnesses(): Promise<void> {
    this.modelCatalog.invalidate();
    const disposals: Array<Promise<void>> = [];
    const pinnedSet = new Set(this.sessionAdapterPins.values());
    for (const id of this.syncedHarnessIds) {
      const existing = this.adapters.get(id);
      this.adapters.delete(id);
      if (existing) {
        const hasInFlight = (this.inFlightAdapterOps.get(existing) ?? 0) > 0;
        if (pinnedSet.has(existing) || hasInFlight) {
          this.retiredAdapters.add(existing);
        } else if (existing.dispose) {
          disposals.push(Promise.resolve(existing.dispose()).catch(() => {}));
        }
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
      let wrappedAdapter: HarnessAdapter | undefined;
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
          const meta = this.sessions.getWithMetadata(sessionId);
          const ownership = this.resolveWorkflowInteractionOwnership(
            sessionId,
            meta,
            parentSessionId,
          );
          const scopedToken = this.issueSessionToken({
            sessionId,
            scope: ownership.scope,
            ...(ownership.parentSessionId ? { parentSessionId: ownership.parentSessionId } : {}),
          });
          return {
            servers: [
              buildPlexusStdioMcpServer({
                daemonUrl: this.url,
                sessionToken: scopedToken,
                sessionId,
                scope: ownership.scope,
                ...(ownership.parentSessionId
                  ? { parentSessionId: ownership.parentSessionId }
                  : {}),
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
          const currentPin = this.sessionAdapterPins.get(sessionId);
          if (currentPin && wrappedAdapter && currentPin !== wrappedAdapter) {
            return;
          }
          this.unpinSessionAdapter(sessionId, wrappedAdapter);
          if (this.db.isOpen) {
            this.interactions.cancelBySession(sessionId);
          }
        },
      });
      wrappedAdapter = this.wrapAdapterWithSessionPinning(adapter);
      this.adapters.set(profile.id, wrappedAdapter);
      this.syncedHarnessIds.add(profile.id);
    }
  }

  private resolveWorkflowInteractionOwnership(
    sessionId: string,
    meta: ReturnType<SessionRegistryStore["getWithMetadata"]>,
    reqParentSessionId?: string,
    reqScope?: string,
  ): {
    scope: string;
    runId?: string;
    ownerHost?: OwnerHostKind;
    parentSessionId?: string;
  } {
    const rec = meta?.session ?? this.sessions.get(sessionId);
    // An explicitly registered non-workflow standalone session (`mode !== "workflow"` and no `run:*`
    // scope) MUST NEVER be heuristically linked to a workflow run just because its ID happens to
    // match a runId (Item 4).
    const isExplicitNonWorkflowSession =
      meta !== undefined &&
      meta.mode !== "workflow" &&
      !meta.scopeId?.startsWith("run:") &&
      !reqScope?.startsWith("run:");
    if (isExplicitNonWorkflowSession) {
      const resolvedParent = reqParentSessionId ?? rec?.parentSessionId;
      const scope =
        reqScope?.trim() ||
        meta.scopeId?.trim() ||
        (resolvedParent ? `session:${resolvedParent}` : `session:${sessionId}`);
      return {
        scope,
        ...(resolvedParent ? { parentSessionId: resolvedParent } : {}),
      };
    }

    const metaScopeRunId = meta?.scopeId?.startsWith("run:")
      ? meta.scopeId.slice("run:".length).trim()
      : undefined;
    const reqScopeRunId = reqScope?.startsWith("run:")
      ? reqScope.slice("run:".length).trim()
      : undefined;
    const reqScopeSessionCandidate = reqScope?.startsWith("session:")
      ? reqScope.slice("session:".length).trim()
      : undefined;
    const lookupRun = (candidate?: string) =>
      candidate && this.db.isOpen ? this.journal.getRun(candidate) : undefined;

    const runFromParentArg = lookupRun(reqParentSessionId?.trim());
    const runFromRecParent = lookupRun(rec?.parentSessionId?.trim());
    const runFromScopeSession = lookupRun(reqScopeSessionCandidate);

    const runId =
      metaScopeRunId ||
      reqScopeRunId ||
      runFromParentArg?.runId ||
      runFromRecParent?.runId ||
      runFromScopeSession?.runId ||
      (reqParentSessionId?.startsWith("dwfrun_") ? reqParentSessionId : undefined);
    const isWorkflowSession =
      meta?.mode === "workflow" ||
      Boolean(metaScopeRunId) ||
      Boolean(reqScopeRunId) ||
      Boolean(runFromParentArg) ||
      Boolean(runFromRecParent) ||
      Boolean(runFromScopeSession);

    if (isWorkflowSession && runId) {
      const run =
        runFromParentArg?.runId === runId
          ? runFromParentArg
          : runFromRecParent?.runId === runId
            ? runFromRecParent
            : runFromScopeSession?.runId === runId
              ? runFromScopeSession
              : lookupRun(runId);
      const resolvedOwnerHost = resolveEffectiveOwnerHost({
        explicitHost: run?.ownerHost,
        parentSessionId: run?.parentSessionId,
        isPlexusSession: (sid) => this.db.isOpen && Boolean(this.sessions.get(sid)),
        lookupBridgeHost: (sid) => this.bridges.lookupHostForSession(sid),
        fallbackLegacy: true,
      });
      const resolvedParent =
        run?.parentSessionId?.trim() ||
        (reqParentSessionId && reqParentSessionId !== runId ? reqParentSessionId : undefined);
      return {
        scope: `run:${runId}`,
        runId,
        ...(resolvedOwnerHost ? { ownerHost: resolvedOwnerHost } : {}),
        ...(resolvedParent ? { parentSessionId: resolvedParent } : {}),
      };
    }

    const resolvedParent = reqParentSessionId ?? rec?.parentSessionId;
    const scope =
      reqScope?.trim() ||
      meta?.scopeId?.trim() ||
      (resolvedParent ? `session:${resolvedParent}` : `session:${sessionId}`);
    return {
      scope,
      ...(resolvedParent ? { parentSessionId: resolvedParent } : {}),
    };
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
    const ownership = this.resolveWorkflowInteractionOwnership(
      req.sessionId,
      meta,
      req.parentSessionId,
    );
    const raised = this.interactions.raise({
      scope: ownership.scope,
      sourceKind: "acp_permission",
      sessionId: req.sessionId,
      ...(ownership.runId ? { runId: ownership.runId } : {}),
      ...(ownership.ownerHost ? { ownerHost: ownership.ownerHost } : {}),
      ...(ownership.parentSessionId ? { parentSessionId: ownership.parentSessionId } : {}),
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
    const ownership = this.resolveWorkflowInteractionOwnership(
      req.sessionId,
      meta,
      req.parentSessionId,
    );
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
      scope: ownership.scope,
      sourceKind: "user_input",
      sessionId: req.sessionId,
      ...(ownership.runId ? { runId: ownership.runId } : {}),
      ...(ownership.ownerHost ? { ownerHost: ownership.ownerHost } : {}),
      ...(ownership.parentSessionId ? { parentSessionId: ownership.parentSessionId } : {}),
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
    this.adapters.set(harnessId, this.wrapAdapterWithSessionPinning(adapter));
  }

  /** Unregisters a runtime HarnessAdapter cleanly by harnessId. */
  unregisterAdapter(harnessId: HarnessId): boolean {
    this.builtinAdapters.delete(harnessId);
    this.syncedHarnessIds.delete(harnessId);
    return this.adapters.delete(harnessId);
  }

  /**
   * Registers a built-in native HarnessAdapter that remains active whenever no enabled profile
   * in `harnesses.json` overrides `harnessId`, and is restored automatically after harness resyncs.
   */
  registerBuiltinAdapter(adapter: HarnessAdapter, harnessId: HarnessId): void {
    const wrapped = this.wrapAdapterWithSessionPinning(adapter);
    this.builtinAdapters.set(harnessId, wrapped);
    if (!this.syncedHarnessIds.has(harnessId)) {
      this.adapters.set(harnessId, wrapped);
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

  /** True when an Antigravity Sidecar or Host Bridge is actively connected. */
  isAntigravitySidecarConnected(): boolean {
    return (
      this.bridges.hasOnlineBridge("antigravity") ||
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

  /**
   * Resolves the exact workspace directory (`cwd`) for a calling lead agent:
   * 1. Exact `(hostKind, sessionId)` match in `HostBridgeRegistry` or `hostContexts` (never collides across concurrent sessions on the same host).
   * 2. When `host` is explicitly known, looks ONLY within that host (NEVER falls back from `kettu` to `antigravity`!).
   * 3. When neither `host` nor `sessionId` is known, falls back to the latest active context.
   */
  resolveHostWorkspaceCwd(opts: { host?: string; sessionId?: string } = {}): string | undefined {
    const normalizedHost = normalizeOwnerHostKind(opts.host);
    const sid = opts.sessionId?.trim();

    if (sid) {
      const exactBridgeDesc = this.bridges.findSessionDescriptor(sid, normalizedHost);
      if (exactBridgeDesc?.cwd?.trim()) {
        return exactBridgeDesc.cwd.trim();
      }
      const exactCtx = this.listHostContexts().find((e) => {
        if (e.conversationId !== sid || !e.cwd?.trim()) return false;
        if (!normalizedHost) return true;
        return normalizeOwnerHostKind(e.harnessId) === normalizedHost;
      });
      if (exactCtx?.cwd?.trim()) {
        return exactCtx.cwd.trim();
      }
      // Only consult local Plexus sessions when host is unset or explicitly `"plexus"`.
      if (!normalizedHost || normalizedHost === "plexus") {
        const localSess = this.sessions.get(sid);
        if (localSess?.cwd?.trim()) {
          return localSess.cwd.trim();
        }
      }
      // Strict INV-1 isolation: once a concrete `sessionId` is specified, NEVER substitute
      // another session's workspace from the same or different host!
      return undefined;
    }

    if (normalizedHost) {
      const candidates: string[] = [];
      for (const s of this.bridges.listHostSessionsByKind(normalizedHost)) {
        if (s.cwd?.trim()) candidates.push(s.cwd.trim());
      }
      for (const e of this.listHostContexts()) {
        if (e.cwd?.trim() && normalizeOwnerHostKind(e.harnessId) === normalizedHost) {
          candidates.push(e.cwd.trim());
        }
      }
      if (candidates.length > 0) {
        const distinct = new Set(candidates.map((c) => normalizeWorkspacePathKey(c)));
        // Strict INV-1 isolation: if the same host has multiple distinct workspaces and no sessionId
        // was supplied, refuse to guess by timestamp — return undefined so the caller specifies explicitly.
        if (distinct.size === 1) {
          return candidates[0];
        }
        return undefined;
      }
      // Strictly do NOT fall back to another host (e.g. Kettu must never silently inherit Antigravity's cwd).
      return undefined;
    }

    const entries = this.listHostContexts().filter((e) => Boolean(e.cwd?.trim()));
    return entries[0]?.cwd?.trim();
  }

  getLatestHostWorkspaceCwd(hostHint?: string): string | undefined {
    return this.resolveHostWorkspaceCwd(hostHint ? { host: hostHint } : {});
  }

  getInheritedHostPermissionPolicy(
    hostOrOpts?: string | { host?: string; sessionId?: string },
  ): PermissionPolicy | undefined {
    if (!this.inheritHostPermissions) return undefined;
    const opts =
      typeof hostOrOpts === "string"
        ? { host: hostOrOpts }
        : (hostOrOpts ?? {});
    const normalizedHost = normalizeOwnerHostKind(opts.host);
    const sid = opts.sessionId?.trim();
    const exactDesc = sid ? this.bridges.findSessionDescriptor(sid, normalizedHost) : undefined;
    const effectiveHost =
      normalizedHost ??
      exactDesc?.hostKind ??
      normalizeOwnerHostKind(this.listHostContexts()[0]?.harnessId);
    return detectHostPermissionPolicy({
      ...(effectiveHost ? { host: effectiveHost } : {}),
      ...(exactDesc?.permissionPolicy
        ? { sessionPermissionPolicy: exactDesc.permissionPolicy }
        : {}),
    });
  }

  /** Allows mode services (workflow/kanban/teamwork/workspace) to attach HTTP endpoints. */
  addRoute(handler: DaemonRouteHandler): void {
    this.routes.push(handler);
  }

  /** Registers boot recovery hooks that MUST run before `server.listen()` and `outboxWorker.start()`. */
  registerBeforeListen(hook: () => Promise<void> | void): void {
    this.beforeListenHooks.push(hook);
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

  /** Runs bounded retention pruning and incremental page reclamation safely in the background. */
  runRetentionMaintenance(): {
    busDeleted: number;
    transcriptsDeleted: number;
    outboxDeleted: number;
    legacyVacuumUpgraded: boolean;
  } {
    if (!this.db.isOpen) {
      return { busDeleted: 0, transcriptsDeleted: 0, outboxDeleted: 0, legacyVacuumUpgraded: false };
    }
    const busDeleted = this.bus.pruneExpired();
    const transcriptsDeleted = this.transcripts.pruneExpired();
    const outboxDeleted = this.outbox.pruneExpired();
    this.db.checkpointAndReclaim();
    let legacyVacuumUpgraded = false;
    if (this.getActiveWorkCount() === 0) {
      const legacy = this.db.reclaimLegacyAutoVacuumIfEligible();
      legacyVacuumUpgraded = legacy.upgraded;
    }
    return { busDeleted, transcriptsDeleted, outboxDeleted, legacyVacuumUpgraded };
  }

  private scheduleRetentionMaintenance(): void {
    if (this.paths.dbPath === ":memory:") return;
    const runSafe = () => {
      try {
        const res = this.runRetentionMaintenance();
        if (
          res.busDeleted > 0 ||
          res.transcriptsDeleted > 0 ||
          res.outboxDeleted > 0 ||
          res.legacyVacuumUpgraded
        ) {
          this.logger.info("daemon.retention.pruned", res);
        }
      } catch (err) {
        this.logger.warn("daemon.retention.error", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };
    this.retentionTimer = setTimeout(runSafe, 30_000);
    this.retentionTimer.unref?.();
    this.retentionInterval = setInterval(runSafe, 60 * 60 * 1_000);
    this.retentionInterval.unref?.();
  }

  async start(): Promise<{ url: string; wsUrl: string; port: number; token: string }> {
    if (this.started) {
      return { url: this.url, wsUrl: this.wsUrl, port: this.boundPort, token: this.tokenValue };
    }

    // Boot recovery strictly BEFORE exposing HTTP/WS port or starting outbox workers (P1-5).
    // Establish first-boot wakeup cursor baseline BEFORE boot recovery emits fresh notifications (P0-5).
    this.wakeupDispatcher.initCursorBaseline();
    this.turnRollback.cleanupOrphanedBackups();
    const legacyBackfilled = backfillLegacyInteractionOwnership(this.db);
    const staleOutboxRecovered = this.outbox.recoverStaleRunningOnBoot();
    const orphanSessionsRecovered = this.recoverOrphanSessionsOnBoot();
    for (const hook of this.beforeListenHooks) {
      await Promise.resolve(hook());
    }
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
        this.handleWsConnection(ws, req, url);
      });
    });

    const listenOnPort = (portToTry: number) =>
      new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(portToTry, this.host, () => {
          server.off("error", rejectListen);
          resolveListen();
        });
      });

    try {
      await listenOnPort(this.requestedPort);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (this.fallbackToEphemeralPort && this.requestedPort > 0 && code === "EADDRINUSE") {
        await listenOnPort(0);
      } else {
        throw err;
      }
    }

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
        if (!this.lockHandle) {
          this.lockHandle = acquireExclusiveDaemonLock(
            this.paths.lockDbPath,
            this.paths.lockPath,
            {
              host: this.host,
              port: this.boundPort,
              version: this.version,
              buildHash: this.buildHash,
            },
          );
        }
        this.lockHandle.updateMetadata({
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
    this.wakeupDispatcher.start();
    this.interactionReactor.start();
    this.scheduleRetentionMaintenance();
    this.logger.info("daemon.started", {
      host: this.host,
      port: this.boundPort,
      version: this.version,
      buildHash: this.buildHash,
      legacyBackfilled,
      staleOutboxRecovered,
      orphanSessionsRecovered,
    });
    return { url: this.url, wsUrl: this.wsUrl, port: this.boundPort, token: this.tokenValue };
  }

  get activeSseClientCount(): number {
    return this.sseCleanups.size;
  }

  async stop(): Promise<void> {
    if (!this.started) {
      if (this.db.isOpen) this.db.close();
      this.lockHandle?.release();
      this.lockHandle = undefined;
      return;
    }
    this.started = false;
    if (this.retentionTimer) {
      clearTimeout(this.retentionTimer);
      this.retentionTimer = undefined;
    }
    if (this.retentionInterval) {
      clearInterval(this.retentionInterval);
      this.retentionInterval = undefined;
    }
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

    this.wakeupDispatcher.stop();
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

    const allAdapters = new Set<HarnessAdapter>([
      ...this.adapters.values(),
      ...this.retiredAdapters.values(),
    ]);
    this.sessionAdapterPins.clear();
    this.retiredAdapters.clear();
    for (const adapter of allAdapters) {
      if (adapter.dispose) {
        await Promise.resolve(adapter.dispose()).catch(() => {});
      }
    }
    await this.lanes.dispose().catch(() => {});
    await this.pools.dispose().catch(() => {});

    this.turnRollback.cleanupOrphanedBackups();
    this.db.close();
    // Release OS exclusive lock STRICTLY AFTER closing business plexus.db.
    this.lockHandle?.release();
    this.lockHandle = undefined;
    this.logger.info("daemon.stop.complete");
  }

  private static parseStreamAfterSeq(raw: string | null): number | undefined {
    if (raw === null) return undefined;
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed || trimmed === "latest") return undefined;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : undefined;
  }

  private handleWsConnection(ws: WebSocket, req: IncomingMessage, url: URL): void {
    this.wsClients.add(ws);
    const scope = url.searchParams.get("scope") ?? undefined;
    const afterSeq = PlexusDaemon.parseStreamAfterSeq(url.searchParams.get("afterSeq"));

    const unsubscribe = this.bus.subscribe(
      (event) => {
        if (!this.canCallerReadBusEvent(event, req, url)) return;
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
        if (!this.canCallerReadBusEvent(event, req, url)) return;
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
      "Authorization, Content-Type, Last-Event-ID, X-Plexus-Caller, X-Plexus-Caller-Host, X-Plexus-Source",
    );
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  }

  /**
   * Resolves authoritative caller identity from request headers and scoped bearer tokens
   * so child subagents can never bypass monotonic tier limits by spoofing JSON body `caller`.
   */
  resolveAuthenticatedCaller(
    req: IncomingMessage,
    url: URL,
  ): {
    callerHost?: string;
    authenticatedTaskId?: string;
    authenticatedSessionId?: string;
    callerConflict?: string;
    isScopedToken: boolean;
  } {
    const rawHost = req.headers["x-plexus-caller-host"];
    const callerHost =
      typeof rawHost === "string" && rawHost.trim() ? rawHost.trim() : undefined;
    const rawCaller = req.headers["x-plexus-caller"];
    const callerHeader =
      typeof rawCaller === "string" && rawCaller.trim() ? rawCaller.trim() : undefined;

    let headerTaskId: string | undefined;
    if (callerHeader?.startsWith("task:")) {
      const rest = callerHeader.slice("task:".length);
      const slashIdx = rest.indexOf("/");
      const parsedTaskId = (slashIdx === -1 ? rest : rest.slice(0, slashIdx)).trim();
      if (parsedTaskId) headerTaskId = parsedTaskId;
    }

    const candidateToken = parseBearerFromRequest(req, url);
    const scopedTok = candidateToken ? this.resolveSessionToken(candidateToken) : undefined;
    const isScopedToken = Boolean(
      candidateToken && (!this.tokenValue || !tokensMatch(this.tokenValue, candidateToken)),
    );

    let authenticatedTaskId: string | undefined;
    let authenticatedSessionId: string | undefined;
    let callerConflict: string | undefined;

    if (scopedTok) {
      // INV-2: Scoped session token identity ALWAYS takes precedence over untrusted headers.
      authenticatedSessionId = scopedTok.sessionId;
      let tokenTaskId: string | undefined;
      if (this.db.isOpen) {
        const meta = this.sessions.getWithMetadata(scopedTok.sessionId);
        if (typeof meta?.metadata.bridgeTaskId === "string" && meta.metadata.bridgeTaskId.trim()) {
          tokenTaskId = meta.metadata.bridgeTaskId.trim();
        }
      }
      if (tokenTaskId) {
        authenticatedTaskId = tokenTaskId;
        if (headerTaskId && headerTaskId !== tokenTaskId) {
          callerConflict = `Scoped session token belongs to task "${tokenTaskId}" and cannot be overridden by X-Plexus-Caller "task:${headerTaskId}"`;
        } else if (callerHeader && !callerHeader.startsWith("task:")) {
          callerConflict = `Scoped session token for task "${tokenTaskId}" cannot spoof root X-Plexus-Caller "${callerHeader}"`;
        }
      } else if (callerHeader) {
        callerConflict = `Scoped child session "${scopedTok.sessionId}" cannot override caller identity via X-Plexus-Caller "${callerHeader}"`;
      }
    } else if (isScopedToken) {
      callerConflict = "Unrecognized scoped bearer token";
    } else if (headerTaskId) {
      authenticatedTaskId = headerTaskId;
    }

    return {
      ...(callerHost ? { callerHost } : {}),
      ...(authenticatedTaskId ? { authenticatedTaskId } : {}),
      ...(authenticatedSessionId ? { authenticatedSessionId } : {}),
      ...(callerConflict ? { callerConflict } : {}),
      isScopedToken,
    };
  }

  private isChildOrScopedCaller(req: IncomingMessage, url: URL): boolean {
    const callerHeader = String(req.headers["x-plexus-caller"] ?? "").trim();
    const candidateToken = parseBearerFromRequest(req, url);
    return (
      callerHeader.startsWith("task:") ||
      Boolean(candidateToken && (!this.tokenValue || !tokensMatch(this.tokenValue, candidateToken)))
    );
  }

  /**
   * Resolves the shared cross-host session visibility boundary for the authenticated HTTP caller.
   * Main daemon/UI callers receive full access; scoped child session callers are restricted to
   * their own working directory so private cross-project titles/previews cannot leak or be searched.
   */
  resolveCallerVisibility(req: IncomingMessage, url: URL): SessionVisibilityContext {
    const isScoped = this.isChildOrScopedCaller(req, url);
    if (!isScoped) return { isScoped: false };
    const identity = this.resolveAuthenticatedCaller(req, url);
    const allowedCwd =
      identity.authenticatedSessionId && this.db.isOpen
        ? this.sessions.get(identity.authenticatedSessionId)?.cwd
        : undefined;
    return {
      isScoped: true,
      ...(allowedCwd ? { allowedCwd } : {}),
    };
  }

  isScopedCaller(req: IncomingMessage, url: URL): boolean {
    return this.isChildOrScopedCaller(req, url);
  }

  /**
   * Authoritative server-side session access gate shared across `/api/sessions*` routes.
   * Master / UI callers receive full access; scoped child session callers may only access
   * their own session or sessions whose `cwd` lies strictly within their authenticated
   * session's authorized working directory.
   */
  canCallerAccessSession(
    session: SessionRecord | undefined,
    req: IncomingMessage,
    url: URL,
  ): boolean {
    if (!this.isChildOrScopedCaller(req, url)) return true;
    const identity = this.resolveAuthenticatedCaller(req, url);
    if (identity.callerConflict) return false;
    if (!session) return false;
    if (identity.authenticatedSessionId && session.sessionId === identity.authenticatedSessionId) {
      return true;
    }
    const visibility = this.resolveCallerVisibility(req, url);
    if (!visibility.allowedCwd || !session.cwd) return false;
    return isPathWithin(session.cwd, visibility.allowedCwd);
  }

  filterVisibleSessions(
    sessions: readonly SessionRecord[],
    req: IncomingMessage,
    url: URL,
  ): SessionRecord[] {
    if (!this.isChildOrScopedCaller(req, url)) return [...sessions];
    const identity = this.resolveAuthenticatedCaller(req, url);
    if (identity.callerConflict) return [];
    const visibility = this.resolveCallerVisibility(req, url);
    return sessions.filter((s) => {
      if (identity.authenticatedSessionId && s.sessionId === identity.authenticatedSessionId) {
        return true;
      }
      if (!visibility.allowedCwd || !s.cwd) return false;
      return isPathWithin(s.cwd, visibility.allowedCwd);
    });
  }

  /**
   * Authoritative server-side event visibility gate applied uniformly across
   * `GET /api/bus/events`, `GET /events` (SSE replay + live), and `WS /ws` (replay + live).
   * Master / UI callers receive full event streams; scoped child callers can ONLY observe
   * events authorized for their own session or working directory (never cross-project
   * transcripts or unrelated global events even when `scope === "global"`).
   */
  canCallerReadBusEvent(
    event: BusEventEnvelope,
    req: IncomingMessage,
    url: URL,
  ): boolean {
    if (!this.isChildOrScopedCaller(req, url)) return true;
    const identity = this.resolveAuthenticatedCaller(req, url);
    if (identity.callerConflict) return false;
    const visibility = this.resolveCallerVisibility(req, url);
    const payload =
      event.payload && typeof event.payload === "object"
        ? (event.payload as Record<string, unknown>)
        : {};
    const entryObj =
      payload.entry && typeof payload.entry === "object"
        ? (payload.entry as Record<string, unknown>)
        : undefined;
    const sessionObj =
      payload.session && typeof payload.session === "object"
        ? (payload.session as Partial<SessionRecord>)
        : undefined;

    // 1. Any session-bearing event MUST pass strict session ownership / cwd authorization.
    const scopeSessionId = event.scope.startsWith("session:")
      ? event.scope.slice("session:".length).trim()
      : undefined;
    const candidateSessionId =
      (typeof payload.sessionId === "string" && payload.sessionId.trim()) ||
      (typeof entryObj?.sessionId === "string" && entryObj.sessionId.trim()) ||
      (typeof sessionObj?.sessionId === "string" && sessionObj.sessionId.trim()) ||
      (event.type.startsWith("session.") && scopeSessionId) ||
      undefined;

    if (candidateSessionId || event.type.startsWith("session.")) {
      const persisted =
        candidateSessionId && this.db.isOpen ? this.sessions.get(candidateSessionId) : undefined;
      const fallbackSession =
        !persisted &&
        sessionObj &&
        typeof sessionObj.sessionId === "string" &&
        typeof sessionObj.cwd === "string"
          ? (sessionObj as SessionRecord)
          : undefined;
      return this.canCallerAccessSession(persisted ?? fallbackSession, req, url);
    }

    // 2. Direct messages / task events addressed to or sent by this caller's own session/task.
    const payloadSenderId =
      (typeof payload.senderId === "string" && payload.senderId.trim()) ||
      (typeof payload.fromSessionId === "string" && payload.fromSessionId.trim()) ||
      undefined;
    const payloadToSessionId =
      typeof payload.toSessionId === "string" ? payload.toSessionId.trim() : undefined;
    const payloadTargetIds = Array.isArray(payload.targetIds)
      ? payload.targetIds.filter((t): t is string => typeof t === "string")
      : [];

    if (
      identity.authenticatedSessionId &&
      (payloadSenderId === identity.authenticatedSessionId ||
        payloadToSessionId === identity.authenticatedSessionId ||
        payloadTargetIds.includes(identity.authenticatedSessionId))
    ) {
      return true;
    }
    if (
      identity.authenticatedTaskId &&
      (payloadSenderId === identity.authenticatedTaskId ||
        event.scope === `bridge:${identity.authenticatedTaskId}` ||
        payload.taskId === identity.authenticatedTaskId)
    ) {
      return true;
    }

    // 3. Workflow/run-scoped events require the run's cwd to lie within caller's allowedCwd.
    const runId = typeof payload.runId === "string" ? payload.runId.trim() : "";
    if (runId && this.db.isOpen) {
      const run = this.journal.getRun(runId);
      if (run?.cwd && visibility.allowedCwd) {
        return isPathWithin(run.cwd, visibility.allowedCwd);
      }
      return false;
    }

    // 4. Explicit cwd-bearing events require cwd strictly within caller's allowedCwd.
    if (typeof payload.cwd === "string" && payload.cwd.trim() && visibility.allowedCwd) {
      return isPathWithin(payload.cwd, visibility.allowedCwd);
    }

    // Default-deny global or cross-project bus traffic for scoped child tokens.
    return false;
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
        const shouldScheduleStop = !this.shutdownScheduled;
        // Flip shutdown gate synchronously BEFORE returning HTTP 200 so no new work can be admitted
        // between accepting idle shutdown and executing `stop()` (P1-22).
        this.shutdownScheduled = true;
        sendJson(res, 200, {
          ok: true,
          stopping: true,
          pid: process.pid,
          activeRuns,
        });
        if (shouldScheduleStop) {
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

      // Reject new work-creating mutations once idle shutdown has been accepted (P1-22).
      if (
        this.shutdownScheduled &&
        method === "POST" &&
        (pathname === "/api/workflows/launch" ||
          pathname === "/api/bridge/spawn" ||
          pathname === "/api/bridge/run" ||
          pathname === "/api/sessions" ||
          pathname === "/api/sessions/create" ||
          /^\/api\/workflows\/[^/]+\/(?:resume|amend)$/.test(pathname) ||
          /^\/api\/workflows\/[^/]+\/actors\/[^/]+\/[^/]+\/reset-session$/.test(pathname) ||
          /^\/api\/workflows\/pending-approvals\/[^/]+\/approve$/.test(pathname) ||
          /^\/api\/bridge\/tasks\/[^/]+\/(?:fork|wake|send)$/.test(pathname) ||
          /^\/api\/sessions\/[^/]+\/(?:turn|turns|wake|branch|duplicate|switch-model)$/.test(
            pathname,
          ))
      ) {
        sendJson(res, 503, {
          ok: false,
          code: "daemon_shutting_down",
          error: "Plexus daemon is shutting down and not accepting new work",
        });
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
      const parsedLimit = limit !== null && Number.isFinite(Number(limit)) ? Number(limit) : undefined;
      const isScoped = this.isChildOrScopedCaller(req, url);
      const rawEvents = this.bus.list({
        afterSeq: afterSeq !== null ? Number(afterSeq) : undefined,
        scope,
        limit: isScoped ? undefined : parsedLimit,
      });
      const visibleEvents = isScoped
        ? rawEvents.filter((ev) => this.canCallerReadBusEvent(ev, req, url))
        : rawEvents;
      const events =
        isScoped && parsedLimit !== undefined
          ? visibleEvents.slice(0, Math.max(0, parsedLimit))
          : visibleEvents;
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
      // Prevent workflow child / bridged subagent sessions from impersonating the lead agent to raise Needs You decisions.
      const callerHeader = String(req.headers["x-plexus-caller"] ?? "").trim();
      const candidateToken = parseBearerFromRequest(req, url);
      const scopedTok = candidateToken ? this.resolveSessionToken(candidateToken) : undefined;
      if (callerHeader.startsWith("task:") || scopedTok !== undefined) {
        sendJson(res, 403, {
          ok: false,
          error: "Child subagent sessions are not permitted to call request_decision directly",
        });
        return true;
      }

      const body = (await readJsonBody(req)) as {
        runId?: string;
        holeSiteId?: string;
        scope?: string;
        sessionId?: string;
        ownerHost?: string;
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
      const callerHostHeader = String(req.headers["x-plexus-caller-host"] ?? "").trim();
      const resolvedOwnerHost: OwnerHostKind | undefined = resolveEffectiveOwnerHost({
        explicitHost: body.ownerHost?.trim() || run?.ownerHost || callerHostHeader || undefined,
        parentSessionId: resolvedParent,
        isPlexusSession: (sid) => Boolean(this.sessions.get(sid)),
        lookupBridgeHost: (sid) => this.bridges.lookupHostForSession(sid),
        fallbackLegacy: true,
      });
      const interaction = this.interactions.publishDecisionBrief({
        ...(runId ? { runId } : {}),
        ...(holeSiteId ? { holeSiteId } : {}),
        ...(body.scope?.trim()
          ? { scope: body.scope.trim() }
          : runId
            ? { scope: `run:${runId}` }
            : {}),
        ...(body.sessionId?.trim() ? { sessionId: body.sessionId.trim() } : {}),
        ...(resolvedOwnerHost ? { ownerHost: resolvedOwnerHost } : {}),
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
        scope?: string;
        actorId: string;
        actorName?: string;
        parentSessionId?: string;
        ownerHost?: OwnerHostKind;
        runId?: string;
        summaryLabel?: string;
        question: string;
        context?: string;
      };
      const sessionMeta = body.actorId ? this.sessions.getWithMetadata(body.actorId) : undefined;
      const ownership = this.resolveWorkflowInteractionOwnership(
        body.actorId,
        sessionMeta,
        body.parentSessionId,
        body.scope,
      );
      const effectiveOwnerHost = ownership.ownerHost ?? normalizeOwnerHostKind(body.ownerHost);
      const effectiveRunId = ownership.runId ?? body.runId;
      const effectiveParent = ownership.parentSessionId ?? body.parentSessionId;
      const raised = this.broker.raiseEscalation({
        ...body,
        scope: ownership.scope,
        ...(effectiveRunId ? { runId: effectiveRunId } : {}),
        ...(effectiveOwnerHost ? { ownerHost: effectiveOwnerHost } : {}),
        ...(effectiveParent ? { parentSessionId: effectiveParent } : {}),
        ...(body.actorName
          ? { actorName: body.actorName }
          : sessionMeta?.session.role
            ? { actorName: sessionMeta.session.role }
            : {}),
      });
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

    if (pathname === "/api/host/bridges" && method === "GET") {
      sendJson(res, 200, { bridges: this.bridges.listBridges() });
      return true;
    }

    if (pathname === "/api/host/bridges/register" && method === "POST") {
      if (this.isChildOrScopedCaller(req, url)) {
        sendJson(res, 403, { error: "Bridged subagent callers cannot register host bridges" });
        return true;
      }
      const body = await readJsonBody(req);
      const registered = await this.bridges.register(body);
      // Immediately clear offline retry backoff for this host BEFORE draining outbox (P0-3).
      this.outbox.resetBackoffForHost(registered.bridge.hostKind);
      void this.drainOutbox().catch(() => {});
      sendJson(res, 200, { ok: true, ...registered });
      return true;
    }

    const bridgeHeartbeatMatch = /^\/api\/host\/bridges\/([^/]+)\/heartbeat$/.exec(pathname);
    if (bridgeHeartbeatMatch && method === "POST") {
      if (this.isChildOrScopedCaller(req, url)) {
        sendJson(res, 403, { error: "Bridged subagent callers cannot mutate host bridges" });
        return true;
      }
      const bridgeId = decodeURIComponent(bridgeHeartbeatMatch[1]!);
      const body = await readJsonBody(req);
      const updated = this.bridges.heartbeat(bridgeId, body);
      if (!updated) {
        sendJson(res, 404, { error: `Host bridge "${bridgeId}" not registered` });
        return true;
      }
      sendJson(res, 200, { ok: true, bridge: updated });
      return true;
    }

    const bridgeSessionsMatch = /^\/api\/host\/bridges\/([^/]+)\/sessions$/.exec(pathname);
    if (bridgeSessionsMatch && method === "POST") {
      if (this.isChildOrScopedCaller(req, url)) {
        sendJson(res, 403, { error: "Bridged subagent callers cannot mutate host bridge sessions" });
        return true;
      }
      const bridgeId = decodeURIComponent(bridgeSessionsMatch[1]!);
      const body = await readJsonBody(req);
      const updated = this.bridges.updateSessions(bridgeId, body);
      if (!updated) {
        sendJson(res, 404, { error: `Host bridge "${bridgeId}" not registered` });
        return true;
      }
      sendJson(res, 200, { ok: true, bridge: updated });
      return true;
    }

    const bridgeDeleteMatch = /^\/api\/host\/bridges\/([^/]+)$/.exec(pathname);
    if (bridgeDeleteMatch && method === "DELETE") {
      if (this.isChildOrScopedCaller(req, url)) {
        sendJson(res, 403, { error: "Bridged subagent callers cannot unregister host bridges" });
        return true;
      }
      const bridgeId = decodeURIComponent(bridgeDeleteMatch[1]!);
      const epochRaw = url.searchParams.get("epoch");
      const epoch = epochRaw !== null && Number.isFinite(Number(epochRaw)) ? Number(epochRaw) : undefined;
      const removed = this.bridges.unregister(bridgeId, epoch);
      sendJson(res, 200, { ok: true, removed });
      return true;
    }

    if (pathname === "/api/host/sessions/preview" && method === "GET") {
      if (this.isChildOrScopedCaller(req, url)) {
        sendJson(res, 403, {
          error: "Scoped child session callers cannot inspect cross-host session previews",
        });
        return true;
      }
      const hostKind = url.searchParams.get("hostKind")?.trim() || url.searchParams.get("host")?.trim() || "";
      const sessionId = url.searchParams.get("sessionId")?.trim() || "";
      if (!hostKind || !sessionId) {
        sendJson(res, 400, { error: "Both hostKind and sessionId query parameters are required" });
        return true;
      }
      if (normalizeOwnerHostKind(hostKind) === "plexus") {
        const rec = this.sessions.get(sessionId);
        if (!rec) {
          sendJson(res, 200, { hostKind: "plexus", sessionId, available: false, reason: "not_found" });
          return true;
        }
        const entries = this.transcripts.list(sessionId);
        const firstUser = entries.find((e) => e.kind === "user_message");
        const lastAssistant = [...entries].reverse().find((e) => e.kind === "text");
        const turnCount = entries.filter((e) => e.kind === "user_message").length;
        sendJson(res, 200, {
          hostKind: "plexus",
          sessionId,
          title: rec.role || rec.sessionId,
          cwd: rec.cwd,
          model: rec.modelTarget ? `${rec.modelTarget.providerId}/${rec.modelTarget.modelId}` : undefined,
          turnCount,
          ...(firstUser && "text" in firstUser && firstUser.text ? { firstPrompt: firstUser.text.slice(0, 2_400) } : {}),
          ...(lastAssistant && "text" in lastAssistant && lastAssistant.text
            ? { lastReplyPreview: lastAssistant.text.slice(0, 2_400) }
            : {}),
          source: "plexus",
          available: true,
        });
        return true;
      }
      const preview = readHostSessionPreview({ hostKind, sessionId });
      sendJson(res, 200, preview);
      return true;
    }

    if (pathname === "/api/host/sessions" && method === "GET") {
      const host = url.searchParams.get("host")?.trim() || undefined;
      const cwd = url.searchParams.get("cwd")?.trim() || undefined;
      const cwdScopeParam = url.searchParams.get("cwdScope")?.trim().toLowerCase();
      const cwdScope: "all" | "exact" = cwdScopeParam === "exact" ? "exact" : "all";
      const query = (url.searchParams.get("q") ?? url.searchParams.get("query") ?? "").trim().toLowerCase();
      const includeNative = url.searchParams.get("includeNative") !== "0";
      const visibility = this.resolveCallerVisibility(req, url);

      const nativeResult = includeNative
        ? discoverNativeHarnessSessionsDetailed({
            unbounded: true,
            includeKettu: true,
            activeHostContexts: this.listHostContexts(),
          })
        : { sessions: [], hostMeta: {}, archivedKeys: new Set<string>() };

      // Build full directory-unfiltered catalog first so countsByHost and directory facets are accurate.
      const mergedAllRaw = this.bridges.listAggregatedSessions({
        ...(cwd ? { cwd } : {}),
        cwdScope: "all",
        plexusSessions: this.sessions.list(),
        nativeSessions: nativeResult.sessions,
        archivedNativeKeys: nativeResult.archivedKeys,
      });

      // Apply shared visibility projection strictly BEFORE `q` search and stats!
      const mergedAllProjected = applyHostDescriptorVisibilityProjection(mergedAllRaw, visibility);

      // Optional cwdScope exact filter before host/search filtering
      const cwdFiltered =
        cwdScope === "exact" && cwd
          ? this.bridges.listAggregatedSessions({
              ...(cwd ? { cwd } : {}),
              cwdScope: "exact",
              plexusSessions: this.sessions.list(),
              nativeSessions: nativeResult.sessions,
              archivedNativeKeys: nativeResult.archivedKeys,
            })
          : mergedAllRaw;
      const cwdProjected =
        cwdScope === "exact" && cwd
          ? applyHostDescriptorVisibilityProjection(cwdFiltered, visibility)
          : mergedAllProjected;

      const filterByQuery = <T extends { title?: string; sessionId: string; cwd?: string; projectName?: string; hostKind: string; model?: string }>(
        list: readonly T[],
      ): T[] => {
        if (!query) return [...list];
        return list.filter(
          (s) =>
            (s.title?.toLowerCase().includes(query) ?? false) ||
            s.sessionId.toLowerCase().includes(query) ||
            (s.cwd?.toLowerCase().includes(query) ?? false) ||
            (s.projectName?.toLowerCase().includes(query) ?? false) ||
            s.hostKind.toLowerCase().includes(query) ||
            (s.model?.toLowerCase().includes(query) ?? false),
        );
      };

      const queryFiltered = filterByQuery(cwdProjected);
      const countsByHost: Record<string, number> = {};
      for (const s of queryFiltered) {
        countsByHost[s.hostKind] = (countsByHost[s.hostKind] ?? 0) + 1;
      }

      const dirMap = new Map<string, { cwd: string; projectName?: string; count: number }>();
      for (const s of filterByQuery(mergedAllProjected)) {
        const dirRaw = s.cwd?.trim();
        if (!dirRaw) continue;
        const dirKey = process.platform === "win32" || process.platform === "darwin" ? dirRaw.toLowerCase() : dirRaw;
        const existing = dirMap.get(dirKey);
        if (existing) {
          existing.count += 1;
          if (!existing.projectName && s.projectName) existing.projectName = s.projectName;
        } else {
          dirMap.set(dirKey, {
            cwd: dirRaw,
            ...(s.projectName ? { projectName: s.projectName } : {}),
            count: 1,
          });
        }
      }
      const directories = [...dirMap.values()].sort((a, b) => b.count - a.count || a.cwd.localeCompare(b.cwd));

      const normalizedHost = normalizeOwnerHostKind(host);
      const sessions = normalizedHost
        ? queryFiltered.filter((s) => s.hostKind === normalizedHost)
        : queryFiltered;

      const hostMeta: Record<string, { count: number; truncated: boolean; readError?: string }> = {};
      const allMetaHosts = new Set<string>([
        ...Object.keys(nativeResult.hostMeta),
        ...Object.keys(countsByHost),
      ]);
      for (const hk of allMetaHosts) {
        const prev = nativeResult.hostMeta[hk];
        hostMeta[hk] = {
          count: countsByHost[hk] ?? 0,
          truncated: prev?.truncated ?? false,
          ...(prev?.readError ? { readError: prev.readError } : {}),
        };
      }

      sendJson(res, 200, {
        sessions,
        total: sessions.length,
        countsByHost,
        directories,
        hostMeta,
        bridges: this.bridges.listBridges(),
      });
      return true;
    }

    if (pathname === "/api/host/context" && method === "GET") {
      sendJson(res, 200, { hosts: this.listHostContexts() });
      return true;
    }

    if (pathname === "/api/host/context" && method === "POST") {
      if (this.isChildOrScopedCaller(req, url)) {
        sendJson(res, 403, { error: "Bridged subagent callers cannot update host context" });
        return true;
      }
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
      if (this.isChildOrScopedCaller(req, url)) {
        sendJson(res, 403, { ok: false, error: "Bridged subagent callers cannot modify providers" });
        return true;
      }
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
      if (this.isChildOrScopedCaller(req, url)) {
        sendJson(res, 403, { ok: false, error: "Bridged subagent callers cannot delete providers" });
        return true;
      }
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
      if (this.isChildOrScopedCaller(req, url)) {
        sendJson(res, 403, { ok: false, error: "Bridged subagent callers cannot modify handoff settings" });
        return true;
      }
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
      if (this.isChildOrScopedCaller(req, url)) {
        sendJson(res, 403, { ok: false, error: "Bridged subagent callers cannot modify harnesses" });
        return true;
      }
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
      if (this.isChildOrScopedCaller(req, url)) {
        sendJson(res, 403, { ok: false, error: "Bridged subagent callers cannot delete harnesses" });
        return true;
      }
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
