import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { HarnessProfileSchema, type HarnessProfile } from "@plexus/protocol";

export interface HarnessReloadResult {
  reloaded: boolean;
  changed: boolean;
  error?: string;
}

export class HarnessRegistryStore {
  private readonly filePath: string;
  private profiles = new Map<string, HarnessProfile>();
  private lastMtimeMs = -1;
  private lastSize = -1;

  constructor(filePath: string) {
    this.filePath = filePath;
    this.reload();
  }

  private readSnapshotFromDisk(strict = false): {
    profiles: Map<string, HarnessProfile>;
    mtimeMs: number;
    size: number;
  } {
    if (!existsSync(this.filePath)) {
      return { profiles: new Map(), mtimeMs: -1, size: -1 };
    }
    const st = statSync(this.filePath);
    const raw = readFileSync(this.filePath, "utf8").trim();
    const next = new Map<string, HarnessProfile>();
    if (!raw) {
      if (strict && this.profiles.size > 0) {
        throw new Error("harnesses.json is temporarily empty during hot reload");
      }
      return { profiles: next, mtimeMs: st.mtimeMs, size: st.size };
    }
    const parsed = JSON.parse(raw) as unknown;
    let list: unknown[];
    if (Array.isArray(parsed)) {
      list = parsed;
    } else if (
      typeof parsed === "object" &&
      parsed !== null &&
      Array.isArray((parsed as { harnesses?: unknown }).harnesses)
    ) {
      list = (parsed as { harnesses: unknown[] }).harnesses;
    } else if (strict) {
      throw new Error("harnesses.json must be a JSON array or { harnesses: [...] } object");
    } else {
      list = [];
    }
    for (const item of list) {
      const profile = HarnessProfileSchema.parse(item);
      next.set(profile.id, profile);
    }
    return { profiles: next, mtimeMs: st.mtimeMs, size: st.size };
  }

  reload(): void {
    const snap = this.readSnapshotFromDisk();
    this.profiles = snap.profiles;
    this.lastMtimeMs = snap.mtimeMs;
    this.lastSize = snap.size;
  }

  /**
   * Last-Known-Good hot reload driven by `harnesses.json` `mtimeMs` / `size`.
   * If the file is mid-write or temporarily malformed, retains the previous valid snapshot cleanly.
   */
  reloadIfChanged(): HarnessReloadResult {
    if (!existsSync(this.filePath)) {
      if (this.lastMtimeMs === -1 && this.profiles.size === 0) {
        return { reloaded: false, changed: false };
      }
      this.profiles.clear();
      this.lastMtimeMs = -1;
      this.lastSize = -1;
      return { reloaded: true, changed: true };
    }

    try {
      const st = statSync(this.filePath);
      if (st.mtimeMs === this.lastMtimeMs && st.size === this.lastSize) {
        return { reloaded: false, changed: false };
      }
      const prevJson = JSON.stringify(this.list());
      const snap = this.readSnapshotFromDisk(true);
      this.profiles = snap.profiles;
      this.lastMtimeMs = snap.mtimeMs;
      this.lastSize = snap.size;
      const nextJson = JSON.stringify(this.list());
      return { reloaded: true, changed: prevJson !== nextJson };
    } catch (err) {
      // Preserve Last-Known-Good snapshot without crashing.
      return {
        reloaded: false,
        changed: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private persist(): void {
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true });
    const payload = JSON.stringify({ harnesses: this.list() }, null, 2);
    const tmpPath = `${this.filePath}.${randomUUID()}.tmp`;
    writeFileSync(tmpPath, payload, "utf8");
    renameSync(tmpPath, this.filePath);
    try {
      const st = statSync(this.filePath);
      this.lastMtimeMs = st.mtimeMs;
      this.lastSize = st.size;
    } catch {
      // Ignore stat refresh error.
    }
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
