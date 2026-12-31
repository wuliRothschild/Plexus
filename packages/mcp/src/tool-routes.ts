import { MAX_MCP_WAIT_MS, resolveCallerFromEnv } from "@plexus/protocol";

export type DaemonHttpRoute = [method: string, path: string, payload?: unknown];

const enc = (val?: string): string => (val ? encodeURIComponent(val) : "");

function clampMcpWaitMs(requested?: number): number {
  if (requested === undefined || !Number.isFinite(requested) || requested <= 0) {
    return MAX_MCP_WAIT_MS;
  }
  return Math.max(1, Math.min(Math.round(requested), MAX_MCP_WAIT_MS));
}

function buildQuery(params: Record<string, string | number | undefined>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") {
      parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
    }
  }
  return parts.length > 0 ? `?${parts.join("&")}` : "";
}

export function routeWorkflowAction(
  input: {
    action:
      | "prepare"
      | "launch"
      | "status"
      | "list"
      | "resume"
      | "amend"
      | "fill_hole"
      | "set_owner"
      | "reset_actor_session"
      | "stop"
      | "delete"
      | "hub";
    runId?: string;
    approvalId?: string;
    cwd?: string;
    holeSiteId?: string;
    body?: string;
    subagentModel?: string;
    defaultModel?: string;
    ownerHost?: string;
    ownerSessionId?: string;
    ownerLabel?: string;
    parentSessionId?: string;
    notifyNewOwner?: boolean;
    replayPending?: boolean;
    expectedOwnerVersion?: number;
    siteId?: string;
    ordinal?: number;
    expectedStopToken?: string;
    expectedNativeSessionId?: string;
    autoResume?: boolean;
    fallbackModels?: string[];
    permissionPolicy?: "ask" | "auto-edit" | "full-auto" | "read-only";
    requestApproval?: boolean;
    includeEvents?: "full" | "summary" | "tail" | "none";
    eventsLimit?: number;
    afterSeq?: number;
    includeScript?: boolean;
    includeGraph?: boolean;
    args?: Record<string, unknown>;
  },
  env: NodeJS.ProcessEnv = process.env,
): DaemonHttpRoute {
  const id = enc(input.runId);
  const inKettu = env.KETTU_MCP_SESSION === "1";
  const inferredOwnerHost = input.ownerHost ?? (inKettu ? "kettu" : undefined);
  const inferredParentSessionId =
    input.parentSessionId ??
    (inKettu
      ? env.KETTU_SESSION_ID?.trim() || undefined
      : env.PLEXUS_PARENT_SESSION_ID?.trim() || undefined);
  const prepareLaunchPayload = {
    ...input,
    ...(inferredOwnerHost ? { ownerHost: inferredOwnerHost } : {}),
    ...(inferredParentSessionId ? { parentSessionId: inferredParentSessionId } : {}),
  };

  if (input.action === "reset_actor_session") {
    const runId = input.runId?.trim();
    const siteId = input.siteId?.trim();
    const expectedStopToken = input.expectedStopToken?.trim();
    if (!runId) {
      throw new Error("plexus_workflow(action='reset_actor_session') requires runId");
    }
    if (!siteId) {
      throw new Error("plexus_workflow(action='reset_actor_session') requires siteId");
    }
    if (
      typeof input.ordinal !== "number" ||
      !Number.isInteger(input.ordinal) ||
      input.ordinal < 0
    ) {
      throw new Error(
        "plexus_workflow(action='reset_actor_session') requires a non-negative integer ordinal",
      );
    }
    if (!expectedStopToken) {
      throw new Error(
        "plexus_workflow(action='reset_actor_session') requires expectedStopToken from providerStop",
      );
    }
    return [
      "POST",
      `/api/workflows/${enc(runId)}/actors/${enc(siteId)}/${input.ordinal}/reset-session`,
      {
        expectedStopToken,
        ...(input.expectedNativeSessionId?.trim()
          ? { expectedNativeSessionId: input.expectedNativeSessionId.trim() }
          : {}),
        ...(input.autoResume !== undefined ? { autoResume: input.autoResume } : {}),
      },
    ];
  }

  if (input.action === "set_owner") {
    const ownerSessionId = input.ownerSessionId ?? input.parentSessionId ?? "";
    const ownerHost = input.ownerHost ?? (inKettu ? "kettu" : "");
    if (input.approvalId && !input.runId) {
      return [
        "PATCH",
        `/api/workflows/pending-approvals/${enc(input.approvalId)}/owner`,
        {
          ownerHost,
          ownerSessionId,
          ...(input.ownerLabel ? { ownerLabel: input.ownerLabel } : {}),
        },
      ];
    }
    return [
      "PATCH",
      `/api/workflows/${id}/owner`,
      {
        ownerHost,
        ownerSessionId,
        ...(input.ownerLabel ? { ownerLabel: input.ownerLabel } : {}),
        ...(input.notifyNewOwner !== undefined ? { notifyNewOwner: input.notifyNewOwner } : {}),
        ...(input.replayPending !== undefined ? { replayPending: input.replayPending } : {}),
        ...(input.expectedOwnerVersion !== undefined
          ? { expectedOwnerVersion: input.expectedOwnerVersion }
          : {}),
      },
    ];
  }

  const statusQuery = buildQuery({
    includeEvents: input.includeEvents ?? "tail",
    eventsLimit: input.eventsLimit ?? 80,
    afterSeq: input.afterSeq,
    includeScript: input.includeScript ? "1" : "0",
    includeGraph: input.includeGraph ? "1" : "0",
  });
  const map: Record<string, DaemonHttpRoute> = {
    prepare: ["POST", "/api/workflows/prepare", prepareLaunchPayload],
    launch: ["POST", "/api/workflows/launch", prepareLaunchPayload],
    list: ["GET", "/api/workflows"],
    status: ["GET", `/api/workflows/${id}${statusQuery}`],
    resume: ["POST", `/api/workflows/${id}/resume`, input],
    amend: ["POST", `/api/workflows/${id}/amend`, input],
    fill_hole: ["POST", `/api/workflows/${id}/holes/${enc(input.holeSiteId)}/fill`, { body: input.body }],
    stop: ["POST", `/api/workflows/${id}/stop`, { reason: "model", source: "mcp" }],
    delete: ["DELETE", `/api/workflows/${id}`],
    hub: ["GET", `/api/workflows/hub?cwd=${enc(input.cwd)}`],
  };
  return map[input.action]!;
}

