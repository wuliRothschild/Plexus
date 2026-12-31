import { z } from "zod";

export const WORKFLOW_TOOL_SCHEMA = {
  action: z
    .enum([
      "prepare",
      "launch",
      "status",
      "list",
      "resume",
      "amend",
      "fill_hole",
      "set_owner",
      "reset_actor_session",
      "stop",
      "delete",
      "hub",
    ])
    .describe(
      "Workflow lifecycle action: prepare -> confirm -> launch, or inspect/resume/amend/fill_hole/set_owner/reset_actor_session/stop/delete/hub.",
    ),
  runId: z.string().optional().describe("Target workflow run ID (required for status/resume/amend/fill_hole/set_owner/reset_actor_session/stop/delete)."),
  approvalId: z.string().optional().describe("Pending approval ID (optional target for action=set_owner on unlaunched workflows)."),
  cwd: z.string().optional().describe("Workspace directory path where the workflow operates."),
  scriptText: z.string().optional().describe("TypeScript Dynamic Workflow (.dwf.ts) source text for prepare/launch/amend."),
  savedWorkflowId: z.string().optional().describe("Saved hub workflow ID to launch instead of inline scriptText."),
  name: z.string().optional().describe("Human-readable display name for the workflow run."),
  confirmed: z.boolean().optional().describe("Set true on launch after explicit user confirmation of the prepared plan."),
  holeSiteId: z.string().optional().describe("Hole site identifier to fill on action=fill_hole."),
  body: z.string().optional().describe("TypeScript code/value filling the requested hole site."),
  maxConcurrency: z.number().int().positive().optional().describe("Maximum concurrent workflow subagents."),
  subagentModel: z.string().optional().describe("Default model target for workflow subagents (canonical harness:provider/model$effort)."),
  defaultModel: z.string().optional().describe("Alias for default subagent model target when preparing or launching."),
  ownerHost: z.string().optional().describe("Authoritative lead host runtime owning wakeups (e.g. 'kettu', 'antigravity', 'plexus')."),
  ownerSessionId: z.string().optional().describe("New lead session ID when rebinding ownership via action=set_owner."),
  ownerLabel: z.string().optional().describe("Human-readable display label for the bound lead session."),
  parentSessionId: z.string().optional().describe("Lead/parent conversation ID to wake at holes, escalations, and completion."),
  notifyNewOwner: z.boolean().optional().describe("On action=set_owner: send a structured <workflow-owner-handoff> summary to the new lead session."),
  replayPending: z.boolean().optional().describe("On action=set_owner: replay open holes, escalations, and decisions to the new lead session (default true)."),
  expectedOwnerVersion: z.number().int().nonnegative().optional().describe("Optional optimistic concurrency guard for action=set_owner."),
  siteId: z.string().optional().describe("Actor site ID for action=reset_actor_session."),
  ordinal: z.number().int().nonnegative().optional().describe("Actor ordinal (0-based integer) for action=reset_actor_session."),
  expectedStopToken: z.string().optional().describe("Mandatory pause generation stopToken from providerStop for action=reset_actor_session."),
  expectedNativeSessionId: z.string().optional().describe("Optional expected dead nativeSessionId CAS check for action=reset_actor_session."),
  autoResume: z.boolean().optional().describe("On action=reset_actor_session: automatically resume the workflow after authorizing checkpoint rebuild (default true)."),
  fallbackModels: z.array(z.string()).optional().describe("Ordered fallback model refs if primary subagentModel fails."),
  permissionPolicy: z
    .enum(["ask", "auto-edit", "full-auto", "read-only"])
    .optional()
    .describe("Permission ceiling for workflow-spawned subagents."),
  requestApproval: z.boolean().optional().describe("When true, requests human approval before executing."),
  includeEvents: z
    .enum(["full", "summary", "tail", "none"])
    .optional()
    .describe("Controls event history returned by action=status (defaults to 'tail' without noisy progress events or persona blobs)."),
  eventsLimit: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Maximum number of recent events returned by action=status in 'tail' or 'summary' mode (default 80)."),
  afterSeq: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("Return workflow events strictly after this journal sequence on action=status."),
  includeScript: z
    .boolean()
    .optional()
    .describe("Include full scriptText in action=status response (defaults to false to keep MCP payloads compact)."),
  includeGraph: z
    .boolean()
    .optional()
    .describe("Include full static graph layout in action=status response (defaults to false in MCP)."),
  args: z.record(z.unknown()).optional().describe("Runtime JSON arguments passed to the workflow script."),
};

