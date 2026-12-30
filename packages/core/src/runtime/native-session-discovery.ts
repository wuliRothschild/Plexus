import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  normalizeOwnerHostKind,
  type HostSessionDescriptor,
  type HostSessionPreviewResponse,
  type HostSessionsHostMeta,
  type NativeHarnessSessionSummary,
  type OwnerHostKind,
  type PermissionPolicy,
} from "@plexus/protocol";
import { resolveHermesConfigRoot } from "../config/host-integrations.js";

export interface SessionVisibilityContext {
  /** True when caller authenticated with a scoped child session token rather than the main daemon/UI token. */
  isScoped: boolean;
  /** Optional authorized working directory for a scoped caller; cross-project content outside this path is redacted. */
  allowedCwd?: string;
  platform?: NodeJS.Platform;
}

export interface DiscoverNativeSessionsOptions {
  harnessId?: string;
  query?: string;
  limit?: number;
  /** When true, scans all records without per-source SQL LIMIT or global 240/600 cap. */
  unbounded?: boolean;
  /** When true, includes read-only local Kettu state discovery (`sessions.json` + `projects.json`). */
  includeKettu?: boolean;
  userHomeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Optional visibility boundary applied BEFORE `query` filtering and stats aggregation. */
  visibility?: SessionVisibilityContext;
  activeHostContexts?: ReadonlyArray<{
    harnessId: string;
    conversationId?: string;
    projectId?: string;
    cwd?: string;
    updatedAt: number;
  }>;
}

export interface DiscoverNativeSessionsDetailedResult {
  sessions: NativeHarnessSessionSummary[];
  hostMeta: Record<string, HostSessionsHostMeta>;
  archivedKeys: Set<string>;
}

interface SourceDiscoveryResult {
  sessions: NativeHarnessSessionSummary[];
  truncated: boolean;
  readError?: string;
  archivedIds?: string[];
}

function resolveUserHome(env: NodeJS.ProcessEnv = process.env, explicitHome?: string): string {
  return (
    explicitHome?.trim() ||
    env.USERPROFILE?.trim() ||
    env.HOME?.trim() ||
    homedir()
  );
}

/**
 * Resolves Kettu's local state directory across platforms (`KETTU_STATE_DIR` / `KETTU_USER_DATA_DIR`,
 * Windows `%APPDATA%/Kettu/state`, macOS `~/Library/Application Support/Kettu/state`,
 * Linux `${XDG_CONFIG_HOME:-~/.config}/Kettu/state`). Strictly read-only.
 */
export function resolveKettuStateDir(
  userHome: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (env.KETTU_STATE_DIR?.trim()) return env.KETTU_STATE_DIR.trim();
  if (env.KETTU_USER_DATA_DIR?.trim()) return join(env.KETTU_USER_DATA_DIR.trim(), "state");
  if (platform === "win32") {
    const appData = env.APPDATA?.trim() || join(userHome, "AppData", "Roaming");
    return join(appData, "Kettu", "state");
  }
  if (platform === "darwin") {
    return join(userHome, "Library", "Application Support", "Kettu", "state");
  }
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || join(userHome, ".config");
  return join(xdgConfig, "Kettu", "state");
}

function stripWindowsVerbatimPrefix(raw: string): string {
  return raw.replace(/^\\\\\?\\/, "").trim();
}

function parseFileUriToPath(rawUri: string): string {
  const trimmed = rawUri.trim();
  if (!trimmed) return "";
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return decodeURIComponent(trimmed.replace(/^file:\/\/\/?/i, ""));
    }
  }
  return stripWindowsVerbatimPrefix(trimmed);
}