export function parseCardModelTarget(rawModel?: string): {
  harnessId: string;
  providerId: string;
  modelId: string;
} | undefined {
  const trimmed = rawModel?.trim();
  if (!trimmed) return undefined;
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx === -1) {
    return { harnessId: "default", providerId: "default", modelId: trimmed };
  }
  const head = trimmed.slice(0, slashIdx);
  const modelId = trimmed.slice(slashIdx + 1);
  if (head.includes(":")) {
    const [harnessId, providerId] = head.split(":", 2);
    return { harnessId: harnessId || "default", providerId: providerId || harnessId || "default", modelId };
  }
  return { harnessId: head, providerId: head, modelId };
}

export function routeKanbanAction(input: {
  action: "create_board" | "get_board" | "list_boards" | "create_card" | "move_card" | "claim_card" | "release_lease" | "reclaim" | "mention";
  boardId?: string;
  cardId?: string;
  name?: string;
  cwd?: string;
  title?: string;
  description?: string;
  column?: string;
  workerSessionId?: string;
  leaseToken?: string;
  fromSessionId?: string;
  message?: string;
  workspaceMode?: "inherit" | "share" | "branch";
  dependsOn?: string[];
  acceptanceCriteria?: string[];
  model?: string;
}): DaemonHttpRoute {
  const b = enc(input.boardId);
  const c = enc(input.cardId);
  const target = parseCardModelTarget(input.model);
  const cardPayload = {
    title: input.title ?? "Untitled Task",
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.column ? { column: input.column } : {}),
    ...(input.workspaceMode ? { workspaceMode: input.workspaceMode } : {}),
    ...(input.dependsOn ? { dependsOn: input.dependsOn } : {}),
    ...(input.acceptanceCriteria ? { acceptanceCriteria: input.acceptanceCriteria } : {}),
    ...(target ? { target } : {}),
  };
  const map: Record<string, DaemonHttpRoute> = {
    list_boards: ["GET", "/api/kanban/boards"],
    create_board: ["POST", "/api/kanban/boards", { name: input.name, cwd: input.cwd }],
    get_board: ["GET", `/api/kanban/boards/${b}`],
    create_card: ["POST", `/api/kanban/boards/${b}/cards`, cardPayload],
    move_card: ["POST", `/api/kanban/cards/${c}/move`, { column: input.column }],
    claim_card: ["POST", `/api/kanban/cards/${c}/claim`, { workerSessionId: input.workerSessionId }],
    release_lease: ["POST", `/api/kanban/cards/${c}/release`, { leaseToken: input.leaseToken, targetColumn: input.column }],
    reclaim: ["POST", `/api/kanban/boards/${b}/reclaim`, {}],
    mention: ["POST", `/api/kanban/boards/${b}/mention`, { fromSessionId: input.fromSessionId, message: input.message, cardId: input.cardId }],
  };
  return map[input.action]!;
}

export function routeTeamAction(input: {
  action:
    | "create_run"
    | "get_run"
    | "list_runs"
    | "assign_role"
    | "record_gate"
    | "advance_stage"
    | "loop_back"
    | "request_gate_approval"
    | "delegate_kanban";
  teamRunId?: string;
  gateId?: string;
  passed?: boolean;
  evidence?: string;
  name?: string;
  role?: string;
  stages?: Array<{
    id: string;
    label?: string;
    description?: string;
    mode?: "manual" | "workflow" | "kanban" | "hybrid";
    roles?: string[];
    validateSpec?: boolean;
    loopBackTo?: string[];
    requiresHumanApproval?: boolean;
  }>;
  initialStage?: string;
  targetStage?: string;
  reason?: string;
  prompt?: string;
  requesterSessionId?: string;
  parentSessionId?: string;
}): DaemonHttpRoute {
  const t = enc(input.teamRunId);
  const map: Record<string, DaemonHttpRoute> = {
    list_runs: ["GET", "/api/teamwork/runs"],
    create_run: ["POST", "/api/teamwork/runs", input],
    get_run: ["GET", `/api/teamwork/runs/${t}`],
    assign_role: ["POST", `/api/teamwork/runs/${t}/roles`, { id: input.name, name: input.name, role: input.role }],
    record_gate: ["POST", `/api/teamwork/runs/${t}/gates`, { gateId: input.gateId, passed: input.passed ?? true, evidence: input.evidence }],
    advance_stage: ["POST", `/api/teamwork/runs/${t}/advance`, {}],
    loop_back: ["POST", `/api/teamwork/runs/${t}/loop-back`, { targetStage: input.targetStage, reason: input.reason }],
    request_gate_approval: [
      "POST",
      `/api/teamwork/runs/${t}/gates/request-approval`,
      {
        gateId: input.gateId,
        prompt: input.prompt,
        requesterSessionId: input.requesterSessionId,
        parentSessionId: input.parentSessionId,
      },
    ],
    delegate_kanban: ["POST", `/api/teamwork/runs/${t}/delegate/kanban`, { name: input.name ?? "Team Board" }],
  };
  return map[input.action]!;
}