export const KANBAN_TOOL_SCHEMA = {
  action: z
    .enum(["create_board", "get_board", "list_boards", "create_card", "move_card", "claim_card", "release_lease", "reclaim", "mention"])
    .describe("Kanban board, card, atomic worker lease, or @mention action."),
  boardId: z.string().optional().describe("Target Kanban board ID."),
  cardId: z.string().optional().describe("Target card ID."),
  name: z.string().optional().describe("Board name (for create_board)."),
  cwd: z.string().optional().describe("Workspace directory for the board."),
  title: z.string().optional().describe("Short imperative card title (for create_card)."),
  description: z.string().optional().describe("Detailed task brief and context for the card."),
  column: z.string().optional().describe("Target column name (e.g. backlog, ready, in_progress, review, done)."),
  workerSessionId: z.string().optional().describe("Session ID claiming a card lease."),
  leaseToken: z.string().optional().describe("Active lease token required to release a claimed card."),
  fromSessionId: z.string().optional().describe("Sender session ID for board @mention messages."),
  message: z.string().optional().describe("Message body for @mention dispatch on the board."),
  workspaceMode: z
    .enum(["inherit", "share", "branch"])
    .optional()
    .describe("Workspace isolation mode for the card worker: inherit shared cwd, share worktree, or branch clone."),
  dependsOn: z.array(z.string()).optional().describe("Card IDs that must finish before this card becomes claimable."),
  acceptanceCriteria: z.array(z.string()).optional().describe("Concrete verification checklist items for the card."),
  model: z.string().optional().describe("Optional target model/runtime ref for the card worker."),
};

export const TEAM_TOOL_SCHEMA = {
  action: z
    .enum(["create_run", "get_run", "list_runs", "assign_role", "record_gate", "advance_stage", "loop_back", "request_gate_approval", "delegate_kanban"])
    .describe("Teamwork N-stage delivery pipeline action."),
  teamRunId: z.string().optional().describe("Target Teamwork run ID."),
  title: z.string().optional().describe("Title of the Teamwork pipeline run."),
  cwd: z.string().optional().describe("Workspace directory for the Teamwork run."),
  specProvider: z.enum(["openspec", "markdown", "none"]).optional().describe("Specification source tracked by the run."),
  initialStage: z.string().optional().describe("Initial stage ID when creating a run."),
  targetStage: z.string().optional().describe("Earlier stage ID to loop back to on action=loop_back."),
  reason: z.string().optional().describe("Explanation for loop_back or gate outcome."),
  prompt: z.string().optional().describe("Plain-language prompt shown to human approvers on request_gate_approval."),
  stages: z.array(z.record(z.string(), z.unknown())).optional().describe("Ordered stage definitions (StageSpec[]) for create_run."),
  gateId: z.string().optional().describe("Verification gate identifier for record_gate or request_gate_approval."),
  passed: z.boolean().optional().describe("Whether the recorded verification gate passed."),
  evidence: z.string().optional().describe("Verification output or evidence supporting record_gate."),
  name: z.string().optional().describe("Role assignee name or delegated Kanban board name."),
  role: z.string().optional().describe("Role identifier assigned to a team member."),
};

