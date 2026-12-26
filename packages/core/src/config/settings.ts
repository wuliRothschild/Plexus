import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  BridgeRuntimeSettingsSchema,
  DatabaseRetentionSettingsSchema,
  defaultPersistedAppSettings,
  GatewayTimeoutSettingsSchema,
  HandoffPolicySchema,
  PersistedAppSettingsSchema,
  SubagentRoutingPolicySchema,
  type BridgeRuntimeSettings,
  type DatabaseRetentionSettings,
  type GatewayTimeoutSettings,
  type HandoffPolicy,
  type PersistedAppSettings,
  type SubagentRoutingPolicy,
} from "@plexus/protocol";

export { PersistedAppSettingsSchema, defaultPersistedAppSettings, type PersistedAppSettings };

/**
 * Atomic file store for daemon-persisted user preferences (e.g. context handoff policy).
 */
export class AppSettingsStore {
  private readonly filePath: string;
  private current: PersistedAppSettings = defaultPersistedAppSettings();

  constructor(filePath: string) {
    this.filePath = filePath;
    this.reload();
  }

  reload(): void {
    if (!existsSync(this.filePath)) {
      this.current = defaultPersistedAppSettings();
      return;
    }
    const raw = readFileSync(this.filePath, "utf8").trim();
    if (!raw) {
      this.current = defaultPersistedAppSettings();
      return;
    }
    this.current = PersistedAppSettingsSchema.parse(JSON.parse(raw));
  }

  private persist(): void {
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true });
    const payload = JSON.stringify(this.current, null, 2);
    const tmpPath = `${this.filePath}.${randomUUID()}.tmp`;
    writeFileSync(tmpPath, payload, "utf8");
    renameSync(tmpPath, this.filePath);
  }

  get(): PersistedAppSettings {
    return this.current;
  }

  updateHandoff(policy: HandoffPolicy): HandoffPolicy {
    const validated = HandoffPolicySchema.parse(policy);
    this.current = { ...this.current, handoff: validated };
    this.persist();
    return validated;
  }

  updateSubagentRouting(policy: SubagentRoutingPolicy): SubagentRoutingPolicy {
    const validated = SubagentRoutingPolicySchema.parse(policy);
    this.current = { ...this.current, subagentRouting: validated };
    this.persist();
    return validated;
  }

  updateBridge(policy: BridgeRuntimeSettings): BridgeRuntimeSettings {
    const validated = BridgeRuntimeSettingsSchema.parse(policy);
    this.current = { ...this.current, bridge: validated };
    this.persist();
    return validated;
  }

  updateGateway(policy: GatewayTimeoutSettings): GatewayTimeoutSettings {
    const validated = GatewayTimeoutSettingsSchema.parse(policy);
    this.current = { ...this.current, gateway: validated };
    this.persist();
    return validated;
  }

  updateRetention(policy: DatabaseRetentionSettings): DatabaseRetentionSettings {
    const validated = DatabaseRetentionSettingsSchema.parse(policy);
    this.current = { ...this.current, retention: validated };
    this.persist();
    return validated;
  }
}
