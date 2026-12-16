import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { NativeHarnessSessionSummary } from "@plexus/protocol";

export interface DiscoverNativeSessionsOptions {
  harnessId?: string;
  query?: string;
  limit?: number;
  userHomeDir?: string;
  env?: NodeJS.ProcessEnv;
  activeHostContexts?: ReadonlyArray<{
    harnessId: string;
    conversationId?: string;
    projectId?: string;
    cwd?: string;
    updatedAt: number;
  }>;
}

function resolveUserHome(env: NodeJS.ProcessEnv = process.env, explicitHome?: string): string {
  return (
    explicitHome?.trim() ||
    env.USERPROFILE?.trim() ||
    env.HOME?.trim() ||
    homedir()
  );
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
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

function discoverAntigravitySessions(
  userHome: string,
  activeMap: ReadonlyMap<string, { projectId?: string; cwd?: string; updatedAt: number }>,
): NativeHarnessSessionSummary[] {
  const byId = new Map<string, NativeHarnessSessionSummary>();
  const dbPath = join(userHome, ".gemini", "antigravity", "conversation_summaries.db");

  if (existsSync(dbPath)) {
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const rows = db
        .prepare(
          `SELECT conversation_id, title, preview, last_modified_time, workspace_uris,
                  status, project_id, parent_conversation_id, killed
           FROM conversation_summaries
           WHERE (parent_conversation_id IS NULL OR parent_conversation_id = '')
             AND (killed IS NULL OR killed = 0)
           ORDER BY last_modified_time DESC
           LIMIT 120`,
        )
        .all() as Array<Record<string, unknown>>;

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
        byId.set(id, {
          harnessId: "antigravity",
          nativeSessionId: id,
          title: normalizeTitle(row.title || row.preview, `Antigravity ${id.slice(0, 8)}`),
          cwd: cwd || hostCtx?.cwd || "",
          updatedAt: Math.max(toTimestampMs(row.last_modified_time), hostCtx?.updatedAt ?? 0),
          active: statusStr.includes("RUNNING") || Boolean(hostCtx),
          ...(projectId ? { projectId } : {}),
          source: "conversation_summaries.db",
        });
      }
    } catch {
      // Ignore locked or unavailable DB cleanly.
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

  return [...byId.values()];
}

function discoverCodexSessions(
  userHome: string,
  env: NodeJS.ProcessEnv,
): NativeHarnessSessionSummary[] {
  const codexHome = env.CODEX_HOME?.trim() || join(userHome, ".codex");
  const byId = new Map<string, NativeHarnessSessionSummary>();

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

  // Pick highest numbered state_*.sqlite (e.g. state_5.sqlite).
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
      const selectName = cols.has("name") ? "name" : "NULL AS name";
      const selectModel = cols.has("model") ? "model" : "NULL AS model";
      const selectUpdatedMs = cols.has("updated_at_ms") ? "updated_at_ms" : "updated_at";
      const rows = db
        .prepare(
          `SELECT id, title, ${selectName}, cwd, ${selectUpdatedMs} AS updated_ts, updated_at, archived, ${selectModel}
           FROM threads
           WHERE archived IS NULL OR archived = 0
           ORDER BY updated_at DESC
           LIMIT 120`,
        )
        .all() as Array<Record<string, unknown>>;

      for (const row of rows) {
        const id = typeof row.id === "string" ? row.id.trim() : "";
        if (!id) continue;
        const idxMeta = indexNames.get(id);
        const title = normalizeTitle(
          idxMeta?.title || row.name || row.title,
          `Codex ${id.slice(0, 8)}`,
        );
        const updatedAt = Math.max(
          toTimestampMs(row.updated_ts),
          toTimestampMs(row.updated_at),
          idxMeta?.updatedAt ?? 0,
        );
        const cwd = typeof row.cwd === "string" ? stripWindowsVerbatimPrefix(row.cwd) : "";
        const model = typeof row.model === "string" && row.model.trim() ? row.model.trim() : undefined;
        byId.set(id, {
          harnessId: "codex",
          nativeSessionId: id,
          title,
          cwd,
          updatedAt,
          active: false,
          ...(model ? { model } : {}),
          source: basename(stateDbPath),
        });
      }
    } catch {
      // Ignore locked DB.
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close error.
      }
    }
  }

  for (const [id, info] of indexNames.entries()) {
    if (byId.has(id)) continue;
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

  return [...byId.values()];
}