export const MESSAGE_TOOL_SCHEMA = {
  action: z
    .enum(["send", "list", "wait", "read", "escalate", "reply", "list_escalations", "list_interactions", "respond_interaction", "escalate_interaction", "request_decision"])
    .describe("Message bus, escalation, or Needs You human interaction action."),
  scope: z.string().optional().describe("Message scope ID (e.g. run:<id>, board:<id>, global)."),
  kind: z.enum(["mention", "peer_send", "escalate", "reply", "artifact"]).optional().describe("Message classification for action=send."),
  fromSessionId: z.string().optional().describe("Sender session ID."),
  toSessionId: z.string().optional().describe("Recipient session ID for direct messages."),
  body: z.string().optional().describe("Message content or decision brief body."),
  qid: z.string().optional().describe("Escalation question ID for reply/interaction actions."),
  question: z.string().optional().describe("Escalation question text or decision title."),
  answer: z.string().optional().describe("Reply text answering an escalation or interaction."),
  answers: z
    .record(z.string(), z.array(z.string()))
    .optional()
    .describe("Structured per-question answers map ({ [questionId]: string[] }) for respond_interaction on user_input prompts."),
  target: z.string().optional().describe("Target session/recipient filter for action=wait."),
  afterSeq: z.number().int().nonnegative().optional().describe("Return only messages after this sequence number."),
  timeoutMs: z.number().int().positive().optional().describe("Max milliseconds to wait for new messages."),
  maxBytes: z.number().int().positive().optional().describe("Maximum payload bytes returned by action=read."),
  limit: z.number().int().positive().optional().describe("Maximum records returned."),
  interactionId: z.string().optional().describe("Target Needs You interaction ID."),
  optionId: z.string().optional().describe("Selected option ID for respond_interaction."),
  value: z.string().optional().describe("Selected option value for respond_interaction."),
  reason: z.string().optional().describe("Optional rationale accompanying an interaction decision or escalation."),
  outcome: z.enum(["selected", "answered", "cancelled"]).optional().describe("Decision outcome for respond_interaction."),
  status: z.string().optional().describe("Interaction status filter (e.g. pending, resolved)."),
  title: z.string().optional().describe("Concise plain-language title for request_decision in Needs You."),
  prompt: z.string().optional().describe("Plain-language decision brief shown to the user in Needs You."),
  context: z.string().optional().describe("Optional supporting details for request_decision."),
  runId: z.string().optional().describe("Associated workflow run ID for request_decision."),
  holeSiteId: z.string().optional().describe("Associated workflow hole site ID for request_decision."),
  ownerHost: z.string().optional().describe("Authoritative lead host runtime to wake once the user responds (e.g. 'kettu', 'antigravity', 'plexus')."),
  parentSessionId: z.string().optional().describe("Parent session ID to wake once the user responds."),
  actorName: z.string().optional().describe("Display name of the requesting agent."),
  summaryLabel: z.string().optional().describe("Short badge/group label for the decision card."),
  options: z
    .array(
      z.object({
        value: z.string().describe("Machine-readable option value."),
        label: z.string().describe("Human-readable button label."),
        optionId: z.string().optional().describe("Optional explicit option ID."),
        kind: z
          .enum(["allow_once", "allow_always", "reject_once", "reject_always"])
          .optional()
          .describe("Optional approval semantics."),
        description: z.string().optional().describe("Optional brief explanation of this option."),
        requireReason: z.boolean().optional().describe("Require free-text rationale when chosen."),
      }),
    )
    .optional()
    .describe("Structured choice buttons rendered in Needs You for request_decision."),
};

export const SESSION_TOOL_SCHEMA = {
  action: z
    .enum(["list", "list_jobs", "claim_job", "complete_job", "wake"])
    .describe("Unified session listing, host-pull worker job queue, or session wake action."),
  scopeId: z.string().optional().describe("Optional scope filter for action=list."),
  scope: z.string().optional().describe("Optional alias for scopeId on action=list."),
  harnessId: z.string().optional().describe("Optional harness filter for action=list_jobs."),
  status: z
    .enum(["pending", "claimed", "completed", "failed", "cancelled"])
    .optional()
    .describe("Optional job status filter on action=list_jobs, or terminal status ('completed' | 'failed') on action=complete_job."),
  terminalStatus: z
    .enum(["completed", "failed"])
    .optional()
    .describe("Explicit terminal status ('completed' or 'failed') on action=complete_job."),
  jobId: z.string().optional().describe("Worker job ID for claim_job/complete_job."),
  workerSessionId: z.string().optional().describe("Session ID claiming a worker job."),
  text: z.string().optional().describe("Completed job output text or wake prompt."),
  structuredResult: z.unknown().optional().describe("Optional structured JSON result payload on action=complete_job."),
  error: z.string().optional().describe("Error string when reporting a failed job in complete_job."),
  sessionId: z.string().optional().describe("Target session ID for action=wake."),
  prompt: z.string().optional().describe("Prompt delivered to the target session on action=wake."),
};