export function routeMessageAction(
  input: {
    action:
      | "send"
      | "list"
      | "wait"
      | "read"
      | "escalate"
      | "reply"
      | "list_escalations"
      | "list_interactions"
      | "respond_interaction"
      | "escalate_interaction"
      | "request_decision";
    scope?: string;
    kind?: string;
    fromSessionId?: string;
    toSessionId?: string;
    body?: string;
    qid?: string;
    question?: string;
    answer?: string;
    answers?: Record<string, string[]>;
    target?: string;
    afterSeq?: number;
    timeoutMs?: number;
    maxBytes?: number;
    limit?: number;
    interactionId?: string;
    optionId?: string;
    value?: string;
    reason?: string;
    outcome?: "selected" | "answered" | "cancelled";
    status?: string;
    title?: string;
    prompt?: string;
    context?: string;
    runId?: string;
    holeSiteId?: string;
    ownerHost?: string;
    parentSessionId?: string;
    actorName?: string;
    summaryLabel?: string;
    options?: Array<{
      value: string;
      label: string;
      optionId?: string;
      kind?: "allow_once" | "allow_always" | "reject_once" | "reject_always";
      description?: string;
      requireReason?: boolean;
    }>;
  },
  env: NodeJS.ProcessEnv = process.env,
): DaemonHttpRoute {
  const scope = input.scope ?? env.PLEXUS_SCOPE ?? "global";
  const fromSessionId = input.fromSessionId ?? env.PLEXUS_SESSION_ID ?? "agent";

  switch (input.action) {
    case "send":
      return ["POST", "/api/messages", { ...input, scope, fromSessionId }];
    case "list":
      return ["GET", `/api/messages${buildQuery({ scope: input.scope, limit: input.limit })}`];
    case "wait":
      return [
        "POST",
        "/api/messages/wait",
        {
          scope,
          ...(input.target ? { target: input.target } : {}),
          ...(input.fromSessionId ? { fromSessionId: input.fromSessionId } : {}),
          ...(input.afterSeq !== undefined ? { afterSeq: input.afterSeq } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: clampMcpWaitMs(input.timeoutMs) } : {}),
        },
      ];
    case "read":
      return [
        "GET",
        `/api/messages/read${buildQuery({
          scope: input.scope ?? env.PLEXUS_SCOPE,
          afterSeq: input.afterSeq,
          maxBytes: input.maxBytes,
          limit: input.limit,
        })}`,
      ];
    case "escalate":
      return [
        "POST",
        "/api/escalations",
        {
          scope,
          actorId: fromSessionId,
          parentSessionId: env.PLEXUS_PARENT_SESSION_ID,
          question: input.question ?? input.body ?? "",
        },
      ];
    case "reply":
      return ["POST", `/api/escalations/${enc(input.qid)}/reply`, { answer: input.answer ?? input.body ?? "", responderId: fromSessionId }];
    case "list_escalations":
      return ["GET", `/api/escalations${buildQuery({ scope: input.scope })}`];
    case "list_interactions":
      return [
        "GET",
        `/api/interactions${buildQuery({ scope: input.scope, status: input.status, limit: input.limit })}`,
      ];
    case "respond_interaction":
      return [
        "POST",
        `/api/interactions/${enc(input.interactionId ?? input.qid)}/respond`,
        {
          decision: {
            outcome: input.outcome ?? (input.optionId || input.value ? "selected" : "answered"),
            ...(input.optionId ? { optionId: input.optionId } : {}),
            ...(input.value ? { value: input.value } : {}),
            ...(input.reason ? { reason: input.reason } : {}),
            ...(input.answer ?? input.body ? { text: input.answer ?? input.body } : {}),
            ...(input.answers && Object.keys(input.answers).length > 0 ? { answers: input.answers } : {}),
          },
          responderId: fromSessionId,
        },
      ];
    case "escalate_interaction":
      return [
        "POST",
        `/api/interactions/${enc(input.interactionId ?? input.qid)}/escalate`,
        { ...(input.reason ? { reason: input.reason } : {}) },
      ];
    case "request_decision": {
      const inKettu = env.KETTU_MCP_SESSION === "1";
      const resolvedOwnerHost = input.ownerHost ?? (inKettu ? "kettu" : undefined);
      const resolvedParentSessionId =
        input.parentSessionId ??
        (inKettu
          ? env.KETTU_SESSION_ID?.trim() || undefined
          : env.PLEXUS_PARENT_SESSION_ID?.trim() || undefined);
      return [
        "POST",
        "/api/interactions/decision",
        {
          ...(input.runId ? { runId: input.runId } : {}),
          ...(input.holeSiteId ? { holeSiteId: input.holeSiteId } : {}),
          ...(input.scope ? { scope: input.scope } : {}),
          sessionId: input.fromSessionId ?? env.PLEXUS_SESSION_ID ?? input.runId ?? "agent",
          ...(resolvedOwnerHost ? { ownerHost: resolvedOwnerHost } : {}),
          ...(resolvedParentSessionId ? { parentSessionId: resolvedParentSessionId } : {}),
          ...(input.actorName ? { actorName: input.actorName } : {}),
          title: input.title ?? input.question ?? "",
          prompt: input.prompt ?? input.body ?? "",
          ...(input.context !== undefined ? { context: input.context } : {}),
          ...(input.options ? { options: input.options } : {}),
          ...(input.summaryLabel ? { summaryLabel: input.summaryLabel } : {}),
        },
      ];
    }
  }
}