function toTimestampMs(val: unknown): number {
  if (typeof val === "number" && Number.isFinite(val)) {
    if (val > 1e15) return Math.floor(val / 1e6);
    if (val > 1e11) return Math.floor(val);
    if (val > 0) return Math.floor(val * 1000);
    return 0;
  }
  if (typeof val === "string" && val.trim()) {
    const asNum = Number(val);
    if (Number.isFinite(asNum) && asNum > 0) return toTimestampMs(asNum);
    const parsed = Date.parse(val);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function normalizeTitle(raw: unknown, fallback: string): string {
  const text = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "";
  if (!text) return fallback;
  return text.length > 512 ? `${text.slice(0, 509)}...` : text;
}

function normalizePreviewText(raw: unknown, maxChars = 1_600): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars - 1)}…` : trimmed;
}

function normalizeOptionalPositiveInt(val: unknown): number | undefined {
  if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
    return Math.floor(val);
  }
  if (typeof val === "string" && val.trim()) {
    const n = Number(val);
    if (Number.isFinite(n) && n >= 0) return Math.floor(n);
  }
  return undefined;
}

function normalizeComparePath(raw: string, platform: NodeJS.Platform): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const abs = resolve(trimmed).replace(/[\\/]+$/, "") || resolve(trimmed);
  return platform === "win32" || platform === "darwin" ? abs.toLowerCase() : abs;
}

export function isPathWithin(
  candidatePath: string | undefined,
  allowedCwd: string | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!candidatePath?.trim() || !allowedCwd?.trim()) return false;
  const cand = normalizeComparePath(candidatePath, platform);
  const base = normalizeComparePath(allowedCwd, platform);
  if (!cand || !base) return false;
  if (cand === base) return true;
  const rel = relative(base, cand);
  return Boolean(rel && !rel.startsWith("..") && !rel.startsWith("/") && !rel.startsWith("\\") && !/^[a-z]:/i.test(rel));
}

/**
 * Shared visibility projection applied BEFORE `q` search and stats across BOTH
 * `GET /api/host/sessions` and `GET /api/groups/native-sessions` (and MCP `discover_native`).
 * Prevents scoped child session tokens from reading or side-channel-searching cross-project
 * private conversation previews or content-derived titles.
 */
export function applySessionVisibilityProjection<
  T extends {
    cwd?: string;
    title?: string;
    firstPrompt?: string;
    lastReplyPreview?: string;
    titleFromContent?: boolean;
  },
>(
  items: readonly T[],
  visibility: SessionVisibilityContext | undefined,
  _getIdentity: (item: T) => { hostOrHarness: string; sessionId: string },
): T[] {
  if (!visibility?.isScoped) return [...items];
  const platform = visibility.platform ?? process.platform;
  const out: T[] = [];
  for (const item of items) {
    if (!isPathWithin(item.cwd, visibility.allowedCwd, platform)) {
      continue;
    }
    // Scoped child tokens are restricted to their own workspace and never receive conversation previews.
    const next: Record<string, unknown> = { ...item };
    delete next.firstPrompt;
    delete next.lastReplyPreview;
    out.push(next as T);
  }
  return out;
}

function mapKettuPermissionPolicy(rawPolicy: unknown, rawMode: unknown): PermissionPolicy | undefined {
  const candidates: string[] = [];
  if (typeof rawPolicy === "string") candidates.push(rawPolicy);
  if (rawPolicy && typeof rawPolicy === "object" && !Array.isArray(rawPolicy)) {
    const rec = rawPolicy as Record<string, unknown>;
    if (typeof rec.mode === "string") candidates.push(rec.mode);
    if (typeof rec.policy === "string") candidates.push(rec.policy);
    if (typeof rec.level === "string") candidates.push(rec.level);
  }
  if (typeof rawMode === "string") candidates.push(rawMode);

  for (const raw of candidates) {
    const lower = raw.trim().toLowerCase();
    if (!lower) continue;
    if (lower === "read-only" || lower === "plan") return "read-only";
    if (lower === "ask" || lower === "default" || lower === "untrusted") return "ask";
    if (lower === "auto-edit" || lower === "accept-edits" || lower === "workspace-write" || lower === "auto") {
      return "auto-edit";
    }
    if (
      lower === "full-auto" ||
      lower === "full-access" ||
      lower === "agent-full-access" ||
      lower === "danger-full-access" ||
      lower === "dangerously-skip-permissions" ||
      lower === "yolo"
    ) {
      return "full-auto";
    }
  }
  return undefined;
}

function discoverKettuSessions(
  userHome: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): SourceDiscoveryResult {
  const stateDir = resolveKettuStateDir(userHome, env, platform);
  const sessionsPath = join(stateDir, "sessions.json");
  if (!existsSync(sessionsPath)) {
    return { sessions: [], truncated: false };
  }

  const projectNames = new Map<string, string>();
  const projectsPath = join(stateDir, "projects.json");
  if (existsSync(projectsPath)) {
    try {
      const parsedProjects = JSON.parse(readFileSync(projectsPath, "utf8")) as {
        projects?: Array<{ path?: string; name?: string }>;
      };
      for (const proj of parsedProjects.projects ?? []) {
        if (typeof proj.path === "string" && proj.path.trim() && typeof proj.name === "string" && proj.name.trim()) {
          projectNames.set(normalizeComparePath(proj.path, platform), proj.name.trim());
        }
      }
    } catch {
      // Non-fatal: fall back to folder basename if projects.json is unavailable.
    }
  }

  try {
    const raw = JSON.parse(readFileSync(sessionsPath, "utf8")) as {
      sessions?: Array<Record<string, unknown>>;
    };
    const list = Array.isArray(raw.sessions) ? raw.sessions : [];
    const out: NativeHarnessSessionSummary[] = [];
    const archivedIds: string[] = [];

    for (const s of list) {
      const id = typeof s.id === "string" ? s.id.trim() : "";
      if (!id) continue;
      const archivedAt = typeof s.archivedAt === "number" && Number.isFinite(s.archivedAt) ? s.archivedAt : 0;
      const unarchivedAt =
        typeof s.unarchivedAt === "number" && Number.isFinite(s.unarchivedAt) ? s.unarchivedAt : 0;
      const isArchived = archivedAt > 0 && !(unarchivedAt > archivedAt);
      if (isArchived) {
        archivedIds.push(id);
        continue;
      }

      const cwd = typeof s.projectPath === "string" ? stripWindowsVerbatimPrefix(s.projectPath) : "";
      const projectName = cwd ? projectNames.get(normalizeComparePath(cwd, platform)) : undefined;
      const explicitTitle =
        (typeof s.customTitle === "string" && s.customTitle.trim()) ||
        (typeof s.title === "string" && s.title.trim()) ||
        "";
      const lastTurn =
        s.lastTurn && typeof s.lastTurn === "object" && !Array.isArray(s.lastTurn)
          ? (s.lastTurn as Record<string, unknown>)
          : undefined;
      const lastTurnSummary = normalizePreviewText(lastTurn?.summary, 1_600);
      const titleFromContent = !explicitTitle && Boolean(lastTurnSummary);
      const title = normalizeTitle(explicitTitle || lastTurnSummary, `Kettu ${id.slice(0, 8)}`);

      const configObj =
        s.config && typeof s.config === "object" && !Array.isArray(s.config)
          ? (s.config as Record<string, unknown>)
          : undefined;
      const permissionPolicy = mapKettuPermissionPolicy(s.permissionPolicy, configObj?.mode);
      const rawModel =
        (typeof s.model === "string" && s.model.trim()) ||
        (typeof configObj?.model === "string" && configObj.model.trim()) ||
        undefined;
      const agentId = typeof s.agentId === "string" && s.agentId.trim() ? s.agentId.trim() : undefined;
      const modelDisplay = rawModel
        ? agentId && !rawModel.includes("/")
          ? `${agentId}/${rawModel}`
          : rawModel
        : agentId;
      const origin = typeof s.origin === "string" && s.origin.trim() ? s.origin.trim() : undefined;
      const parentSessionId =
        typeof s.parentId === "string" && s.parentId.trim() ? s.parentId.trim() : undefined;
      const updatedAt = Math.max(
        toTimestampMs(s.updatedAt),
        toTimestampMs(lastTurn?.endedAt),
        toTimestampMs(s.createdAt),
      );

      out.push({
        harnessId: "kettu",
        nativeSessionId: id,
        title,
        cwd,
        updatedAt,
        active: false,
        ...(projectName ? { projectName } : {}),
        ...(modelDisplay ? { model: modelDisplay.slice(0, 256) } : {}),
        ...(lastTurnSummary ? { lastReplyPreview: lastTurnSummary } : {}),
        ...(origin ? { origin } : {}),
        ...(parentSessionId ? { parentSessionId } : {}),
        ...(permissionPolicy ? { permissionPolicy } : {}),
        ...(titleFromContent ? { titleFromContent: true } : {}),
        source: "kettu/sessions.json",
      });
    }

    return { sessions: out, truncated: false, archivedIds };
  } catch (err) {
    return {
      sessions: [],
      truncated: false,
      readError: err instanceof Error ? err.message : String(err),
    };
  }
}

function discoverAntigravitySessions(
  userHome: string,
  activeMap: ReadonlyMap<string, { projectId?: string; cwd?: string; updatedAt: number }>,
  unbounded: boolean,
): SourceDiscoveryResult {
  const byId = new Map<string, NativeHarnessSessionSummary>();
  const dbPath = join(userHome, ".gemini", "antigravity", "conversation_summaries.db");
  let readError: string | undefined;
  let truncated = false;

  if (existsSync(dbPath)) {
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const cols = new Set(
        (db.prepare(`PRAGMA table_info(conversation_summaries)`).all() as Array<{ name?: string }>).map(
          (c) => c.name ?? "",
        ),
      );
      const sel = (name: string) => (cols.has(name) ? name : `NULL AS ${name}`);
      const whereParts: string[] = [];
      if (cols.has("parent_conversation_id")) {
        whereParts.push("(parent_conversation_id IS NULL OR parent_conversation_id = '')");
      }
      if (cols.has("killed")) {
        whereParts.push("(killed IS NULL OR killed = 0)");
      }
      const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";
      const limitSql = unbounded ? "" : "LIMIT 121";
      const rows = db
        .prepare(
          `SELECT ${sel("conversation_id")}, ${sel("title")}, ${sel("preview")},
                  ${sel("last_modified_time")}, ${sel("workspace_uris")},
                  ${sel("status")}, ${sel("project_id")}, ${sel("step_count")}
           FROM conversation_summaries
           ${whereSql}
           ORDER BY last_modified_time DESC
           ${limitSql}`,
        )
        .all() as Array<Record<string, unknown>>;

      if (!unbounded && rows.length > 120) {
        truncated = true;
        rows.length = 120;
      }

      for (const row of rows) {
        const id = typeof row.conversation_id === "string" ? row.conversation_id.trim() : "";
        if (!id) continue;
        let cwd = "";
        if (typeof row.workspace_uris === "string" && row.workspace_uris.trim()) {
          try {
            const uris = JSON.parse(row.workspace_uris) as unknown;
            if (Array.isArray(uris) && typeof uris[0] === "string") {
              cwd = parseFileUriToPath(uris[0]);
            }
          } catch {
            cwd = parseFileUriToPath(row.workspace_uris);
          }
        }
        const hostCtx = activeMap.get(`antigravity:${id}`);
        const statusStr = typeof row.status === "string" ? row.status : "";
        const projectId =
          (typeof row.project_id === "string" && row.project_id.trim()) || hostCtx?.projectId;
        const explicitTitle = typeof row.title === "string" ? row.title.trim() : "";
        const preview = normalizePreviewText(row.preview, 1_600);
        const titleFromContent = !explicitTitle && Boolean(preview);
        const turnCount = normalizeOptionalPositiveInt(row.step_count);
        byId.set(id, {
          harnessId: "antigravity",
          nativeSessionId: id,
          title: normalizeTitle(explicitTitle || preview, `Antigravity ${id.slice(0, 8)}`),
          cwd: cwd || hostCtx?.cwd || "",
          updatedAt: Math.max(toTimestampMs(row.last_modified_time), hostCtx?.updatedAt ?? 0),
          active: statusStr.includes("RUNNING") || Boolean(hostCtx),
          ...(projectId ? { projectId } : {}),
          ...(turnCount !== undefined ? { turnCount } : {}),
          ...(preview ? { lastReplyPreview: preview } : {}),
          ...(titleFromContent ? { titleFromContent: true } : {}),
          source: "conversation_summaries.db",
        });
      }
    } catch (err) {
      readError = err instanceof Error ? err.message : String(err);
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close error.
      }
    }
  }

  for (const [key, ctx] of activeMap.entries()) {
    if (!key.startsWith("antigravity:")) continue;
    const id = key.slice("antigravity:".length);
    if (!id || byId.has(id)) continue;
    byId.set(id, {
      harnessId: "antigravity",
      nativeSessionId: id,
      title: `Antigravity ${id.slice(0, 8)}`,
      cwd: ctx.cwd ?? "",
      updatedAt: ctx.updatedAt,
      active: true,
      ...(ctx.projectId ? { projectId: ctx.projectId } : {}),
      source: "host_context",
    });
  }

  return { sessions: [...byId.values()], truncated, ...(readError ? { readError } : {}) };
}

function discoverCodexSessions(
  userHome: string,
  env: NodeJS.ProcessEnv,
  unbounded: boolean,
): SourceDiscoveryResult {
  const codexHome = env.CODEX_HOME?.trim() || join(userHome, ".codex");
  const byId = new Map<string, NativeHarnessSessionSummary>();
  const archivedIds = new Set<string>();
  let readError: string | undefined;
  let truncated = false;

  const indexPath = join(codexHome, "session_index.jsonl");
  const indexNames = new Map<string, { title: string; updatedAt: number }>();
  if (existsSync(indexPath)) {
    try {
      const lines = readFileSync(indexPath, "utf8").split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as {
            id?: string;
            thread_name?: string;
            updated_at?: string | number;
          };
          const id = parsed.id?.trim();
          if (!id) continue;
          indexNames.set(id, {
            title: normalizeTitle(parsed.thread_name, `Codex ${id.slice(0, 8)}`),
            updatedAt: toTimestampMs(parsed.updated_at),
          });
        } catch {
          // Skip malformed JSONL line.
        }
      }
    } catch {
      // Ignore unreadable index.
    }
  }

  let stateDbPath: string | undefined;
  if (existsSync(codexHome)) {
    try {
      const dbs = readdirSync(codexHome)
        .filter((f) => /^state_\d+\.sqlite$/i.test(f))
        .sort((a, b) => {
          const na = Number(a.match(/\d+/)?.[0] ?? 0);
          const nb = Number(b.match(/\d+/)?.[0] ?? 0);
          return nb - na;
        });
      if (dbs[0]) stateDbPath = join(codexHome, dbs[0]);
    } catch {
      // Ignore enumeration errors.
    }
  }

  if (stateDbPath && existsSync(stateDbPath)) {
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(stateDbPath, { readOnly: true });
      const cols = new Set(
        (db.prepare(`PRAGMA table_info(threads)`).all() as Array<{ name?: string }>).map(
          (c) => c.name ?? "",
        ),
      );
      // Track archived thread IDs so session_index.jsonl backfill never resurrects archived threads.
      if (cols.has("archived")) {
        try {
          const archRows = db
            .prepare(`SELECT id FROM threads WHERE archived IS NOT NULL AND archived != 0`)
            .all() as Array<{ id?: string }>;
          for (const r of archRows) {
            if (typeof r.id === "string" && r.id.trim()) archivedIds.add(r.id.trim());
          }
        } catch {
          // Ignore optional archive query error.
        }
      }
      const selectName = cols.has("name") ? "name" : "NULL AS name";
      const selectModel = cols.has("model") ? "model" : "NULL AS model";
      const selectUpdatedMs = cols.has("updated_at_ms") ? "updated_at_ms" : "updated_at";
      const selectFirstUser = cols.has("first_user_message")
        ? "first_user_message"
        : "NULL AS first_user_message";
      const selectPreview = cols.has("preview") ? "preview" : "NULL AS preview";
      const whereSql = cols.has("archived") ? "WHERE archived IS NULL OR archived = 0" : "";
      const limitSql = unbounded ? "" : "LIMIT 121";
      const rows = db
        .prepare(
          `SELECT id, title, ${selectName}, cwd, ${selectUpdatedMs} AS updated_ts, updated_at,
                  ${selectModel}, ${selectFirstUser}, ${selectPreview}
           FROM threads
           ${whereSql}
           ORDER BY updated_at DESC
           ${limitSql}`,
        )
        .all() as Array<Record<string, unknown>>;

      if (!unbounded && rows.length > 120) {
        truncated = true;
        rows.length = 120;
      }

      for (const row of rows) {
        const id = typeof row.id === "string" ? row.id.trim() : "";
        if (!id || archivedIds.has(id)) continue;
        const idxMeta = indexNames.get(id);
        const explicitTitle =
          idxMeta?.title ||
          (typeof row.name === "string" && row.name.trim()) ||
          (typeof row.title === "string" && row.title.trim()) ||
          "";
        const firstPrompt = normalizePreviewText(row.first_user_message, 1_600);
        const preview = normalizePreviewText(row.preview, 1_600);
        const titleFromContent = !explicitTitle && Boolean(firstPrompt || preview);
        const title = normalizeTitle(
          explicitTitle || firstPrompt || preview,
          `Codex ${id.slice(0, 8)}`,
        );
        const updatedAt = Math.max(
          toTimestampMs(row.updated_ts),
          toTimestampMs(row.updated_at),
          idxMeta?.updatedAt ?? 0,
        );
        const cwd = typeof row.cwd === "string" ? stripWindowsVerbatimPrefix(row.cwd) : "";
        const model =
          typeof row.model === "string" && row.model.trim() ? row.model.trim() : undefined;
        byId.set(id, {
          harnessId: "codex",
          nativeSessionId: id,
          title,
          cwd,
          updatedAt,
          active: false,
          ...(model ? { model } : {}),
          ...(firstPrompt ? { firstPrompt } : {}),
          ...(preview ? { lastReplyPreview: preview } : {}),
          ...(titleFromContent ? { titleFromContent: true } : {}),
          source: basename(stateDbPath),
        });
      }
    } catch (err) {
      readError = err instanceof Error ? err.message : String(err);
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close error.
      }
    }
  }

  for (const [id, info] of indexNames.entries()) {
    if (byId.has(id) || archivedIds.has(id)) continue;
    byId.set(id, {
      harnessId: "codex",
      nativeSessionId: id,
      title: info.title,
      cwd: "",
      updatedAt: info.updatedAt,
      active: false,
      source: "session_index.jsonl",
    });
  }

  return {
    sessions: [...byId.values()],
    truncated,
    archivedIds: [...archivedIds],
    ...(readError ? { readError } : {}),
  };
}

function discoverDshSessions(userHome: string, unbounded: boolean): SourceDiscoveryResult {
  const storagesDir = join(userHome, ".dsh", "storages");
  const workspacePath = join(storagesDir, "workspace.json");
  const perSessDir = join(storagesDir, "session_projcache", "sessions");
  const legacyCachePath = join(storagesDir, "session_projcache.json");

  const workspaceSessionCwd = new Map<string, string>();
  const archivedSet = new Set<string>();
  let readError: string | undefined;
  let truncated = false;

  if (existsSync(workspacePath)) {
    try {
      const ws = JSON.parse(readFileSync(workspacePath, "utf8")) as {
        global?: { archivedSessionIds?: string[] };
        tables?: {
          workspaces?: Record<string, { path?: string; sessionIds?: string[] }>;
        };
      };
      for (const rawArchived of ws.global?.archivedSessionIds ?? []) {
        const clean = rawArchived.trim();
        if (clean) {
          archivedSet.add(clean);
          archivedSet.add(clean.replace(/^session-/, ""));
        }
      }
      for (const entry of Object.values(ws.tables?.workspaces ?? {})) {
        const wsPath = typeof entry.path === "string" ? entry.path : "";
        for (const rawId of entry.sessionIds ?? []) {
          const exactId = rawId.trim();
          if (exactId) workspaceSessionCwd.set(exactId, wsPath);
        }
      }
    } catch (err) {
      readError = err instanceof Error ? err.message : String(err);
    }
  }

  const byId = new Map<string, NativeHarnessSessionSummary>();

  if (existsSync(legacyCachePath)) {
    try {
      const raw = JSON.parse(readFileSync(legacyCachePath, "utf8")) as {
        tables?: {
          sessions?: Record<
            string,
            {
              identity?: { cwd?: string; createdAt?: number };
              rows?: { title?: { val?: string } };
            }
          >;
        };
      };
      for (const [k, rec] of Object.entries(raw.tables?.sessions ?? {})) {
        const id = k.trim();
        const stripped = id.replace(/^session-/, "");
        if (!id || archivedSet.has(id) || archivedSet.has(stripped)) continue;
        if (
          workspaceSessionCwd.size > 0 &&
          !workspaceSessionCwd.has(id) &&
          !workspaceSessionCwd.has(stripped)
        ) {
          continue;
        }
        const canonicalId = workspaceSessionCwd.has(id)
          ? id
          : workspaceSessionCwd.has(stripped)
            ? stripped
            : id;
        byId.set(canonicalId, {
          harnessId: "dsh",
          nativeSessionId: canonicalId,
          title: normalizeTitle(rec.rows?.title?.val, `DSH ${stripped.slice(0, 8)}`),
          cwd: rec.identity?.cwd || workspaceSessionCwd.get(canonicalId) || "",
          updatedAt: toTimestampMs(rec.identity?.createdAt),
          active: false,
          source: "session_projcache.json",
        });
      }
    } catch {
      // Ignore unreadable legacy cache.
    }
  }

  if (existsSync(perSessDir)) {
    try {
      const allCacheIds = readdirSync(perSessDir)
        .filter((f) => f.endsWith(".json"))
        .map((f) => f.replace(/\.json$/, ""));
      const targetIds =
        workspaceSessionCwd.size > 0
          ? [...workspaceSessionCwd.keys()]
          : unbounded
            ? allCacheIds
            : allCacheIds.slice(0, 120);
      if (workspaceSessionCwd.size === 0 && !unbounded && allCacheIds.length > 120) {
        truncated = true;
      }

      for (const id of targetIds) {
        const stripped = id.replace(/^session-/, "");
        if (!id || archivedSet.has(id) || archivedSet.has(stripped)) continue;
        const exactFilePath = join(perSessDir, `${id}.json`);
        const altFilePath = id.startsWith("session-")
          ? join(perSessDir, `${stripped}.json`)
          : join(perSessDir, `session-${id}.json`);
        const filePath = existsSync(exactFilePath)
          ? exactFilePath
          : existsSync(altFilePath)
            ? altFilePath
            : undefined;
        let title = byId.get(id)?.title || `DSH ${stripped.slice(0, 8)}`;
        let titleFromContent = false;
        let firstPrompt: string | undefined;
        let cwd = workspaceSessionCwd.get(id) || byId.get(id)?.cwd || "";
        let updatedAt = byId.get(id)?.updatedAt || 0;
        let model = byId.get(id)?.model;
        if (filePath) {
          try {
            const st = statSync(filePath);
            updatedAt = Math.max(updatedAt, Math.floor(st.mtimeMs));
            const parsed = JSON.parse(readFileSync(filePath, "utf8")) as {
              title?: string;
              cwd?: string;
              updated_at?: string | number;
              record?: {
                identity?: { cwd?: string; createdAt?: number };
                rows?: {
                  title?: { val?: string | null };
                  titleSnapshot?: { val?: string | null };
                  goal?: { val?: string | null };
                  sessionListMetadata?: { val?: { lastPromptAt?: number | null } };
                  modelSelection?: {
                    val?: { lastUsed?: { provider?: string; model?: string } | null };
                  };
                };
              };
            };
            const rec = parsed.record;
            if (rec?.identity?.cwd) cwd = rec.identity.cwd;
            else if (parsed.cwd) cwd = parsed.cwd;
            if (rec?.identity?.createdAt) {
              updatedAt = Math.max(updatedAt, toTimestampMs(rec.identity.createdAt));
            }
            if (rec?.rows?.sessionListMetadata?.val?.lastPromptAt) {
              updatedAt = Math.max(
                updatedAt,
                toTimestampMs(rec.rows.sessionListMetadata.val.lastPromptAt),
              );
            }
            if (parsed.updated_at) {
              updatedAt = Math.max(updatedAt, toTimestampMs(parsed.updated_at));
            }
            const explicitTitle =
              rec?.rows?.title?.val ||
              rec?.rows?.titleSnapshot?.val ||
              parsed.title;
            const goalText = normalizePreviewText(rec?.rows?.goal?.val, 1_600);
            if (goalText) firstPrompt = goalText;
            if (explicitTitle) {
              title = normalizeTitle(explicitTitle, title);
            } else if (goalText) {
              title = normalizeTitle(goalText, title);
              titleFromContent = true;
            }
            const lastModel = rec?.rows?.modelSelection?.val?.lastUsed;
            if (lastModel?.model) {
              model = lastModel.provider
                ? `${lastModel.provider}/${lastModel.model}`
                : lastModel.model;
            }
          } catch {
            // Keep metadata from workspace.json.
          }
        }
        byId.set(id, {
          harnessId: "dsh",
          nativeSessionId: id,
          title,
          cwd,
          updatedAt,
          active: false,
          ...(model ? { model } : {}),
          ...(firstPrompt ? { firstPrompt } : {}),
          ...(titleFromContent ? { titleFromContent: true } : {}),
          source: "workspace.json",
        });
      }
    } catch (err) {
      readError = readError ?? (err instanceof Error ? err.message : String(err));
    }
  }

  return {
    sessions: [...byId.values()],
    truncated,
    archivedIds: [...archivedSet],
    ...(readError ? { readError } : {}),
  };
}

function discoverZCodeSessions(userHome: string, unbounded: boolean): SourceDiscoveryResult {
  const dbPath = join(userHome, ".zcode", "cli", "db", "db.sqlite");
  if (!existsSync(dbPath)) return { sessions: [], truncated: false };
  const out: NativeHarnessSessionSummary[] = [];
  let readError: string | undefined;
  let truncated = false;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const cols = new Set(
      (db.prepare(`PRAGMA table_info(session)`).all() as Array<{ name?: string }>).map(
        (c) => c.name ?? "",
      ),
    );
    const sel = (name: string) => (cols.has(name) ? name : `NULL AS ${name}`);
    const whereParts: string[] = [];
    if (cols.has("time_deleted")) whereParts.push("time_deleted IS NULL");
    if (cols.has("time_archived")) whereParts.push("time_archived IS NULL");
    if (cols.has("parent_id")) whereParts.push("(parent_id IS NULL OR parent_id = '')");
    const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";
    const limitSql = unbounded ? "" : "LIMIT 101";
    const rows = db
      .prepare(
        `SELECT ${sel("id")}, ${sel("title")}, ${sel("directory")}, ${sel("path")},
                ${sel("owner_project_path")}, ${sel("time_updated")}, ${sel("time_created")}
         FROM session
         ${whereSql}
         ORDER BY time_updated DESC
         ${limitSql}`,
      )
      .all() as Array<Record<string, unknown>>;

    if (!unbounded && rows.length > 100) {
      truncated = true;
      rows.length = 100;
    }

    for (const row of rows) {
      const id = typeof row.id === "string" ? row.id.trim() : "";
      if (!id) continue;
      out.push({
        harnessId: "zcode",
        nativeSessionId: id,
        title: normalizeTitle(row.title, `ZCode ${id.slice(0, 8)}`),
        cwd:
          (typeof row.directory === "string" && row.directory.trim()) ||
          (typeof row.owner_project_path === "string" && row.owner_project_path.trim()) ||
          (typeof row.path === "string" && row.path.trim()) ||
          "",
        updatedAt: toTimestampMs(row.time_updated || row.time_created),
        active: false,
        source: "zcode/db.sqlite",
      });
    }
  } catch (err) {
    readError = err instanceof Error ? err.message : String(err);
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error.
    }
  }
  return { sessions: out, truncated, ...(readError ? { readError } : {}) };
}

function discoverKimiCodeSessions(
  userHome: string,
  env: NodeJS.ProcessEnv,
): SourceDiscoveryResult {
  const kimiHome = env.KIMI_CODE_HOME?.trim() || join(userHome, ".kimi-code");
  const indexPath = join(kimiHome, "session_index.jsonl");
  if (!existsSync(indexPath)) return { sessions: [], truncated: false };

  const byId = new Map<string, { cwd: string; sessionDir?: string; deleted?: boolean }>();
  try {
    for (const line of readFileSync(indexPath, "utf8").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const item = JSON.parse(trimmed) as {
          sessionId?: string;
          workDir?: string;
          sessionDir?: string;
          deleted?: boolean;
        };
        const id = item.sessionId?.trim();
        if (!id) continue;
        if (item.deleted) {
          byId.set(id, { cwd: "", deleted: true });
        } else {
          byId.set(id, {
            cwd: item.workDir?.trim() ?? "",
            sessionDir: item.sessionDir?.trim(),
            deleted: false,
          });
        }
      } catch {
        // Ignore malformed JSONL line.
      }
    }
  } catch (err) {
    return {
      sessions: [],
      truncated: false,
      readError: err instanceof Error ? err.message : String(err),
    };
  }

  const out: NativeHarnessSessionSummary[] = [];
  for (const [id, info] of byId.entries()) {
    if (info.deleted) continue;
    let updatedAt = 0;
    let title = `Kimi ${id.slice(0, 12)}`;
    if (info.sessionDir && existsSync(info.sessionDir)) {
      try {
        updatedAt = Math.floor(statSync(info.sessionDir).mtimeMs);
        const metaPath = join(info.sessionDir, "metadata.json");
        if (existsSync(metaPath)) {
          const meta = JSON.parse(readFileSync(metaPath, "utf8")) as { title?: string; name?: string };
          title = normalizeTitle(meta.title || meta.name, title);
        }
      } catch {
        // Keep fallback metadata.
      }
    }
    out.push({
      harnessId: "kimi-code",
      nativeSessionId: id,
      title,
      cwd: info.cwd,
      updatedAt,
      active: false,
      source: "kimi-code/session_index.jsonl",
    });
  }
  return { sessions: out, truncated: false };
}

function discoverHermesSessions(
  userHome: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  unbounded: boolean,
): SourceDiscoveryResult {
  const hermesRoot = resolveHermesConfigRoot(userHome, env, platform);
  const candidateDbs: string[] = [join(hermesRoot, "state.db")];
  const profilesDir = join(hermesRoot, "profiles");
  if (existsSync(profilesDir)) {
    try {
      for (const entry of readdirSync(profilesDir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          candidateDbs.push(join(profilesDir, entry.name, "state.db"));
        }
      }
    } catch {
      // Ignore unreadable profiles directory.
    }
  }

  const byId = new Map<string, NativeHarnessSessionSummary>();
  let readError: string | undefined;
  let truncated = false;

  for (const dbPath of candidateDbs) {
    if (!existsSync(dbPath)) continue;
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const hasTable = db
        .prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='sessions'`)
        .get();
      if (!hasTable) continue;
      const cols = new Set(
        (db.prepare(`PRAGMA table_info(sessions)`).all() as Array<{ name?: string }>).map(
          (c) => c.name ?? "",
        ),
      );
      const idCol = cols.has("session_id") ? "session_id" : cols.has("id") ? "id" : undefined;
      if (!idCol) continue;
      const titleCol = cols.has("title") ? "title" : "NULL AS title";
      const displayNameCol = cols.has("display_name") ? "display_name" : "NULL AS display_name";
      const cwdCol = cols.has("cwd") ? "cwd" : "NULL AS cwd";
      const modelCol = cols.has("model") ? "model" : "NULL AS model";
      const msgCountCol = cols.has("message_count") ? "message_count" : "NULL AS message_count";
      const tsExpr = cols.has("last_activity_at")
        ? "COALESCE(last_activity_at, started_at, 0)"
        : cols.has("updated_at")
          ? "COALESCE(updated_at, 0)"
          : cols.has("started_at")
            ? "COALESCE(started_at, 0)"
            : "0";
      const whereParts: string[] = [];
      if (cols.has("archived")) whereParts.push("(archived IS NULL OR archived = 0)");
      if (cols.has("hidden")) whereParts.push("(hidden IS NULL OR hidden = 0)");
      if (cols.has("parent_session_id")) {
        whereParts.push("(parent_session_id IS NULL OR parent_session_id = '')");
      }
      const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";
      const limitSql = unbounded ? "" : "LIMIT 61";
      const rows = db
        .prepare(
          `SELECT ${idCol} AS id, ${titleCol}, ${displayNameCol}, ${cwdCol}, ${modelCol},
                  ${msgCountCol}, ${tsExpr} AS ts
           FROM sessions
           ${whereSql}
           ORDER BY ts DESC, rowid DESC
           ${limitSql}`,
        )
        .all() as Array<Record<string, unknown>>;

      if (!unbounded && rows.length > 60) {
        truncated = true;
        rows.length = 60;
      }

      for (const row of rows) {
        const id = typeof row.id === "string" ? row.id.trim() : "";
        if (!id || byId.has(id)) continue;
        const model = typeof row.model === "string" && row.model.trim() ? row.model.trim() : undefined;
        const turnCount = normalizeOptionalPositiveInt(row.message_count);
        byId.set(id, {
          harnessId: "hermes",
          nativeSessionId: id,
          title: normalizeTitle(row.display_name || row.title, `Hermes ${id.slice(0, 8)}`),
          cwd: typeof row.cwd === "string" ? row.cwd : "",
          updatedAt: toTimestampMs(row.ts),
          active: false,
          ...(model ? { model } : {}),
          ...(turnCount !== undefined ? { turnCount } : {}),
          source: "hermes/state.db",
        });
      }
    } catch (err) {
      readError = readError ?? (err instanceof Error ? err.message : String(err));
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close error.
      }
    }
  }
  return { sessions: [...byId.values()], truncated, ...(readError ? { readError } : {}) };
}

