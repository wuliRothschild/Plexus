---
name: plexus-bridge
description: Delegate subagent tasks over the local Plexus daemon using an explicitly requested runtime/model or the configured default target when Plexus routing is enabled.
---

When MCP is available, call `plexus_bridge` (`action: "spawn"`) with `prompt` and your active workspace `cwd`: pass explicit `harnessId` or `model` when routing mode is `native` or when a specific runtime/model is requested; omit them only when `plexus_default` or `plexus_only` routing is active.

Before your first `plexus` bridge CLI command in a session, run `plexus guide --host <your host>`.
