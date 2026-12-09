<div align="center">

<img src="docs/assets/plexus-logo.svg" width="80" height="80" alt="Plexus Logo" />

# Plexus

Orchestration control plane and desktop workbench for native Agent Harnesses.

[English](README.md) | [简体中文](README.zh-CN.md)

[![Version](https://img.shields.io/badge/version-v0.1.2-E8913A?style=flat-square)](https://github.com/wuliRothschild/Plexus/releases/tag/v0.1.2)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square)](LICENSE)
[![Stack](https://img.shields.io/badge/Node%2024%20%2B%20React%2019-Tauri%202-5BC67A?style=flat-square)](https://tauri.app)

</div>

<p align="center">
  <img src="docs/assets/plexus-demo.gif" alt="Plexus End-to-End Orchestration Demo" width="100%" />
</p>

## Overview

Plexus coordinates heterogeneous coding agents across real Agent Harnesses from a single local control plane. Each workflow node, Kanban worker, and teamwork role runs inside its target harness, keeping that harness's native system prompt, tool suite, skills, MCP servers, context compaction, and sandbox policy intact.

A local daemon (`PlexusDaemon`) manages scheduling, routes external models through an embedded multi-protocol gateway, persists events and transcripts in WAL SQLite, and serves the Tauri 2 desktop workbench, browser UI, thin stdio MCP server, and embedded SEP-1865 interactive cards.

## Orchestration modes

### Dynamic workflows (`.dwf.ts`)

Workflows are typed TypeScript scripts compiled into causal DAGs. Scripts declare `phase()` stages, spawn `agent()` workers for parallel fan-out, and cap shared concurrency with `within()`. Structured answers validate through `ask<T>()` with automatic schema repair, progress streams through `report()`, typed artifacts (`metrics`, `board`, `table`, `chart`, `markdown`, `file`) publish with versions, and `hole<T>()` checkpoints pause execution until a lead agent or human supplies the next branch.

Execution events write to SQLite for deterministic replay and in-place `resume` or `amend`. Upstream failures (`content_blocked`, `usage_limit`, transient HTTP errors, and plain-text quota banners) isolate to the affected actor without cancelling healthy siblings. Retrying an unanswered turn re-sends in place instead of stacking duplicate prompts, and live concurrency or model policies can change mid-run.

### Kanban swarm

Kanban boards coordinate parallel workers through atomic card leases, acceptance criteria, isolated Git worktree modes (`inherit`, `share`, `branch`), `@mention` peer messaging, and pointer-driven drag reordering across cards and columns.

### Teamwork delivery pipelines

Teamwork runs open N-stage engineering pipelines defined by `StageSpec[]`, pairing custom role rosters with explicit verification gates (`request_gate_approval`), `loop_back` transitions, and optional specification tracking (`openspec`, `markdown`, or direct mode).

## Runtime and interface design

### Native harness adapters and local model gateway

Plexus connects to runtimes through three adapter paths: a generic ACP (Agent Client Protocol) stdio driver (`AcpHarnessAdapter`) for ACP-compatible harnesses such as Kimi Code, Hermes Agent, Claude Code, Codex, OpenCode, and Gemini CLI; dedicated drivers for ZCode (`app-server` stdio) and Antigravity (L1 Connect driver plus L2 sidecar plugin); and a generic MCP worker-pull bridge (`plexus_session`) so any MCP host can claim jobs with its own subagents.

Configured external providers route through `/gateway/:providerId/*` inside `PlexusDaemon`. Child harness processes receive short-lived per-session local tokens; raw upstream API keys never enter the child environment. The gateway handles pass-through requests and protocol translation across OpenAI, OpenAI Responses, Anthropic, and Gemini endpoints.

### Cross-runtime model switching

The cascading selector (`GET /api/models/catalog`) discovers runtimes, models, and reasoning effort levels from local CLI configs without hardcoded presets. Switching an active agent's model or runtime stops the current turn, dismisses related escalations, reverts uncommitted edits via a hidden Git checkpoint or per-session backup, clears temporary Plexus-owned native session files, and restarts the step on the chosen target.

### Unified workbench and desktop shell

All seven workbench views (Workflows, Needs You, Kanban, Team, Sessions, Models & Runtimes, and Settings) share one design system built around frosted view headers, collapsible panels, resizable display viewports with top-right corner drag grips, and ambient overlay scrollbars. The three-pane shell supports 20% to 80% drag-resizable splits, right-click workflow context menus with inline rename, three themes (`slate`, `obsidian`, `light`), three motion levels (`full`, `subtle`, `reduced`), and OS deep links into native client sessions.

The Tauri 2 desktop binary enforces single-instance startup via `tauri-plugin-single-instance`, focusing the existing window on repeat launches without creating duplicate windows or tray icons. Quitting from the system tray hides the window and clears the tray immediately while tearing down the local daemon on a background thread.

## Architecture

```text
+-------------------------------------------------------------------------+
|               Tauri 2 Desktop  /  Web UI  /  SEP-1865 Cards             |
+------------------------------------+------------------------------------+
                                     | HTTP + SSE + WS (127.0.0.1)
                                     v
+-------------------------------------------------------------------------+
|                        PlexusDaemon (@plexus/core)                      |
|  - Dynamic Workflow Engine (.dwf.ts compiler, sandbox, SQLite journal)  |
|  - Kanban Swarm (atomic leases, Git worktrees) & Teamwork (N-stage)     |
|  - EventBus, InteractionStore (Needs You), TranscriptStore (WAL SQLite) |
|  - Embedded ModelGateway (/gateway/:providerId/*, ephemeral tokens)     |
+---------------------+-----------------------------------+---------------+
                      |                                   |
                      v                                   v
+-------------------------------+     +-----------------------------------+
|   Generic ACP / App-Server    |     |        Host native bridges        |
|  - Kimi Code / Hermes Agent   |     |  - Antigravity adapter & sidecar  |
|  - ZCode / Claude Code        |     |  - MCP worker-pull (any MCP host) |
|  - Codex / OpenCode / etc.    |     |                                   |
+-------------------------------+     +-----------------------------------+
```

## Repository layout

| Path | Package / App | Role |
| --- | --- | --- |
| `packages/protocol` | `@plexus/protocol` | Browser-safe Zod schemas, model reference parser, runtime error classifier |
| `packages/workflow-engine` | `@plexus/workflow-engine` | `.dwf.ts` compiler, causal graph builder, deterministic DAG engine, UI projections |
| `packages/workflow-sandbox` | `@plexus/workflow-sandbox` | Isolated execution host for compiled workflow scripts |
| `packages/core` | `@plexus/core` | `PlexusDaemon`, SQLite stores, EventBus, `ModelGateway`, ACP/ZCode drivers, orchestration modes |
| `packages/mcp` | `@plexus/mcp` | Thin stdio MCP server (under 300 LOC, 7 tools, SEP-1865 UI resources) |
| `packages/cli` | `@plexus/cli` | CLI commands (`daemon`, `workflow`, `kanban`, `team`, `message`, `plugin install`) |
| `packages/ui` | `@plexus/ui` | Shared React 19 UI library (workflow canvas, session inspector, kanban, teamwork, inbox, settings) |
| `packages/skills` | `@plexus/skills` | Bundled orchestration skills (`plexus-dynamic-workflow`, `plexus-kanban-swarm`, `plexus-teamwork`) |
| `adapters/antigravity` | `@plexus/adapter-antigravity` | Antigravity L1 runtime driver and L2 plugin/sidecar bridge |
| `apps/web` | `@plexus/web` | Vite + React 19 standalone SPA and single-file SEP-1865 cards |
| `apps/desktop` | `plexus-desktop` | Tauri 2 native desktop shell (`src-tauri`) |
| `docs/` | Docs and assets | Architecture record (`docs/decisions-harness-architecture.md`), logo, and preview assets |

## Quick start

### Prebuilt binary (Windows x64)

1. Download `Plexus-v0.1.2-windows-x64.exe` from the [v0.1.2 Release](https://github.com/wuliRothschild/Plexus/releases/tag/v0.1.2).
2. Install Node.js 24 or newer when running the local daemon alongside the desktop shell (build from source below for full CLI, MCP, and plugin installation).
3. Open Models & Runtimes to add your local providers and Agent Harnesses. Default configurations ship empty with no embedded keys or paths.

### Build from source

Requirements: Node.js `>= 24`, `pnpm` (`12.x`), and for the desktop app a Rust stable toolchain with [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/).

```bash
git clone https://github.com/wuliRothschild/Plexus.git
cd Plexus
pnpm install

# Build and typecheck all packages
pnpm build
pnpm typecheck

# Run unit, end-to-end, and desktop tests
pnpm test
pnpm test:e2e
pnpm test:desktop

# Start local daemon and web UI in development
pnpm dev:daemon
pnpm dev:web

# Install the Antigravity plugin bundle
node packages/cli/dist/index.js plugin install antigravity

# Build the Tauri desktop release executable
pnpm build:desktop
```

## Security and privacy

Default `harnesses.json` and `providers.json` files start empty. Provider API keys stay in local configuration or environment variables and are exchanged for ephemeral per-session tokens inside `ModelGateway` before reaching child harness processes.

Local daemon HTTP, SSE, and WebSocket endpoints bind to loopback (`127.0.0.1`) and require a per-install bearer token stored under `PLEXUS_HOME`. Upstream runtime permission and data-handling disclosures appear in [NOTICE.md](NOTICE.md).

## Acknowledgments

Plexus builds on code and ideas from three projects.

- [ZCode](https://github.com/zai-org/ZCode) (Apache-2.0, `v4.0.0`): Dynamic Workflow compiler, deterministic replay engine, isolated sandbox runtime, and metro-rail timeline projections integrated into `packages/workflow-engine`, `packages/workflow-sandbox`, and `packages/ui` (full attribution in [NOTICE.md](NOTICE.md)).
- [Hermes Agent](https://github.com/NousResearch/hermes-agent) (MIT): agentic harness patterns and autonomous multi-worker collaboration ergonomics.
- Antigravity (`agy`): Kanban, Swarm, and Teamwork multi-agent coordination models and floating multi-pane workbench interactions.

## License

Licensed under the Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE.md](NOTICE.md) for full terms and third-party notices.