function discoverClaudeSessions(
  userHome: string,
  env: NodeJS.ProcessEnv,
): SourceDiscoveryResult {
  const claudeDir = env.CLAUDE_CONFIG_DIR?.trim() || join(userHome, ".claude");
  const projectsDir = join(claudeDir, "projects");
  if (!existsSync(projectsDir)) return { sessions: [], truncated: false };

  const out: NativeHarnessSessionSummary[] = [];
  try {
    for (const proj of readdirSync(projectsDir, { withFileTypes: true })) {
      if (!proj.isDirectory()) continue;
      const projPath = join(projectsDir, proj.name);
      for (const entry of readdirSync(projPath, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
        const full = join(projPath, entry.name);
        const fallbackId = entry.name.replace(/\.jsonl$/, "");
        try {
          const st = statSync(full);
          const head = readFileSync(full, "utf8").slice(0, 4096);
          let id = fallbackId;
          let cwd = "";
          let title = `Claude ${fallbackId.slice(0, 8)}`;
          let titleFromContent = false;
          let firstPrompt: string | undefined;
          for (const line of head.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
              const obj = JSON.parse(trimmed) as {
                sessionId?: string;
                cwd?: string;
                title?: string;
                summary?: string;
                message?: { role?: string; content?: unknown };
              };
              if (obj.sessionId) id = obj.sessionId;
              if (obj.cwd && !cwd) cwd = obj.cwd;
              if (typeof obj.title === "string" && obj.title.trim()) {
                title = normalizeTitle(obj.title, title);
                titleFromContent = false;
              } else if (typeof obj.summary === "string" && obj.summary.trim()) {
                title = normalizeTitle(obj.summary, title);
                titleFromContent = true;
              } else if (typeof obj.message?.content === "string" && obj.message.content.trim()) {
                if (!firstPrompt) {
                  firstPrompt = normalizePreviewText(obj.message.content, 1_600);
                }
                if (title.startsWith("Claude ")) {
                  title = normalizeTitle(obj.message.content, title);
                  titleFromContent = true;
                }
              }
            } catch {
              // Ignore malformed line.
            }
          }
          out.push({
            harnessId: "claude",
            nativeSessionId: id,
            title,
            cwd,
            updatedAt: Math.floor(st.mtimeMs),
            active: false,
            ...(firstPrompt ? { firstPrompt } : {}),
            ...(titleFromContent ? { titleFromContent: true } : {}),
            source: "claude/projects",
          });
        } catch {
          // Ignore unreadable session file.
        }
      }
    }
  } catch (err) {
    return {
      sessions: [],
      truncated: false,
      readError: err instanceof Error ? err.message : String(err),
    };
  }
  return { sessions: out, truncated: false };
}

