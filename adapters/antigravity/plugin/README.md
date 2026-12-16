# Plexus Plugin for Antigravity

Integrates the Plexus multi-agent orchestration daemon into Antigravity using official extension interfaces:

- **MCP Server + SEP-1865 Interactive Cards (`mcp_config.json`)**: exposes `plexus_bridge`, `plexus_workflow`, `plexus_kanban`, `plexus_group`, `plexus_team`, `plexus_message`, `plexus_session`, `plexus_artifact`, and `plexus_providers`.
- **AUX_PANE Sidecar (`sidecars/plexus`)**: streams live daemon orchestration events via SSE and opens native Antigravity conversations with `window.sidecar.ui.toggleConversation(...)`.
- **Native L1 Runtime Adapter**: delegates Antigravity-owned models strictly to native `ConversationService` Connect RPC (with `agy` CLI fallback), while external models route cleanly through configured native Agent Harnesses (`acp-stdio`, `zcode-app-server`, `codex-app-server`, `claude-stream-json`, or `host-mcp-pull`).
- **Bundled Playbooks (`skills/`)**: `plexus-bridge`, `plexus-dynamic-workflow`, `plexus-group`, `plexus-kanban-swarm`, and `plexus-teamwork`.

Official extension-only integration operating exclusively through Antigravity's plugin, MCP App, Sidecar, and Connect JSON interfaces.