function discoverDshSessions(userHome: string): NativeHarnessSessionSummary[] {
  const storagesDir = join(userHome, ".dsh", "storages");
  const workspacePath = join(storagesDir, "workspace.json");
  const perSessDir = join(storagesDir, "session_projcache", "sessions");
  const legacyCachePath = join(storagesDir, "session_projcache.json");

  const workspaceSessionCwd = new Map<string, string>();
  const archivedSet = new Set<string>();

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
    } catch {
      // Ignore malformed workspace.json.
    }
  }

  const byId = new Map<string, NativeHarnessSessionSummary>();

  // 1) Read Cordis v3 session_projcache.json if present.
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

  // 2) Read per-session projcache files for workspace-attached native DSH sessions (or recent cache files).
  if (existsSync(perSessDir)) {
    try {
      const targetIds =
        workspaceSessionCwd.size > 0
          ? [...workspaceSessionCwd.keys()]
          : readdirSync(perSessDir)
              .filter((f) => f.endsWith(".json"))
              .map((f) => f.replace(/\.json$/, ""))
              .slice(0, 120);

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
            const rawTitle =
              rec?.rows?.title?.val ||
              rec?.rows?.titleSnapshot?.val ||
              rec?.rows?.goal?.val ||
              parsed.title;
            if (rawTitle) title = normalizeTitle(rawTitle, title);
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
          source: "workspace.json",
        });
      }
    } catch {
      // Ignore enumeration errors.
    }
  }

  return [...byId.values()];
}

function discoverZCodeSessions(userHome: string): NativeHarnessSessionSummary[] {
  const dbPath = join(userHome, ".zcode", "cli", "db", "db.sqlite");
  if (!existsSync(dbPath)) return [];
  const out: NativeHarnessSessionSummary[] = [];
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(
        `SELECT id, title, directory, path, time_updated, time_created
         FROM session
         WHERE time_deleted IS NULL
           AND time_archived IS NULL
           AND (parent_id IS NULL OR parent_id = '')
         ORDER BY time_updated DESC
         LIMIT 100`,
      )
      .all() as Array<Record<string, unknown>>;

    for (const row of rows) {
      const id = typeof row.id === "string" ? row.id.trim() : "";
      if (!id) continue;
      out.push({
        harnessId: "zcode",
        nativeSessionId: id,
        title: normalizeTitle(row.title, `ZCode ${id.slice(0, 8)}`),
        cwd:
          (typeof row.directory === "string" && row.directory.trim()) ||
          (typeof row.path === "string" && row.path.trim()) ||
          "",
        updatedAt: toTimestampMs(row.time_updated || row.time_created),
        active: false,
        source: "zcode/db.sqlite",
      });
    }
  } catch {
    // Ignore locked or incompatible DB.
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error.
    }
  }
  return out;
}

function discoverKimiCodeSessions(
  userHome: string,
  env: NodeJS.ProcessEnv,
): NativeHarnessSessionSummary[] {
  const kimiHome = env.KIMI_CODE_HOME?.trim() || join(userHome, ".kimi-code");
  const indexPath = join(kimiHome, "session_index.jsonl");
  if (!existsSync(indexPath)) return [];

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
  } catch {
    return [];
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
  return out;
}

function discoverHermesSessions(
  userHome: string,
  env: NodeJS.ProcessEnv,
): NativeHarnessSessionSummary[] {
  const hermesRoot = env.HERMES_HOME?.trim() || join(userHome, ".hermes");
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
      const cwdCol = cols.has("cwd") ? "cwd" : "NULL AS cwd";
      const tsCol = cols.has("updated_at")
        ? "updated_at"
        : cols.has("started_at")
          ? "started_at"
          : "0 AS updated_at";
      const rows = db
        .prepare(`SELECT ${idCol} AS id, ${titleCol}, ${cwdCol}, ${tsCol} AS ts FROM sessions ORDER BY rowid DESC LIMIT 60`)
        .all() as Array<Record<string, unknown>>;
      for (const row of rows) {
        const id = typeof row.id === "string" ? row.id.trim() : "";
        if (!id || byId.has(id)) continue;
        byId.set(id, {
          harnessId: "hermes",
          nativeSessionId: id,
          title: normalizeTitle(row.title, `Hermes ${id.slice(0, 8)}`),
          cwd: typeof row.cwd === "string" ? row.cwd : "",
          updatedAt: toTimestampMs(row.ts),
          active: false,
          source: "hermes/state.db",
        });
      }
    } catch {
      // Ignore locked or empty DB.
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close error.
      }
    }
  }
  return [...byId.values()];
}

