#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AntigravityHarnessAdapter, installAntigravityPlugin } from "@plexus/adapter-antigravity";
import {
  PlexusDaemon,
  KanbanService,
  TeamworkService,
  WorkflowRunService,
  WorkspaceManager,
  computeDaemonBuildHash,
  isProcessAlive,
  readDaemonConnection,
  readDaemonLock,
  resolvePlexusPaths,
  type PlexusPaths,
} from "@plexus/core";

export interface CliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

export interface DaemonClientTarget {
  url: string;
  token: string;
}

function parseFlags(args: string[]): { positional: string[]; flags: Record<string, string | boolean> } {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }
    const eqIdx = token.indexOf("=");
    if (eqIdx !== -1) {
      flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
      continue;
    }
    const key = token.slice(2);
    const next = args[i + 1];
    if (next && !next.startsWith("--")) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = true;
    }
  }
  return { positional, flags };
}

function flagStr(flags: Record<string, string | boolean>, name: string): string | undefined {
  const v = flags[name];
  return typeof v === "string" ? v : undefined;
}

function flagJson<T = Record<string, unknown>>(
  flags: Record<string, string | boolean>,
  name: string,
): T | undefined {
  const s = flagStr(flags, name);
  return s ? (JSON.parse(s) as T) : undefined;
}

async function stopDaemonGracefully(
  target: DaemonClientTarget,
  ifIdle = false,
): Promise<{ ok: boolean; status: number }> {
  try {
    const res = await fetch(`${target.url}/api/shutdown${ifIdle ? "?ifIdle=1" : ""}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${target.token}` },
      signal: AbortSignal.timeout(4_000),
    });
    return { ok: res.ok, status: res.status };
  } catch {
    return { ok: false, status: 0 };
  }
}

async function waitForDaemonExit(paths: PlexusPaths, pid: number, timeoutMs = 4_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const alive = isProcessAlive(pid);
    const lock = readDaemonLock(paths.lockPath);
    if (!alive && !lock) return true;
    await new Promise((r) => setTimeout(r, 80));
  }
  return !isProcessAlive(pid);
}

async function resolveTarget(
  flags: Record<string, string | boolean>,
  paths: PlexusPaths,
  autoAttach = false,
  io?: CliIo,
): Promise<DaemonClientTarget> {
  const explicitUrl = flagStr(flags, "url") ?? process.env.PLEXUS_URL;
  const explicitToken = flagStr(flags, "token") ?? process.env.PLEXUS_TOKEN;
  if (explicitUrl && explicitToken) {
    return { url: explicitUrl.replace(/\/+$/, ""), token: explicitToken };
  }

  const existing = readDaemonConnection(paths);
  if (existing) {
    if (autoAttach) {
      const expectedHash = computeDaemonBuildHash();
      let remoteHash: string | undefined;
      try {
        const res = await fetch(`${existing.url}/api/health`, {
          headers: { Authorization: `Bearer ${existing.token}` },
          signal: AbortSignal.timeout(1500),
        });
        if (res.ok) {
          const info = (await res.json()) as { buildHash?: string };
          remoteHash = info.buildHash;
        }
      } catch {
        remoteHash = undefined;
      }

      if (remoteHash && remoteHash !== expectedHash) {
        const stopped = await stopDaemonGracefully(
          { url: existing.url, token: existing.token },
          true,
        );
        if (stopped.ok) {
          await waitForDaemonExit(paths, existing.lock.pid);
        } else if (stopped.status === 409) {
          io?.stderr(
            `[plexus] Running daemon uses older build (${remoteHash.slice(0, 8)} != ${expectedHash.slice(0, 8)}) with active runs; reusing existing daemon.`,
          );
          return { url: existing.url, token: existing.token };
        }
      } else {
        return { url: existing.url, token: existing.token };
      }
    } else {
      return { url: existing.url, token: existing.token };
    }
  }

  const rechecked = readDaemonConnection(paths);
  if (rechecked) {
    return { url: rechecked.url, token: rechecked.token };
  }

  if (!autoAttach) {
    throw new Error(
      `Plexus daemon is not running under ${paths.homeDir}. Start it with "plexus daemon start" or pass --url / --token.`,
    );
  }

  // Spawn detached daemon process and wait briefly for lockfile readiness.
  const child = spawn(process.execPath, [resolve(__dirnameFallback()), "daemon", "start"], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, PLEXUS_HOME: paths.homeDir },
    windowsHide: true,
  });
  child.unref();

  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const conn = readDaemonConnection(paths);
    if (conn) return { url: conn.url, token: conn.token };
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for auto-started Plexus daemon under ${paths.homeDir}`);
}

function __dirnameFallback(): string {
  return resolve(process.argv[1] ?? "");
}

async function apiRequest(
  target: DaemonClientTarget,
  method: string,
  path: string,
  body?: unknown,
): Promise<unknown> {
  const res = await fetch(`${target.url}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${target.token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  const parsed = text ? JSON.parse(text) : {};
  if (!res.ok) {
    throw new Error(`Daemon API ${method} ${path} failed (${res.status}): ${JSON.stringify(parsed)}`);
  }
  return parsed;
}

