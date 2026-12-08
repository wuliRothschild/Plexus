<div align="center">

# Plexus

**Universal Native Agent Harness Orchestration Control Plane**

[English](README.md) | [简体中文](README.zh-CN.md)

[![Version](https://img.shields.io/badge/version-v0.1.1-E8913A?style=flat-square)](https://github.com/wuliRothschild/Plexus/releases/tag/v0.1.1)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square)](LICENSE)
[![Stack](https://img.shields.io/badge/Node%2024%20%2B%20React%2019-Tauri%202-5BC67A?style=flat-square)](https://tauri.app)

</div>

---

## Overview

**Plexus** is a multi-mode orchestration control plane and desktop workbench for coordinating heterogeneous AI coding agents across **native Agent Harnesses** — without wrapping them in toy re-implemented tool loops.

Every workflow node, Kanban worker, and teamwork role runs inside a real Agent Harness (preserving its native system prompt, tool suite, skills, MCP servers, context compaction, and sandbox rules). Plexus coordinates execution, routes configured external models through an embedded local multi-protocol gateway, persists every event and transcript in WAL SQLite, and presents a unified real-time desktop / web UI plus MCP tools and SEP-1865 interactive cards.

## Orchestration Modes

- **Dynamic Workflows (`.dwf.ts`)**
  - Author typed TypeScript workflow DAGs supporting `agent()`, `phase()`, parallel fan-out, `within()` concurrency/resource pools, `ask<T>()` structured schema validation with automatic repair/nudge, `report()`, versioned `artifact.*` publishing (`metrics`, `board`, `table`, `chart`, `markdown`, `file`), and typed `hole<T>()` gaps filled interactively mid-run.
  - Durable SQLite journaling with deterministic replay, in-place `resume` / `amend`, per-actor provider error isolation (`content_blocked`, `usage_limit`, `transient`, zero-tool quota banners), idempotent unanswered-turn retry, and live `maxConcurrency` / model policy adjustment.
- **Kanban Swarm**
  - Shared task boards with atomic worker leases, acceptance criteria, isolated Git worktree modes (`inherit` / `share` / `branch`), `@mention` reactive messaging, and Pointer-Event drag-and-drop reordering across cards and columns.
- **Teamwork Delivery Pipelines**
  - Open N-stage multi-role engineering pipelines (`StageSpec[]`), explicit verification gates (`request_gate_approval`), `loop_back` transitions, and optional specification integration.

## Key Capabilities

- **True Model-to-Runtime Sovereignty**
  - Generic **ACP (Agent Client Protocol)** stdio adapter (`AcpHarnessAdapter`) works with any ACP-compatible harness (e.g., Kimi Code, Hermes Agent, Claude Code, Codex, OpenCode, Gemini CLI, etc.).
  - Native **ZCode** `app-server` stdio adapter (`ZCodeAppServerHarnessAdapter`) and **Antigravity** adapter + sidecar plugin (`adapters/antigravity`).
  - Generic **MCP Worker-Pull** bridge (`HostPullBridge` via `plexus_session`) so any MCP host can claim and complete orchestrated jobs using its own native subagents.
- **Embedded Local Multi-Protocol Model Gateway**
  - Runs inside `PlexusDaemon` at `/gateway/:providerId/*`.
  - Mints per-session ephemeral local tokens injected into child harness environments — upstream API keys are **never** leaked into child processes.
  - Supports transparent pass-through and cross-protocol translation (`OpenAI` ↔ `Anthropic` / `Responses` / `Gemini`).
- **4-Layer Zero-Garbage Cross-Runtime Model Switching**
  - Cascading **Runtime → Available Model → Reasoning Effort** selector (`GET /api/models/catalog`) with dynamic CLI/config discovery and zero hardcoded provider secrets.
  - Mid-run switching cleanly interrupts the active turn, dismisses active escalations, rolls back uncommitted turn edits (hidden Git checkpoint or non-Git per-session backup), prunes Plexus-owned native temporary session files, and seamlessly restarts the step on the new runtime/model.
- **Unified Desktop Workbench, Web UI & Thin MCP Server**
  - Three-pane floating layout with `20%–80%` manual drag resizing, horizontal SVG metro-rail timeline canvas, live session transcript inspector (Markdown, code diffs, thinking blocks, tool calls, `/skill` commands, image/file attachments), unified `Needs You` inbox with escalation reply & dismiss, and 3-tier motion (`full` / `subtle` / `reduced`) across dark & light themes.
  - Native OS deep-link launcher for opening sessions directly in their host desktop apps.
  - Thin stdio MCP server (`packages/mcp`) exposing 7 orchestration tools and SEP-1865 self-contained HTML cards (`apps/web/dist-cards`).

## Architecture

```text
+---------------------------------------------------------------------------+
|              Plexus Control Plane (Daemon + Web/Tauri + MCP)              |
|  [Workflow DAG]  [Kanban Swarm]  [Teamwork Gates]  [Local Model Gateway]  |
|  WAL SQLite Journal · EventBus (SSE/WS) · InteractionStore · TurnRollback |
+-----------------------------+----------------------------+----------------+
                              |                            | Ephemeral token
         100% Native Agent Harness Execution               | /gateway/:id/*
        +---------------------+---------------------+      v
        v                                           v
+-------------------------------+     +-------------------------------------+
|   Generic ACP / App-Server    |     |         Host Native Bridges         |
|  - Kimi Code / Hermes Agent   |     |  - Antigravity Adapter & Sidecar    |
|  - ZCode / Claude Code        |     |  - MCP Worker-Pull (any MCP host)   |
|  - Codex / OpenCode / etc.    |     |                                     |
+-------------------------------+     +-------------------------------------+
```

## Repository Structure

| Path | Package / App | Description |
| --- | --- | --- |
| `packages/protocol` | `@plexus/protocol` | Browser-safe Zod contracts, model ref parser, runtime error & banner classifier |
| `packages/workflow-engine` | `@plexus/workflow-engine` | `.dwf.ts` compiler, causal graph builder, deterministic DAG engine & UI projections |
| `packages/workflow-sandbox` | `@plexus/workflow-sandbox` | Isolated script execution host for lowered workflows |
| `packages/core` | `@plexus/core` | `PlexusDaemon`, SQLite stores, EventBus, `ModelGateway`, ACP/ZCode drivers, 3 orchestration modes |
| `packages/mcp` | `@plexus/mcp` | Thin stdio MCP server (`<= 300` LOC, 7 tools, SEP-1865 UI resources) |
| `packages/cli` | `@plexus/cli` | CLI entry (`daemon`, `workflow`, `kanban`, `team`, `message`, `plugin install`) |
| `packages/ui` | `@plexus/ui` | Shared React 19 UI library (workflow metro timeline, session inspector, kanban, inbox, settings) |
| `packages/skills` | `@plexus/skills` | Bundled orchestration skills (`plexus-dynamic-workflow`, `plexus-kanban-swarm`, `plexus-teamwork`) |
| `adapters/antigravity` | `@plexus/adapter-antigravity` | Antigravity L1 runtime driver and L2 plugin / sidecar bridge |
| `apps/web` | `@plexus/web` | Vite + React 19 standalone SPA & single-file SEP-1865 cards |
| `apps/desktop` | `plexus-desktop` | Tauri 2 native desktop shell (`src-tauri`) |
| `docs/` | Architecture Docs | Architecture decision record (`docs/decisions-harness-architecture.md`) |

## Quick Start

### Option 1: Prebuilt Binary (Windows x64)

1. Download `Plexus-v0.1.1-windows-x64.exe` from the [Releases](https://github.com/wuliRothschild/Plexus/releases/tag/v0.1.1) page.
2. Ensure **Node.js `>= 24`** is installed if launching the local daemon alongside the desktop shell (for full plugin/CLI usage, build from source below).
3. Configure your model providers and local Agent Harnesses inside **Models & Runtimes** (default config ships completely empty with zero hardcoded keys or paths).

### Option 2: Build from Source

**Prerequisites**: Node.js `>= 24`, `pnpm` (`12.x`), and (for the desktop app) Rust stable toolchain + [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/).

```bash
git clone https://github.com/wuliRothschild/Plexus.git
cd Plexus
pnpm install

# Build and typecheck all workspaces
pnpm build
pnpm typecheck

# Run test suites
pnpm test
pnpm test:e2e
pnpm test:desktop

# Start local daemon and web UI (development)
pnpm dev:daemon
pnpm dev:web

# Install Antigravity plugin bundle
node packages/cli/dist/index.js plugin install antigravity

# Build Tauri desktop release executable
pnpm build:desktop
```

## Security & Privacy Notes

- Default `harnesses.json` and `providers.json` are empty; configure providers and API keys locally (API keys are read via your local config or environment variables and never exposed to child harness environments when routed through `ModelGateway`).
- Local daemon HTTP/SSE/WS endpoints bind to loopback (`127.0.0.1`) and authenticate with a per-install bearer token stored under your local `PLEXUS_HOME` data directory.
- See [NOTICE.md](NOTICE.md) for detailed upstream runtime permission and safety disclosures.

## Acknowledgments

Plexus builds upon and draws inspiration from the following projects:

- **[ZCode](https://github.com/zai-org/ZCode)** (Apache-2.0, `v4.0.0`) — for its Dynamic Workflow compiler, deterministic replay engine, isolated sandbox runtime, and metro-rail timeline projections integrated into `packages/workflow-engine`, `packages/workflow-sandbox`, and `packages/ui` (full attribution in [NOTICE.md](NOTICE.md)).
- **[Hermes Agent](https://github.com/NousResearch/hermes-agent)** (MIT) — for inspiring agentic harness design, cross-runtime orchestration ergonomics, and autonomous worker collaboration patterns.
- **Antigravity (`agy`)** — for inspiring the **Kanban**, **Swarm**, and **Teamwork** multi-agent coordination workflows as well as floating multi-pane workbench interactions.

## License

Licensed under the **Apache License 2.0**. See [LICENSE](LICENSE) and [NOTICE.md](NOTICE.md) for complete license text and third-party attributions.