function discoverClaudeSessions(
  userHome: string,
  env: NodeJS.ProcessEnv,
): NativeHarnessSessionSummary[] {
  const claudeDir = env.CLAUDE_CONFIG_DIR?.trim() || join(userHome, ".claude");
  const projectsDir = join(claudeDir, "projects");
  if (!existsSync(projectsDir)) return [];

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
          for (const line of head.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
              const obj = JSON.parse(trimmed) as {
                sessionId?: string;
                cwd?: string;
                summary?: string;
                message?: { content?: unknown };
              };
              if (obj.sessionId) id = obj.sessionId;
              if (obj.cwd && !cwd) cwd = obj.cwd;
              if (obj.summary) title = normalizeTitle(obj.summary, title);
              else if (typeof obj.message?.content === "string" && title.startsWith("Claude ")) {
                title = normalizeTitle(obj.message.content, title);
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
            source: "claude/projects",
          });
        } catch {
          // Ignore unreadable session file.
        }
      }
    }
  } catch {
    return [];
  }
  return out;
}

function discoverOpenCodeSessions(
  userHome: string,
  env: NodeJS.ProcessEnv,
): NativeHarnessSessionSummary[] {
  const xdgData = env.XDG_DATA_HOME?.trim() || join(userHome, ".local", "share");
  const sessDir = join(xdgData, "opencode", "storage", "session");
  if (!existsSync(sessDir)) return [];

  const out: NativeHarnessSessionSummary[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 2) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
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
  return out;
}

/**
 * Strictly read-only, zero-side-effect discovery of native user sessions across all
 * installed Agent Harnesses so `plexus-group` can select authentic native sessions without
 * ever creating Plexus-managed hosted sessions.
 */
export function discoverNativeHarnessSessions(
  opts: DiscoverNativeSessionsOptions = {},
): NativeHarnessSessionSummary[] {
  const env = opts.env ?? process.env;
  const userHome = resolveUserHome(env, opts.userHomeDir);
  const filterHarness = opts.harnessId?.trim().toLowerCase();
  const query = opts.query?.trim().toLowerCase();
  const limit = Math.max(1, Math.min(600, opts.limit ?? 240));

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
  const shouldScan = (id: string) => !filterHarness || filterHarness === id;

  if (shouldScan("antigravity")) all.push(...discoverAntigravitySessions(userHome, activeMap));
  if (shouldScan("codex")) all.push(...discoverCodexSessions(userHome, env));
  if (shouldScan("dsh")) all.push(...discoverDshSessions(userHome));
  if (shouldScan("zcode")) all.push(...discoverZCodeSessions(userHome));
  if (shouldScan("kimi-code")) all.push(...discoverKimiCodeSessions(userHome, env));
  if (shouldScan("hermes")) all.push(...discoverHermesSessions(userHome, env));
  if (shouldScan("claude")) all.push(...discoverClaudeSessions(userHome, env));
  if (shouldScan("opencode")) all.push(...discoverOpenCodeSessions(userHome, env));

  const filtered = query
    ? all.filter(
        (s) =>
          s.title.toLowerCase().includes(query) ||
          s.nativeSessionId.toLowerCase().includes(query) ||
          s.cwd.toLowerCase().includes(query) ||
          s.harnessId.toLowerCase().includes(query),
      )
    : all;

  const byUpdatedDesc = (a: NativeHarnessSessionSummary, b: NativeHarnessSessionSummary) =>
    Number(b.active) - Number(a.active) || b.updatedAt - a.updatedAt;

  if (filterHarness || filtered.length <= limit) {
    filtered.sort(byUpdatedDesc);
    return filtered.slice(0, limit);
  }

  // Round-robin fair share across installed harnesses so one high-volume harness never crowds out others.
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
  selected.sort(byUpdatedDesc);
  return selected;
}
