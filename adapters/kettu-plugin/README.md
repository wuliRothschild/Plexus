# Plexus Bridge for Kettu

Official Kettu plugin connecting Kettu sessions with your local Plexus daemon over loopback (`127.0.0.1`).

## What It Does

1. **Authoritative Kettu Wakeups**: Opens a loopback listener via `network.listen` and registers with local `PlexusDaemon` so workflow holes, escalations, provider pauses, and completion wake the owning Kettu session via `sessions.send({ id, text })`.
2. **Exact Workspace & Permission Alignment**: Syncs active Kettu session descriptors (all 6 origins, `projectPath`, and permission mode) so Plexus subagents spawned from Kettu inherit the exact working directory and permission ceiling.
3. **Kettu MCP Session Tagging**: Ships `mcp.json` launching the local Plexus MCP server with `KETTU_MCP_SESSION=1` so Kettu workflows never misbind to Antigravity.

## Setup

1. Install this plugin folder in Kettu.
2. In the plugin settings page, verify **Plexus Daemon URL** (`http://127.0.0.1:41777` by default) and paste your local `daemon.token` into **Plexus Daemon Token**.
3. Run tests locally with `node --test` and type checks with `npm run check`.
