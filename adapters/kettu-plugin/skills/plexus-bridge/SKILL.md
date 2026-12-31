---
name: plexus-bridge
description: Delegate, attach, and asynchronously coordinate subagent tasks over the local Plexus daemon with automatic reply push, immutable reply pagination, in-place agent switching, optional detached Git worktree isolation, and atomic diff merge.
---

Use `plexus_bridge` with `prompt` and active workspace `cwd` (omit `harnessId`/`model` only when `plexus_default`/`plexus_only` routing is active; call `models` to inspect runtimes/models):

- **Async delegation (default)**: `spawn` (`report: true`, `replyDelivery: "inline"`) pushes settled replies automatically up to host transport limits; paginate truncated replies with `get` (`eventSeq`, `replyOffset`, `replyLimit`). Use `run` for one-shot spawn+wait, or `spawn` (`workspaceMode: "worktree"`) + `wait` (`waitAll: true, includeResults: true, consumeInbox: true`) + `merge` (`dryRun`, apply, or `discard`) for parallel edits.
- **Control, attach & history**: `send` queues while busy by default (`now: false`; set `now: true` to steer/preempt, supports `report`/`replyDelivery`/`maxInlineChars`/idle policy updates); `get`/`history` inspect status, immutable replies, and turns (`beforeTurn`/`limit`); `switch_agent`/`fork` switch or branch with handoff; `attach`/`detach` non-destructively bind/release existing Plexus (`sessionId`) or native (`harnessId`+`nativeSessionId`) sessions; `stop` (`cascade: true`, alias `cancel`), `wake`, `reply`, and `approve`/`deny` control active tasks.

Before your first `plexus` bridge CLI command in a session, run `plexus guide --host <your host>`.
