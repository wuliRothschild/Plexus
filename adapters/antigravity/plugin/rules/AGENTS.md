# Plexus Orchestration Plugin

When orchestrating multi-agent workflows, Kanban swarms, or Teamwork delivery pipelines inside Antigravity:

- **Tools**: Use `plexus_workflow`, `plexus_kanban`, `plexus_team`, `plexus_message`, `plexus_session`, `plexus_artifact`, and `plexus_providers` (MCP server `plexus`). The first tool call automatically attaches to or starts the local `PlexusDaemon`. Always pass your active workspace `cwd` and current Conversation ID as `parentSessionId` on `plexus_workflow` (`prepare` / `launch`) so child sessions inherit exact permissions/cwd and the Sidecar can wake this conversation automatically at `hole<T>()`, escalations, provider pauses, and completion.
- **Skills**: Load `plexus-dynamic-workflow` before authoring `.dwf.ts` scripts (`prepare` -> explicit user confirmation -> `launch`, supporting `subagentModel`, deterministic `AgentPersona.skills`, `within()`, `hole<T>()`, and `amend`); load `plexus-kanban-swarm` for atomic-lease Kanban coordination (`workspaceMode: "share" | "branch"`); load `plexus-teamwork` for open N-stage delivery gates (`StageSpec[]`, `loop_back`, `request_gate_approval`).
- **Interactions & Async Bus**: Use `plexus_message` (`wait` / `read` / `list_interactions` / `respond_interaction`) instead of busy polling, and `plexus_providers` (`list` / `harnesses` / `mcp_preview`) to inspect models and configured Agent Harnesses.
- **Model Routing**: Enforce strict Model-to-Runtime Sovereignty: `antigravity/*` runs on Antigravity `L1`; configured external providers route through the user's configured Agent Harnesses (`kimi-code`, `dsh`, `zcode`, etc.).
- **Live Sidecar UI**: The **Plexus** Aux Pane surfaces active workflows, sessions, Needs You triage, and live events.
