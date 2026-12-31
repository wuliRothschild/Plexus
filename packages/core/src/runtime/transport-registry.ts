import { join } from "node:path";
import type {
  HarnessAdapter,
  HarnessProbeResult,
  HarnessProfile,
  HarnessTransport,
} from "@plexus/protocol";
import type { ProviderRegistryStore } from "../config/providers.js";
import type { ModelGateway } from "../gateway/model-gateway.js";
import { AcpHarnessAdapter, probeAcpHarness, type AcpDriverOptions } from "./acp-driver.js";
import {
  ClaudeStreamJsonHarnessAdapter,
  probeClaudeStreamJsonHarness,
} from "./claude-stream-json-driver.js";
import {
  CodexAppServerHarnessAdapter,
  probeCodexAppServerHarness,
} from "./codex-app-server-driver.js";
import { HostPullHarnessAdapter, type HostPullBridge } from "./host-pull-driver.js";
import {
  ZCodeAppServerHarnessAdapter,
  probeZCodeAppServerHarness,
} from "./zcode-app-server-driver.js";

export interface TransportRuntimeContext {
  providers: ProviderRegistryStore;
  gateway: ModelGateway;
  hostPull: HostPullBridge;
  getGatewayBaseUrl: () => string | undefined;
  dataDir?: string;
  harnessStateDir?: string;
  getMcpServers?: AcpDriverOptions["getMcpServers"];
  onPermissionRequest?: AcpDriverOptions["onPermissionRequest"];
  onUserInputRequest?: AcpDriverOptions["onUserInputRequest"];
  onBeforeFileWrite?: AcpDriverOptions["onBeforeFileWrite"];
  isAcquisitionAuthoritative?: AcpDriverOptions["isAcquisitionAuthoritative"];
  onRuntimeInstanceBound?: AcpDriverOptions["onRuntimeInstanceBound"];
  onRuntimeInstanceReplaced?: AcpDriverOptions["onRuntimeInstanceReplaced"];
  onNativeSessionIdBound?: AcpDriverOptions["onNativeSessionIdBound"];
  onSessionClosed?: AcpDriverOptions["onSessionClosed"];
  env?: NodeJS.ProcessEnv;
}

export interface TransportFactory {
  readonly transport: HarnessTransport;
  create(profile: HarnessProfile, ctx: TransportRuntimeContext): HarnessAdapter;
  probe(
    profile: HarnessProfile,
    ctx: Pick<TransportRuntimeContext, "env" | "dataDir" | "harnessStateDir">,
  ): Promise<HarnessProbeResult>;
}

/** Registry mapping declared `HarnessTransport` kinds to clean, pluggable adapter factories. */
export class TransportRegistry {
  private readonly factories = new Map<HarnessTransport, TransportFactory>();

  register(factory: TransportFactory): void {
    this.factories.set(factory.transport, factory);
  }

  get(transport: HarnessTransport): TransportFactory | undefined {
    return this.factories.get(transport);
  }

  create(profile: HarnessProfile, ctx: TransportRuntimeContext): HarnessAdapter {
    const factory = this.factories.get(profile.transport);
    if (!factory) {
      throw new Error(`Unsupported harness transport "${profile.transport}"`);
    }
    return factory.create(profile, ctx);
  }

  async probe(
    profile: HarnessProfile,
    ctx: Pick<TransportRuntimeContext, "env" | "dataDir" | "harnessStateDir"> = {},
  ): Promise<HarnessProbeResult> {
    const factory = this.factories.get(profile.transport);
    if (!factory) {
      return {
        ok: false,
        harnessId: profile.id,
        transport: profile.transport,
        commandFound: false,
        error: `Unsupported harness transport "${profile.transport}"`,
      };
    }
    return factory.probe(profile, ctx);
  }
}

