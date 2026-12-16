---
name: plexus-status
description: Check Plexus host registration, available runtimes and live MCP connectivity. Use when troubleshooting a missing Plexus tool or choosing how to coordinate work.
---

# Plexus connections

Check the active host's tool list first. Call `plexus_providers` with `{"action":"harnesses"}` to check the connection and report the runtime identifiers. If the tool is unavailable, run `plexus plugin status` and compare the current host with the configured services. Report unavailable connections separately from hosts that need a reload or hook review. Never print credentials or full environment maps.

| User intent | Tool | Playbook |
| --- | --- | --- |
| Delegate an independent task | `plexus_bridge` | plexus-bridge |
| Coordinate existing sessions | `plexus_group` | plexus-group |
| Assign dependent cards | `plexus_kanban` | plexus-kanban-swarm |
| Plan a staged delivery | `plexus_team` | plexus-teamwork |
| Run a requested script | `plexus_workflow` | plexus-dynamic-workflow |

Use `plexus_message` for decisions, `plexus_session` for native worker sessions, and `plexus_artifact` for published results. A connection check requires no agent tasks, workflow launches, or changes to user settings.
