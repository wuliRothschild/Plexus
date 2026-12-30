<div align="center">

<img src="docs/assets/plexus-logo.svg" width="80" height="80" alt="Plexus Logo" />

# Plexus

Orchestration control plane and desktop workbench for native Agent Harnesses.

[English](README.md) | [简体中文](README.zh-CN.md)

[![Version](https://img.shields.io/badge/version-v0.1.6-E8913A?style=flat-square)](https://github.com/wuliRothschild/Plexus/releases/tag/v0.1.6)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square)](LICENSE)
[![Stack](https://img.shields.io/badge/Node%2024%20%2B%20React%2019-Tauri%202-5BC67A?style=flat-square)](https://tauri.app)

</div>

<p align="center">
  <img src="docs/assets/plexus-demo.gif" alt="Plexus v0.1.6 End-to-End Orchestration Demo" width="100%" />
</p>

## Overview

Plexus coordinates coding agents across real Agent Harnesses from a single local control plane. Every workflow actor, Kanban worker, group participant, teamwork role, and bridged subagent runs inside its target harness, keeping that harness's native system prompt, tool suite, skills, MCP servers, context compaction, and sandbox policy intact.

A local daemon (`PlexusDaemon`) schedules runs, routes external models through an embedded multi-protocol gateway, isolates Plexus-managed subagent storage from native client GUIs, persists events and transcripts in WAL SQLite, and serves the Tauri 2 desktop workbench, browser UI, thin stdio MCP server, and embedded SEP-1865 interactive cards.

## Orchestration modes

### Multi-runtime group chat (`plexus-group`)

Groups bring existing native Agent Harness sessions (Codex, DeepSeek Harness, Antigravity, ZCode, Kimi Code, Claude Code, Hermes Agent, OpenCode) into a shared room with `@member`, `@prefix`, `@all` / `@全体`, and `@#channel` wakeups, inline member rename and removal, sliding-window `BotLoopGuard` cooldowns, and a 1:1 linked Kanban board. Deleting a group automatically cascades cleanup of its dedicated Kanban board and group mirror sessions while leaving every underlying native harness session untouched.

Every group member remains a native session with zero Plexus-imposed permission caps (`nativeUnrestricted: true`). Codex members release their idle `app-server` writer handle immediately after each turn so concurrent group wakeups avoid thread lock contention. Groups share the same multimodal composer and transcript primitives as standalone Sessions: `/skill` autocomplete and catalog injection, `Ctrl+V` clipboard image paste, image and text/binary file uploads staged under `<PLEXUS_HOME>/group-attachments/` (cascade-deleted with the group), lightbox previews, and live collapsible reasoning and tool cards.

### Universal agent bridge (`plexus-bridge`)

`BridgeService` lets any host agent or terminal user run, spawn, steer, fork, wake, resume, inspect, message, answer structured questions, approve, merge, and cancel subagents across any configured harness without writing a workflow script. Tasks support detached Git worktree isolation (`worktree` / `share`) with atomic `merge` (`dryRun`, `apply`, or `discard`), one-shot `run`, batch `wait` (`waitAll` and `includeResults`), native lossless session forking (`thread/fork`, `session/fork`, `--fork-session`) with cross-harness `ContextHandoff` fallback, dual-settled blocking and async structured user-input elicitation (Codex `item/tool/requestUserInput` & `agentMessage.questions`, Claude `AskUserQuestion`, ACP `elicitation/create`, ZCode `interaction/requestUserInput`) answerable identically by parent agents or humans in Needs You, hierarchical task trees with monotonic permission tiers (`read` < `work` < `full`), decoupled `wait` and exact-once cursor `inbox` delivery, peer `tell` notes, automatic recovery from transient drops or incomplete outputs, and lead-workspace `cwd` alignment.

Default subagent routing (`native`, `plexus_default`, `plexus_only`) is enforced through native host lifecycle hooks (`SessionStart`, `PreToolUse`, and DeepSeek Harness Cordis middleware) with anti-recursion guards (`PLEXUS_BRIDGE_TASK_ID`). Plexus never edits `AGENTS.md` or `CLAUDE.md`.

### Dynamic workflows (`.dwf.ts`)

Workflows are typed TypeScript scripts compiled into causal DAGs. Scripts declare `phase()` stages, spawn `agent()` workers for parallel fan-out, and cap shared concurrency with `within()` pools. Structured answers validate through `ask<T>()` with automatic schema repair, progress streams through `report()`, versioned artifacts (`metrics`, `board`, `table`, `chart`, `markdown`, `file`) publish cleanly, and `hole<T>()` checkpoints pause execution until a lead agent or human supplies the next branch through Needs You.

Execution events write to SQLite for deterministic replay and in-place `resume` or `amend` without probing unrelated offline harnesses. Upstream failures (`content_blocked`, `usage_limit`, transient HTTP or CLI bootstrap errors, and plain-text quota banners) isolate to the affected actor without cancelling healthy siblings. Each run and pending approval binds to a single authoritative lead host session (`OwnerTarget`) via `HostBridgeRegistry` and a transactional Outbox wakeup dispatcher (with zero cross-host fallback), supports hot lead-session rebinding (`PATCH /api/workflows/:runId/owner`, MCP `set_owner`, CLI `workflow set-owner`, and the UI Switch Lead dialog), and scales up to 512 steps, 256 lanes, and 128 phases with live runtime actor fallback synthesis.

### Kanban swarm

Kanban boards coordinate parallel workers through atomic card leases, acceptance criteria, isolated Git worktree modes (`inherit`, `share`, `branch`), `@mention` peer messaging, board rename and deletion, and pointer-driven drag reordering across cards and columns.

### Teamwork delivery pipelines

Teamwork runs open N-stage engineering pipelines defined by `StageSpec[]`, pairing custom role rosters with explicit verification gates (`request_gate_approval`), `loop_back` transitions, pipeline rename and deletion, and optional specification tracking (`openspec`, `markdown`, or direct mode).

## Runtime and interface design

### Native harness drivers, session isolation, and local model gateway

Plexus connects to runtimes through first-class native drivers: generic ACP stdio (`AcpHarnessAdapter` for DeepSeek Harness, Kimi Code, Hermes Agent, OpenCode, Gemini CLI), `codex-app-server` (`CodexAppServerHarnessAdapter`), `claude-stream-json` (`ClaudeStreamJsonHarnessAdapter`), `zcode-app-server`, Antigravity (official `agy acp` L1 runtime with in-place continuation plus L2 Sidecar plugin), and a generic MCP worker-pull bridge (`plexus_session`).

All Plexus-managed subagent sessions isolate their native state under `<PLEXUS_HOME>/harness-state/<harnessId>/` using each harness's official override mechanism (`--patch`, `ZCODE_SESSION_DB_PATH`, `--gemini-dir` + `--app-data-dir antigravity-plexus`, `CODEX_HOME`, `KIMI_CODE_HOME`, `CLAUDE_CONFIG_DIR`, `HERMES_HOME`, `XDG_DATA_HOME`), keeping native client session lists clean while remaining inspectable inside Plexus.

Configured external providers route through `/gateway/:providerId/*` inside `PlexusDaemon` over a zero-timeout-ceiling HTTP/HTTPS transport with pre-first-byte retry and rolling health telemetry. Child harness processes receive short-lived per-session local tokens; raw upstream API keys never enter the child environment. Each provider model entry supports custom context window, max output tokens, input modalities (`text`, `image`, `video`, `pdf`), protocol capability flags, ordered custom reasoning levels, and declarative JSON reasoning parameter mapping across OpenAI, OpenAI Responses, Anthropic, and Gemini endpoints.

### Cross-runtime model switching

The cascading selector (`GET /api/models/catalog`) discovers runtimes, models, and reasoning effort levels from local CLI configs without hardcoded presets. Switching an active agent's model or runtime stops the current turn, dismisses related escalations, reverts uncommitted edits via a hidden Git checkpoint or per-session backup, clears temporary Plexus-owned native session files, and restarts the step on the chosen target.

### Unified workbench and desktop shell

All eight workbench views (Workflows, Needs You, Kanban, Groups, Team, Sessions, Models & Runtimes, and Settings) share one design system built around frosted view headers, unified navigation count badges, a recessed emerald live-connection indicator and single running-session counter in the titlebar, a unified `+ New` creation menu (Workflow, Session, Group, Kanban, Team), full create/rename/delete/drag-reorder lifecycle across every entity, inline-confirmed per-item session branching next to every message, reasoning block, reply, and tool call, collapsible panels, resizable display viewports with top-right corner drag grips, ambient overlay scrollbars, and shared multimodal conversation primitives across Sessions and Groups. Startup hydrates directly from REST snapshots and attaches to the live bus tail with deleted-entity tombstones so reopening the app never replays historical streams.

The three-pane shell supports 20% to 80% drag-resizable splits, right-click context menus with inline rename, three themes (`slate`, `obsidian`, `light`), three motion levels (`full`, `subtle`, `reduced`), and OS deep links into native client sessions. The Tauri 2 desktop binary enforces single-instance startup via `tauri-plugin-single-instance`, synchronizes frameless maximized window bounds cleanly to the Windows monitor work area, self-heals automatically when the local daemon restarts on a new ephemeral port, and hides the window and tray icon immediately on quit while tearing down the daemon on a background thread.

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
|  - Group Chat (native-only rooms, BotLoopGuard, shared multimodal pipe) |
|  - Universal Agent Bridge (hierarchical tasks, wait/inbox cursors)      |
|  - Kanban Swarm (atomic leases, Git worktrees) & Teamwork (N-stage)     |
|  - EventBus, InteractionStore (Needs You), TranscriptStore (WAL SQLite) |
|  - Embedded ModelGateway (/gateway/:providerId/*, ephemeral tokens)     |
+---------------------+-----------------------------------+---------------+
                      |                                   |
                      v                                   v
+-------------------------------+     +-----------------------------------+
|  Native Drivers & Isolation   |     |        Host native bridges        |
|  - Codex / Claude / ZCode     |     |  - Antigravity adapter & sidecar  |
|  - DSH / Kimi Code / Hermes   |     |  - Native hooks & Cordis routing  |
|  - OpenCode / ACP harnesses   |     |  - MCP worker-pull (any MCP host) |
+-------------------------------+     +-----------------------------------+
```

## Repository layout

| Path | Package / App | Role |
| --- | --- | --- |
| `packages/protocol` | `@plexus/protocol` | Browser-safe Zod schemas, model reference parser, group/bridge contracts, runtime error classifier |
| `packages/workflow-engine` | `@plexus/workflow-engine` | `.dwf.ts` compiler, causal graph builder, deterministic DAG engine, UI projections |
| `packages/workflow-sandbox` | `@plexus/workflow-sandbox` | Isolated execution host for compiled workflow scripts |
| `packages/core` | `@plexus/core` | `PlexusDaemon`, SQLite stores, EventBus, `ModelGateway`, native drivers, isolation, orchestration modes |
| `packages/mcp` | `@plexus/mcp` | Thin stdio MCP server (under 300 LOC, 9 tools, SEP-1865 UI resources) |
| `packages/cli` | `@plexus/cli` | CLI commands (`daemon`, `spawn`/`wait`/`inbox`, `group`, `workflow`, `kanban`, `team`, `routing`, `plugin`) |
| `packages/ui` | `@plexus/ui` | Shared React 19 UI library (workflow canvas, groups, unified multimodal composer & transcript primitives, kanban, teamwork, inbox, providers, settings) |
| `packages/skills` | `@plexus/skills` | Bundled orchestration skills (`plexus-bridge`, `plexus-group`, `plexus-dynamic-workflow`, `plexus-kanban-swarm`, `plexus-teamwork`) |
| `adapters/antigravity` | `@plexus/adapter-antigravity` | Antigravity L1 runtime driver and L2 thin callback sidecar bridge |
| `adapters/kettu-plugin` | `plexus-kettu-bridge` | Official Kettu desktop plugin (`@kettuai/plugin-api`) for loopback wakeup delivery, live session sync, and Kettu MCP routing |
| `adapters/hosts` | Native host plugins | Native marketplace plugins and Cordis/hook integrations for Codex, ZCode, Kimi Code, and DeepSeek Harness |
| `apps/web` | `@plexus/web` | Vite + React 19 standalone SPA and single-file SEP-1865 cards |
| `apps/desktop` | `plexus-desktop` | Tauri 2 native desktop shell (`src-tauri`) |
| `docs/` | Docs and assets | Architecture record (`docs/decisions-harness-architecture.md`), logo, and preview assets |

## Quick start

### Prebuilt desktop shell (Windows x64)

`Plexus-v0.1.6-windows-x64.exe` is the precompiled Tauri 2 desktop client shell (no Rust toolchain required). It attaches to a running local `PlexusDaemon` or launches the daemon via Node.js `>= 24` using the built Plexus CLI (`packages/cli/dist/index.js`).

1. Install **Node.js 24+** and prepare the local CLI/daemon (either start an existing `PlexusDaemon`, or clone this repository and run `pnpm install && pnpm build` once to build `packages/cli/dist/index.js`).
2. Download `Plexus-v0.1.6-windows-x64.exe` from the [v0.1.6 Release](https://github.com/wuliRothschild/Plexus/releases/tag/v0.1.6).
3. Launch the executable either:
   - with an already-running local daemon (`node packages/cli/dist/index.js daemon start`),
   - from inside the built checkout (so `packages/cli/dist/index.js` is discovered automatically), or
   - with `PLEXUS_DAEMON_SCRIPT` pointing to your built `packages/cli/dist/index.js` (or by placing the built CLI at `cli/dist/index.js` or `resources/cli/index.js` alongside the executable).
4. Verify connection: the topbar emerald connection indicator turns connected (and `node packages/cli/dist/index.js daemon status` reports healthy).
5. Open **Models & Runtimes** to add your local providers and Agent Harnesses. Default configurations ship empty with no embedded keys or paths.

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

# Build the sanitized Tauri desktop release executable and run the pre-push release audit
pnpm build:desktop
pnpm audit:release
```

### Connect local hosts

Run these commands from the built checkout. Keep it in place while using the local integrations. The installer resolves the Node executable and service entry points at install time.

```sh
node packages/cli/dist/index.js plugin status
node packages/cli/dist/index.js plugin install all
node packages/cli/dist/index.js plugin status
```

`all` selects existing Codex, ZCode, Kimi Code, DeepSeek Harness, and Hermes Agent user profiles. To install one, replace `all` with `codex`, `zcode`, `kimi-code`, `dsh`, or `hermes`. Antigravity and Kettu have their own installers (`plugin install antigravity` / `plugin install kettu`). All hosts share one canonical MCP server (`packages/mcp/dist/index.js` with `PLEXUS_HOST` and `NODE_USE_ENV_PROXY=0`), one unified CLI, and the exact same 5 playbooks from `packages/skills/skills/` (`~/.agents/skills` + plugin mirrors). Existing server options are preserved. Resolve conflicts or disabled entries in the host before retrying.

| Host | Native registration | Check after installing |
| --- | --- | --- |
| Codex | Local marketplace plugin, user MCP and Hooks | Run `codex mcp get plexus`. Review SessionStart and PreToolUse in `/hooks` or Settings → Hooks. |
| ZCode | Local marketplace plugin and `~/.zcode/cli/config.json` | Check `zcode plugins list`, `zcode skills list` and the MCP settings. The installer also accepts the CLI entry from the configured ZCode harness. |
| Kimi Code | Local plugin via the loopback server, `mcp.json` and `config.toml` | Run `kimi doctor config`, then check `/plugins` and `/mcp`. |
| DeepSeek Harness | Cordis middleware and MCP client in the user patch (auto-discovers Desktop App CLI across Windows/macOS/Linux) | Check `dsh --profile acp --dump-config` locally for one `plexus-routing` and one `plexus-mcp`. Keep profile overrides private. |
| Hermes Agent | `config.yaml` (`mcp_servers.plexus`, `hooks.pre_llm_call` / `pre_tool_call`, `skills.external_dirs`) | Run `hermes mcp list` and `hermes hooks list` to confirm the unified Plexus MCP server and runtime hooks. |
| Kettu | Official Kettu plugin bundle (`adapters/kettu-plugin`) via loopback `HostBridgeRegistry` | Run `node packages/cli/dist/index.js plugin install kettu`, load `adapters/kettu-plugin` in Kettu, and verify with `plugin status kettu`. |

Restart clients that cache their tool list. All bundled plugins mirror the exact same 5 canonical skills from `packages/skills/skills/`. Routing follows the saved mode strictly through runtime hooks without creating or modifying `AGENTS.md` or `CLAUDE.md` in any host. Installation leaves that choice and host permissions unchanged. The status command checks files. To check the running service, call `plexus_providers` with `{"action":"harnesses"}`.

To disable routing, run `node packages/cli/dist/index.js routing disable <host>`. Use `routing sync <host>` to restore it. Remove the companion in the host's plugin manager and remove the Plexus MCP entry separately when no longer needed. DSH users can remove the `plexus-mcp` insertion from `cordis.patch.yml`. Keep the shared skills while other hosts use them.

## Security and privacy

Default `harnesses.json` and `providers.json` files start empty. Provider API keys stay in local configuration or environment variables and are exchanged for ephemeral per-session tokens inside `ModelGateway` before reaching child harness processes.

Local daemon HTTP, SSE, and WebSocket endpoints bind to loopback (`127.0.0.1`) and require a per-install bearer token stored under `PLEXUS_HOME`. Staged multimodal attachments live strictly inside `PLEXUS_HOME` (never inside user repositories) and cascade-delete with their group. Upstream runtime permission and data-handling disclosures appear in [NOTICE.md](NOTICE.md).

## Acknowledgments

Plexus builds on code and ideas from four projects.

- [ZCode](https://github.com/zai-org/ZCode) (Apache-2.0, `v4.0.0`): Dynamic Workflow compiler, deterministic replay engine, isolated sandbox runtime, and metro-rail timeline projections integrated into `packages/workflow-engine`, `packages/workflow-sandbox`, and `packages/ui` (full attribution in [NOTICE.md](NOTICE.md)).
- [Axiopera](https://github.com/Victor-Quqi/Axiopera): lightweight cross-agent bridge ergonomics, decoupled `wait`/`inbox` cursor delivery, and monotonic permission tiers.
- [Hermes Agent](https://github.com/NousResearch/hermes-agent) (MIT): agentic harness patterns and autonomous multi-worker collaboration ergonomics.
- Antigravity (`agy`): Kanban, Swarm, and Teamwork multi-agent coordination models and floating multi-pane workbench interactions.

## License

Licensed under the Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE.md](NOTICE.md) for full terms and third-party notices.