export function createDefaultTransportRegistry(): TransportRegistry {
  const registry = new TransportRegistry();
  const resolveStateDir = (ctx: Pick<TransportRuntimeContext, "dataDir" | "harnessStateDir">) =>
    ctx.harnessStateDir ?? (ctx.dataDir ? join(ctx.dataDir, "harness-state") : undefined);

  registry.register({
    transport: "acp-stdio",
    create: (profile, ctx) =>
      new AcpHarnessAdapter({
        profile,
        providers: ctx.providers,
        gateway: ctx.gateway,
        getGatewayBaseUrl: ctx.getGatewayBaseUrl,
        harnessStateDir: resolveStateDir(ctx),
        getMcpServers: ctx.getMcpServers,
        onPermissionRequest: ctx.onPermissionRequest,
        onUserInputRequest: ctx.onUserInputRequest,
        onBeforeFileWrite: ctx.onBeforeFileWrite,
        isAcquisitionAuthoritative: ctx.isAcquisitionAuthoritative,
        onRuntimeInstanceBound: ctx.onRuntimeInstanceBound,
        onRuntimeInstanceReplaced: ctx.onRuntimeInstanceReplaced,
        onNativeSessionIdBound: ctx.onNativeSessionIdBound,
        onSessionClosed: ctx.onSessionClosed,
        env: ctx.env,
      }),
    probe: (profile, ctx) =>
      probeAcpHarness(profile, {
        env: ctx.env,
        dataDir: ctx.dataDir,
        harnessStateDir: resolveStateDir(ctx),
      }),
  });

  registry.register({
    transport: "host-mcp-pull",
    create: (profile, ctx) => new HostPullHarnessAdapter(profile, ctx.hostPull, ctx.providers),
    probe: async (profile) => ({
      ok: profile.enabled,
      harnessId: profile.id,
      transport: "host-mcp-pull",
      commandFound: true,
    }),
  });

  registry.register({
    transport: "zcode-app-server",
    create: (profile, ctx) =>
      new ZCodeAppServerHarnessAdapter({
        profile,
        providers: ctx.providers,
        gateway: ctx.gateway,
        getGatewayBaseUrl: ctx.getGatewayBaseUrl,
        dataDir: ctx.dataDir,
        harnessStateDir: resolveStateDir(ctx),
        getMcpServers: ctx.getMcpServers,
        onPermissionRequest: ctx.onPermissionRequest,
        onUserInputRequest: ctx.onUserInputRequest,
        onBeforeFileWrite: ctx.onBeforeFileWrite,
        isAcquisitionAuthoritative: ctx.isAcquisitionAuthoritative,
        onRuntimeInstanceBound: ctx.onRuntimeInstanceBound,
        onRuntimeInstanceReplaced: ctx.onRuntimeInstanceReplaced,
        onNativeSessionIdBound: ctx.onNativeSessionIdBound,
        onSessionClosed: ctx.onSessionClosed,
        env: ctx.env,
      }),
    probe: (profile, ctx) =>
      probeZCodeAppServerHarness(profile, {
        env: ctx.env,
        dataDir: ctx.dataDir,
        harnessStateDir: resolveStateDir(ctx),
      }),
  });

  registry.register({
    transport: "claude-stream-json",
    create: (profile, ctx) =>
      new ClaudeStreamJsonHarnessAdapter({
        profile,
        providers: ctx.providers,
        gateway: ctx.gateway,
        getGatewayBaseUrl: ctx.getGatewayBaseUrl,
        harnessStateDir: resolveStateDir(ctx),
        getMcpServers: ctx.getMcpServers,
        onPermissionRequest: ctx.onPermissionRequest,
        onUserInputRequest: ctx.onUserInputRequest,
        onBeforeFileWrite: ctx.onBeforeFileWrite,
        isAcquisitionAuthoritative: ctx.isAcquisitionAuthoritative,
        onRuntimeInstanceBound: ctx.onRuntimeInstanceBound,
        onRuntimeInstanceReplaced: ctx.onRuntimeInstanceReplaced,
        onNativeSessionIdBound: ctx.onNativeSessionIdBound,
        onSessionClosed: ctx.onSessionClosed,
        env: ctx.env,
      }),
    probe: (profile, ctx) => probeClaudeStreamJsonHarness(profile, { env: ctx.env }),
  });

  registry.register({
    transport: "codex-app-server",
    create: (profile, ctx) =>
      new CodexAppServerHarnessAdapter({
        profile,
        providers: ctx.providers,
        gateway: ctx.gateway,
        getGatewayBaseUrl: ctx.getGatewayBaseUrl,
        harnessStateDir: resolveStateDir(ctx),
        getMcpServers: ctx.getMcpServers,
        onPermissionRequest: ctx.onPermissionRequest,
        onUserInputRequest: ctx.onUserInputRequest,
        onBeforeFileWrite: ctx.onBeforeFileWrite,
        isAcquisitionAuthoritative: ctx.isAcquisitionAuthoritative,
        onRuntimeInstanceBound: ctx.onRuntimeInstanceBound,
        onRuntimeInstanceReplaced: ctx.onRuntimeInstanceReplaced,
        onNativeSessionIdBound: ctx.onNativeSessionIdBound,
        onSessionClosed: ctx.onSessionClosed,
        env: ctx.env,
      }),
    probe: (profile, ctx) => probeCodexAppServerHarness(profile, { env: ctx.env }),
  });

  return registry;
}
