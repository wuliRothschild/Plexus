import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { ProviderProfileSchema, type ProviderProfile } from "@plexus/protocol";

const ENV_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

export function interpolateEnvString(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return value.replace(ENV_PATTERN, (_, key: string) => env[key] ?? "");
}

export function resolveProviderApiKey(
  profile: ProviderProfile,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (profile.apiKey?.trim()) return profile.apiKey.trim();
  if (!profile.apiKeyEnvVar) return undefined;
  const trimmed = profile.apiKeyEnvVar.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.startsWith("${") && trimmed.endsWith("}")) {
    const varName = trimmed.slice(2, -1);
    const resolved = env[varName];
    return resolved && resolved.length > 0 ? resolved : undefined;
  }
  const val = env[trimmed];
  return val && val.length > 0 ? val : undefined;
}

export class ProviderRegistryStore {
  private readonly filePath: string;
  private profiles = new Map<string, ProviderProfile>();

  constructor(filePath: string) {
    this.filePath = filePath;
    this.reload();
  }

  reload(): void {
    this.profiles.clear();
    if (!existsSync(this.filePath)) return;
    const raw = readFileSync(this.filePath, "utf8").trim();
    if (!raw) return;
    const parsed = JSON.parse(raw) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : typeof parsed === "object" &&
          parsed !== null &&
          Array.isArray((parsed as { providers?: unknown }).providers)
        ? (parsed as { providers: unknown[] }).providers
        : [];
    for (const item of list) {
      const profile = ProviderProfileSchema.parse(item);
      this.profiles.set(profile.id, profile);
    }
  }

  private persist(): void {
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true });
    const payload = JSON.stringify({ providers: this.list() }, null, 2);
    const tmpPath = `${this.filePath}.${randomUUID()}.tmp`;
    writeFileSync(tmpPath, payload, "utf8");
    renameSync(tmpPath, this.filePath);
  }

  list(): ProviderProfile[] {
    return [...this.profiles.values()];
  }

  get(id: string): ProviderProfile | undefined {
    return this.profiles.get(id);
  }

  upsert(profile: ProviderProfile): ProviderProfile {
    const validated = ProviderProfileSchema.parse(profile);
    this.profiles.set(validated.id, validated);
    this.persist();
    return validated;
  }

  remove(id: string): boolean {
    const removed = this.profiles.delete(id);
    if (removed) this.persist();
    return removed;
  }
}