export const ARTIFACT_TOOL_SCHEMA = {
  action: z.enum(["list", "get", "publish"]).describe("List existing artifacts, fetch a specific artifact, or publish a new versioned artifact."),
  scope: z.string().optional().describe("Scope owning the artifact (e.g. run:<id>, board:<id>)."),
  artifactId: z.string().optional().describe("Artifact ID (optional on list/publish, targeted on get)."),
  version: z.number().int().positive().optional().describe("Optional artifact version hint."),
  kind: z
    .enum(["file", "markdown", "json", "chart", "table", "metrics", "board"])
    .optional()
    .describe("Artifact media/rendering kind."),
  title: z.string().optional().describe("Display title for the artifact card."),
  description: z.string().optional().describe("Optional human-readable summary of the artifact."),
  contentType: z.string().optional().describe("Optional MIME content type."),
  bytes: z.number().int().nonnegative().optional().describe("Optional byte size."),
  uri: z.string().optional().describe("Local file path or URI pointing to the artifact content."),
  sourcePath: z.string().optional().describe("Optional workspace-relative or absolute source file path."),
  spec: z.record(z.string(), z.unknown()).optional().describe("Optional structured visualization/data specification."),
  primary: z.boolean().optional().describe("Mark as the primary artifact for its scope."),
};

export const PROVIDERS_TOOL_SCHEMA = {
  action: z
    .enum(["list", "adapters", "harnesses", "mcp_preview"])
    .describe("Inspect configured API providers, live runtime adapters, registered harnesses, or host MCP preview."),
};