function discoverOpenCodeSessions(
  userHome: string,
  env: NodeJS.ProcessEnv,
): SourceDiscoveryResult {
  const xdgData = env.XDG_DATA_HOME?.trim() || join(userHome, ".local", "share");
  const sessDir = join(xdgData, "opencode", "storage", "session");
  if (!existsSync(sessDir)) return { sessions: [], truncated: false };

  const out: NativeHarnessSessionSummary[] = [];
  let readError: string | undefined;
  const walk = (dir: string, depth: number) => {
    if (depth > 2) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      readError = readError ?? (err instanceof Error ? err.message : String(err));
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith(".json")) {
        try {
          const st = statSync(full);
          const parsed = JSON.parse(readFileSync(full, "utf8")) as {
            id?: string;
            title?: string;
            directory?: string;
            time?: { updated?: number };
          };
          const id = parsed.id?.trim() || entry.name.replace(/\.json$/, "");
          out.push({
            harnessId: "opencode",
            nativeSessionId: id,
            title: normalizeTitle(parsed.title, `OpenCode ${id.slice(0, 8)}`),
            cwd: parsed.directory ?? "",
            updatedAt: Math.max(toTimestampMs(parsed.time?.updated), Math.floor(st.mtimeMs)),
            active: false,
            source: "opencode/storage",
          });
        } catch {
          // Ignore malformed JSON.
        }
      }
    }
  };
  walk(sessDir, 0);
  return { sessions: out, truncated: false, ...(readError ? { readError } : {}) };
}

