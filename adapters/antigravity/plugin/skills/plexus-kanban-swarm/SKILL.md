---
name: plexus-kanban-swarm
description: Coordinate parallel multi-agent tasks on a shared Plexus Kanban board with atomic worker leases, dependency edges, and isolated worktrees. Use when organizing sprint boards, dispatching concurrent cards, claiming or reclaiming worker leases, or coordinating via `plexus_kanban` or `plexus kanban`.
---

# Plexus Kanban Swarm

Coordinate parallel multi-agent execution across configured Agent Harnesses using atomic SQLite leases, dependency-gated cards, and isolated workspaces.

## Coordination Rules

- **Inspect runtimes first**: call `plexus_providers` (`action: "harnesses"` or `"list"`) to verify registered runtimes and canonical `<harnessId>:<providerId>/<modelId>` targets before assigning card models.
- **Isolate concurrent edits**: set `workspaceMode` to `"share"` (isolated Git worktree) or `"branch"` (full clone) whenever multiple workers modify files in parallel, preventing cross-worker file collisions. Keep `"inherit"` for read-only or serialized tasks.
- **Enforce dependency order**: declare `dependsOn` card IDs and explicit `acceptanceCriteria` on each card. Upstream cards must reach `Done` before downstream cards can be claimed or moved to `In Progress`.
- **Keep read-only coordinators non-mutating**: when `readOnlyCoordinator` is enabled on a board, keep the coordinator scoped to triage, `@mention` routing, and review verification rather than editing workspace files directly.
- **Await updates without polling**: use `plexus_kanban` (`mention`) to route `@worker` messages, `plexus_message` (`wait` / `read`) to block on board events instead of polling loops, and `reclaim` to recover expired leases.

## Column State Machine

```text
Backlog ──▶ Ready ──▶ In Progress ──▶ Review ──▶ Done
                            │
                            ▼
                         Blocked
```

Verify acceptance evidence in `Review` before moving a card to `Done`.

## Tool & CLI Reference

MCP (`plexus_kanban`, `plexus_message`)

```json
{ "action": "create_board", "name": "<board-name>", "cwd": "." }
{
  "action": "create_card",
  "boardId": "<boardId>",
  "title": "<card-title>",
  "description": "<task-scope>",
  "column": "Ready",
  "workspaceMode": "share",
  "dependsOn": ["<upstreamCardId>"],
  "acceptanceCriteria": ["<verification-command-passes>"],
  "model": "<harnessId>/<modelId>"
}
{ "action": "claim_card", "cardId": "<cardId>", "workerSessionId": "<workerId>" }
{ "action": "mention", "boardId": "<boardId>", "cardId": "<cardId>", "fromSessionId": "<senderId>", "message": "@<workerId> <instruction>" }
{ "action": "release_lease", "cardId": "<cardId>", "leaseToken": "<leaseToken>", "column": "Review" }
{ "action": "wait", "scope": "kanban:<boardId>", "timeoutMs": 30000 }
```

CLI (`plexus kanban`)

```bash
plexus kanban create-board --name "<board-name>" --cwd . [--read-only-coordinator]
plexus kanban create-card --board <boardId> --title "<card-title>" --desc "<task-scope>" --column Ready --workspace-mode share [--model <harnessId>/<modelId>] [--depends-on <id1,id2>]
plexus kanban claim <cardId> --worker <workerId>
plexus kanban move <cardId> Review
plexus kanban release <cardId> --column Review
plexus kanban reclaim <boardId>
plexus kanban mention <boardId> --from <senderId> --message "@<workerId> <instruction>"
```