export const BRIDGE_TOOL_SCHEMA = {
  action: z
    .enum([
      "run",
      "spawn",
      "send",
      "get",
      "history",
      "switch_agent",
      "stop",
      "attach",
      "detach",
      "fork",
      "wake",
      "wait",
      "inbox",
      "merge",
      "status",
      "result",
      "cancel",
      "ask",
      "reply",
      "tell",
      "approve",
      "deny",
      "pending",
      "models",
      "gc",
    ])
    .describe(
      "Bridge action: 'spawn' / 'send' (default queues when busy; now=true steers/preempts; report=true auto-pushes replies to your host session without polling), 'get' (non-destructive status + immutable eventSeq reply pagination), 'history' (turn-by-turn paginated transcript), 'switch_agent' (in-place harness/model switch with handoff), 'stop' (recursive stop; 'cancel' compat alias), 'attach'/'detach' (non-destructively bind/release existing Plexus or native host sessions), 'run' (one-shot spawn+wait+result), 'fork' (branch), 'wake', 'wait', 'inbox', 'merge', 'reply', 'approve'/'deny', 'models', 'gc'.",
    ),
  harnessId: z
    .string()
    .optional()
    .describe("Target Agent Harness runtime (e.g. dsh, codex, antigravity, claude, opencode, kettu). Omit only when default Plexus routing is enabled."),
  sessionId: z.string().optional().describe("Existing Plexus session ID to bind on action=attach."),
  nativeSessionId: z.string().optional().describe("Existing native host session ID to bind on action=attach (paired with harnessId)."),
  ownerHost: z.string().optional().describe("Explicit lead host runtime owning automatic wakeups (e.g. 'kettu', 'antigravity', 'plexus')."),
  ownerSessionId: z.string().optional().describe("Explicit lead host session ID owning automatic wakeups."),
  taskId: z.string().optional().describe("Bridge task ID or alias (for get/history/send/switch_agent/stop/detach/result/status/merge/cancel)."),
  taskIds: z.array(z.string()).optional().describe("Subset of task IDs or aliases to wait on or collect from inbox."),
  targetTask: z.string().optional().describe("Sibling task ID or alias receiving a peer note on action=tell."),
  name: z.string().optional().describe("Short memorable caller-scoped alias (e.g. 'auth-fix', 'test-audit')."),
  role: z.string().optional().describe("Human-readable subagent role shown in Plexus UI."),
  prompt: z.string().optional().describe("Task prompt for run/spawn/send/switch_agent/fork/wake."),
  message: z.string().optional().describe("Message text for tell (or fallback prompt)."),
  question: z.string().optional().describe("Question raised by a running subagent on action=ask."),
  answer: z.string().optional().describe("Answer delivered back to a waiting subagent on action=reply."),
  answers: z
    .record(z.string(), z.array(z.string()))
    .optional()
    .describe("Structured per-question answers map ({ [questionId]: string[] }) on action=reply for native multi-question user_input prompts."),
  cancel: z
    .boolean()
    .optional()
    .describe("On action=reply: set true to cancel/decline a pending user_input prompt."),
  context: z.string().optional().describe("Optional supporting context for action=ask."),
  upToTurn: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("On action=fork: optional 0-based turn index cutoff for mid-conversation branching."),
  upToSeq: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("On action=fork: optional transcript sequence cutoff for mid-conversation branching."),
  qid: z.string().optional().describe("Question ID returned by ask (for action=reply)."),
  reqId: z.string().optional().describe("Approval request ID (for action=approve or deny)."),
  reason: z.string().optional().describe("Optional rationale for approve/deny."),
  tier: z
    .enum(["read", "work", "full"])
    .optional()
    .describe("Permission tier: 'read' (read-only), 'work' (workspace edits), 'full' (unrestricted commands)."),
  permissionPolicy: z
    .enum(["read-only", "ask", "auto-edit", "full-auto"])
    .optional()
    .describe("Exact permission policy ceiling ('read-only' | 'ask' | 'auto-edit' | 'full-auto')."),
  model: z.string().optional().describe("Canonical model ref ('harness:provider/model$effort' or 'provider/model')."),
  effort: z.string().optional().describe("Reasoning effort override (low, medium, high, xhigh, max)."),
  cwd: z.string().optional().describe("Lead agent's active workspace directory (required unless inherited from parent task/host context)."),
  fallbackCwd: z.string().optional().describe("Fallback workspace directory used only when cwd cannot be resolved from parent/host context."),
  workspaceMode: z
    .enum(["inherit", "worktree", "share"])
    .optional()
    .describe("Workspace isolation: 'inherit' shares cwd; 'worktree' (or 'share') creates a private detached Git worktree mergeable via action=merge."),
  systemPrompt: z.string().optional().describe("Optional additional system prompt appended for the subagent."),
  caller: z.string().optional().describe("Optional caller identity override (auto-detected from host environment by default)."),
  now: z
    .boolean()
    .optional()
    .describe("On action=send: when false (default), queues follow-up while busy; when true, live-steers or cleanly preempts the active turn."),
  report: z
    .boolean()
    .optional()
    .describe("When true (default), automatically pushes settled turn replies to your host session without polling; set false for silent execution."),
  replyDelivery: z
    .enum(["inline", "notify_only"])
    .optional()
    .describe("Controls automatic wakeup reply delivery: 'inline' (default, inline up to host transport budget with next_offset continuation) or 'notify_only' (compact notification pointer only)."),
  maxInlineChars: z
    .number()
    .int()
    .positive()
    .max(1_000_000)
    .optional()
    .describe("Optional soft character cap for automatic inline reply push (bounded by physical host transport limits)."),
  eventSeq: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("On action=get: pin reply pagination to an immutable plexus_bridge_events.seq returned by an automatic wakeup."),
  replyOffset: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("On action=get: UTF-16 character offset for continuing long replies."),
  replyLimit: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("On action=get: maximum UTF-16 characters returned in this reply page."),
  beforeTurn: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("On action=history: return turns strictly before this turn number."),
  summarize: z
    .boolean()
    .optional()
    .describe("On action=switch_agent: synthesize and persist a context handoff summary onto the new agent (default true)."),
  cascade: z
    .boolean()
    .optional()
    .describe("On action=stop: recursively stop all descendant subagent tasks (default true)."),
  status: z.string().optional().describe("Filter tasks by status on action=status (queued, running, idle, waiting, failed, interrupted, cancelled)."),
  activeOnly: z
    .boolean()
    .optional()
    .describe("On action=status: return only active tasks (queued, running, waiting) instead of historical completed tasks."),
  limit: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Maximum number of tasks (action=status, default 20) or turns (action=history, default 20) returned."),
  compact: z
    .boolean()
    .optional()
    .describe("On action=models: deduplicate shared provider models across harnesses for a compact response (defaults to true in MCP)."),
  timeoutMs: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("Per-turn wall-clock timeout in ms on spawn/run/send (0 = unlimited, default), or wait timeout in ms on action=wait (capped at 120000ms per MCP call, returning status='pending' with live progress when still running)."),
  waitTimeoutMs: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("Max ms to block inside action=run before returning current status (capped at 120000ms per MCP call)."),
  waitAll: z
    .boolean()
    .optional()
    .describe("On action=wait: wait until ALL targeted tasks settle instead of waking on the first completion (still wakes immediately on approvals/questions)."),
  includeResults: z
    .boolean()
    .optional()
    .describe("On action=wait: include settled task texts, statuses, and worktree diff stats directly in the response (defaults to true in MCP)."),
  consumeInbox: z
    .boolean()
    .optional()
    .describe("On action=wait: atomically advance inbox cursors once events are returned so no follow-up inbox call is needed."),
  dryRun: z.boolean().optional().describe("On action=merge: run git apply --check and return filesChanged/diffStat/patchPreview without modifying main repo."),
  cleanup: z.boolean().optional().describe("On action=merge: remove the detached worktree after a clean apply (default true)."),
  discard: z.boolean().optional().describe("On action=merge: discard the worktree and all its changes cleanly without applying."),
  maxTokens: z.number().int().positive().optional().describe("Token budget for exact-once inbox packing on action=inbox."),
  maxLines: z.number().int().positive().optional().describe("Maximum reminder lines returned by action=pending."),
  olderThanMs: z.number().int().nonnegative().optional().describe("Only garbage-collect settled tasks older than this many ms on action=gc."),
  refresh: z.boolean().optional().describe("Force fresh catalog discovery on action=models."),
};