/**
 * Full read-only discovery returning per-host metadata (`count`, `truncated`, `readError?`)
 * and `archivedKeys` so callers (`GET /api/host/sessions`, `GET /api/groups/native-sessions`)
 * can distinguish true emptiness from read failures and enforce shared visibility projection
 * strictly BEFORE search/stats.
 */
export function discoverNativeHarnessSessionsDetailed(
  opts: DiscoverNativeSessionsOptions = {},
): DiscoverNativeSessionsDetailedResult {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const userHome = resolveUserHome(env, opts.userHomeDir);
  const filterHarness = opts.harnessId?.trim().toLowerCase();
  const query = opts.query?.trim().toLowerCase();
  const unbounded = opts.unbounded === true;
  const limit = unbounded ? Number.MAX_SAFE_INTEGER : Math.max(1, Math.min(600, opts.limit ?? 240));

  const activeMap = new Map<string, { projectId?: string; cwd?: string; updatedAt: number }>();
  for (const ctx of opts.activeHostContexts ?? []) {
    if (!ctx.conversationId) continue;
    const normH = ctx.harnessId.toLowerCase() === "agy" ? "antigravity" : ctx.harnessId.toLowerCase();
    activeMap.set(`${normH}:${ctx.conversationId}`, {
      projectId: ctx.projectId,
      cwd: ctx.cwd,
      updatedAt: ctx.updatedAt,
    });
  }

  const all: NativeHarnessSessionSummary[] = [];
  const hostMeta: Record<string, HostSessionsHostMeta> = {};
  const archivedKeys = new Set<string>();
  const shouldScan = (id: string) => !filterHarness || filterHarness === id;

  const collect = (id: string, res: SourceDiscoveryResult) => {
    all.push(...res.sessions);
    for (const archId of res.archivedIds ?? []) {
      archivedKeys.add(`${id}:${archId}`);
    }
    hostMeta[id] = {
      count: res.sessions.length,
      truncated: res.truncated,
      ...(res.readError ? { readError: res.readError.slice(0, 512) } : {}),
    };
  };

  if (opts.includeKettu && shouldScan("kettu")) {
    collect("kettu", discoverKettuSessions(userHome, env, platform));
  }
  if (shouldScan("antigravity")) {
    collect("antigravity", discoverAntigravitySessions(userHome, activeMap, unbounded));
  }
  if (shouldScan("codex")) {
    collect("codex", discoverCodexSessions(userHome, env, unbounded));
  }
  if (shouldScan("dsh")) {
    collect("dsh", discoverDshSessions(userHome, unbounded));
  }
  if (shouldScan("zcode")) {
    collect("zcode", discoverZCodeSessions(userHome, unbounded));
  }
  if (shouldScan("kimi-code")) {
    collect("kimi-code", discoverKimiCodeSessions(userHome, env));
  }
  if (shouldScan("hermes")) {
    collect("hermes", discoverHermesSessions(userHome, env, platform, unbounded));
  }
  if (shouldScan("claude")) {
    collect("claude", discoverClaudeSessions(userHome, env));
  }
  if (shouldScan("opencode")) {
    collect("opencode", discoverOpenCodeSessions(userHome, env));
  }

  // Apply visibility projection strictly BEFORE `query` search so redacted content cannot be searched.
  const projected = applySessionVisibilityProjection(all, opts.visibility, (item) => ({
    hostOrHarness: item.harnessId,
    sessionId: item.nativeSessionId,
  }));

  const filtered = query
    ? projected.filter(
        (s) =>
          s.title.toLowerCase().includes(query) ||
          s.nativeSessionId.toLowerCase().includes(query) ||
          s.cwd.toLowerCase().includes(query) ||
          s.harnessId.toLowerCase().includes(query) ||
          (s.projectName?.toLowerCase().includes(query) ?? false) ||
          (s.model?.toLowerCase().includes(query) ?? false),
      )
    : projected;

  const byUpdatedDesc = (a: NativeHarnessSessionSummary, b: NativeHarnessSessionSummary) =>
    Number(b.active) - Number(a.active) || b.updatedAt - a.updatedAt;

  if (unbounded || filterHarness || filtered.length <= limit) {
    filtered.sort(byUpdatedDesc);
    const sliced = unbounded ? filtered : filtered.slice(0, limit);
    if (!unbounded && filtered.length > limit && filterHarness && hostMeta[filterHarness]) {
      hostMeta[filterHarness] = { ...hostMeta[filterHarness], truncated: true };
    }
    return { sessions: sliced, hostMeta, archivedKeys };
  }

  // Round-robin fair share across installed harnesses when bounded (e.g. legacy `plexus-group` default).
  const buckets = new Map<string, NativeHarnessSessionSummary[]>();
  for (const item of filtered) {
    const arr = buckets.get(item.harnessId) ?? [];
    arr.push(item);
    buckets.set(item.harnessId, arr);
  }
  for (const arr of buckets.values()) {
    arr.sort(byUpdatedDesc);
  }
  const bucketLists = [...buckets.values()];
  const selected: NativeHarnessSessionSummary[] = [];
  let depth = 0;
  while (selected.length < limit) {
    let addedAtDepth = false;
    for (const list of bucketLists) {
      if (depth < list.length) {
        selected.push(list[depth]!);
        addedAtDepth = true;
        if (selected.length >= limit) break;
      }
    }
    if (!addedAtDepth) break;
    depth += 1;
  }
  for (const [hid, list] of buckets.entries()) {
    if (list.length > depth && hostMeta[hid]) {
      hostMeta[hid] = { ...hostMeta[hid], truncated: true };
    }
  }
  selected.sort(byUpdatedDesc);
  return { sessions: selected, hostMeta, archivedKeys };
}

