import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runJournalStoreContract } from "@plexus/workflow-engine/testing";
import { PlexusDatabase, SqliteJournalStore } from "../src/storage/index.js";

const createdDirs: string[] = [];
const openDbs: PlexusDatabase[] = [];

function createTempDb(): PlexusDatabase {
  const dir = mkdtempSync(join(tmpdir(), "plexus-sqlite-test-"));
  createdDirs.push(dir);
  const db = new PlexusDatabase({ dbPath: join(dir, "plexus.db") });
  openDbs.push(db);
  return db;
}

afterEach(() => {
  while (openDbs.length > 0) {
    try {
      openDbs.pop()?.close();
    } catch {
      // Ignore already-closed handles.
    }
  }
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("SqliteJournalStore + PlexusDatabase", () => {
  it("enables WAL mode and migrates dwf_* and plexus_* tables idempotently", () => {
    const db = createTempDb();
    expect(db.journalMode()).toBe("wal");

    const tables = (
      db
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC`)
        .all() as Array<{ name: string }>
    ).map((r) => r.name);

    expect(tables).toEqual(
      expect.arrayContaining([
        "dwf_run",
        "dwf_actor",
        "dwf_node",
        "dwf_event",
        "dwf_driver_session",
        "plexus_bus_events",
        "plexus_sessions",
        "plexus_messages",
        "plexus_escalations",
        "plexus_artifacts",
        "plexus_kanban_boards",
        "plexus_kanban_cards",
        "plexus_kanban_leases",
        "plexus_team_runs",
        "plexus_team_roles",
        "plexus_workspaces",
      ]),
    );
  });

  it("tracks dwf_driver_session and active runs cleanly", () => {
    const db = createTempDb();
    const store = new SqliteJournalStore(db);
    store.createRun({
      runId: "run-active",
      caps: { maxConcurrency: 4 },
      spentTokens: 0,
      status: "running",
    });
    store.createRun({
      runId: "run-done",
      caps: { maxConcurrency: 4 },
      spentTokens: 0,
      status: "completed",
      result: { ok: true },
    });

    expect(store.listActiveRunIds()).toEqual(["run-active"]);

    store.upsertDriverSession({
      runId: "run-active",
      siteId: "actor#1",
      ordinal: 1,
      sessionId: "ses_abc",
      harnessId: "antigravity",
      resolvedModel: "antigravity/gemini-3-pro",
      status: "running",
      updatedAt: 1000,
    });
    expect(store.getDriverSession("run-active", "actor#1", 1)).toEqual({
      runId: "run-active",
      siteId: "actor#1",
      ordinal: 1,
      sessionId: "ses_abc",
      harnessId: "antigravity",
      resolvedModel: "antigravity/gemini-3-pro",
      status: "running",
      updatedAt: 1000,
    });
  });

  runJournalStoreContract(() => new SqliteJournalStore(createTempDb()));
});
