import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { HarnessAdapter, ModelTarget, SessionRecord } from "@plexus/protocol";
import {
  acquireExclusiveDaemonLock,
  backfillLegacyInteractionOwnership,
  buildIsolatedChildEnv,
  buildWindowsCmdVerbatimCommand,
  DaemonAlreadyRunningError,
  escapeWindowsCmdArg,
  findManagedDshCli,
  HarnessRegistryStore,
  OutboxDeliveryError,
  OutboxStore,
  OutboxWorker,
  PlexusDaemon,
  PlexusDatabase,
  resolveExecutableCommand,
  resolvePlexusPaths,
  resolveWindowsDirectPeForCmd,
  stripForeignHostEnvVars,
} from "../src/index.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

describe("v0.1.6 Cross-Platform DSH Discovery, Windows PE/BatBadBut Hardening, SQLite Exclusive Lock, DB Tx & Outbox CAS", () => {
  it("auto-discovers managed DSH Desktop App across win32/darwin/linux and recovers stale npm dsh paths without breaking explicit missing non-DSH commands", () => {
    const root = mkdtempSync(join(tmpdir(), "plexus-dsh-disc-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));

    // 1. Windows managed layout
    const winLocal = join(root, "win-local");
    const winDshCmd = join(
      winLocal,
      "Programs",
      "DeepSeek Harness",
      "resources",
      "runtime",
      "cli",
      "bin",
      "dsh.cmd",
    );
    mkdirSync(
      join(winLocal, "Programs", "DeepSeek Harness", "resources", "runtime", "cli", "bin"),
      { recursive: true },
    );
    writeFileSync(winDshCmd, "@echo off\r\n", "utf8");

    const foundWin = findManagedDshCli(
      { LOCALAPPDATA: winLocal, USERPROFILE: root, SystemDrive: "Z:" },
      "win32",
      { skipRegistry: true },
    );
    expect(foundWin).toBe(resolve(winDshCmd));

    // 2. Stale npm dsh absolute path falls back to managed Desktop App CLI, while non-DSH missing explicit path returns undefined
    const staleNpmDsh = join(root, "AppData", "Roaming", "npm", "dsh.cmd");
    const recoveredDsh = resolveExecutableCommand(
      staleNpmDsh,
      { DSH_CLI_PATH: winDshCmd, PATH: "" },
      "win32",
    );
    expect(recoveredDsh).toBe(resolve(winDshCmd));

    const missingOther = resolveExecutableCommand(
      join(root, "does-not-exist", "custom-tool.exe"),
      { DSH_CLI_PATH: winDshCmd, PATH: "" },
      "win32",
    );
    expect(missingOther).toBeUndefined();

    // 3. macOS managed layout
    const macApp = join(
      root,
      "mac-home",
      "Applications",
      "DeepSeek Harness.app",
      "Contents",
      "Resources",
      "runtime",
      "cli",
      "bin",
      "dsh",
    );
    mkdirSync(
      join(
        root,
        "mac-home",
        "Applications",
        "DeepSeek Harness.app",
        "Contents",
        "Resources",
        "runtime",
        "cli",
        "bin",
      ),
      { recursive: true },
    );
    writeFileSync(macApp, "#!/bin/sh\n", "utf8");
    expect(
      findManagedDshCli({ HOME: join(root, "mac-home") }, "darwin", { skipRegistry: true }),
    ).toBe(resolve(macApp));

    // 4. Linux managed layout
    const linuxBin = join(root, "linux-home", ".local", "share", "dsh", "bin", "dsh");
    mkdirSync(join(root, "linux-home", ".local", "share", "dsh", "bin"), { recursive: true });
    writeFileSync(linuxBin, "#!/bin/sh\n", "utf8");
    expect(
      findManagedDshCli({ HOME: join(root, "linux-home") }, "linux", { skipRegistry: true }),
    ).toBe(resolve(linuxBin));
  });

  it("resolves DSH .cmd wrapper directly to PE executable, hardens BatBadBut cmd quoting, and strips all KETTU_* env vars", () => {
    const root = mkdtempSync(join(tmpdir(), "plexus-pe-cmd-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));

    const appRoot = join(root, "DeepSeek Harness");
    const cliRoot = join(appRoot, "resources", "runtime", "cli");
    const binDir = join(cliRoot, "bin");
    const distDir = join(cliRoot, "dist");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(distDir, { recursive: true });

    const fakeElectron = join(appRoot, "DeepSeek Harness.exe");
    const fakeEntry = join(distDir, "cli.js");
    const fakeCmd = join(binDir, "dsh.cmd");
    writeFileSync(fakeElectron, "MZ", "utf8");
    writeFileSync(fakeEntry, "console.log('ok');", "utf8");
    writeFileSync(
      fakeCmd,
      `@echo off\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n"%~dp0..\\..\\..\\..\\DeepSeek Harness.exe" "%~dp0..\\dist\\cli.js" %*\r\n`,
      "utf8",
    );

    const direct = resolveWindowsDirectPeForCmd(fakeCmd, ["acp", "--stdio"]);
    expect(direct).toBeDefined();
    expect(direct?.command).toBe(resolve(fakeElectron));
    expect(direct?.args).toEqual([resolve(fakeEntry), "acp", "--stdio"]);
    expect(direct?.envPatch).toEqual({ ELECTRON_RUN_AS_NODE: "1" });

    // Real Electron app.asar + intermediate flag (`--expose-internals`) DSH Desktop layout
    const fakeAsar = join(appRoot, "resources", "app.asar");
    writeFileSync(fakeAsar, "ASAR", "utf8");
    writeFileSync(
      fakeCmd,
      `@echo off\r\nsetlocal DisableDelayedExpansion\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n"%~dp0..\\..\\..\\..\\DeepSeek Harness.exe" --expose-internals "%~dp0..\\..\\..\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js" %*\r\n`,
      "utf8",
    );
    const directAsar = resolveWindowsDirectPeForCmd(fakeCmd, ["--profile", "acp"]);
    expect(directAsar).toBeDefined();
    expect(directAsar?.command).toBe(resolve(fakeElectron));
    expect(directAsar?.args).toEqual([
      "--expose-internals",
      resolve(appRoot, "resources", "app.asar", "dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "cli.js"),
      "--profile",
      "acp",
    ]);
    expect(directAsar?.envPatch).toEqual({ ELECTRON_RUN_AS_NODE: "1" });

    // BatBadBut quoting neutralization + verbatim argv round-trip through real cmd.exe on Windows (P1-21)
    const hostile = 'foo & calc.exe | echo %PATH% > out\nline2 "quoted"';
    const escaped = escapeWindowsCmdArg(hostile);
    expect(escaped.startsWith('"') && escaped.endsWith('"')).toBe(true);
    expect(escaped).not.toContain("\n");
    expect(escaped).toContain('^%"PATH"^%"');
    const cmdLine = buildWindowsCmdVerbatimCommand("C:\\Tools\\demo.cmd", [hostile]);
    expect(cmdLine.startsWith('""C:\\Tools\\demo.cmd"')).toBe(true);

    if (process.platform === "win32") {
      const echoJs = join(root, "echo-argv.cjs");
      const echoCmd = join(root, "echo-argv.cmd");
      writeFileSync(
        echoJs,
        "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n",
        "utf8",
      );
      writeFileSync(
        echoCmd,
        `@echo off\r\n"${process.execPath}" "${echoJs}" %*\r\n`,
        "utf8",
      );
      const verbatimInputs = [
        "100% done",
        "%PATH%",
        "foo\\",
        'a"b%PATH%"c\\',
        "a & echo pwned | b",
      ];
      const fullCmd = buildWindowsCmdVerbatimCommand(echoCmd, verbatimInputs);
      const res = spawnSync(
        process.env.ComSpec || "cmd.exe",
        ["/d", "/s", "/c", fullCmd],
        {
          encoding: "utf8",
          windowsVerbatimArguments: true,
        },
      );
      expect(res.status).toBe(0);
      expect(JSON.parse(res.stdout)).toEqual(verbatimInputs);
    }

    // KETTU_* env stripping (both child isolation and probe subprocess helper, Privacy-2)
    const rawHostEnv = {
      PATH: "/usr/bin",
      KETTU_MCP_SESSION: "1",
      KETTU_SESSION_ID: "ks_secret",
      KETTU_API_TOKEN: "tok",
      ANTIGRAVITY_CONVERSATION_ID: "agy_1",
      KEEP_ME: "yes",
    };
    const isolated = buildIsolatedChildEnv({ baseEnv: rawHostEnv });
    expect(isolated.KETTU_MCP_SESSION).toBeUndefined();
    expect(isolated.KETTU_SESSION_ID).toBeUndefined();
    expect(isolated.KETTU_API_TOKEN).toBeUndefined();
    expect(isolated.ANTIGRAVITY_CONVERSATION_ID).toBeUndefined();
    expect(isolated.KEEP_ME).toBe("yes");

    const probeEnv = stripForeignHostEnvVars(rawHostEnv);
    expect(probeEnv.KETTU_MCP_SESSION).toBeUndefined();
    expect(probeEnv.KETTU_SESSION_ID).toBeUndefined();
    expect(probeEnv.KETTU_API_TOKEN).toBeUndefined();
    expect(probeEnv.ANTIGRAVITY_CONVERSATION_ID).toBeUndefined();
    expect(probeEnv.KEEP_ME).toBe("yes");
  });

  it("preserves Last-Known-Good harnesses.json snapshot on malformed/empty/{} mid-write and picks up valid updates", () => {
    const root = mkdtempSync(join(tmpdir(), "plexus-lkg-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const file = join(root, "harnesses.json");
    const store = new HarnessRegistryStore(file);
    store.upsert({
      id: "dsh",
      displayName: "DeepSeek Harness",
      transport: "acp-stdio",
      command: "dsh",
      args: ["acp"],
      modelInjection: { mode: "none" },
      permissionPolicy: "auto-edit",
      advertiseFsWrite: false,
      injectPlexusMcp: true,
      enabled: true,
      defaultForExternalModels: false,
      env: {},
    });
    expect(store.get("dsh")?.command).toBe("dsh");

    // Simulate torn/corrupt, truncated empty, and `{}` writes on disk — all must preserve LKG (P0-10)
    for (const badContent of ["{ corrupted json", "", "   ", "{}"]) {
      writeFileSync(file, badContent, "utf8");
      const badReload = store.reloadIfChanged();
      expect(badReload.reloaded).toBe(false);
      expect(badReload.error).toBeDefined();
      expect(store.get("dsh")?.command).toBe("dsh");
    }

    // Valid rewrite succeeds cleanly
    writeFileSync(
      file,
      JSON.stringify({
        harnesses: [
          {
            id: "dsh",
            displayName: "DeepSeek Harness",
            transport: "acp-stdio",
            command: "dsh-updated",
            args: ["acp"],
            enabled: true,
            defaultForExternalModels: false,
            env: {},
          },
        ],
      }),
      "utf8",
    );
    const okReload = store.reloadIfChanged();
    expect(okReload.reloaded).toBe(true);
    expect(okReload.changed).toBe(true);
    expect(store.get("dsh")?.command).toBe("dsh-updated");
  });

  it("enforces exclusive OS-kernel SQLite lock across processes with 0ms takeover after SIGKILL and respects live legacy daemon.lock.json", async () => {
    const root = mkdtempSync(join(tmpdir(), "plexus-excl-lock-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const lockDb = join(root, "daemon.lock.db");
    const lockJson = join(root, "daemon.lock.json");

    // Spawn a real child Node process holding PRAGMA locking_mode = EXCLUSIVE with full lock table schema
    const holderScript = `
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.env.LOCK_DB);
      db.exec(\`
        PRAGMA busy_timeout = 0;
        PRAGMA journal_mode = DELETE;
        PRAGMA locking_mode = EXCLUSIVE;
        BEGIN EXCLUSIVE;
        CREATE TABLE IF NOT EXISTS daemon_lock_owner (
          slot INTEGER PRIMARY KEY CHECK(slot = 1),
          pid INTEGER NOT NULL,
          host TEXT NOT NULL,
          port INTEGER NOT NULL,
          version TEXT NOT NULL,
          build_hash TEXT,
          started_at INTEGER NOT NULL
        );
        INSERT OR REPLACE INTO daemon_lock_owner (slot, pid, host, port, version, build_hash, started_at)
        VALUES (1, \${process.pid}, '127.0.0.1', 41777, '0.1.6', NULL, \${Date.now()});
        COMMIT;
      \`);
      process.stdout.write("LOCKED\\n");
      setInterval(() => {}, 60000);
    `;
    const child = spawn(process.execPath, ["-e", holderScript], {
      env: { ...process.env, LOCK_DB: lockDb },
      stdio: ["ignore", "pipe", "pipe"],
    });
    cleanups.push(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    });

    await new Promise<void>((resolveReady, rejectReady) => {
      let out = "";
      const timer = setTimeout(() => rejectReady(new Error("holder timed out")), 5_000);
      child.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString("utf8");
        if (out.includes("LOCKED")) {
          clearTimeout(timer);
          resolveReady();
        }
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        rejectReady(new Error(`holder exited early: ${code}`));
      });
    });

    // While child holds lock, acquiring must immediately throw DaemonAlreadyRunningError
    expect(() => acquireExclusiveDaemonLock(lockDb, lockJson)).toThrow(DaemonAlreadyRunningError);

    // SIGKILL child -> OS kernel releases exclusive SQLite lock immediately (0ms takeover)
    const exitP = new Promise<void>((r) => child.once("exit", () => r()));
    child.kill("SIGKILL");
    await exitP;

    const handle = acquireExclusiveDaemonLock(lockDb, lockJson, {
      host: "127.0.0.1",
      port: 41777,
      version: "0.1.6",
    });
    cleanups.push(() => handle.release());
    handle.release();

    // Live legacy daemon.lock.json guard (use a live process PID other than current PID)
    const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000);"], {
      stdio: "ignore",
    });
    cleanups.push(() => {
      try {
        sleeper.kill("SIGKILL");
      } catch {
        // ignore
      }
    });
    writeFileSync(
      lockJson,
      JSON.stringify({
        pid: sleeper.pid,
        host: "127.0.0.1",
        port: 41777,
        version: "0.1.5",
        startedAt: Date.now(),
      }),
      "utf8",
    );
    expect(() => acquireExclusiveDaemonLock(lockDb, lockJson)).toThrow(DaemonAlreadyRunningError);
    sleeper.kill("SIGKILL");
  });

  it("handles DB transaction rollback hooks, legacy 4-way interaction backfill, auto_vacuum reclaim, and Outbox CAS freshness + wake_id idempotency", () => {
    const root = mkdtempSync(join(tmpdir(), "plexus-db-outbox-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const dbPath = join(root, "plexus.db");

    // Pre-create a legacy auto_vacuum = 0 DB file to test upgrade
    const rawLegacy = new DatabaseSync(dbPath);
    rawLegacy.exec(
      "PRAGMA auto_vacuum = NONE; CREATE TABLE legacy_pad (id INTEGER PRIMARY KEY, body TEXT);",
    );
    for (let i = 0; i < 60; i++) {
      rawLegacy.prepare("INSERT INTO legacy_pad (body) VALUES (?)").run("x".repeat(4096));
    }
    rawLegacy.exec("DELETE FROM legacy_pad;");
    rawLegacy.close();

    const db = new PlexusDatabase({ dbPath });
    cleanups.push(() => db.close());

    // 1. Transaction rollback executes afterRollback and leaves txDepth clean for next transaction
    let rolledBack = false;
    expect(() =>
      db.transaction(() => {
        db.afterRollback(() => {
          rolledBack = true;
        });
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(rolledBack).toBe(true);
    expect(db.transaction(() => "ok-after-rollback")).toBe("ok-after-rollback");

    // 2. Legacy auto_vacuum=0 upgrade via reclaimLegacyAutoVacuumIfEligible
    const reclaim = db.reclaimLegacyAutoVacuumIfEligible({ force: true });
    expect(reclaim.upgraded).toBe(true);
    const av = db.prepare("PRAGMA auto_vacuum").get() as { auto_vacuum: number };
    expect(Number(av.auto_vacuum)).toBe(2);

    // 3. Legacy interaction 4-way backfill (`session:<runId>` -> `run:<runId>` + ownerHost)
    const now = Date.now();
    db.run(
      `INSERT INTO dwf_run (run_id, owner_host, parent_session_id, caps_max_concurrency, status, created_at, updated_at)
       VALUES ('dwfrun_legacy_1', 'kettu', 'kettu-sess-legacy', 4, 'running', ?, ?)`,
      now,
      now,
    );
    db.run(
      `INSERT INTO plexus_interactions (interaction_id, scope_id, source_kind, session_id, title, prompt, options_json, status, run_id, parent_session_id, created_at, updated_at)
       VALUES ('int_legacy_1', 'session:dwfrun_legacy_1', 'agent_decision', 'legacy-sess', 'Old', 'Prompt', '[]', 'pending', 'dwfrun_legacy_1', NULL, ?, ?)`,
      now,
      now,
    );
    const updatedCount = backfillLegacyInteractionOwnership(db);
    expect(updatedCount).toBe(1);
    const intRow = db
      .prepare(
        "SELECT scope_id, owner_host, parent_session_id FROM plexus_interactions WHERE interaction_id = 'int_legacy_1'",
      )
      .get() as { scope_id: string; owner_host: string; parent_session_id: string };
    expect(intRow.scope_id).toBe("run:dwfrun_legacy_1");
    expect(intRow.owner_host).toBe("kettu");
    expect(intRow.parent_session_id).toBe("kettu-sess-legacy");

    // 4. Outbox full-lifecycle wake_id idempotency, freshness verification after retarget, and fail() CAS never resurrecting cancelled rows
    const outbox = new OutboxStore(db);
    const e1 = outbox.enqueue({
      topic: "host.wakeup",
      laneKey: "owner:antigravity:old",
      ownerHost: "antigravity",
      ownerSessionId: "old",
      runId: "r-cas-1",
      wakeId: "wake:10:antigravity:old",
      payload: { eventSeq: 10, ownerHost: "antigravity", sessionId: "old", message: "hello" },
    });
    expect(e1.enqueued).toBe(true);

    const [claimed] = outbox.claimBatch(10);
    expect(claimed).toBeDefined();
    const staleGuard = {
      claimToken: claimed!.claimToken!,
      deliveryEpoch: claimed!.deliveryEpoch,
    };
    expect(outbox.verifyClaimedFreshness(claimed!.id, staleGuard)).toBeDefined();

    // Hot retarget bumps delivery_epoch & clears claim_token -> stale guard is rejected!
    const retargeted = outbox.retargetPendingByRun("r-cas-1", {
      ownerHost: "kettu",
      ownerSessionId: "new-kettu",
    });
    expect(retargeted).toBe(1);
    expect(outbox.verifyClaimedFreshness(claimed!.id, staleGuard)).toBeUndefined();
    expect(outbox.complete(claimed!.id, staleGuard)).toBe(false);

    // Re-claim fresh epoch and complete -> full-lifecycle wake_id blocks re-enqueueing after completion!
    const [freshClaim] = outbox.claimBatch(10);
    expect(freshClaim?.ownerHost).toBe("kettu");
    const freshGuard = {
      claimToken: freshClaim!.claimToken!,
      deliveryEpoch: freshClaim!.deliveryEpoch,
    };
    expect(outbox.complete(freshClaim!.id, freshGuard)).toBe(true);
    const dup = outbox.enqueue({
      topic: "host.wakeup",
      wakeId: freshClaim!.wakeId!,
      payload: { message: "dup" },
    });
    expect(dup.enqueued).toBe(false);

    // fail() CAS must never resurrect a cancelled row
    const e2 = outbox.enqueue({
      topic: "host.wakeup",
      runId: "r-cancel-1",
      wakeId: "wake:20:kettu:s1",
      payload: { message: "cancel me" },
    });
    const [c2] = outbox.claimBatch(10);
    const g2 = { claimToken: c2!.claimToken!, deliveryEpoch: c2!.deliveryEpoch };
    expect(outbox.cancelByRun("r-cancel-1")).toBe(1);
    expect(outbox.fail(e2.id, "late-failure", 1000, 5, g2)).toBe(false);
    const rowAfterCancel = db
      .prepare("SELECT status FROM plexus_outbox WHERE id = ?")
      .get(e2.id) as { status: string };
    expect(rowAfterCancel.status).toBe("cancelled");
  });

  it("closes Codex P0-6 & P0-10: zero duplicate sends on post-delivery SQLITE_BUSY, Outbox pendingFinalizers recovery, and two-generation adapter pinning", async () => {
    const root = mkdtempSync(join(tmpdir(), "plexus-p06-p010-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const paths = resolvePlexusPaths({ plexusHome: join(root, ".plexus") });
    const daemon = new PlexusDaemon({ paths, enableLock: false });
    cleanups.push(() => daemon.stop());
    const conn = await daemon.start();

    // P0-6A: Inject SQLITE_BUSY on wakeup.delivered bus.publish AFTER external HTTP 200 -> must send strictly ONCE
    let callbackCount = 0;
    const srv = createServer((_req, res) => {
      callbackCount += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
    const port = (srv.address() as AddressInfo).port;

    await fetch(`${conn.url}/api/host/bridges/register`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${conn.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        hostKind: "kettu",
        bridgeId: "kettu-p06",
        callbackUrl: `http://127.0.0.1:${port}/plexus/wakeup`,
        callbackToken: "tok-p06-1234567890",
      }),
    });

    let failDeliveredPublishOnce = true;
    const origPublish = daemon.bus.publish.bind(daemon.bus);
    daemon.bus.publish = ((input) => {
      if (input.type === "wakeup.delivered" && failDeliveredPublishOnce) {
        failDeliveredPublishOnce = false;
        throw new Error("SQLITE_BUSY: database is locked");
      }
      return origPublish(input);
    }) as typeof daemon.bus.publish;

    daemon.bus.publish({
      scope: "run:p06-once",
      type: "workflow.notification",
      payload: {
        kind: "settled",
        runId: "p06-once",
        runName: "OnceFlow",
        ownerHost: "kettu",
        parentSessionId: "kettu-p06-s1",
        status: "stopped",
        reason: "user",
      },
    });
    const d1 = Date.now() + 4_000;
    while (
      Date.now() < d1 &&
      daemon.outbox.getLatestWakeupStatusForRun("p06-once")?.state !== "delivered"
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await new Promise((r) => setTimeout(r, 200));
    expect(callbackCount).toBe(1);
    expect(daemon.outbox.getLatestWakeupStatusForRun("p06-once")?.state).toBe("delivered");

    // P0-6B: Transient errors on verifyClaimedFreshness / fail / markDeadLetter never strand rows in 'running'
    const isoDb = new PlexusDatabase({ dbPath: join(root, "outbox-fin.db") });
    cleanups.push(() => isoDb.close());
    const isoOutbox = new OutboxStore(isoDb);
    const rVerify = isoOutbox.enqueue({ topic: "t.verify", payload: { n: 1 } });
    const rFail = isoOutbox.enqueue({ topic: "t.fail", payload: { n: 2 } });
    const rDead = isoOutbox.enqueue({ topic: "t.dead", payload: { n: 3 } });

    let throwVerifyOnce = true;
    let throwFailOnce = true;
    let throwDeadOnce = true;
    const origVerify = isoOutbox.verifyClaimedFreshness.bind(isoOutbox);
    const origFail = isoOutbox.fail.bind(isoOutbox);
    const origDead = isoOutbox.markDeadLetter.bind(isoOutbox);
    isoOutbox.verifyClaimedFreshness = ((id, guard) => {
      if (id === rVerify.id && throwVerifyOnce) {
        throwVerifyOnce = false;
        throw new Error("SQLITE_BUSY verify");
      }
      return origVerify(id, guard);
    }) as typeof isoOutbox.verifyClaimedFreshness;
    isoOutbox.fail = ((id, err, backoff, max, guard) => {
      if (id === rFail.id && throwFailOnce) {
        throwFailOnce = false;
        throw new Error("SQLITE_BUSY fail");
      }
      return origFail(id, err, backoff, max, guard);
    }) as typeof isoOutbox.fail;
    isoOutbox.markDeadLetter = ((id, err, guard) => {
      if (id === rDead.id && throwDeadOnce) {
        throwDeadOnce = false;
        throw new Error("SQLITE_BUSY dead_letter");
      }
      return origDead(id, err, guard);
    }) as typeof isoOutbox.markDeadLetter;

    const worker = new OutboxWorker({
      store: isoOutbox,
      lanes: daemon.lanes,
      backoffMs: 5,
      maxAttempts: 3,
      pollMs: 60_000,
    });
    cleanups.push(() => worker.dispose());
    let verifyHandled = 0;
    worker.registerHandler("t.verify", async () => {
      verifyHandled += 1;
    });
    worker.registerHandler("t.fail", async () => {
      throw new Error("transient handler failure");
    });
    worker.registerHandler("t.dead", async () => {
      throw new OutboxDeliveryError("permanent failure", {
        deadLetterReason: "session_not_found",
      });
    });

    await worker.drainOnce();
    // Wait briefly for 5ms release backoff, then flush pendingFinalizers and process released rVerify
    await new Promise((r) => setTimeout(r, 20));
    await worker.drainOnce();
    await new Promise((r) => setTimeout(r, 20));
    await worker.drainOnce();

    const runningRows = isoDb
      .prepare(`SELECT id, status FROM plexus_outbox WHERE status = 'running'`)
      .all();
    expect(runningRows).toHaveLength(0);
    expect(verifyHandled).toBe(1);
    const statusMap = new Map(
      (
        isoDb.prepare(`SELECT id, status FROM plexus_outbox`).all() as Array<{
          id: number;
          status: string;
        }>
      ).map((r) => [r.id, r.status]),
    );
    expect(statusMap.get(rVerify.id)).toBe("completed");
    expect(statusMap.get(rDead.id)).toBe("dead");
    expect(["pending", "dead"]).toContain(statusMap.get(rFail.id));

    // P0-10: Two-generation adapter pinning keeps Gen A alive across syncConfiguredHarnesses until last Gen A session terminates
    let genADisposed = 0;
    let genBDisposed = 0;
    const makeGenAdapter = (gen: "A" | "B"): HarnessAdapter => {
      const ownsModel = (t: ModelTarget) => t.harnessId === "dsh-gen" || t.providerId === "dsh-gen";
      return {
        capabilities: async () => ({
          harnessId: "dsh-gen",
          displayName: `DSH Gen ${gen}`,
          tiers: ["L1"],
          nativeRuntimeAvailable: true,
          nativeUiPushAvailable: true,
          supportsNativeDeepLink: false,
          ownedModelPrefixes: ["dsh-gen"],
        }),
        dispose: () => {
          if (gen === "A") genADisposed += 1;
          else genBDisposed += 1;
        },
        runtime: {
          harnessId: "dsh-gen",
          tier: "L1",
          isAvailable: async () => true,
          ownsModel,
          spawnSession: async (input): Promise<SessionRecord> => ({
            sessionId: input.sessionId,
            harnessId: "dsh-gen",
            runtimeTier: "L1",
            modelTarget: input.modelTarget,
            cwd: input.cwd,
            workspaceMode: "inherit",
            status: "idle",
            role: `gen-${gen}`,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          }),
          sendTurn: async () => ({
            status: "completed",
            text: `from-${gen}`,
            inputTokens: 1,
            outputTokens: 1,
            totalTokens: 2,
          }),
          cancelSession: async () => {},
          terminateSession: async () => {},
          getSessionStatus: async () => undefined,
        },
      };
    };

    let currentGen: "A" | "B" = "A";
    const origCreateTransport = daemon.transports.create.bind(daemon.transports);
    daemon.transports.create = ((profile, deps) => {
      if (profile.id === "dsh-gen") return makeGenAdapter(currentGen);
      return origCreateTransport(profile, deps);
    }) as typeof daemon.transports.create;
    daemon.harnesses.upsert({
      id: "dsh-gen",
      displayName: "DSH Gen",
      transport: "acp-stdio",
      command: "__mock_dsh_gen__",
      args: ["acp"],
      modelInjection: { mode: "none" },
      permissionPolicy: "auto-edit",
      advertiseFsWrite: false,
      injectPlexusMcp: false,
      enabled: true,
      defaultForExternalModels: false,
      env: {},
    });
    await daemon.syncConfiguredHarnesses();

    const adpA = daemon.getAdapter("dsh-gen")!;
    await adpA.runtime.spawnSession({
      sessionId: "sess-gen-a-1",
      cwd: root,
      modelTarget: { harnessId: "dsh-gen", providerId: "dsh-gen", modelId: "m1" },
      permission: "work",
    });

    // Hot-swap to Gen B -> Gen A MUST NOT be disposed while sess-gen-a-1 is pinned!
    currentGen = "B";
    await daemon.syncConfiguredHarnesses();
    expect(genADisposed).toBe(0);
    expect(genBDisposed).toBe(0);

    const pinnedForOld = daemon.getAdapterForSession("sess-gen-a-1", "dsh-gen")!;
    const latestForNew = daemon.getAdapter("dsh-gen")!;
    expect(pinnedForOld).not.toBe(latestForNew);
    expect(
      (
        await pinnedForOld.runtime.sendTurn({
          sessionId: "sess-gen-a-1",
          prompt: "hi",
        })
      ).text,
    ).toBe("from-A");
    expect(
      (
        await latestForNew.runtime.sendTurn({
          sessionId: "sess-gen-b-1",
          prompt: "hi",
        })
      ).text,
    ).toBe("from-B");

    // Terminating the last Gen A session unpins and disposes Gen A cleanly
    await pinnedForOld.runtime.terminateSession!("sess-gen-a-1");
    expect(genADisposed).toBe(1);
    expect(genBDisposed).toBe(0);

    // P0-10A (Round 2): Hot-reload while Gen B spawnSession() is in flight MUST NOT prematurely dispose Gen B,
    // and P0-10B (Round 2): ModelSwitchService.switchSessionModel() MUST cancel/terminate on the pinned Gen B (NOT Gen C)!
    let genCDisposed = 0;
    const cancelLog: string[] = [];
    const termLog: string[] = [];
    let releaseGenBSpawn: (() => void) | undefined;

    const makeTrackedGenAdapter = (gen: "B2" | "C"): HarnessAdapter => {
      const ownsModel = (t: ModelTarget) => t.harnessId === "dsh-gen" || t.providerId === "dsh-gen";
      return {
        capabilities: async () => ({
          harnessId: "dsh-gen",
          displayName: `DSH Gen ${gen}`,
          tiers: ["L1"],
          nativeRuntimeAvailable: true,
          nativeUiPushAvailable: true,
          supportsNativeDeepLink: false,
          ownedModelPrefixes: ["dsh-gen"],
        }),
        dispose: () => {
          if (gen === "B2") genBDisposed += 1;
          else genCDisposed += 1;
        },
        runtime: {
          harnessId: "dsh-gen",
          tier: "L1",
          isAvailable: async () => true,
          ownsModel,
          spawnSession: async (input): Promise<SessionRecord> => {
            if (gen === "B2" && input.sessionId === "sess-inflight-b2") {
              await new Promise<void>((r) => {
                releaseGenBSpawn = r;
              });
            }
            return {
              sessionId: input.sessionId,
              harnessId: "dsh-gen",
              runtimeTier: "L1",
              modelTarget: input.modelTarget,
              cwd: input.cwd,
              workspaceMode: "inherit",
              status: "idle",
              createdAt: Date.now(),
              updatedAt: Date.now(),
            };
          },
          sendTurn: async () => ({
            status: "completed",
            text: `from-${gen}`,
            inputTokens: 1,
            outputTokens: 1,
            totalTokens: 2,
          }),
          cancelSession: async (sid) => {
            cancelLog.push(`${gen}:${sid}`);
          },
          terminateSession: async (sid) => {
            termLog.push(`${gen}:${sid}`);
          },
          getSessionStatus: async () => undefined,
        },
      };
    };

    let trackedGen: "B2" | "C" = "B2";
    daemon.transports.create = ((profile, deps) => {
      if (profile.id === "dsh-gen") return makeTrackedGenAdapter(trackedGen);
      return origCreateTransport(profile, deps);
    }) as typeof daemon.transports.create;
    await daemon.syncConfiguredHarnesses();
    const adpB2 = daemon.getAdapter("dsh-gen")!;
    const genBDisposedBefore = genBDisposed;

    // Start two sessions on B2: one already established, one suspended mid-spawn
    const s2 = await adpB2.runtime.spawnSession({
      sessionId: "sess-b2-keep",
      cwd: root,
      modelTarget: { harnessId: "dsh-gen", providerId: "dsh-gen", modelId: "m1" },
      permission: "work",
    });
    daemon.sessions.upsert(s2, { mode: "session", scopeId: "session:sess-b2-keep" });

    const inflightSpawnP = adpB2.runtime.spawnSession({
      sessionId: "sess-inflight-b2",
      cwd: root,
      modelTarget: { harnessId: "dsh-gen", providerId: "dsh-gen", modelId: "m1" },
      permission: "work",
    });
    while (!releaseGenBSpawn) {
      await new Promise((r) => setTimeout(r, 5));
    }

    // Hot-swap to Gen C while B2 spawn is in flight -> B2 MUST NOT be disposed!
    trackedGen = "C";
    await daemon.syncConfiguredHarnesses();
    expect(genBDisposed).toBe(genBDisposedBefore);

    const s1 = await (() => {
      releaseGenBSpawn!();
      return inflightSpawnP;
    })();
    daemon.sessions.upsert(s1, { mode: "session", scopeId: "session:sess-inflight-b2" });
    expect(daemon.getAdapterForSession("sess-inflight-b2", "dsh-gen")).toBe(adpB2);

    // ModelSwitchService on sess-inflight-b2 MUST cancel & terminate on B2 (NOT C!), while keeping B2 alive for sess-b2-keep
    await daemon.modelSwitch.switchSessionModel({
      sessionId: "sess-inflight-b2",
      targetModel: "dsh-gen/m2",
    });
    expect(cancelLog).toEqual(["B2:sess-inflight-b2"]);
    expect(termLog).toEqual(["B2:sess-inflight-b2"]);
    expect(genBDisposed).toBe(genBDisposedBefore);
    expect(daemon.getAdapterForSession("sess-b2-keep", "dsh-gen")).toBe(adpB2);

    // Terminating last B2 session finally disposes B2 cleanly (and never touches C)
    await adpB2.runtime.terminateSession!("sess-b2-keep");
    expect(genBDisposed).toBe(genBDisposedBefore + 1);
    expect(genCDisposed).toBe(0);

    // Codex Round-3 P0-10: Late-completing older/retired generation MUST NEVER overwrite a newer pin,
    // and concurrent standalone turns across a hot reload serialize cleanly inside the session lane!
    const adpC = daemon.getAdapter("dsh-gen")!;
    daemon.pinSessionAdapter("sess-gen-monotonic", adpC);
    daemon.pinSessionAdapter("sess-gen-monotonic", adpB2);
    expect(daemon.getAdapterForSession("sess-gen-monotonic", "dsh-gen")).toBe(adpC);

    // Codex Round-4 Item 7: `withSessionAdapter` protects Gen C across pre-spawn `isAvailable()` during hot reload!
    let releaseCPreCheck: (() => void) | undefined;
    const preCheckP = daemon.withSessionAdapter("sess-precheck-c", "dsh-gen", async (adp) => {
      expect(adp).toBe(adpC);
      await new Promise<void>((r) => {
        releaseCPreCheck = r;
      });
      return true;
    });
    while (!releaseCPreCheck) {
      await new Promise((r) => setTimeout(r, 5));
    }
    trackedGen = "B2";
    await daemon.syncConfiguredHarnesses();
    // Gen C MUST stay alive (not disposed!) while `withSessionAdapter` holds an op reference!
    expect(genCDisposed).toBe(0);
    releaseCPreCheck!();
    expect(await preCheckP).toBe(true);
    // Once unreferenced and unpinned (after unpinning monotonic test session), Gen C disposes cleanly
    daemon.unpinSessionAdapter("sess-gen-monotonic", adpC);
    expect(genCDisposed).toBe(1);
  });
});
