---
name: plexus-group
description: Coordinate existing native sessions across multiple Agent Harnesses in a shared Plexus Group room with @mention routing, a 1:1 shared Kanban board, and subagent delegation. Use when creating or managing multi-session group chats, broadcasting with @all/@全体, or coordinating cross-harness native sessions via `plexus_group` or `plexus group`.
---

# Plexus Group

Coordinate existing native Agent Harness sessions in one persistent room backed by a 1:1 shared Kanban board.

## Coordination Model

- **Native-only members**: every group member references an existing native session (`harnessId` + `nativeSessionId`) and keeps its host's full tools, MCP servers, skills, and permissions. Delegate parallel helper work through `plexus_bridge` so Plexus-created sessions stay isolated as subagents rather than appearing in host session lists.
- **Role separation**: use `plexus_group` for room messages and channel routing, `plexus_kanban` on the group's bound `boardId` for task ownership and state transitions, and `plexus_bridge` for delegated subagent execution.
- **Reactive wakeup**: address `@alias`, `@prefix`, `@all` / `@全体`, or `@#channel` to wake targeted members immediately. Broadcasts use `@all` / `@全体` rather than `@#main` because every member subscribes to `#main` by default. Park with `wait` instead of polling loops to avoid idle token spend.
- **Sender identity and loop guard**: when replying on behalf of a group member, pass `fromKind: "member"` and `fromAlias` (or `--from <alias>` in CLI) so autonomous member-to-member mentions stay under `BotLoopGuard`. Omitting sender identity records a human post and clears cooldown immediately.

## Workflow

1. Call `discover_native` to inspect available native sessions read-only before creating a group or adding members.
2. Call `create` with native `members` (auto-binds a dedicated Kanban board unless `boardId` is provided), or attach additional sessions with `add_member` / `join`.
3. Coordinate via `post`, `read` (supports `seq` + `bodyOffset`/`bodyLimit` for paginated continuation of long messages), `wait`, `channel` (`create`, `subscribe`, `unsubscribe`, `archive`), and `dispatch_card` (claims a board card and wakes the assigned member).
4. After receiving a `<plexus-group-message>` wakeup, complete the work using native capabilities, update shared Kanban cards if relevant, and report back with `post` (`fromKind: "member"`, `fromAlias: "<your-alias>"`).

## Tool & CLI Reference

MCP (`plexus_group`)

```json
{ "action": "discover_native" }
{
  "action": "create",
  "name": "<group-name>",
  "cwd": ".",
  "members": [
    { "harnessId": "<harnessId>", "nativeSessionId": "<nativeSessionId>", "alias": "<alias>" }
  ]
}
{ "action": "rename_member", "groupId": "<groupId>", "alias": "<old-alias>", "newAlias": "<new-alias>", "role": "<optional-role>" }
{ "action": "post", "groupId": "<groupId>", "channel": "main", "fromKind": "member", "fromAlias": "<alias>", "body": "@<peer> <update>" }
{ "action": "wait", "groupId": "<groupId>", "alias": "<alias>", "sinceSeq": 1, "timeoutMs": 30000 }
{ "action": "dispatch_card", "groupId": "<groupId>", "cardId": "<cardId>", "memberAlias": "<alias>" }
```

CLI (`plexus group`)

```bash
plexus group discover [--harness <harnessId>]
plexus group create --name "<group-name>" --cwd .
plexus group add <groupId> --harness <harnessId> --session <nativeSessionId> --alias <alias>
plexus group rename-member <groupId> <oldAlias> <newAlias> [--role <role>]
plexus group remove <groupId> <alias>
plexus group post <groupId> --from <alias> "@<peer> <update>"
plexus group dispatch-card <groupId> <cardId> <alias>
plexus group pause <groupId>
plexus group resume <groupId>
```
