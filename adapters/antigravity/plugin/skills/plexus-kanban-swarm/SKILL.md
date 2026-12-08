---
name: plexus-kanban-swarm
description: "Coordinate multi-agent parallel work on a shared Plexus Kanban/Swarm board with atomic leases and isolated worktrees. Use whenever the user mentions Kanban, Swarm, parallel agent cards, task boards, worker leases, @mention routing, 看板, 集群派发, 任务板, 并行执行卡片, or calls plexus_kanban / `plexus kanban`."
---

# Plexus Kanban / Swarm Coordination

Coordinate distributed multi-agent sprints across heterogeneous native Agent Harnesses (`Antigravity`, `Kimi Code`, `DeepSeek Harness`, `ZCode`, etc.) without polling loops or file collisions.

## 1. Core Workflow (Coordinator Loop)

Follow these steps when dispatching a Swarm sprint:

1. **Inspect configured harnesses/models**: call `plexus_providers` (`action: "harnesses"` or `"list"`) to verify registered harnesses and canonical `harnessId:providerId/modelId` targets.
2. **Create or inspect the board**: configure WIP limits and coordinator guardrails (`readOnlyCoordinator: true`, `requireReviewGateBeforeDone: true`).
3. **Add dependency-ordered cards**: specify concrete `acceptanceCriteria`, `dependsOn` card IDs, optional `model`, and `workspaceMode` (`"inherit"`, `"share"` for isolated Git worktrees, or `"branch"` for full clones whenever workers edit code concurrently).
4. **Dispatch & coordinate asynchronously**: route `@worker` messages via `plexus_kanban` (`mention`), acquire atomic SQLite leases via `claim_card`, and await follow-up updates without polling loops using `plexus_message` (`wait` / `read`) and unified `Needs You` interactions (`list_interactions` / `respond_interaction`).
5. **Gate and reclaim**: verify acceptance evidence in `Review` before moving cards to `Done`, and run `reclaim` if a worker lease expires.

### Column State Machine

```text
Backlog ──▶ Ready ──▶ In Progress ──▶ Review ──▶ Done
                            │
                            ▼
                         Blocked
```

- Upstream `dependsOn` cards must reach `Done` before any downstream card can be claimed or moved to `In Progress`.
- Never let a read-only coordinator invoke mutating workspace tools when `readOnlyCoordinator: true` is active.

## 2. Concrete Tool & CLI Usage

### MCP (`plexus_kanban`, `plexus_message`, `plexus_providers`)

Create a board:
```json
{
  "action": "create_board",
  "name": "Auth & Cache Sprint",
  "cwd": "."
}
```

Create a worktree-isolated card with acceptance criteria and dependency edges:
```json
{
  "action": "create_card",
  "boardId": "<boardId>",
  "title": "Implement JWT middleware",
  "description": "Add token verification under packages/core/src/auth/",
  "column": "Ready",
  "workspaceMode": "share",
  "dependsOn": ["card_schema"],
  "acceptanceCriteria": ["pnpm --filter @plexus/core test passes"],
  "model": "kimi-code/k3-256k"
}
```

Claim an atomic lease, ping via `@mention`, or await bounded coordinator replies:
```json
{ "action": "claim_card", "cardId": "<cardId>", "workerSessionId": "worker-auth" }
```
```json
{ "action": "mention", "boardId": "<boardId>", "cardId": "<cardId>", "fromSessionId": "coordinator", "message": "@worker-auth please inspect auth tests" }
```
```json
{ "action": "wait", "scope": "kanban:<boardId>", "timeoutMs": 30000 }
```

### CLI (`plexus kanban`)

```bash
plexus kanban create-board --name "Sprint Alpha" --cwd . [--read-only-coordinator]
plexus kanban create-card --board <boardId> --title "Fix parser edge case" --desc "..." --column Ready --workspace-mode share [--model kimi-code/k3-256k] [--depends-on card_a,card_b]
plexus kanban claim <cardId> --worker worker-1
plexus kanban move <cardId> Review
plexus kanban release <cardId> --column Review
plexus kanban reclaim <boardId>
plexus kanban mention <boardId> --from coordinator --message "@worker-1 inspect parser tests"
```