export async function runCli(
  argv: string[],
  io: CliIo = { stdout: (l) => console.log(l), stderr: (l) => console.error(l) },
): Promise<number> {
  const { positional, flags } = parseFlags(argv);
  const group = positional[0];
  const action = positional[1];
  const paths = resolvePlexusPaths({
    env: {
      ...process.env,
      ...(flagStr(flags, "home") ? { PLEXUS_HOME: flagStr(flags, "home") } : {}),
    },
  });

  if (!group || group === "help" || flags.help) {
    io.stdout(
      "Usage: plexus <daemon|plugin|workflow|kanban|team|message|session|artifact|adapters|harnesses|providers> <action> [--flags]",
    );
    return 0;
  }

  if (group === "plugin") {
    if (action === "install") {
      const which = positional[2] ?? "antigravity";
      if (which !== "antigravity") {
        throw new Error(`Unsupported plugin target: ${which}`);
      }
      const targetArg = flagStr(flags, "target");
      const installed = installAntigravityPlugin({
        ...(targetArg ? { targetDir: resolve(targetArg) } : {}),
      });
      io.stdout(JSON.stringify({ ok: true, plugin: "antigravity", ...installed }, null, 2));
      return 0;
    }
    throw new Error(`Unknown plugin subcommand: ${action}`);
  }

  if (group === "daemon" && action === "fingerprint") {
    io.stdout(JSON.stringify({ buildHash: computeDaemonBuildHash() }));
    return 0;
  }

  if (group === "daemon" && action === "stop") {
    const existing = readDaemonConnection(paths);
    if (!existing) {
      io.stdout(JSON.stringify({ ok: true, stopped: false, reason: "not_running" }));
      return 0;
    }
    const res = await stopDaemonGracefully(
      { url: existing.url, token: existing.token },
      false,
    );
    const exited = res.ok ? await waitForDaemonExit(paths, existing.lock.pid) : false;
    io.stdout(
      JSON.stringify({
        ok: true,
        stopped: exited || !isProcessAlive(existing.lock.pid),
        pid: existing.lock.pid,
      }),
    );
    return 0;
  }

  if (group === "daemon" && action === "start") {
    const port = Number(flagStr(flags, "port") ?? process.env.PLEXUS_PORT ?? "0");
    const explicitUiDir = flagStr(flags, "ui-dir") ?? process.env.PLEXUS_UI_DIR;
    const defaultUiDir = resolve(
      dirname(fileURLToPath(import.meta.url)),
      "../../../apps/web/dist",
    );
    const staticUiDir = explicitUiDir ?? (existsSync(defaultUiDir) ? defaultUiDir : undefined);

    const daemon = new PlexusDaemon({
      paths,
      port,
      enableLock: true,
      staticUiDir,
      inheritHostPermissions: true,
    });
    if (process.env.ANTIGRAVITY_LS_ADDRESS?.trim() && process.env.ANTIGRAVITY_CSRF_TOKEN?.trim()) {
      daemon.registerAdapter(new AntigravityHarnessAdapter(), "antigravity");
    }
    await daemon.syncConfiguredHarnesses();

    const workflows = new WorkflowRunService(daemon);
    const kanban = new KanbanService(daemon);
    const workspaces = new WorkspaceManager(daemon);
    const team = new TeamworkService(daemon);
    workflows.registerRoutes(daemon);
    kanban.registerRoutes(daemon);
    workspaces.registerRoutes(daemon);
    team.registerRoutes(daemon, { workflows, kanban });
    let stopping = false;
    const stopDaemon = async () => {
      if (stopping) return;
      stopping = true;
      await daemon.stop();
      process.exit(0);
    };
    daemon.setShutdownHandler(stopDaemon);
    const info = await daemon.start();
    workflows.recoverOrphansOnBoot();
    io.stdout(
      JSON.stringify({
        ok: true,
        ...info,
        homeDir: paths.homeDir,
        staticUiDir: staticUiDir ?? null,
        adapters: daemon.listAdapters().map((a) => a.harnessId),
      }),
    );

    process.once("SIGINT", () => void stopDaemon());
    process.once("SIGTERM", () => void stopDaemon());
    await new Promise(() => {});
    return 0;
  }

  const target = await resolveTarget(flags, paths, flags["auto-attach"] === true, io);

  let result: unknown;
  if (group === "daemon" && action === "status") {
    result = await apiRequest(target, "GET", "/api/health");
  } else if (group === "workflow") {
    const cwd = flagStr(flags, "cwd") ?? process.cwd();
    const scriptText =
      flagStr(flags, "script") ??
      (flagStr(flags, "file") ? readFileSync(flagStr(flags, "file")!, "utf8") : undefined);
    switch (action) {
      case "prepare":
        result = await apiRequest(target, "POST", "/api/workflows/prepare", {
          cwd,
          scriptText,
          savedWorkflowId: flagStr(flags, "hub-id"),
          subagentModel: flagStr(flags, "subagent-model"),
          args: flagJson(flags, "args"),
        });
        break;
      case "launch":
        result = await apiRequest(target, "POST", "/api/workflows/launch", {
          cwd,
          scriptText,
          savedWorkflowId: flagStr(flags, "hub-id"),
          name: flagStr(flags, "name"),
          subagentModel: flagStr(flags, "subagent-model"),
          args: flagJson(flags, "args"),
          maxConcurrency: flagStr(flags, "concurrency")
            ? Number(flagStr(flags, "concurrency"))
            : undefined,
          confirmed: flags.confirm === true || flags.confirmed === true,
        });
        break;
      case "list":
        result = await apiRequest(target, "GET", "/api/workflows");
        break;
      case "status":
        result = await apiRequest(target, "GET", `/api/workflows/${encodeURIComponent(positional[2]!)}`);
        break;
      case "resume":
        result = await apiRequest(
          target,
          "POST",
          `/api/workflows/${encodeURIComponent(positional[2]!)}/resume`,
          { maxConcurrency: flagStr(flags, "concurrency") ? Number(flagStr(flags, "concurrency")) : undefined },
        );
        break;
      case "amend":
        result = await apiRequest(
          target,
          "POST",
          `/api/workflows/${encodeURIComponent(positional[2]!)}/amend`,
          { scriptText, subagentModel: flagStr(flags, "subagent-model") },
        );
        break;
      case "fill-hole":
        result = await apiRequest(
          target,
          "POST",
          `/api/workflows/${encodeURIComponent(positional[2]!)}/holes/${encodeURIComponent(positional[3]!)}/fill`,
          { body: flagStr(flags, "body") ?? flagStr(flags, "code") ?? scriptText },
        );
        break;
      case "stop":
        result = await apiRequest(
          target,
          "POST",
          `/api/workflows/${encodeURIComponent(positional[2]!)}/stop`,
          {},
        );
        break;
      case "delete":
        result = await apiRequest(
          target,
          "DELETE",
          `/api/workflows/${encodeURIComponent(positional[2]!)}`,
        );
        break;
      case "hub":
        result = await apiRequest(target, "GET", `/api/workflows/hub?cwd=${encodeURIComponent(cwd)}`);
        break;
      default:
        throw new Error(`Unknown workflow subcommand: ${action}`);
    }
  } else if (group === "kanban") {
    switch (action) {
      case "boards":
        result = await apiRequest(target, "GET", "/api/kanban/boards");
        break;
      case "create-board":
        result = await apiRequest(target, "POST", "/api/kanban/boards", {
          name: flagStr(flags, "name") ?? positional[2] ?? "Sprint Board",
          cwd: flagStr(flags, "cwd") ?? process.cwd(),
          policy: { readOnlyCoordinator: flags["read-only-coordinator"] === true },
        });
        break;
      case "create-card": {
        const modelRaw = flagStr(flags, "model");
        const dependsRaw = flagStr(flags, "depends-on");
        const acceptanceRaw = flagStr(flags, "acceptance");
        const workspaceMode = flagStr(flags, "workspace-mode");
        let targetSpec: { harnessId: string; providerId: string; modelId: string } | undefined;
        if (modelRaw?.trim()) {
          const t = modelRaw.trim();
          const s = t.indexOf("/");
          if (s === -1) targetSpec = { harnessId: "default", providerId: "default", modelId: t };
          else {
            const h = t.slice(0, s);
            const m = t.slice(s + 1);
            if (h.includes(":")) {
              const [hid, pid] = h.split(":", 2);
              targetSpec = { harnessId: hid || "default", providerId: pid || hid || "default", modelId: m };
            } else {
              targetSpec = { harnessId: h, providerId: h, modelId: m };
            }
          }
        }
        const dependsOn = dependsRaw ? dependsRaw.split(",").map((v) => v.trim()).filter(Boolean) : undefined;
        let acceptanceCriteria: string[] | undefined;
        if (acceptanceRaw) {
          acceptanceCriteria = acceptanceRaw.trim().startsWith("[")
            ? (JSON.parse(acceptanceRaw) as string[])
            : acceptanceRaw.split(",").map((v) => v.trim()).filter(Boolean);
        }
        result = await apiRequest(
          target,
          "POST",
          `/api/kanban/boards/${encodeURIComponent(flagStr(flags, "board")!)}/cards`,
          {
            title: flagStr(flags, "title") ?? positional[2],
            description: flagStr(flags, "desc") ?? "",
            column: flagStr(flags, "column") ?? "Ready",
            ...(workspaceMode ? { workspaceMode } : {}),
            ...(dependsOn ? { dependsOn } : {}),
            ...(acceptanceCriteria ? { acceptanceCriteria } : {}),
            ...(targetSpec ? { target: targetSpec } : {}),
          },
        );
        break;
      }
      case "move":
        result = await apiRequest(
          target,
          "POST",
          `/api/kanban/cards/${encodeURIComponent(positional[2]!)}/move`,
          { column: positional[3] },
        );
        break;
      case "claim":
        result = await apiRequest(
          target,
          "POST",
          `/api/kanban/cards/${encodeURIComponent(positional[2]!)}/claim`,
          { workerSessionId: flagStr(flags, "worker") ?? "cli-worker" },
        );
        break;
      case "release":
        result = await apiRequest(
          target,
          "POST",
          `/api/kanban/cards/${encodeURIComponent(positional[2]!)}/release`,
          { targetColumn: flagStr(flags, "column") ?? "Review" },
        );
        break;
      case "reclaim":
        result = await apiRequest(
          target,
          "POST",
          `/api/kanban/boards/${encodeURIComponent(positional[2]!)}/reclaim`,
          {},
        );
        break;
      case "mention":
        result = await apiRequest(
          target,
          "POST",
          `/api/kanban/boards/${encodeURIComponent(positional[2]!)}/mention`,
          {
            fromSessionId: flagStr(flags, "from") ?? "cli",
            message: flagStr(flags, "message") ?? positional.slice(3).join(" "),
          },
        );
        break;
      default:
        throw new Error(`Unknown kanban subcommand: ${action}`);
    }
  } else if (group === "team") {
    switch (action) {
      case "list":
        result = await apiRequest(target, "GET", "/api/teamwork/runs");
        break;
      case "create":
        result = await apiRequest(target, "POST", "/api/teamwork/runs", {
          title: flagStr(flags, "title") ?? positional[2] ?? "Team Run",
          cwd: flagStr(flags, "cwd") ?? process.cwd(),
          specProvider: flagStr(flags, "spec-provider") ?? flagStr(flags, "spec"),
          ...(flagStr(flags, "stages") ? { stages: flagJson(flags, "stages") } : {}),
          ...(flagStr(flags, "initial-stage") ? { initialStage: flagStr(flags, "initial-stage") } : {}),
        });
        break;
      case "assign": {
        const teamRunId = flagStr(flags, "run") ?? positional[2];
        const name = flagStr(flags, "name") ?? positional[3];
        const role = flagStr(flags, "role") ?? positional[4];
        if (!teamRunId || !name || !role) {
          throw new Error("team assign requires <teamRunId> --name <name> --role <role>");
        }
        result = await apiRequest(
          target,
          "POST",
          `/api/teamwork/runs/${encodeURIComponent(teamRunId)}/roles`,
          { id: name, name, role },
        );
        break;
      }
      case "gate":
        result = await apiRequest(
          target,
          "POST",
          `/api/teamwork/runs/${encodeURIComponent(positional[2]!)}/gates`,
          {
            gateId: flagStr(flags, "gate") ?? positional[3],
            passed: flags.fail !== true,
            evidence: flagStr(flags, "evidence"),
          },
        );
        break;
      case "advance":
        result = await apiRequest(
          target,
          "POST",
          `/api/teamwork/runs/${encodeURIComponent(positional[2]!)}/advance`,
          {},
        );
        break;
      case "loop-back": {
        const teamRunId = flagStr(flags, "run") ?? positional[2];
        const targetStage = flagStr(flags, "to") ?? flagStr(flags, "target") ?? positional[3];
        if (!teamRunId || !targetStage) {
          throw new Error("team loop-back requires <teamRunId> --to <stageId>");
        }
        result = await apiRequest(
          target,
          "POST",
          `/api/teamwork/runs/${encodeURIComponent(teamRunId)}/loop-back`,
          { targetStage, ...(flagStr(flags, "reason") ? { reason: flagStr(flags, "reason") } : {}) },
        );
        break;
      }
      default:
        throw new Error(`Unknown team subcommand: ${action}`);
    }
  } else if (group === "message") {
    if (action === "send") {
      result = await apiRequest(target, "POST", "/api/messages", {
        scope: flagStr(flags, "scope") ?? "global",
        kind: flagStr(flags, "kind") ?? "peer_send",
        fromSessionId: flagStr(flags, "from") ?? "cli",
        toSessionId: flagStr(flags, "to"),
        body: flagStr(flags, "body") ?? positional.slice(2).join(" "),
      });
    } else if (action === "list") {
      result = await apiRequest(
        target,
        "GET",
        `/api/messages${flagStr(flags, "scope") ? `?scope=${encodeURIComponent(flagStr(flags, "scope")!)}` : ""}`,
      );
    } else if (action === "reply") {
      result = await apiRequest(
        target,
        "POST",
        `/api/escalations/${encodeURIComponent(positional[2]!)}/reply`,
        { answer: flagStr(flags, "answer") ?? positional.slice(3).join(" ") },
      );
    } else {
      throw new Error(`Unknown message subcommand: ${action}`);
    }
  } else if (group === "session" && action === "list") {
    result = await apiRequest(target, "GET", "/api/sessions");
  } else if (group === "artifact" && action === "list") {
    result = await apiRequest(target, "GET", "/api/artifacts");
  } else if (group === "adapters" && action === "list") {
    result = await apiRequest(target, "GET", "/api/adapters");
  } else if (group === "harnesses") {
    if (action === "list") {
      result = await apiRequest(target, "GET", "/api/harnesses");
    } else if (action === "probe") {
      const id = flagStr(flags, "id") ?? positional[2];
      if (!id) throw new Error("harnesses probe requires <harnessId>");
      result = await apiRequest(target, "POST", `/api/harnesses/${encodeURIComponent(id)}/probe`, {});
    } else {
      throw new Error(`Unknown harnesses subcommand: ${action}`);
    }
  } else if (group === "providers") {
    if (action === "list") {
      result = await apiRequest(target, "GET", "/api/providers");
    } else if (action === "upsert") {
      const id = flagStr(flags, "id") ?? positional[2];
      if (!id) throw new Error("providers upsert requires --id <providerId>");
      const protocol = flagStr(flags, "protocol") ?? "openai";
      const baseUrl = flagStr(flags, "base-url");
      const defaultModel = flagStr(flags, "model");
      if (!baseUrl || !defaultModel) {
        throw new Error("providers upsert requires --base-url <url> and --model <modelId>");
      }
      result = await apiRequest(target, "PUT", `/api/providers/${encodeURIComponent(id)}`, {
        displayName: flagStr(flags, "name") ?? id,
        protocol,
        baseUrl,
        defaultModel,
        ...(flagStr(flags, "api-key-env") ? { apiKeyEnvVar: flagStr(flags, "api-key-env") } : {}),
        ...(flagStr(flags, "api-key") ? { apiKey: flagStr(flags, "api-key") } : {}),
      });
    } else if (action === "remove") {
      const id = flagStr(flags, "id") ?? positional[2];
      if (!id) throw new Error("providers remove requires <providerId>");
      result = await apiRequest(target, "DELETE", `/api/providers/${encodeURIComponent(id)}`);
    } else {
      throw new Error(`Unknown providers subcommand: ${action}`);
    }
  } else {
    throw new Error(`Unsupported command: ${group} ${action ?? ""}`);
  }

  io.stdout(JSON.stringify(result, null, 2));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      if (code !== 0) process.exit(code);
    },
    (err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    },
  );
}
