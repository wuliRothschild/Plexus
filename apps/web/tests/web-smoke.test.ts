import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import React from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import {
  KanbanService,
  PlexusDaemon,
  TeamworkService,
  WorkflowRunService,
  resolvePlexusPaths,
} from "../../../packages/core/dist/index.js";
import {
  KanbanBoardView,
  ProvidersView,
  SessionInspectorView,
  TeamworkView,
  getMessages,
  usePlexusStore,
} from "@plexus/ui";
import { App } from "../src/App.js";
import { PlexusApiError, createPlexusClient } from "../src/api/plexus-client.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walkTsFiles(full));
    else if (/\.(ts|tsx)$/.test(entry)) out.push(full);
  }
  return out;
}

describe("@plexus/web standalone workbench & single-file cards", () => {
  it("enforces static import purity across apps/web/src", () => {
    const srcDir = resolve(import.meta.dirname, "../src");
    const files = walkTsFiles(srcDir);
    expect(files.length).toBeGreaterThanOrEqual(4);
    for (const file of files) {
      const code = readFileSync(file, "utf8");
      expect(code).not.toMatch(/from\s+["']@plexus\/workflow-engine["']/);
      expect(code).not.toMatch(/from\s+["']node:/);
    }
  });

  it("packages three self-contained SEP-1865 single-file HTML cards in dist-cards/", () => {
    const cardsDir = resolve(import.meta.dirname, "../dist-cards");
    for (const name of ["workflow-card.html", "kanban-card.html", "team-card.html"]) {
      const html = readFileSync(join(cardsDir, name), "utf8");
      expect(html).toContain("ui/initialize");
      expect(html).toContain("<script");
      expect(html).not.toMatch(/<script[^>]+src=["'][^"']+["']/i);
      expect(html).not.toMatch(/<link[^>]+rel=["']stylesheet["']/i);
    }
  });

  it("serves built SPA from live PlexusDaemon, pushes SSE across all 3 modes, and renders every mode", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "plexus-web-home-"));
    const repoDir = mkdtempSync(join(tmpdir(), "plexus-web-repo-"));
    cleanups.push(() => {
      rmSync(homeDir, { recursive: true, force: true });
      rmSync(repoDir, { recursive: true, force: true });
    });

    const distDir = resolve(import.meta.dirname, "../dist");
    const paths = resolvePlexusPaths({ plexusHome: homeDir, cwd: repoDir });
    const daemon = new PlexusDaemon({
      paths,
      port: 0,
      enableLock: false,
      staticUiDir: distDir,
    });
    const workflows = new WorkflowRunService(daemon);
    const kanban = new KanbanService(daemon);
    const teamwork = new TeamworkService(daemon);

    workflows.registerRoutes(daemon);
    kanban.registerRoutes(daemon);
    teamwork.registerRoutes(daemon);

    const conn = await daemon.start();
    cleanups.push(async () => {
      await daemon.stop();
    });

    const healthRes = await fetch(`${conn.url}/api/health`, {
      headers: { Authorization: `Bearer ${conn.token}` },
    });
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as { ok: boolean };
    expect(health.ok).toBe(true);

    const indexRes = await fetch(`${conn.url}/`);
    expect(indexRes.status).toBe(200);
    expect(indexRes.headers.get("content-type")).toContain("text/html");
    const indexHtml = await indexRes.text();
    expect(indexHtml).toContain("<title>Plexus</title>");
    expect(indexHtml).toContain("favicon.svg");

    const assetMatch = /src=["'](\/assets\/[^"']+)["']/.exec(indexHtml);
    expect(assetMatch?.[1]).toBeTruthy();
    const assetRes = await fetch(`${conn.url}${assetMatch![1]}`);
    expect(assetRes.status).toBe(200);

    // Connect live SSE stream and push events across Kanban, Teamwork, and Session deltas
    const sseAbort = new AbortController();
    cleanups.push(() => sseAbort.abort());
    const sseRes = await fetch(`${conn.url}/events?token=${encodeURIComponent(conn.token)}`, {
      signal: sseAbort.signal,
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();

    const board = kanban.createBoard({ name: "Web Smoke Board", cwd: repoDir });
    const card = kanban.createCard({ boardId: board.id, title: "Smoke Card" });
    const teamRun = await teamwork.createRun({
      title: "Smoke Team",
      cwd: repoDir,
      specProvider: "none",
    });
    daemon.bus.publish({
      scope: "global",
      type: "session.token",
      payload: { sessionId: "s-web", delta: "stream ok" },
    });

    const decoder = new TextDecoder();
    let sseText = "";
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !sseText.includes("session.token")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      sseText += decoder.decode(chunk.value, { stream: true });
    }
    expect(sseText).toContain("kanban.board_created");
    expect(sseText).toContain("team.run_created");
    expect(sseText).toContain("session.token");

    // Parse SSE bus envelopes and feed through usePlexusStore reducer
    for (const line of sseText.split("\n")) {
      if (line.startsWith("data: ")) {
        usePlexusStore.getState().applyBusEnvelope(JSON.parse(line.slice("data: ".length)));
      }
    }
    const reduced = usePlexusStore.getState();
    expect(reduced.kanbanBoards.some((b) => b.id === board.id)).toBe(true);
    expect((reduced.kanbanCards[board.id] ?? []).some((c) => c.id === card.id)).toBe(true);
    expect(reduced.teamRuns.some((r) => r.id === teamRun.id)).toBe(true);
    expect(reduced.sessionStreams["s-web"]).toBe("stream ok");

    // Verify authenticated REST hydration endpoints used by App.tsx
    const [boardsRes, cardsRes, runsRes] = await Promise.all([
      fetch(`${conn.url}/api/kanban/boards`, {
        headers: { Authorization: `Bearer ${conn.token}` },
      }),
      fetch(`${conn.url}/api/kanban/boards/${board.id}`, {
        headers: { Authorization: `Bearer ${conn.token}` },
      }),
      fetch(`${conn.url}/api/teamwork/runs`, {
        headers: { Authorization: `Bearer ${conn.token}` },
      }),
    ]);
    expect(boardsRes.status).toBe(200);
    expect(cardsRes.status).toBe(200);
    expect(runsRes.status).toBe(200);

    // Render App tabs in default zh-CN + live-reduced mode components
    const appHtml = renderToString(
      React.createElement(App, {
        initialBaseUrl: conn.url,
        initialToken: conn.token,
        initialTab: "workflow",
      }),
    );
    expect(appHtml).toContain("Plexus");
    expect(appHtml).toContain("工作流");
    expect(appHtml).toContain("看板");
    expect(appHtml).toContain("团队");
    expect(appHtml).toContain("会话");
    expect(appHtml).toContain("模型与运行时");
    expect(appHtml).toContain("设置");
    expect(appHtml).not.toContain("中/EN");
    expect(appHtml).toContain('role="separator"');
    expect(appHtml).toContain("切换侧栏");
    expect(appHtml).not.toContain("切换概览");
    expect(appHtml).not.toContain("快捷入口");
    expect(appHtml).toContain("切换分栏");
    expect(appHtml).toContain("plexus-agy-right-pane");
    expect(appHtml).toContain("data-tauri-drag-region");

    // Verify right split pane does NOT leak onto non-workflow tabs (kanban/sessions/providers/settings)
    for (const nonWorkflowTab of ["kanban", "sessions", "providers", "settings"] as const) {
      const otherHtml = renderToString(
        React.createElement(App, {
          initialBaseUrl: conn.url,
          initialToken: conn.token,
          initialTab: nonWorkflowTab,
        }),
      );
      expect(otherHtml).not.toContain("plexus-agy-right-pane");
      expect(otherHtml).not.toContain("切换分栏");
    }

    // Verify EN catalog parity (dynamic runtime switching is tested under jsdom in @plexus/ui)
    expect(getMessages("en").app.brand).toBe("Plexus");
    expect(getMessages("en").app.tabs.workflow).toBe("Workflows");

    const providersHtml = renderToString(
      React.createElement(ProvidersView, {
        adapters: [],
        providers: [],
      }),
    );
    expect(providersHtml).toContain("运行时");

    const kanbanHtml = renderToString(
      React.createElement(KanbanBoardView, {
        boards: reduced.kanbanBoards,
        cards: reduced.kanbanCards[board.id] ?? [],
        leases: reduced.kanbanLeases,
      }),
    );
    expect(kanbanHtml).toContain("Smoke Card");

    const teamHtml = renderToString(
      React.createElement(TeamworkView, { runs: reduced.teamRuns }),
    );
    expect(teamHtml).toContain("Smoke Team");
    expect(teamHtml).not.toMatch(/openspec/i);

    const sessionHtml = renderToString(
      React.createElement(SessionInspectorView, {
        sessions: [
          {
            sessionId: "s-web",
            harnessId: "dsh",
            runtimeTier: "L1",
            modelTarget: {
              harnessId: "dsh",
              providerId: "deepseek",
              modelId: "deepseek-chat",
            },
            cwd: repoDir,
            status: "running",
            workspaceMode: "inherit",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        ],
        sessionStreams: reduced.sessionStreams,
      }),
    );
    expect(sessionHtml).toContain("stream ok");
  });

  it("extracts structured message/error fields cleanly in createPlexusClient instead of dumping raw JSON", async () => {
    const origFetch = globalThis.fetch;
    cleanups.push(() => {
      globalThis.fetch = origFetch;
    });

    const client = createPlexusClient(() => "http://127.0.0.1:19999", () => "tok");

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          ok: false,
          code: "PredecessorNotFound",
          error: 'Predecessor run "dwfrun_old" not found for amend',
          message: 'Predecessor run "dwfrun_old" not found for amend',
        }),
        { status: 404, headers: { "Content-Type": "application/json" } },
      )) as typeof fetch;

    await expect(client.resumeWorkflow("dwfrun_x")).rejects.toThrow(
      '404: Predecessor run "dwfrun_old" not found for amend',
    );

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "Upstream unavailable" }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;

    await expect(client.amendWorkflow("dwfrun_x", "return 1;")).rejects.toThrow(
      "503: Upstream unavailable",
    );

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          ok: false,
          code: "already_resolved",
          error: 'Interaction "esc_1" is already "cancelled"',
          message: 'Interaction "esc_1" is already "cancelled"',
          interaction: { interactionId: "esc_1", status: "cancelled" },
        }),
        { status: 409, headers: { "Content-Type": "application/json" } },
      )) as typeof fetch;

    let captured: unknown;
    try {
      await client.respondInteraction("esc_1", { outcome: "cancelled" });
    } catch (err) {
      captured = err;
    }
    expect(captured).toBeInstanceOf(PlexusApiError);
    const apiErr = captured as PlexusApiError;
    expect(apiErr.status).toBe(409);
    expect(apiErr.code).toBe("already_resolved");
    expect(apiErr.data?.interaction).toEqual({ interactionId: "esc_1", status: "cancelled" });
  });
});
