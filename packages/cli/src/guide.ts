import type { SubagentRoutingPolicy } from "@plexus/protocol";

const HOST_CADENCE: Record<string, string> = {
  agy: "Run `plexus wait` as a background command while subagents run. When it exits with code 0, run `plexus inbox`, then start `plexus wait` again if tasks remain.",
  antigravity:
    "Run `plexus wait` as a background command while subagents run. When it exits with code 0, run `plexus inbox`, then start `plexus wait` again if tasks remain.",
  claude:
    "Run `plexus wait` as a background command. When it exits with code 0, run `plexus inbox` and restart `plexus wait` while tasks remain active.",
  codex:
    "Run `plexus wait` in a background shell session while tasks run, then collect delivered items once with `plexus inbox`.",
  zcode:
    "Keep one background command running `plexus wait` while tasks are active. Collect unread results with `plexus inbox` and restart `plexus wait` until exit code 4.",
  dsh: "Use `plexus wait` to block without consuming cursors, then run `plexus inbox` once when exit code 0 is returned.",
  "kimi-code":
    "Use `plexus wait` to block without consuming cursors, then collect exact-once updates via `plexus inbox`.",
  hermes:
    "Use `plexus wait` to block without consuming cursors, then collect exact-once updates via `plexus inbox`.",
  kettu:
    "Use `plexus_bridge` / `plexus_workflow` (passing `ownerHost: \"kettu\"` and your Kettu session ID from `get_session`), or run `plexus wait` / `plexus inbox` in a shell.",
  opencode:
    "Use `plexus wait` to block without consuming cursors, then collect exact-once updates via `plexus inbox`.",
};

/**
 * Renders the concise on-demand bridge guide for `plexus guide --host <host>`.
 */
export function renderBridgeGuide(
  rawHost: string | undefined,
  policy: SubagentRoutingPolicy,
): string {
  const host = (rawHost?.trim().toLowerCase() || "generic").replace(/^kimi$/, "kimi-code");
  const cadence =
    HOST_CADENCE[host] ??
    "Run `plexus wait` to block until actionable events arrive, then run `plexus inbox` to collect them exact-once.";

  const exemptList = policy.exemptBuiltins.length > 0 ? policy.exemptBuiltins.join(", ") : "(none)";
  const defaultSummary =
    policy.mode === "native"
      ? `Routing mode: native | Built-in subagents stay native with zero interception; pass <harness> or --model explicitly when invoking Plexus Bridge (omitted targets are rejected).`
      : policy.mode === "plexus_only"
        ? `Routing mode: plexus_only | Default target: ${policy.defaultTarget ?? "(unset)"} | Default tier: ${policy.defaultTier} | Exempt built-ins: ${exemptList} | All non-exempt subagents route through Plexus.`
        : `Routing mode: plexus_default | Default target: ${policy.defaultTarget ?? "(unset)"} | Default tier: ${policy.defaultTier} | Exempt built-ins: ${exemptList} | Unspecified subagents route through Plexus; explicit host-native model/runtime requests stay native.`;

  const dispatchLines =
    policy.mode === "native"
      ? [
          '  plexus run <harness> "Review auth diff." --tier read  # one-shot spawn + wait + result',
          '  plexus spawn <harness> "Implement parser." --worktree --name parser',
          '  plexus spawn --model <harness:provider/model$effort> "Inspect edge cases."',
          "  plexus spawn <harness> -f task.md                    # read prompt from file (`-` for stdin)",
        ]
      : [
          '  plexus run "Inspect parser edge cases."              # one-shot on default target',
          '  plexus spawn "Implement parser." --worktree --name parser',
          '  plexus spawn <harness> "Review auth diff." --tier read --name rev',
          "  plexus spawn -f task.md                              # read prompt from file (`-` for stdin)",
        ];

  return [
    "plexus bridge: delegate subagent tasks over the shared local PlexusDaemon.",
    defaultSummary,
    "",
    "Dispatch",
    ...dispatchLines,
    "  Options: --harness, --model, --effort, --tier <read|work|full>, --worktree, --name, --role, --cwd, --timeout <0=unlimited>",
    "  plexus models [--refresh]                            # list configured harnesses, models, and live gateway health",
    "",
    "Wait, collect, and merge",
    "  plexus wait [--wait-all] [--include-results] [--consume-inbox] [--timeout 5m] [--task <id|alias>]",
    "  plexus inbox [--max-tokens 4500] [--task <id|alias>] # collects unread events exact-once",
    "  plexus merge <id|alias> [--dry-run] [--discard] [--no-cleanup] # inspect/apply/discard detached worktree",
    `  Host cadence (${host}): ${cadence}`,
    "  Exit codes: 0 ready/success, 1 error, 3 wait timed out, 4 nothing unread and nothing running.",
    "",
    "Steer, inspect, switch, attach, fork, wake, message, and approve",
    '  plexus send <id|alias> "Also update tests." [--now] [--no-report] # default queues while busy; --now steers/preempts',
    "  plexus send <id|alias> --tier work [--permission-policy auto-edit] # change permission ceiling when idle",
    "  plexus get <id|alias> [--event-seq <n>] [--reply-offset <n>] [--reply-limit <n>] # non-destructive status + reply pagination",
    "  plexus history <id|alias> [--before-turn <n>] [--limit <n>] # turn-by-turn transcript pagination",
    '  plexus switch-agent <id|alias> --harness <h> [--model <ref>] [prompt] # in-place harness/model switch with handoff',
    "  plexus attach (--session <sid> | --harness <h> --native-session <nid>) [--name <alias>] # non-destructively bind existing session",
    "  plexus detach <id|alias>                             # release attached session without deleting native files",
    '  plexus fork <id|alias> [prompt] [--model ...] [--worktree] # native fork or lossless cross-harness branch',
    '  plexus wake <id|alias> [prompt]                      # proactively resume or nudge a paused/idle task',
    '  plexus reply <qid> "Use WAL mode." [--answers JSON]  # answer blocking or async subagent questions',
    '  plexus tell <sibling> "Schema updated."              # sibling note (quiet parent CC)',
    "  plexus approve <reqId> | plexus deny <reqId>         # single-use tool approval",
    "  plexus status [id|alias] | plexus result <id|alias> | plexus stop <id|alias> [--no-cascade]",
    "",
    "Identity and safety",
    "  Host session env vars identify your caller automatically; pass `--caller <host>:<id>` over ssh/containers.",
    "  Bridged subagents receive PLEXUS_BRIDGE_TASK_ID automatically and cannot escalate permissions or stop the daemon.",
  ].join("\n");
}