export const GROUP_TOOL_SCHEMA = {
  action: z
    .enum([
      "discover_native",
      "create",
      "list",
      "get",
      "rename",
      "delete",
      "add_member",
      "rename_member",
      "remove_member",
      "join",
      "leave",
      "post",
      "read",
      "wait",
      "pause",
      "resume",
      "channel",
      "dispatch_card",
      "update_guard",
      "reset_guard",
    ])
    .describe("Multi-harness native-session group chat and shared Kanban coordination action."),
  groupId: z.string().optional().describe("Target group room ID."),
  name: z.string().optional().describe("Group name (for create/rename)."),
  cwd: z.string().optional().describe("Workspace directory associated with the group or member."),
  boardId: z.string().optional().describe("Optional existing Kanban board ID to bind 1:1 with the group."),
  harnessId: z.string().optional().describe("Native session harness ID (e.g. antigravity, codex, dsh, claude)."),
  nativeSessionId: z.string().optional().describe("Existing native harness conversation/session ID to bind without restrictions."),
  alias: z.string().optional().describe("Member @alias inside the group (without '@')."),
  newAlias: z.string().optional().describe("New @alias for action=rename_member."),
  title: z.string().optional().describe("Display title for a bound native session."),
  role: z.string().optional().describe("Optional role description for a group member."),
  projectId: z.string().optional().describe("Optional Antigravity project ID for the bound native session."),
  channels: z.array(z.string()).optional().describe("Channels subscribed by the member (defaults to ['main'])."),
  members: z
    .array(
      z.object({
        harnessId: z.string().describe("Harness runtime ID."),
        nativeSessionId: z.string().describe("Native session/conversation ID."),
        alias: z.string().optional().describe("Optional custom @alias."),
        title: z.string().optional().describe("Optional display title."),
        cwd: z.string().optional().describe("Optional workspace path."),
        role: z.string().optional().describe("Optional role label."),
        projectId: z.string().optional().describe("Optional host project ID."),
        channels: z.array(z.string()).optional().describe("Subscribed channels."),
      }),
    )
    .optional()
    .describe("Initial native session members to add when creating a group."),
  channel: z.string().optional().describe("Group channel name (defaults to 'main')."),
  fromKind: z.enum(["user", "member", "system", "kanban"]).optional().describe("Sender kind for action=post."),
  fromId: z.string().optional().describe("Sender ID for action=post."),
  fromAlias: z.string().optional().describe("Sender @alias for action=post."),
  body: z.string().optional().describe("Message markdown body (supports @alias, @all, @全体, @#channel)."),
  skills: z.array(z.string()).optional().describe("Slash skill names attached to the group message."),
  images: z
    .array(
      z.object({
        mimeType: z.string().describe("Image MIME type (e.g. image/png)."),
        base64Data: z.string().describe("Base64-encoded image bytes."),
        name: z.string().optional().describe("Optional filename."),
        size: z.number().int().nonnegative().optional().describe("Optional byte size."),
      }),
    )
    .optional()
    .describe("Attached images delivered to mentioned members."),
  files: z
    .array(
      z.object({
        name: z.string().describe("Attachment filename."),
        mimeType: z.string().optional().describe("Optional MIME type."),
        size: z.number().int().nonnegative().optional().describe("Optional byte size."),
        path: z.string().optional().describe("Optional local file path."),
        textContent: z.string().optional().describe("Optional UTF-8 text content."),
        base64Data: z.string().optional().describe("Optional base64 bytes."),
      }),
    )
    .optional()
    .describe("Attached files delivered to mentioned members."),
  replyToSeq: z.number().int().positive().optional().describe("Optional message sequence number being replied to."),
  seq: z.number().int().positive().optional().describe("On action=read: exact message sequence number for single-message paginated body retrieval."),
  bodyOffset: z.number().int().nonnegative().optional().describe("On action=read with seq: UTF-16 character offset into the message body."),
  bodyLimit: z.number().int().positive().optional().describe("On action=read with seq: maximum UTF-16 characters returned in this body page."),
  afterSeq: z.number().int().nonnegative().optional().describe("Return messages strictly after this sequence number."),
  sinceSeq: z.number().int().nonnegative().optional().describe("Alias for afterSeq on wait/read."),
  limit: z.number().int().positive().optional().describe("Maximum messages or discovered native sessions to return."),
  mentionsOnly: z.boolean().optional().describe("On action=wait: wake only when the member's @alias or @all is mentioned."),
  timeoutMs: z.number().int().positive().optional().describe("Max milliseconds to wait for new group messages."),
  channelOp: z.enum(["create", "archive", "subscribe", "unsubscribe"]).optional().describe("Channel operation for action=channel."),
  topic: z.string().optional().describe("Optional channel topic description."),
  cardId: z.string().optional().describe("Shared Kanban card ID for action=dispatch_card."),
  memberAlias: z.string().optional().describe("Target member @alias for dispatch_card or member management."),
  note: z.string().optional().describe("Optional dispatch note when sending a Kanban card to a member."),
  query: z.string().optional().describe("Search query string for action=discover_native."),
  loopGuard: z
    .object({
      enabled: z.boolean().optional().describe("Enable or disable anti-loop protection."),
      maxEvents: z.number().int().min(2).max(200).optional().describe("Max bot messages per rolling window before pausing."),
      windowSeconds: z.number().int().min(10).max(3600).optional().describe("Rolling window duration in seconds."),
      cooldownSeconds: z.number().int().min(10).max(7200).optional().describe("Automatic pause cooldown in seconds."),
    })
    .optional()
    .describe("BotLoopGuard settings for create or update_guard."),
};