/**
 * Strictly read-only, zero-side-effect discovery of native user sessions across all
 * installed Agent Harnesses so `plexus-group` can select authentic native sessions without
 * ever creating Plexus-managed hosted sessions.
 */
export function discoverNativeHarnessSessions(
  opts: DiscoverNativeSessionsOptions = {},
): NativeHarnessSessionSummary[] {
  return discoverNativeHarnessSessionsDetailed(opts).sessions;
}

function extractTextFromJsonPayload(rawJson: unknown, preferredKeys: readonly string[]): string | undefined {
  if (typeof rawJson !== "string" || !rawJson.trim()) return undefined;
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    for (const key of preferredKeys) {
      const val = parsed[key];
      if (typeof val === "string" && val.trim()) {
        return normalizePreviewText(val, 2_400);
      }
      if (Array.isArray(val)) {
        const joined = val
          .map((part) => {
            if (typeof part === "string") return part;
            if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
              return (part as { text: string }).text;
            }
            return "";
          })
          .filter(Boolean)
          .join("\n");
        if (joined.trim()) return normalizePreviewText(joined, 2_400);
      }
    }
  } catch {
    // Ignore non-JSON payloads.
  }
  return undefined;
}

/**
 * On-demand, strictly read-only, zero-side-effect single-session preview reader used by the
 * master-detail host session picker (`GET /api/host/sessions/preview`). Never modifies source files.
 */