export function routeSessionAction(
  input: {
    action: "list" | "list_jobs" | "claim_job" | "complete_job" | "wake";
    scopeId?: string;
    scope?: string;
    harnessId?: string;
    status?: "pending" | "claimed" | "completed" | "failed" | "cancelled";
    terminalStatus?: "completed" | "failed";
    jobId?: string;
    workerSessionId?: string;
    text?: string;
    structuredResult?: unknown;
    error?: string;
    sessionId?: string;
    prompt?: string;
  },
  env: NodeJS.ProcessEnv = process.env,
): DaemonHttpRoute {
  switch (input.action) {
    case "list":
      return ["GET", `/api/sessions${buildQuery({ scopeId: input.scopeId ?? input.scope })}`];
    case "list_jobs":
      return [
        "GET",
        `/api/workers/jobs${buildQuery({
          harnessId: input.harnessId,
          status: input.status,
        })}`,
      ];
    case "claim_job":
      return [
        "POST",
        `/api/workers/jobs/${enc(input.jobId)}/claim`,
        { workerSessionId: input.workerSessionId ?? env.PLEXUS_SESSION_ID },
      ];
    case "complete_job": {
      const explicitTerminalStatus =
        input.terminalStatus ??
        (input.status === "completed" || input.status === "failed" ? input.status : undefined);
      return [
        "POST",
        `/api/workers/jobs/${enc(input.jobId)}/complete`,
        {
          ...(input.text !== undefined ? { text: input.text } : {}),
          ...(input.structuredResult !== undefined
            ? { structuredResult: input.structuredResult }
            : {}),
          ...(input.error !== undefined ? { error: input.error } : {}),
          ...(explicitTerminalStatus ? { status: explicitTerminalStatus } : {}),
        },
      ];
    }
    case "wake":
      return [
        "POST",
        `/api/sessions/${enc(input.sessionId)}/wake`,
        { prompt: input.prompt ?? input.text ?? "" },
      ];
  }
}

export function routeArtifactAction(input: {
  action: "list" | "get" | "publish";
  scope?: string;
  artifactId?: string;
  version?: number;
  kind?: "file" | "markdown" | "json" | "chart" | "table" | "metrics" | "board";
  title?: string;
  description?: string;
  contentType?: string;
  bytes?: number;
  uri?: string;
  sourcePath?: string;
  spec?: Record<string, unknown>;
  primary?: boolean;
}): DaemonHttpRoute {
  if (input.action === "publish") {
    return [
      "POST",
      "/api/artifacts",
      {
        scope: input.scope ?? "global",
        artifactId: input.artifactId ?? "",
        kind: input.kind ?? "file",
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.contentType !== undefined ? { contentType: input.contentType } : {}),
        ...(input.bytes !== undefined ? { bytes: input.bytes } : {}),
        ...(input.uri !== undefined ? { uri: input.uri } : {}),
        ...(input.sourcePath !== undefined ? { sourcePath: input.sourcePath } : {}),
        ...(input.spec !== undefined ? { spec: input.spec } : {}),
        ...(input.primary !== undefined ? { primary: input.primary } : {}),
      },
    ];
  }
  return [
    "GET",
    `/api/artifacts${buildQuery({
      scope: input.scope,
      artifactId: input.artifactId,
    })}`,
  ];
}

export function routeProvidersAction(input: {
  action: "list" | "adapters" | "harnesses" | "mcp_preview";
}): DaemonHttpRoute {
  switch (input.action) {
    case "adapters":
      return ["GET", "/api/adapters"];
    case "harnesses":
      return ["GET", "/api/harnesses"];
    case "mcp_preview":
      return ["GET", "/api/mcp/import-preview"];
    default:
      return ["GET", "/api/providers"];
  }
}

