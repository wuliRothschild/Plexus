---
name: plexus-bridge
description: Delegate single or parallel subagent tasks over the local Plexus daemon with optional detached Git worktree isolation, unified batch wait, and atomic diff merge.
---

Use `plexus_bridge` with `prompt` and your active workspace `cwd`:

- **One-shot task**: call `action: "run"` to spawn, wait for completion, and return the settled result (and worktree diff if `workspaceMode: "worktree"`).
- **Parallel batch**: call `action: "spawn"` per worker (`workspaceMode: "worktree"` for concurrent code edits), call `action: "wait"` with `waitAll: true, includeResults: true, consumeInbox: true`, then review/apply changes with `action: "merge"` (`dryRun: true`, apply, or `discard: true`).
- **Target selection**: pass explicit `harnessId` or `model` when routing mode is `native` or a specific runtime/model is requested; omit them only when `plexus_default` or `plexus_only` routing is active. Call `action: "models"` for available runtimes, models, and live gateway health.

Before your first `plexus` bridge CLI command in a session, run `plexus guide --host <your host>`.