export function readHostSessionPreview(opts: {
  hostKind: OwnerHostKind | string;
  sessionId: string;
  userHomeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): HostSessionPreviewResponse {
  const hostKind = normalizeOwnerHostKind(opts.hostKind) ?? "unknown";
  const sid = opts.sessionId.trim();
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const userHome = resolveUserHome(env, opts.userHomeDir);

  if (!sid) {
    return { hostKind, sessionId: sid, available: false, reason: "missing_session_id" };
  }

  if (hostKind === "kettu") {
    const stateDir = resolveKettuStateDir(userHome, env, platform);
    const metaHit = discoverKettuSessions(userHome, env, platform).sessions.find(
      (s) => s.nativeSessionId === sid,
    );
    let firstPrompt = metaHit?.firstPrompt;
    let lastReplyPreview = metaHit?.lastReplyPreview;
    let turnCount = metaHit?.turnCount;
    const threadsDbPath = join(stateDir, "threads.db");
    if (existsSync(threadsDbPath)) {
      let db: DatabaseSync | undefined;
      try {
        db = new DatabaseSync(threadsDbPath, { readOnly: true });
        const firstUserRow = db
          .prepare(
            `SELECT json FROM entries
             WHERE session_id = ? AND kind = 'user'
             ORDER BY pos ASC LIMIT 1`,
          )
          .get(sid) as { json?: string } | undefined;
        const lastAgentRow = db
          .prepare(
            `SELECT json FROM entries
             WHERE session_id = ? AND kind = 'agent'
             ORDER BY pos DESC LIMIT 1`,
          )
          .get(sid) as { json?: string } | undefined;
        const countRow = db
          .prepare(`SELECT COUNT(*) AS cnt FROM entries WHERE session_id = ? AND kind = 'user'`)
          .get(sid) as { cnt?: number } | undefined;

        const extractedFirst = extractTextFromJsonPayload(firstUserRow?.json, [
          "content",
          "text",
          "prompt",
        ]);
        const extractedLast = extractTextFromJsonPayload(lastAgentRow?.json, [
          "markdown",
          "content",
          "text",
        ]);
        if (extractedFirst) firstPrompt = extractedFirst;
        if (extractedLast) lastReplyPreview = extractedLast;
        if (typeof countRow?.cnt === "number" && Number.isFinite(countRow.cnt)) {
          turnCount = Math.max(0, Math.floor(countRow.cnt));
        }
      } catch {
        // Keep metadata from sessions.json if threads.db is busy/unavailable.
      } finally {
        try {
          db?.close();
        } catch {
          // Ignore close error.
        }
      }
    }
    const available = Boolean(metaHit || firstPrompt || lastReplyPreview || turnCount !== undefined);
    return {
      hostKind: "kettu",
      sessionId: sid,
      ...(metaHit?.title ? { title: metaHit.title } : {}),
      ...(metaHit?.cwd ? { cwd: metaHit.cwd } : {}),
      ...(metaHit?.projectName ? { projectName: metaHit.projectName } : {}),
      ...(metaHit?.model ? { model: metaHit.model } : {}),
      ...(turnCount !== undefined ? { turnCount } : {}),
      ...(firstPrompt ? { firstPrompt } : {}),
      ...(lastReplyPreview ? { lastReplyPreview } : {}),
      source: existsSync(threadsDbPath) ? "kettu/threads.db" : "kettu/sessions.json",
      available,
      ...(!available ? { reason: "not_found" } : {}),
    };
  }

  if (hostKind === "claude") {
    const claudeDir = env.CLAUDE_CONFIG_DIR?.trim() || join(userHome, ".claude");
    const projectsDir = join(claudeDir, "projects");
    if (existsSync(projectsDir)) {
      try {
        for (const proj of readdirSync(projectsDir, { withFileTypes: true })) {
          if (!proj.isDirectory()) continue;
          const candidate = join(projectsDir, proj.name, `${sid}.jsonl`);
          if (!existsSync(candidate)) continue;
          const lines = readFileSync(candidate, "utf8").split(/\r?\n/);
          let firstPrompt: string | undefined;
          let lastReplyPreview: string | undefined;
          let turnCount = 0;
          let cwd: string | undefined;
          let title: string | undefined;
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
              const obj = JSON.parse(trimmed) as {
                type?: string;
                cwd?: string;
                summary?: string;
                title?: string;
                message?: { role?: string; content?: unknown };
              };
              if (obj.cwd && !cwd) cwd = obj.cwd;
              if (obj.title && !title) title = normalizeTitle(obj.title, "");
              else if (obj.summary && !title) title = normalizeTitle(obj.summary, "");
              const role = obj.message?.role ?? obj.type;
              const rawContent = obj.message?.content;
              const text =
                typeof rawContent === "string"
                  ? rawContent
                  : Array.isArray(rawContent)
                    ? rawContent
                        .map((p) =>
                          p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string"
                            ? (p as { text: string }).text
                            : "",
                        )
                        .filter(Boolean)
                        .join("\n")
                    : "";
              if (role === "user" && text.trim()) {
                turnCount += 1;
                if (!firstPrompt) firstPrompt = normalizePreviewText(text, 2_400);
              } else if (role === "assistant" && text.trim()) {
                lastReplyPreview = normalizePreviewText(text, 2_400);
              }
            } catch {
              // Skip malformed JSONL line.
            }
          }
          return {
            hostKind: "claude",
            sessionId: sid,
            ...(title ? { title } : {}),
            ...(cwd ? { cwd } : {}),
            ...(turnCount > 0 ? { turnCount } : {}),
            ...(firstPrompt ? { firstPrompt } : {}),
            ...(lastReplyPreview ? { lastReplyPreview } : {}),
            source: "claude/projects",
            available: true,
          };
        }
      } catch {
        // Fall through to generic lookup.
      }
    }
  }

  // Generic read-only metadata lookup for Antigravity, Codex, DSH, ZCode, Hermes, Kimi Code, OpenCode.
  const detailed = discoverNativeHarnessSessionsDetailed({
    harnessId: hostKind,
    unbounded: true,
    includeKettu: false,
    userHomeDir: userHome,
    env,
    platform,
  });
  const hit = detailed.sessions.find((s) => s.nativeSessionId === sid);
  if (!hit) {
    return { hostKind, sessionId: sid, available: false, reason: "not_found" };
  }
  return {
    hostKind,
    sessionId: sid,
    title: hit.title,
    ...(hit.cwd ? { cwd: hit.cwd } : {}),
    ...(hit.projectName ? { projectName: hit.projectName } : {}),
    ...(hit.model ? { model: hit.model } : {}),
    ...(hit.turnCount !== undefined ? { turnCount: hit.turnCount } : {}),
    ...(hit.firstPrompt ? { firstPrompt: hit.firstPrompt } : {}),
    ...(hit.lastReplyPreview ? { lastReplyPreview: hit.lastReplyPreview } : {}),
    source: hit.source,
    available: true,
  };
}

/**
 * Helper to apply visibility projection to aggregated `HostSessionDescriptor` lists
 * (sharing the exact same redaction boundary as native discovery).
 */
export function applyHostDescriptorVisibilityProjection(
  items: readonly HostSessionDescriptor[],
  visibility: SessionVisibilityContext | undefined,
): HostSessionDescriptor[] {
  return applySessionVisibilityProjection(items, visibility, (item) => ({
    hostOrHarness: item.hostKind,
    sessionId: item.sessionId,
  }));
}