export function routeBridgeAction(
  input: {
    action:
      | "run"
      | "spawn"
      | "send"
      | "get"
      | "history"
      | "switch_agent"
      | "stop"
      | "attach"
      | "detach"
      | "fork"
      | "wake"
      | "wait"
      | "inbox"
      | "merge"
      | "status"
      | "result"
      | "cancel"
      | "ask"
      | "reply"
      | "tell"
      | "approve"
      | "deny"
      | "pending"
      | "models"
      | "gc";
    harnessId?: string;
    sessionId?: string;
    nativeSessionId?: string;
    ownerHost?: string;
    ownerSessionId?: string;
    taskId?: string;
    taskIds?: string[];
    targetTask?: string;
    name?: string;
    role?: string;
    prompt?: string;
    message?: string;
    question?: string;
    answer?: string;
    answers?: Record<string, string[]>;
    cancel?: boolean;
    context?: string;
    upToTurn?: number;
    upToSeq?: number;
    qid?: string;
    reqId?: string;
    reason?: string;
    tier?: "read" | "work" | "full";
    permissionPolicy?: "read-only" | "ask" | "auto-edit" | "full-auto";
    model?: string;
    effort?: string;
    cwd?: string;
    fallbackCwd?: string;
    workspaceMode?: "inherit" | "worktree" | "share";
    systemPrompt?: string;
    caller?: string;
    now?: boolean;
    report?: boolean;
    replyDelivery?: "inline" | "notify_only";
    maxInlineChars?: number;
    eventSeq?: number;
    replyOffset?: number;
    replyLimit?: number;
    beforeTurn?: number;
    summarize?: boolean;
    cascade?: boolean;
    status?: string;
    activeOnly?: boolean;
    limit?: number;
    compact?: boolean;
    timeoutMs?: number;
    waitTimeoutMs?: number;
    waitAll?: boolean;
    includeResults?: boolean;
    consumeInbox?: boolean;
    dryRun?: boolean;
    cleanup?: boolean;
    discard?: boolean;
    maxTokens?: number;
    maxLines?: number;
    olderThanMs?: number;
    refresh?: boolean;
  },
  env: NodeJS.ProcessEnv = process.env,
): DaemonHttpRoute {
  const caller = resolveCallerFromEnv(env, input.caller).raw;
  const taskRef = enc(input.taskId ?? input.name);

  switch (input.action) {
    case "run":
      return [
        "POST",
        "/api/bridge/run",
        {
          ...(input.harnessId ? { harnessId: input.harnessId } : {}),
          prompt: input.prompt ?? input.message ?? "",
          ...(input.cwd?.trim() ? { cwd: input.cwd.trim() } : {}),
          ...(input.fallbackCwd?.trim() ? { fallbackCwd: input.fallbackCwd.trim() } : {}),
          ...(input.workspaceMode ? { workspaceMode: input.workspaceMode } : {}),
          caller,
          ...(input.ownerHost ? { ownerHost: input.ownerHost } : {}),
          ...(input.ownerSessionId ? { ownerSessionId: input.ownerSessionId } : {}),
          ...(input.name ? { name: input.name } : {}),
          ...(input.role ? { role: input.role } : {}),
          ...(input.tier ? { tier: input.tier } : {}),
          ...(input.permissionPolicy ? { permissionPolicy: input.permissionPolicy } : {}),
          ...(input.model ? { model: input.model } : {}),
          ...(input.effort ? { effort: input.effort } : {}),
          ...(input.systemPrompt ? { systemPrompt: input.systemPrompt } : {}),
          ...(input.report !== undefined ? { report: input.report } : {}),
          ...(input.replyDelivery ? { replyDelivery: input.replyDelivery } : {}),
          ...(input.maxInlineChars !== undefined ? { maxInlineChars: input.maxInlineChars } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          waitTimeoutMs: clampMcpWaitMs(input.waitTimeoutMs),
        },
      ];
    case "spawn":
      return [
        "POST",
        "/api/bridge/spawn",
        {
          ...(input.harnessId ? { harnessId: input.harnessId } : {}),
          prompt: input.prompt ?? input.message ?? "",
          ...(input.cwd?.trim() ? { cwd: input.cwd.trim() } : {}),
          ...(input.fallbackCwd?.trim() ? { fallbackCwd: input.fallbackCwd.trim() } : {}),
          ...(input.workspaceMode ? { workspaceMode: input.workspaceMode } : {}),
          caller,
          ...(input.ownerHost ? { ownerHost: input.ownerHost } : {}),
          ...(input.ownerSessionId ? { ownerSessionId: input.ownerSessionId } : {}),
          ...(input.name ? { name: input.name } : {}),
          ...(input.role ? { role: input.role } : {}),
          ...(input.tier ? { tier: input.tier } : {}),
          ...(input.permissionPolicy ? { permissionPolicy: input.permissionPolicy } : {}),
          ...(input.model ? { model: input.model } : {}),
          ...(input.effort ? { effort: input.effort } : {}),
          ...(input.systemPrompt ? { systemPrompt: input.systemPrompt } : {}),
          ...(input.report !== undefined ? { report: input.report } : {}),
          ...(input.replyDelivery ? { replyDelivery: input.replyDelivery } : {}),
          ...(input.maxInlineChars !== undefined ? { maxInlineChars: input.maxInlineChars } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        },
      ];
    case "send":
      return [
        "POST",
        `/api/bridge/tasks/${taskRef}/send`,
        {
          caller,
          ...(input.prompt ?? input.message ? { prompt: input.prompt ?? input.message } : {}),
          ...(input.tier ? { tier: input.tier } : {}),
          ...(input.permissionPolicy ? { permissionPolicy: input.permissionPolicy } : {}),
          ...(input.now !== undefined ? { now: input.now } : {}),
          ...(input.report !== undefined ? { report: input.report } : {}),
          ...(input.replyDelivery ? { replyDelivery: input.replyDelivery } : {}),
          ...(input.maxInlineChars !== undefined ? { maxInlineChars: input.maxInlineChars } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        },
      ];
    case "get":
      return [
        "GET",
        `/api/bridge/tasks/${taskRef}${buildQuery({
          caller,
          view: "get",
          eventSeq: input.eventSeq,
          replyOffset: input.replyOffset,
          replyLimit: input.replyLimit,
        })}`,
      ];
    case "history":
      return [
        "GET",
        `/api/bridge/tasks/${taskRef}/history${buildQuery({
          caller,
          beforeTurn: input.beforeTurn,
          limit: input.limit,
        })}`,
      ];
    case "switch_agent":
      return [
        "POST",
        `/api/bridge/tasks/${taskRef}/switch-agent`,
        {
          caller,
          ...(input.harnessId ? { harnessId: input.harnessId } : {}),
          ...(input.model ? { model: input.model } : {}),
          ...(input.effort ? { effort: input.effort } : {}),
          ...(input.summarize !== undefined ? { summarize: input.summarize } : {}),
          ...(input.prompt ?? input.message ? { prompt: input.prompt ?? input.message } : {}),
          ...(input.report !== undefined ? { report: input.report } : {}),
          ...(input.replyDelivery ? { replyDelivery: input.replyDelivery } : {}),
          ...(input.maxInlineChars !== undefined ? { maxInlineChars: input.maxInlineChars } : {}),
          ...(input.tier ? { tier: input.tier } : {}),
          ...(input.permissionPolicy ? { permissionPolicy: input.permissionPolicy } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        },
      ];
    case "stop":
      return [
        "POST",
        `/api/bridge/tasks/${taskRef}/stop`,
        {
          caller,
          ...(input.cascade !== undefined ? { cascade: input.cascade } : {}),
        },
      ];
    case "attach":
      return [
        "POST",
        "/api/bridge/attach",
        {
          caller,
          ...(input.ownerHost ? { ownerHost: input.ownerHost } : {}),
          ...(input.ownerSessionId ? { ownerSessionId: input.ownerSessionId } : {}),
          ...(input.sessionId ? { sessionId: input.sessionId } : {}),
          ...(input.harnessId ? { harnessId: input.harnessId } : {}),
          ...(input.nativeSessionId ? { nativeSessionId: input.nativeSessionId } : {}),
          ...(input.name ? { name: input.name } : {}),
          ...(input.role ? { role: input.role } : {}),
          ...(input.cwd?.trim() ? { cwd: input.cwd.trim() } : {}),
          ...(input.fallbackCwd?.trim() ? { fallbackCwd: input.fallbackCwd.trim() } : {}),
          ...(input.report !== undefined ? { report: input.report } : {}),
          ...(input.replyDelivery ? { replyDelivery: input.replyDelivery } : {}),
          ...(input.maxInlineChars !== undefined ? { maxInlineChars: input.maxInlineChars } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        },
      ];
    case "detach":
      return [
        "POST",
        `/api/bridge/tasks/${taskRef}/detach`,
        { caller },
      ];
    case "fork":
      return [
        "POST",
        `/api/bridge/tasks/${taskRef}/fork`,
        {
          caller,
          ...(input.harnessId ? { harnessId: input.harnessId } : {}),
          ...(input.name ? { name: input.name } : {}),
          ...(input.role ? { role: input.role } : {}),
          ...(input.prompt ?? input.message ? { prompt: input.prompt ?? input.message } : {}),
          ...(input.model ? { model: input.model } : {}),
          ...(input.effort ? { effort: input.effort } : {}),
          ...(input.tier ? { tier: input.tier } : {}),
          ...(input.permissionPolicy ? { permissionPolicy: input.permissionPolicy } : {}),
          ...(input.cwd?.trim() ? { cwd: input.cwd.trim() } : {}),
          ...(input.workspaceMode ? { workspaceMode: input.workspaceMode } : {}),
          ...(input.upToTurn !== undefined ? { upToTurn: input.upToTurn } : {}),
          ...(input.upToSeq !== undefined ? { upToSeq: input.upToSeq } : {}),
          ...(input.report !== undefined ? { report: input.report } : {}),
          ...(input.replyDelivery ? { replyDelivery: input.replyDelivery } : {}),
          ...(input.maxInlineChars !== undefined ? { maxInlineChars: input.maxInlineChars } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        },
      ];
    case "wake":
      return [
        "POST",
        `/api/bridge/tasks/${taskRef}/wake`,
        {
          caller,
          ...(input.prompt ?? input.message ? { prompt: input.prompt ?? input.message } : {}),
          ...(input.report !== undefined ? { report: input.report } : {}),
          ...(input.replyDelivery ? { replyDelivery: input.replyDelivery } : {}),
          ...(input.maxInlineChars !== undefined ? { maxInlineChars: input.maxInlineChars } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        },
      ];
    case "wait": {
      const effectiveWaitMs = clampMcpWaitMs(input.timeoutMs);
      return [
        "POST",
        "/api/bridge/wait",
        {
          caller,
          ...(input.taskIds ? { taskIds: input.taskIds } : {}),
          timeoutMs: effectiveWaitMs,
          ...(input.timeoutMs !== undefined ? { requestedTimeoutMs: input.timeoutMs } : {}),
          pendingOnTimeout: true,
          ...(input.waitAll !== undefined ? { waitAll: input.waitAll } : {}),
          includeResults: input.includeResults ?? true,
          ...(input.consumeInbox !== undefined ? { consumeInbox: input.consumeInbox } : {}),
        },
      ];
    }
    case "inbox":
      return [
        "POST",
        "/api/bridge/inbox",
        {
          caller,
          ...(input.taskIds ? { taskIds: input.taskIds } : {}),
          ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
        },
      ];
    case "merge":
      return [
        "POST",
        `/api/bridge/tasks/${taskRef}/merge`,
        {
          caller,
          ...(input.dryRun !== undefined ? { dryRun: input.dryRun } : {}),
          ...(input.cleanup !== undefined ? { cleanup: input.cleanup } : {}),
          ...(input.discard !== undefined ? { discard: input.discard } : {}),
        },
      ];
    case "status":
      if (input.taskId || input.name) {
        return ["GET", `/api/bridge/tasks/${taskRef}${buildQuery({ caller })}`];
      }
      return [
        "GET",
        `/api/bridge/tasks${buildQuery({
          caller,
          status: input.status,
          taskIds: input.taskIds && input.taskIds.length > 0 ? input.taskIds.join(",") : undefined,
          activeOnly: input.activeOnly ? "1" : undefined,
          limit: input.limit ?? 20,
        })}`,
      ];
    case "result":
      return ["GET", `/api/bridge/tasks/${taskRef}/result${buildQuery({ caller })}`];
    case "cancel":
      return ["POST", `/api/bridge/tasks/${taskRef}/cancel`, { caller }];
    case "ask":
      return [
        "POST",
        "/api/bridge/ask",
        {
          caller,
          question: input.question ?? input.prompt ?? input.message ?? "",
          ...(input.context ? { context: input.context } : {}),
        },
      ];
    case "reply":
      return [
        "POST",
        `/api/bridge/questions/${enc(input.qid)}/reply`,
        {
          caller,
          ...(input.answer ?? input.prompt ?? input.message
            ? { answer: input.answer ?? input.prompt ?? input.message }
            : {}),
          ...(input.answers && Object.keys(input.answers).length > 0 ? { answers: input.answers } : {}),
          ...(input.cancel ? { cancel: true } : {}),
        },
      ];
    case "tell":
      return [
        "POST",
        "/api/bridge/tell",
        {
          caller,
          targetTask: input.targetTask ?? input.taskId ?? input.name ?? "",
          message: input.message ?? input.prompt ?? "",
        },
      ];
    case "approve":
      return [
        "POST",
        `/api/bridge/approvals/${enc(input.reqId)}/approve`,
        { caller, ...(input.reason ? { reason: input.reason } : {}) },
      ];
    case "deny":
      return [
        "POST",
        `/api/bridge/approvals/${enc(input.reqId)}/deny`,
        { caller, ...(input.reason ? { reason: input.reason } : {}) },
      ];
    case "pending":
      return [
        "GET",
        `/api/bridge/pending${buildQuery({ caller, maxLines: input.maxLines })}`,
      ];
    case "models":
      return [
        "GET",
        `/api/models/catalog${buildQuery({
          refresh: input.refresh ? "1" : "0",
          harnessId: input.harnessId,
          compact: input.compact === false ? "0" : "1",
        })}`,
      ];
    case "gc":
      return [
        "POST",
        "/api/bridge/gc",
        { caller, ...(input.olderThanMs !== undefined ? { olderThanMs: input.olderThanMs } : {}) },
      ];
  }
}

export function routeGroupAction(
  input: {
    action:
      | "discover_native"
      | "create"
      | "list"
      | "get"
      | "rename"
      | "delete"
      | "add_member"
      | "rename_member"
      | "remove_member"
      | "join"
      | "leave"
      | "post"
      | "read"
      | "wait"
      | "pause"
      | "resume"
      | "channel"
      | "dispatch_card"
      | "update_guard"
      | "reset_guard";
    groupId?: string;
    name?: string;
    cwd?: string;
    boardId?: string;
    harnessId?: string;
    nativeSessionId?: string;
    alias?: string;
    newAlias?: string;
    title?: string;
    role?: string;
    projectId?: string;
    channels?: string[];
    members?: Array<{
      harnessId: string;
      nativeSessionId: string;
      alias?: string;
      title?: string;
      cwd?: string;
      role?: string;
      projectId?: string;
      channels?: string[];
    }>;
    channel?: string;
    fromKind?: "user" | "member" | "system" | "kanban";
    fromId?: string;
    fromAlias?: string;
    body?: string;
    skills?: string[];
    images?: Array<{ mimeType: string; base64Data: string; name?: string; size?: number }>;
    files?: Array<{
      name: string;
      mimeType?: string;
      size?: number;
      path?: string;
      textContent?: string;
      base64Data?: string;
    }>;
    replyToSeq?: number;
    seq?: number;
    bodyOffset?: number;
    bodyLimit?: number;
    afterSeq?: number;
    sinceSeq?: number;
    limit?: number;
    mentionsOnly?: boolean;
    timeoutMs?: number;
    channelOp?: "create" | "archive" | "subscribe" | "unsubscribe";
    topic?: string;
    cardId?: string;
    memberAlias?: string;
    note?: string;
    query?: string;
    loopGuard?: {
      enabled?: boolean;
      maxEvents?: number;
      windowSeconds?: number;
      cooldownSeconds?: number;
    };
  },
  env: NodeJS.ProcessEnv = process.env,
): DaemonHttpRoute {
  const g = enc(input.groupId);
  switch (input.action) {
    case "discover_native":
      return [
        "GET",
        `/api/groups/native-sessions${buildQuery({
          harnessId: input.harnessId,
          q: input.query,
          limit: input.limit,
        })}`,
      ];
    case "list":
      return ["GET", "/api/groups"];
    case "create":
      return [
        "POST",
        "/api/groups",
        {
          name: input.name ?? "新群聊",
          cwd: input.cwd ?? process.cwd(),
          ...(input.boardId ? { boardId: input.boardId } : {}),
          ...(input.members ? { members: input.members } : {}),
          ...(input.loopGuard ? { loopGuard: input.loopGuard } : {}),
        },
      ];
    case "get":
      return [
        "GET",
        `/api/groups/${g}${buildQuery({
          afterSeq: input.afterSeq,
          channel: input.channel,
          limit: input.limit,
        })}`,
      ];
    case "rename":
      return ["PATCH", `/api/groups/${g}`, { name: input.name ?? "" }];
    case "delete":
      return ["DELETE", `/api/groups/${g}`];
    case "add_member":
    case "join": {
      const allowAgyEnvFallback =
        (input.harnessId ?? "").trim().toLowerCase() === "antigravity" &&
        env.KETTU_MCP_SESSION !== "1";
      return [
        "POST",
        `/api/groups/${g}/members`,
        {
          harnessId: input.harnessId ?? "",
          nativeSessionId:
            input.nativeSessionId ??
            (allowAgyEnvFallback ? env.ANTIGRAVITY_CONVERSATION_ID : undefined) ??
            "",
          ...(input.alias ? { alias: input.alias } : {}),
          ...(input.title ? { title: input.title } : {}),
          ...(input.cwd ? { cwd: input.cwd } : {}),
          ...(input.role ? { role: input.role } : {}),
          ...(input.projectId ? { projectId: input.projectId } : {}),
          ...(input.channels ? { channels: input.channels } : {}),
        },
      ];
    }
    case "rename_member":
      return [
        "PATCH",
        `/api/groups/${g}/members/${enc(input.alias ?? input.memberAlias)}`,
        {
          alias: input.newAlias ?? input.name ?? "",
          ...(input.role !== undefined ? { role: input.role } : {}),
        },
      ];
    case "remove_member":
    case "leave":
      return ["DELETE", `/api/groups/${g}/members/${enc(input.alias ?? input.memberAlias)}`];
    case "post":
      return [
        "POST",
        `/api/groups/${g}/messages`,
        {
          ...(input.channel ? { channel: input.channel } : {}),
          fromKind: input.fromKind ?? (input.fromAlias || input.alias ? "member" : "user"),
          ...(input.fromId ? { fromId: input.fromId } : {}),
          ...(input.fromAlias ?? input.alias ? { fromAlias: input.fromAlias ?? input.alias } : {}),
          body: input.body ?? "",
          ...(input.skills && input.skills.length > 0 ? { skills: input.skills } : {}),
          ...(input.images && input.images.length > 0 ? { images: input.images } : {}),
          ...(input.files && input.files.length > 0 ? { files: input.files } : {}),
          ...(input.replyToSeq !== undefined ? { replyToSeq: input.replyToSeq } : {}),
        },
      ];
    case "read":
      return [
        "GET",
        `/api/groups/${g}/messages${buildQuery({
          seq: input.seq,
          bodyOffset: input.bodyOffset,
          bodyLimit: input.bodyLimit,
          afterSeq: input.afterSeq ?? input.sinceSeq,
          channel: input.channel,
          limit: input.limit,
        })}`,
      ];
    case "wait":
      return [
        "POST",
        `/api/groups/${g}/wait`,
        {
          ...(input.alias ? { alias: input.alias } : {}),
          ...(input.channel ? { channel: input.channel } : {}),
          ...(input.sinceSeq ?? input.afterSeq !== undefined
            ? { sinceSeq: input.sinceSeq ?? input.afterSeq }
            : {}),
          ...(input.mentionsOnly !== undefined ? { mentionsOnly: input.mentionsOnly } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: clampMcpWaitMs(input.timeoutMs) } : {}),
        },
      ];
    case "pause":
      return ["POST", `/api/groups/${g}/pause`, {}];
    case "resume":
      return ["POST", `/api/groups/${g}/resume`, {}];
    case "channel":
      return [
        "POST",
        `/api/groups/${g}/channels`,
        {
          op: input.channelOp ?? "create",
          channel: input.channel ?? "",
          ...(input.topic ? { topic: input.topic } : {}),
          ...(input.alias ? { alias: input.alias } : {}),
        },
      ];
    case "dispatch_card":
      return [
        "POST",
        `/api/groups/${g}/dispatch-card`,
        {
          cardId: input.cardId ?? "",
          memberAlias: input.memberAlias ?? input.alias ?? "",
          ...(input.note ? { note: input.note } : {}),
        },
      ];
    case "update_guard":
      return ["PATCH", `/api/groups/${g}/loop-guard`, input.loopGuard ?? {}];
    case "reset_guard":
      return ["POST", `/api/groups/${g}/loop-guard/reset`, {}];
  }
}
