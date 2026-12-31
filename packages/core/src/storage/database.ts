import { existsSync, mkdirSync, statfsSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { runV017Migrations } from "./migrations-v017.js";

export interface DatabaseReclaimResult {
  readonly dbSizeBeforeBytes: number;
  readonly dbSizeAfterBytes: number;
  readonly walSizeBeforeBytes: number;
  readonly walSizeAfterBytes: number;
  readonly walFramesCheckpointed: number;
  readonly vacuumed: boolean;
}

export interface PlexusDatabaseOptions {
  /** Path to SQLite file or `:memory:` for ephemeral test databases. */
  dbPath: string;
}

const SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS dwf_run (
    run_id TEXT PRIMARY KEY,
    owner_host TEXT,
    owner_label TEXT,
    owner_version INTEGER NOT NULL DEFAULT 1,
    control_epoch INTEGER NOT NULL DEFAULT 0,
    parent_session_id TEXT,
    cwd TEXT,
    name TEXT,
    tool_call_id TEXT,
    script_text TEXT,
    script_hash TEXT,
    args_json TEXT,
    resumed_from TEXT,
    caps_max_concurrency INTEGER NOT NULL,
    spent_tokens INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    stop_reason TEXT,
    stop_source TEXT,
    superseded_by TEXT,
    failure_json TEXT,
    result_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS dwf_actor (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL REFERENCES dwf_run(run_id) ON DELETE CASCADE,
    site_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    name TEXT,
    persona_json TEXT,
    session_id TEXT,
    resolved_model TEXT,
    UNIQUE(run_id, site_id, ordinal)
  )`,
  `CREATE TABLE IF NOT EXISTS dwf_node (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL REFERENCES dwf_run(run_id) ON DELETE CASCADE,
    site_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    kind TEXT NOT NULL,
    actor_site_id TEXT,
    actor_ordinal INTEGER,
    actor_seq INTEGER,
    input_hash TEXT NOT NULL,
    status TEXT NOT NULL,
    result_json TEXT,
    error_json TEXT,
    stats_json TEXT,
    artifact_id TEXT,
    input_json TEXT,
    message_boundary INTEGER,
    created_at INTEGER,
    updated_at INTEGER,
    UNIQUE(run_id, site_id, ordinal)
  )`,
  `CREATE INDEX IF NOT EXISTS dwf_node_run_kind_idx ON dwf_node(run_id, kind, id)`,
  `CREATE INDEX IF NOT EXISTS dwf_node_run_actor_idx ON dwf_node(run_id, actor_site_id, actor_ordinal, actor_seq)`,
  `CREATE TABLE IF NOT EXISTS dwf_event (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL REFERENCES dwf_run(run_id) ON DELETE CASCADE,
    sequence INTEGER NOT NULL,
    type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    time_created INTEGER NOT NULL,
    UNIQUE(run_id, sequence)
  )`,
  `CREATE INDEX IF NOT EXISTS dwf_event_run_seq_idx ON dwf_event(run_id, sequence)`,
  `CREATE INDEX IF NOT EXISTS dwf_event_artifact_idx ON dwf_event(run_id, json_extract(payload_json, '$.artifactId'), sequence)`,
  `CREATE TABLE IF NOT EXISTS dwf_driver_session (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL REFERENCES dwf_run(run_id) ON DELETE CASCADE,
    site_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    session_id TEXT NOT NULL,
    harness_id TEXT NOT NULL,
    resolved_model TEXT,
    status TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(run_id, site_id, ordinal)
  )`,
  `CREATE TABLE IF NOT EXISTS plexus_bus_events (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    scope_type TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    sender_id TEXT,
    target_ids_json TEXT,
    payload_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS plexus_bus_scope_idx ON plexus_bus_events(scope_type, scope_id, sequence)`,
  `CREATE TABLE IF NOT EXISTS plexus_sessions (
    session_id TEXT PRIMARY KEY,
    harness_id TEXT NOT NULL,
    tier TEXT NOT NULL,
    mode TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    actor_name TEXT,
    native_session_id TEXT,
    resolved_model TEXT,
    status TEXT NOT NULL,
    workspace_id TEXT,
    cwd TEXT,
    metadata_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS plexus_messages (
    message_id TEXT PRIMARY KEY,
    scope_type TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    from_actor TEXT NOT NULL,
    to_actors_json TEXT NOT NULL,
    kind TEXT NOT NULL,
    content TEXT NOT NULL,
    qid TEXT,
    metadata_json TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS plexus_escalations (
    qid TEXT PRIMARY KEY,
    scope_type TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    actor_name TEXT,
    question TEXT NOT NULL,
    context TEXT,
    status TEXT NOT NULL,
    answer TEXT,
    asked_at INTEGER NOT NULL,
    answered_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS plexus_artifacts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope_type TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    artifact_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    kind TEXT NOT NULL,
    title TEXT,
    description TEXT,
    content_type TEXT,
    bytes INTEGER,
    uri TEXT,
    source_path TEXT,
    spec_json TEXT,
    primary_flag INTEGER NOT NULL DEFAULT 0,
    published_at INTEGER NOT NULL,
    UNIQUE(scope_type, scope_id, artifact_id, version)
  )`,
  `CREATE TABLE IF NOT EXISTS plexus_kanban_boards (
    board_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    cwd TEXT NOT NULL,
    read_only_orchestrator INTEGER NOT NULL DEFAULT 0,
    wip_limits_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS plexus_kanban_cards (
    card_id TEXT PRIMARY KEY,
    board_id TEXT NOT NULL REFERENCES plexus_kanban_boards(board_id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    column_name TEXT NOT NULL,
    priority INTEGER NOT NULL DEFAULT 0,
    assignee_actor TEXT,
    harness_id TEXT,
    model TEXT,
    blocked_by_json TEXT NOT NULL,
    workspace_mode TEXT NOT NULL DEFAULT 'inherit',
    workspace_id TEXT,
    result_summary TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS plexus_kanban_leases (
    card_id TEXT PRIMARY KEY REFERENCES plexus_kanban_cards(card_id) ON DELETE CASCADE,
    holder_id TEXT NOT NULL,
    session_id TEXT,
    acquired_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS plexus_team_runs (
    team_run_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    cwd TEXT NOT NULL,
    stage TEXT NOT NULL,
    spec_provider TEXT NOT NULL,
    spec_ref TEXT,
    gate_status_json TEXT NOT NULL,
    delegations_json TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS plexus_team_roles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    team_run_id TEXT NOT NULL REFERENCES plexus_team_runs(team_run_id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    actor_name TEXT NOT NULL,
    harness_id TEXT NOT NULL,
    model TEXT,
    session_id TEXT,
    UNIQUE(team_run_id, role, actor_name)
  )`,
  `CREATE TABLE IF NOT EXISTS plexus_workspaces (
    workspace_id TEXT PRIMARY KEY,
    mode TEXT NOT NULL,
    repo_root TEXT NOT NULL,
    worktree_path TEXT NOT NULL,
    branch_name TEXT,
    base_ref TEXT,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS plexus_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    topic TEXT NOT NULL,
    lane_key TEXT,
    dedupe_key TEXT,
    claim_token TEXT,
    delivery_epoch INTEGER NOT NULL DEFAULT 0,
    owner_host TEXT,
    owner_session_id TEXT,
    run_id TEXT,
    wake_id TEXT,
    dead_letter_reason TEXT,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    available_at INTEGER NOT NULL,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS plexus_outbox_ready_idx ON plexus_outbox(status, available_at, id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS plexus_outbox_dedupe_idx ON plexus_outbox(dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('pending', 'running')`,
  `CREATE TABLE IF NOT EXISTS plexus_daemon_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS plexus_interactions (
    interaction_id TEXT PRIMARY KEY,
    scope_id TEXT NOT NULL,
    source_kind TEXT NOT NULL,
    session_id TEXT NOT NULL,
    owner_host TEXT,
    parent_session_id TEXT,
    run_id TEXT,
    hole_site_id TEXT,
    actor_name TEXT,
    title TEXT NOT NULL,
    prompt TEXT NOT NULL,
    context_json TEXT,
    options_json TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    decision_json TEXT,
    responder_id TEXT,
    meta_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    resolved_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS plexus_interactions_status_idx ON plexus_interactions(status, scope_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS plexus_worker_jobs (
    job_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    harness_id TEXT NOT NULL,
    role TEXT,
    cwd TEXT NOT NULL,
    prompt TEXT NOT NULL,
    output_schema_json TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    worker_session_id TEXT,
    text TEXT,
    structured_result_json TEXT,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS plexus_worker_jobs_status_idx ON plexus_worker_jobs(harness_id, status, created_at)`,
  `CREATE TABLE IF NOT EXISTS plexus_pending_approvals (
    approval_id TEXT PRIMARY KEY,
    script_hash TEXT NOT NULL,
    owner_host TEXT,
    owner_label TEXT,
    parent_session_id TEXT,
    run_id TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    payload_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS plexus_workflow_run_settings (
    run_id TEXT PRIMARY KEY REFERENCES dwf_run(run_id) ON DELETE CASCADE,
    subagent_model TEXT,
    group_name TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS plexus_session_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    turn_index INTEGER,
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS plexus_session_events_session_seq_idx ON plexus_session_events(session_id, seq)`,
  `CREATE TABLE IF NOT EXISTS plexus_session_transcript_meta (
    session_id TEXT PRIMARY KEY,
    first_turn_seq INTEGER,
    max_turn_index INTEGER NOT NULL DEFAULT -1,
    pruned_at INTEGER,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS plexus_bridge_tasks (
    task_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    name TEXT,
    caller TEXT NOT NULL,
    parent_task_id TEXT,
    depth INTEGER NOT NULL DEFAULT 0,
    harness_id TEXT NOT NULL,
    model_ref TEXT,
    effort TEXT,
    tier TEXT NOT NULL,
    cwd TEXT NOT NULL,
    workspace_mode TEXT NOT NULL DEFAULT 'inherit',
    worktree_path TEXT,
    repo_root TEXT,
    base_commit TEXT,
    workspace_status TEXT,
    files_changed_json TEXT,
    diff_stat TEXT,
    status TEXT NOT NULL,
    stalled INTEGER NOT NULL DEFAULT 0,
    turns_completed INTEGER NOT NULL DEFAULT 0,
    queued_json TEXT NOT NULL DEFAULT '[]',
    last_result TEXT,
    last_error TEXT,
    timeout_ms INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS plexus_bridge_tasks_caller_idx ON plexus_bridge_tasks(caller, status, updated_at)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS plexus_bridge_tasks_caller_name_idx ON plexus_bridge_tasks(caller, name) WHERE name IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS plexus_bridge_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL REFERENCES plexus_bridge_tasks(task_id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    recipient TEXT NOT NULL,
    summary TEXT NOT NULL,
    body TEXT,
    turn INTEGER,
    ref_id TEXT,
    from_task_id TEXT,
    wakes_wait INTEGER NOT NULL DEFAULT 1,
    delivered_batch_id TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS plexus_bridge_events_recipient_idx ON plexus_bridge_events(recipient, seq)`,
  `CREATE INDEX IF NOT EXISTS plexus_bridge_events_task_idx ON plexus_bridge_events(task_id, seq)`,
  `CREATE TABLE IF NOT EXISTS plexus_bridge_cursors (
    caller TEXT NOT NULL,
    task_id TEXT NOT NULL,
    last_seq INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(caller, task_id)
  )`,
  `CREATE TABLE IF NOT EXISTS plexus_bridge_deliveries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    batch_id TEXT NOT NULL,
    caller TEXT NOT NULL,
    task_id TEXT NOT NULL,
    via TEXT NOT NULL,
    event_seqs_json TEXT NOT NULL,
    result_turns_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS plexus_bridge_deliveries_batch_idx ON plexus_bridge_deliveries(batch_id)`,
  `CREATE TABLE IF NOT EXISTS plexus_groups (
    group_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    cwd TEXT NOT NULL,
    board_id TEXT NOT NULL,
    paused INTEGER NOT NULL DEFAULT 0,
    next_seq INTEGER NOT NULL DEFAULT 1,
    channels_json TEXT NOT NULL DEFAULT '[]',
    loop_guard_json TEXT NOT NULL DEFAULT '{}',
    cooldown_until INTEGER,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS plexus_group_members (
    group_id TEXT NOT NULL REFERENCES plexus_groups(group_id) ON DELETE CASCADE,
    alias TEXT NOT NULL,
    harness_id TEXT NOT NULL,
    native_session_id TEXT NOT NULL,
    title TEXT,
    cwd TEXT,
    role TEXT,
    project_id TEXT,
    channels_json TEXT NOT NULL DEFAULT '["main"]',
    state TEXT NOT NULL DEFAULT 'waiting',
    last_read_seq INTEGER NOT NULL DEFAULT 0,
    last_post_seq INTEGER NOT NULL DEFAULT 0,
    joined_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(group_id, alias),
    UNIQUE(group_id, harness_id, native_session_id)
  )`,
  `CREATE INDEX IF NOT EXISTS plexus_group_members_native_idx ON plexus_group_members(harness_id, native_session_id)`,
  `CREATE TABLE IF NOT EXISTS plexus_group_messages (
    group_id TEXT NOT NULL REFERENCES plexus_groups(group_id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    message_id TEXT NOT NULL UNIQUE,
    channel TEXT NOT NULL DEFAULT 'main',
    from_kind TEXT NOT NULL,
    from_id TEXT NOT NULL,
    from_alias TEXT NOT NULL,
    mentions_json TEXT NOT NULL DEFAULT '[]',
    mention_all INTEGER NOT NULL DEFAULT 0,
    channel_mentions_json TEXT NOT NULL DEFAULT '[]',
    body TEXT NOT NULL,
    reply_to_seq INTEGER,
    metadata_json TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY(group_id, seq)
  )`,
  `CREATE INDEX IF NOT EXISTS plexus_group_messages_channel_idx ON plexus_group_messages(group_id, channel, seq)`,
];

/**
 * Synchronous `node:sqlite` WAL storage owner for all Plexus platform state and DWF journals.
 */
export class PlexusDatabase {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private txDepth = 0;
  private readonly commitFrames: Array<Array<() => void>> = [];
  private readonly rollbackFrames: Array<Array<() => void>> = [];
  private open = true;

  constructor(options: PlexusDatabaseOptions) {
    this.dbPath = options.dbPath;
    if (options.dbPath !== ":memory:") {
      mkdirSync(dirname(options.dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(options.dbPath);
    this.configurePragmas();
    this.migrate();
  }

  private configurePragmas(): void {
    // Enable incremental auto_vacuum on fresh file databases so periodic GC can shrink disk pages
    // without blocking writers for a full VACUUM.
    if (this.dbPath !== ":memory:") {
      try {
        const row = this.db.prepare("PRAGMA page_count").get() as { page_count?: number } | undefined;
        if (Number(row?.page_count ?? 0) === 0) {
          this.db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
        }
      } catch {
        // Ignore on read-only or pre-initialized databases.
      }
    }
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
    `);
  }

  private migrate(): void {
    this.transaction(() => {
      const hadTranscriptMetaTable = Boolean(
        this.db
          .prepare(
            `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'plexus_session_transcript_meta'`,
          )
          .get(),
      );
      for (const ddl of SCHEMA_STATEMENTS) {
        this.db.exec(ddl);
      }
      if (!hadTranscriptMetaTable) {
        const migrationNow = Date.now();
        this.run(
          `INSERT OR IGNORE INTO plexus_session_transcript_meta (
            session_id, first_turn_seq, max_turn_index, pruned_at, updated_at
          )
          WITH legacy_sessions AS (
            SELECT session_id FROM plexus_sessions
            UNION
            SELECT DISTINCT session_id FROM plexus_session_events
          ),
          event_bounds AS (
            SELECT session_id, MAX(turn_index) AS max_turn
            FROM plexus_session_events
            WHERE turn_index IS NOT NULL
            GROUP BY session_id
          ),
          workflow_links AS (
            SELECT session_id, run_id, site_id, ordinal
            FROM dwf_actor
            WHERE session_id IS NOT NULL
            UNION
            SELECT session_id, run_id, site_id, ordinal
            FROM dwf_driver_session
            WHERE session_id IS NOT NULL
          ),
          workflow_bounds AS (
            SELECT
              wl.session_id AS session_id,
              MAX(
                CASE
                  WHEN n.message_boundary IS NOT NULL
                    AND n.message_boundary > 0
                    AND (n.message_boundary % 2) = 0
                  THEN (n.message_boundary / 2) - 1
                  ELSE -1
                END
              ) AS max_turn
            FROM workflow_links wl
            JOIN dwf_node n
              ON n.run_id = wl.run_id
             AND n.actor_site_id = wl.site_id
             AND n.actor_ordinal = wl.ordinal
             AND n.kind = 'ask'
             AND n.status = 'completed'
            GROUP BY wl.session_id
          )
          SELECT
            ls.session_id,
            NULL,
            MAX(-1, COALESCE(eb.max_turn, -1), COALESCE(wb.max_turn, -1)),
            ?,
            ?
          FROM legacy_sessions ls
          LEFT JOIN event_bounds eb ON eb.session_id = ls.session_id
          LEFT JOIN workflow_bounds wb ON wb.session_id = ls.session_id`,
          migrationNow,
          migrationNow,
        );
      }
      const dwfRunCols = this.db
        .prepare(`PRAGMA table_info(dwf_run)`)
        .all() as Array<{ name?: string }>;
      const dwfRunColNames = new Set(dwfRunCols.map((c) => c.name));
      if (!dwfRunColNames.has("stop_source")) {
        this.db.exec(`ALTER TABLE dwf_run ADD COLUMN stop_source TEXT`);
      }
      if (!dwfRunColNames.has("owner_host")) {
        this.db.exec(`ALTER TABLE dwf_run ADD COLUMN owner_host TEXT`);
      }
      if (!dwfRunColNames.has("owner_label")) {
        this.db.exec(`ALTER TABLE dwf_run ADD COLUMN owner_label TEXT`);
      }
      if (!dwfRunColNames.has("owner_version")) {
        this.db.exec(`ALTER TABLE dwf_run ADD COLUMN owner_version INTEGER NOT NULL DEFAULT 1`);
      }
      if (!dwfRunColNames.has("control_epoch")) {
        this.db.exec(`ALTER TABLE dwf_run ADD COLUMN control_epoch INTEGER NOT NULL DEFAULT 0`);
      }
      const dwfNodeCols = this.db
        .prepare(`PRAGMA table_info(dwf_node)`)
        .all() as Array<{ name?: string }>;
      const colNames = new Set(dwfNodeCols.map((c) => c.name));
      if (!colNames.has("created_at")) {
        this.db.exec(`ALTER TABLE dwf_node ADD COLUMN created_at INTEGER`);
      }
      if (!colNames.has("updated_at")) {
        this.db.exec(`ALTER TABLE dwf_node ADD COLUMN updated_at INTEGER`);
      }
      const settingsCols = this.db
        .prepare(`PRAGMA table_info(plexus_workflow_run_settings)`)
        .all() as Array<{ name?: string }>;
      const settingsColNames = new Set(settingsCols.map((c) => c.name));
      if (!settingsColNames.has("group_name")) {
        this.db.exec(`ALTER TABLE plexus_workflow_run_settings ADD COLUMN group_name TEXT`);
      }
      if (!settingsColNames.has("sort_order")) {
        this.db.exec(
          `ALTER TABLE plexus_workflow_run_settings ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0`,
        );
      }
      const interactionCols = this.db
        .prepare(`PRAGMA table_info(plexus_interactions)`)
        .all() as Array<{ name?: string }>;
      const interactionColNames = new Set(interactionCols.map((c) => c.name));
      if (!interactionColNames.has("meta_json")) {
        this.db.exec(`ALTER TABLE plexus_interactions ADD COLUMN meta_json TEXT`);
      }
      if (!interactionColNames.has("owner_host")) {
        this.db.exec(`ALTER TABLE plexus_interactions ADD COLUMN owner_host TEXT`);
      }
      if (!interactionColNames.has("run_id")) {
        this.db.exec(`ALTER TABLE plexus_interactions ADD COLUMN run_id TEXT`);
      }
      if (!interactionColNames.has("hole_site_id")) {
        this.db.exec(`ALTER TABLE plexus_interactions ADD COLUMN hole_site_id TEXT`);
      }
      const approvalCols = this.db
        .prepare(`PRAGMA table_info(plexus_pending_approvals)`)
        .all() as Array<{ name?: string }>;
      const approvalColNames = new Set(approvalCols.map((c) => c.name));
      if (!approvalColNames.has("owner_host")) {
        this.db.exec(`ALTER TABLE plexus_pending_approvals ADD COLUMN owner_host TEXT`);
      }
      if (!approvalColNames.has("owner_label")) {
        this.db.exec(`ALTER TABLE plexus_pending_approvals ADD COLUMN owner_label TEXT`);
      }
      if (!approvalColNames.has("parent_session_id")) {
        this.db.exec(`ALTER TABLE plexus_pending_approvals ADD COLUMN parent_session_id TEXT`);
      }
      if (!approvalColNames.has("run_id")) {
        this.db.exec(`ALTER TABLE plexus_pending_approvals ADD COLUMN run_id TEXT`);
      }
      if (!approvalColNames.has("status")) {
        this.db.exec(
          `ALTER TABLE plexus_pending_approvals ADD COLUMN status TEXT NOT NULL DEFAULT 'pending'`,
        );
      }
      if (!approvalColNames.has("updated_at")) {
        this.db.exec(`ALTER TABLE plexus_pending_approvals ADD COLUMN updated_at INTEGER`);
      }
      const outboxCols = this.db
        .prepare(`PRAGMA table_info(plexus_outbox)`)
        .all() as Array<{ name?: string }>;
      const outboxColNames = new Set(outboxCols.map((c) => c.name));
      if (!outboxColNames.has("claim_token")) {
        this.db.exec(`ALTER TABLE plexus_outbox ADD COLUMN claim_token TEXT`);
      }
      if (!outboxColNames.has("delivery_epoch")) {
        this.db.exec(
          `ALTER TABLE plexus_outbox ADD COLUMN delivery_epoch INTEGER NOT NULL DEFAULT 0`,
        );
      }
      if (!outboxColNames.has("owner_host")) {
        this.db.exec(`ALTER TABLE plexus_outbox ADD COLUMN owner_host TEXT`);
      }
      if (!outboxColNames.has("owner_session_id")) {
        this.db.exec(`ALTER TABLE plexus_outbox ADD COLUMN owner_session_id TEXT`);
      }
      if (!outboxColNames.has("run_id")) {
        this.db.exec(`ALTER TABLE plexus_outbox ADD COLUMN run_id TEXT`);
      }
      if (!outboxColNames.has("wake_id")) {
        this.db.exec(`ALTER TABLE plexus_outbox ADD COLUMN wake_id TEXT`);
      }
      if (!outboxColNames.has("dead_letter_reason")) {
        this.db.exec(`ALTER TABLE plexus_outbox ADD COLUMN dead_letter_reason TEXT`);
      }
      // Post-migration indexes referencing newly migrated columns.
      this.db.exec(
        `CREATE INDEX IF NOT EXISTS plexus_interactions_run_status_idx ON plexus_interactions(run_id, status)`,
      );
      this.db.exec(
        `CREATE UNIQUE INDEX IF NOT EXISTS plexus_outbox_wake_id_idx ON plexus_outbox(wake_id) WHERE wake_id IS NOT NULL AND status != 'cancelled'`,
      );
      this.db.exec(
        `CREATE INDEX IF NOT EXISTS plexus_outbox_run_status_idx ON plexus_outbox(run_id, status)`,
      );
      this.db.exec(
        `CREATE INDEX IF NOT EXISTS plexus_outbox_owner_ready_idx ON plexus_outbox(owner_host, status, available_at)`,
      );
      this.db.exec(
        `CREATE INDEX IF NOT EXISTS plexus_pending_approvals_script_status_idx ON plexus_pending_approvals(script_hash, status)`,
      );
      // Backfill structured run_id / hole_site_id from meta_json once when missing.
      this.db.exec(`
        UPDATE plexus_interactions
        SET run_id = COALESCE(run_id, json_extract(meta_json, '$.runId')),
            hole_site_id = COALESCE(hole_site_id, json_extract(meta_json, '$.holeSiteId'))
        WHERE meta_json IS NOT NULL AND (run_id IS NULL OR hole_site_id IS NULL)
      `);
      // Backfill legacy pending approvals columns from payload_json when null.
      this.db.exec(`
        UPDATE plexus_pending_approvals
        SET parent_session_id = COALESCE(parent_session_id, json_extract(payload_json, '$.parentSessionId')),
            owner_host = COALESCE(owner_host, json_extract(payload_json, '$.ownerHost')),
            owner_label = COALESCE(owner_label, json_extract(payload_json, '$.ownerLabel')),
            updated_at = COALESCE(updated_at, created_at)
        WHERE payload_json IS NOT NULL
          AND (parent_session_id IS NULL OR owner_host IS NULL OR owner_label IS NULL OR updated_at IS NULL)
      `);
      const bridgeTaskCols = this.db
        .prepare(`PRAGMA table_info(plexus_bridge_tasks)`)
        .all() as Array<{ name?: string }>;
      const bridgeColNames = new Set(bridgeTaskCols.map((c) => c.name));
      if (!bridgeColNames.has("workspace_mode")) {
        this.db.exec(
          `ALTER TABLE plexus_bridge_tasks ADD COLUMN workspace_mode TEXT NOT NULL DEFAULT 'inherit'`,
        );
      }
      if (!bridgeColNames.has("worktree_path")) {
        this.db.exec(`ALTER TABLE plexus_bridge_tasks ADD COLUMN worktree_path TEXT`);
      }
      if (!bridgeColNames.has("repo_root")) {
        this.db.exec(`ALTER TABLE plexus_bridge_tasks ADD COLUMN repo_root TEXT`);
      }
      if (!bridgeColNames.has("base_commit")) {
        this.db.exec(`ALTER TABLE plexus_bridge_tasks ADD COLUMN base_commit TEXT`);
      }
      if (!bridgeColNames.has("workspace_status")) {
        this.db.exec(`ALTER TABLE plexus_bridge_tasks ADD COLUMN workspace_status TEXT`);
      }
      if (!bridgeColNames.has("files_changed_json")) {
        this.db.exec(`ALTER TABLE plexus_bridge_tasks ADD COLUMN files_changed_json TEXT`);
      }
      if (!bridgeColNames.has("diff_stat")) {
        this.db.exec(`ALTER TABLE plexus_bridge_tasks ADD COLUMN diff_stat TEXT`);
      }
      runV017Migrations(this);
    });
  }

  /** Returns cached prepared statement for hot read/write paths. */
  prepare(sql: string): StatementSync {
    let stmt = this.statements.get(sql);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this.statements.set(sql, stmt);
    }
    return stmt;
  }

  /** Executes raw DDL or non-parameterized SQL. */
  exec(sql: string): void {
    this.db.exec(sql);
  }

  /**
   * Registers a side-effect callback to run only after the outermost transaction commits.
   * Nested savepoints promote callbacks on release and drop them cleanly on rollback.
   */
  afterCommit(fn: () => void): void {
    const activeFrame = this.commitFrames[this.commitFrames.length - 1];
    if (activeFrame) {
      activeFrame.push(fn);
      return;
    }
    try {
      fn();
    } catch {
      // Post-commit hooks run best-effort outside DB durability.
    }
  }

  /**
   * Registers a compensating callback invoked only if the enclosing transaction (or savepoint) rolls back.
   */
  afterRollback(fn: () => void): void {
    const activeFrame = this.rollbackFrames[this.rollbackFrames.length - 1];
    if (activeFrame) {
      activeFrame.push(fn);
    }
  }

  /** Reads a persisted daemon metadata key from `plexus_daemon_meta`. */
  getMeta(key: string): string | undefined {
    const row = this.prepare(`SELECT value FROM plexus_daemon_meta WHERE key = ?`).get(key) as
      | { value?: string }
      | undefined;
    return typeof row?.value === "string" ? row.value : undefined;
  }

  /** Upserts a persisted daemon metadata key into `plexus_daemon_meta`. */
  setMeta(key: string, value: string, now = Date.now()): void {
    this.run(
      `INSERT INTO plexus_daemon_meta (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      key,
      value,
      now,
    );
  }

  /** Atomically initializes a daemon metadata key only if absent, returning the persisted value. */
  initMetaIfAbsent(key: string, value: string, now = Date.now()): string {
    return this.transaction(() => {
      const existing = this.getMeta(key);
      if (existing !== undefined) return existing;
      this.setMeta(key, value, now);
      return value;
    });
  }

  /** Runs `fn` atomically using `BEGIN IMMEDIATE` at depth 0 or savepoints when nested. */
  transaction<T>(fn: () => T): T {
    const depth = this.txDepth;
    const sp = `sp_plexus_${depth}`;
    if (depth === 0) {
      this.db.exec("BEGIN IMMEDIATE");
    } else {
      this.db.exec(`SAVEPOINT ${sp}`);
    }
    const commitFrame: Array<() => void> = [];
    const rollbackFrame: Array<() => void> = [];
    this.commitFrames.push(commitFrame);
    this.rollbackFrames.push(rollbackFrame);
    this.txDepth += 1;
    let committed = false;
    try {
      const result = fn();
      if (depth === 0) {
        this.db.exec("COMMIT");
      } else {
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
      }
      committed = true;
      this.txDepth -= 1;
      this.commitFrames.pop();
      this.rollbackFrames.pop();
      if (depth === 0) {
        for (const cb of commitFrame) {
          try {
            cb();
          } catch {
            // Isolate individual post-commit listeners.
          }
        }
      } else {
        const parentCommit = this.commitFrames[this.commitFrames.length - 1];
        if (parentCommit && commitFrame.length > 0) {
          parentCommit.push(...commitFrame);
        }
        const parentRollback = this.rollbackFrames[this.rollbackFrames.length - 1];
        if (parentRollback && rollbackFrame.length > 0) {
          parentRollback.push(...rollbackFrame);
        }
      }
      return result;
    } catch (error) {
      if (!committed) {
        this.txDepth -= 1;
        this.commitFrames.pop();
        this.rollbackFrames.pop();
        try {
          if (depth === 0) {
            this.db.exec("ROLLBACK");
          } else {
            this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
            this.db.exec(`RELEASE SAVEPOINT ${sp}`);
          }
        } catch {
          // Ignore secondary rollback failure when SQLite already rolled back the statement/tx.
        }
        for (const cb of rollbackFrame) {
          try {
            cb();
          } catch {
            // Isolate individual rollback listeners.
          }
        }
      }
      throw error;
    }
  }

  /** Returns current on-disk SQLite main file and WAL sidecar byte sizes (0 for `:memory:`). */
  getFileSizes(): { dbBytes: number; walBytes: number } {
    if (this.dbPath === ":memory:") return { dbBytes: 0, walBytes: 0 };
    const safeSize = (p: string): number => {
      try {
        return existsSync(p) ? statSync(p).size : 0;
      } catch {
        return 0;
      }
    };
    return {
      dbBytes: safeSize(this.dbPath),
      walBytes: safeSize(`${this.dbPath}-wal`),
    };
  }

  /**
   * Flushes WAL frames (`PRAGMA wal_checkpoint(TRUNCATE)`) and reclaims free pages via
   * `PRAGMA incremental_vacuum` (or optional full `VACUUM`), reporting exact before/after byte sizes.
   */
  checkpointAndReclaim(opts?: { vacuum?: boolean; incrementalPages?: number }): DatabaseReclaimResult {
    const before = this.getFileSizes();
    let walFramesCheckpointed = 0;
    let vacuumed = false;

    if (this.dbPath !== ":memory:") {
      try {
        const ckpt = this.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as
          | { checkpointed?: number; log?: number }
          | undefined;
        walFramesCheckpointed = Number(ckpt?.checkpointed ?? ckpt?.log ?? 0);
      } catch {
        // Ignore transient checkpoint busy error cleanly.
      }

      if (opts?.vacuum) {
        try {
          this.db.exec("VACUUM");
          this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
          vacuumed = true;
        } catch {
          // Skip full VACUUM if another statement holds an active transaction.
        }
      } else {
        try {
          const av = this.db.prepare("PRAGMA auto_vacuum").get() as
            | { auto_vacuum?: number }
            | undefined;
          if (Number(av?.auto_vacuum ?? 0) === 2) {
            const pages = Math.max(64, Math.floor(opts?.incrementalPages ?? 4_096));
            this.db.exec(`PRAGMA incremental_vacuum(${pages})`);
            this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
            vacuumed = true;
          }
        } catch {
          // Ignore incremental vacuum error cleanly.
        }
      }
    }

    const after = this.getFileSizes();
    return {
      dbSizeBeforeBytes: before.dbBytes,
      dbSizeAfterBytes: after.dbBytes,
      walSizeBeforeBytes: before.walBytes,
      walSizeAfterBytes: after.walBytes,
      walFramesCheckpointed,
      vacuumed,
    };
  }

  /**
   * Upgrades legacy `auto_vacuum = 0` databases to `INCREMENTAL` and runs a single `VACUUM`
   * only when idle, disk free space >= 2.5x DB size, free pages exist, and outside the 24h cooldown.
   */
  reclaimLegacyAutoVacuumIfEligible(opts?: {
    now?: number;
    cooldownMs?: number;
    minFreePages?: number;
    force?: boolean;
  }): { upgraded: boolean; skippedReason?: string; beforeBytes: number; afterBytes: number } {
    const before = this.getFileSizes();
    if (this.dbPath === ":memory:") {
      return { upgraded: false, skippedReason: "memory_db", beforeBytes: 0, afterBytes: 0 };
    }
    const now = opts?.now ?? Date.now();
    const cooldownMs = opts?.cooldownMs ?? 24 * 60 * 60 * 1_000;
    const minFreePages = opts?.minFreePages ?? 512;

    try {
      const avRow = this.db.prepare("PRAGMA auto_vacuum").get() as
        | { auto_vacuum?: number }
        | undefined;
      if (Number(avRow?.auto_vacuum ?? 0) !== 0) {
        return {
          upgraded: false,
          skippedReason: "already_incremental",
          beforeBytes: before.dbBytes,
          afterBytes: before.dbBytes,
        };
      }
      const lastAttemptRaw = this.getMeta("legacy_vacuum_last_attempt_at");
      const lastAttempt = lastAttemptRaw ? Number(lastAttemptRaw) : 0;
      if (!opts?.force && lastAttempt > 0 && now - lastAttempt < cooldownMs) {
        return {
          upgraded: false,
          skippedReason: "cooldown",
          beforeBytes: before.dbBytes,
          afterBytes: before.dbBytes,
        };
      }
      const freeRow = this.db.prepare("PRAGMA freelist_count").get() as
        | { freelist_count?: number }
        | undefined;
      const freelistCount = Number(freeRow?.freelist_count ?? 0);
      if (!opts?.force && freelistCount < minFreePages) {
        return {
          upgraded: false,
          skippedReason: "insufficient_free_pages",
          beforeBytes: before.dbBytes,
          afterBytes: before.dbBytes,
        };
      }
      try {
        const fsStats = statfsSync(dirname(this.dbPath));
        const availableBytes = Number(fsStats.bavail) * Number(fsStats.bsize);
        const requiredBytes = Math.ceil((before.dbBytes + before.walBytes) * 2.5);
        if (!opts?.force && Number.isFinite(availableBytes) && availableBytes < requiredBytes) {
          this.setMeta("legacy_vacuum_last_attempt_at", String(now), now);
          return {
            upgraded: false,
            skippedReason: "insufficient_disk_space",
            beforeBytes: before.dbBytes,
            afterBytes: before.dbBytes,
          };
        }
      } catch {
        // Ignore statfs errors on unsupported filesystems and proceed carefully.
      }
      this.setMeta("legacy_vacuum_last_attempt_at", String(now), now);
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      this.db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
      this.db.exec("VACUUM;");
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      const after = this.getFileSizes();
      return {
        upgraded: true,
        beforeBytes: before.dbBytes,
        afterBytes: after.dbBytes,
      };
    } catch {
      const after = this.getFileSizes();
      return {
        upgraded: false,
        skippedReason: "vacuum_error",
        beforeBytes: before.dbBytes,
        afterBytes: after.dbBytes,
      };
    }
  }

  /** Returns active SQLite journal mode (typically `"wal"` for file DBs, `"memory"` for `:memory:`). */
  journalMode(): string {
    const row = this.prepare("PRAGMA journal_mode").get() as { journal_mode?: string } | undefined;
    return String(row?.journal_mode ?? "");
  }

  /** Direct escape hatch for tightly scoped SQLite helpers. */
  raw(): DatabaseSync {
    return this.db;
  }

  /** Utility helper for running parameterized queries cleanly. */
  run(sql: string, ...params: SQLInputValue[]): { changes: number | bigint; lastInsertRowid: number | bigint } {
    return this.prepare(sql).run(...params);
  }

  /** Returns whether the underlying SQLite handle is still open. */
  get isOpen(): boolean {
    return this.open;
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    this.statements.clear();
    this.db.close();
  }
}
