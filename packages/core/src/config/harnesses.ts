import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { HarnessProfileSchema, type HarnessProfile } from "@plexus/protocol";

export class HarnessRegistryStore {
  private readonly filePath: string;
  private profiles = new Map<string, HarnessProfile>();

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
          Array.isArray((parsed as { harnesses?: unknown }).harnesses)
        ? (parsed as { harnesses: unknown[] }).harnesses
        : [];
    for (const item of list) {
      const profile = HarnessProfileSchema.parse(item);
      this.profiles.set(profile.id, profile);
    }
  }

  private persist(): void {
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true });
    const payload = JSON.stringify({ harnesses: this.list() }, null, 2);
    const tmpPath = `${this.filePath}.${randomUUID()}.tmp`;
    writeFileSync(tmpPath, payload, "utf8");
    renameSync(tmpPath, this.filePath);
  }

  list(): HarnessProfile[] {
    return [...this.profiles.values()];
  }

  get(id: string): HarnessProfile | undefined {
    return this.profiles.get(id);
  }

  upsert(profile: HarnessProfile): HarnessProfile {
    const validated = HarnessProfileSchema.parse(profile);
    if (validated.defaultForExternalModels) {
      for (const [otherId, existing] of this.profiles.entries()) {
        if (otherId !== validated.id && existing.defaultForExternalModels) {
          this.profiles.set(otherId, { ...existing, defaultForExternalModels: false });
        }
      }
    }
    this.profiles.set(validated.id, validated);
    this.persist();
    return validated;
  }

  remove(id: string): boolean {
    const removed = this.profiles.delete(id);
    if (removed) this.persist();
    return removed;
  }

  getDefaultExternalHarness(): HarnessProfile | undefined {
    return this.list().find((h) => h.enabled && h.defaultForExternalModels);
  }
}
