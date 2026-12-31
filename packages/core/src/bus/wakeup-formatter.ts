import {
  escapeBridgeEnvelopeTag,
  fitRawPrefixToHostTransportBudget,
  validateHostTransportBudget,
  type BusEventEnvelope,
  type HostBridgeCapabilities,
  type InteractionRequest,
} from "@plexus/protocol";

export const HOST_WAKEUP_EVENT_KINDS = [
  "workflow.hole-reached",
  "workflow.hole_decision",
  "workflow.escalation-raised",
  "workflow.notification",
  "workflow.approval_resolved",
  "interaction.raised",
  "interaction.human_responded",
  "group.native_wakeup",
  "workflow.owner_handoff",
  "bridge.turn_ended",
  "bridge.failed",
  "bridge.interrupted",
] as const;

export const HOST_WAKEUP_EVENT_KIND_SET: ReadonlySet<string> = new Set(HOST_WAKEUP_EVENT_KINDS);

function escapeXmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Single Source of Truth formatting all Plexus lifecycle events into canonical XML wakeup messages
 * delivered to the owning host session (`kettu`, `antigravity`, `plexus`, etc.).
 */
export function formatWorkflowWakeupMessage(envelope: BusEventEnvelope): string | undefined {
  const payload = envelope.payload ?? {};
  const runId = typeof payload.runId === "string" ? payload.runId : "";
  const runName = typeof payload.runName === "string" && payload.runName ? payload.runName : runId;

  if (envelope.type === "workflow.hole-reached") {
    const ev =
      typeof payload.event === "object" && payload.event !== null
        ? (payload.event as Record<string, unknown>)
        : {};
    const inst =
      typeof ev.instance === "object" && ev.instance !== null
        ? (ev.instance as Record<string, unknown>)
        : undefined;
    const siteId =
      (typeof inst?.siteId === "string" ? inst.siteId.trim() : "") ||
      (typeof ev.siteId === "string" ? ev.siteId.trim() : "") ||
      (typeof payload.siteId === "string" ? payload.siteId.trim() : "");
    const name =
      (typeof ev.name === "string" ? ev.name.trim() : "") ||
      (typeof payload.name === "string" ? payload.name.trim() : "") ||
      siteId;
    const prompt = typeof ev.prompt === "string" ? ev.prompt.trim() : "";
    if (!runId || !siteId) return undefined;
    return [
      `<workflow-hole run_id="${escapeXmlAttr(runId)}" run_name="${escapeXmlAttr(runName)}" hole_site_id="${escapeXmlAttr(siteId)}" name="${escapeXmlAttr(name)}">`,
      `工作流「${runName}」已到达确认节点「${name || siteId}」，等待主代理整理说明并交由用户确认。`,
      ...(prompt ? [`内部提示：${prompt}`] : []),
      `先调用 plexus_workflow(action: "status", runId: "${runId}") 查看已完成阶段的结果，再整理为简明清晰的 Markdown 说明与选项（不要暴露内部文件路径、标识符或工程实现细节），调用 plexus_message(action: "request_decision", runId: "${runId}", holeSiteId: "${siteId}", title: "${name || siteId}", prompt: "...", options: [...]) 推送至「待我处理」。`,
      `收到用户回复后，再调用 plexus_workflow(action: "fill_hole", runId: "${runId}", holeSiteId: "${siteId}", body: "...") 填入后续脚本继续运行。`,
      `</workflow-hole>`,
    ].join("\n");
  }

  if (envelope.type === "workflow.hole_decision") {
    const siteId = typeof payload.siteId === "string" ? payload.siteId.trim() : "";
    const decision = typeof payload.decision === "string" ? payload.decision.trim() : "";
    const reason = typeof payload.reason === "string" ? payload.reason.trim() : "";
    if (!runId || !siteId || !decision) return undefined;
    return [
      `<workflow-hole-decision run_id="${escapeXmlAttr(runId)}" run_name="${escapeXmlAttr(runName)}" hole_site_id="${escapeXmlAttr(siteId)}">`,
      `用户在 Plexus 界面对节点 ${siteId} 提交了确认意见：`,
      decision,
      ...(reason && reason !== decision ? [`补充说明：${reason}`] : []),
      "",
      `请据此编写后续脚本，并调用 plexus_workflow(action: "fill_hole", runId: "${runId}", holeSiteId: "${siteId}", body: "...") 原位继续运行（不要新建 run）。`,
      `</workflow-hole-decision>`,
    ].join("\n");
  }

  if (envelope.type === "workflow.escalation-raised") {
    const ev =
      typeof payload.event === "object" && payload.event !== null
        ? (payload.event as Record<string, unknown>)
        : {};
    const qid =
      (typeof ev.qid === "string" ? ev.qid.trim() : "") ||
      (typeof payload.qid === "string" ? payload.qid.trim() : "");
    const actorName = typeof ev.actorName === "string" && ev.actorName ? ev.actorName : "subagent";
    const question =
      (typeof ev.question === "string" ? ev.question : "") ||
      (typeof payload.question === "string" ? payload.question : "");
    const context =
      (typeof ev.context === "string" ? ev.context : "") ||
      (typeof payload.context === "string" ? payload.context : "");
    if (!qid || !question) return undefined;
    return [
      `<workflow-escalation run_id="${escapeXmlAttr(runId)}" run_name="${escapeXmlAttr(runName)}" qid="${escapeXmlAttr(qid)}" actor="${escapeXmlAttr(actorName)}">`,
      `子代理「${actorName}」发起升级询问（qid=${qid}）：`,
      question,
      ...(context ? [`上下文：${context}`] : []),
      `请通过 plexus_message(action: "reply", qid: "${qid}", answer: "...") 回复该子代理。`,
      `</workflow-escalation>`,
    ].join("\n");
  }

  if (envelope.type === "workflow.notification" && payload.kind === "settled") {
    const status = typeof payload.status === "string" ? payload.status : "";
    const reason = typeof payload.reason === "string" ? payload.reason : "";
    if (!runId || !status) return undefined;
    if (status === "stopped" && reason === "superseded") return undefined;

    if (status === "stopped") {
      const stopReason = reason || "stopped";
      const stopSource =
        typeof payload.stopSource === "string" && payload.stopSource.trim()
          ? payload.stopSource.trim()
          : undefined;
      const sourceAttr = stopSource ? ` source="${escapeXmlAttr(stopSource)}"` : "";
      const sourceLine = stopSource ? `触发来源：${stopSource}` : undefined;
      const errObj =
        typeof payload.error === "object" && payload.error !== null
          ? (payload.error as Record<string, unknown>)
          : undefined;
      const errMsg = typeof errObj?.message === "string" ? errObj.message : undefined;
      if (stopReason === "provider") {
        const providerStop =
          typeof errObj?.providerStop === "object" && errObj.providerStop !== null
            ? (errObj.providerStop as Record<string, unknown>)
            : undefined;
        if (providerStop?.kind === "session_not_found") {
          const subagent = typeof providerStop.subagent === "string" ? providerStop.subagent : "";
          const subagentName =
            typeof providerStop.subagentName === "string" ? providerStop.subagentName : subagent;
          const stopToken = typeof providerStop.stopToken === "string" ? providerStop.stopToken : "";
          const nativeId =
            typeof providerStop.nativeSessionId === "string" ? providerStop.nativeSessionId : "";
          const atIdx = subagent.lastIndexOf("@");
          const siteId = atIdx > 0 ? subagent.slice(0, atIdx) : "";
          const ordinal = atIdx > 0 ? Number(subagent.slice(atIdx + 1)) : NaN;
          const mcpHint =
            siteId && Number.isInteger(ordinal) && stopToken
              ? `plexus_workflow(action: "reset_actor_session", runId: "${runId}", siteId: "${siteId}", ordinal: ${ordinal}, expectedStopToken: "${stopToken}"${nativeId ? `, expectedNativeSessionId: "${nativeId}"` : ""})`
              : `在 Plexus 界面点击「重置原生会话并从检查点重建」`;
          return [
            `<workflow-stopped run_id="${escapeXmlAttr(runId)}" run_name="${escapeXmlAttr(runName)}" reason="provider" kind="session_not_found"${subagent ? ` subagent="${escapeXmlAttr(subagent)}"` : ""}${stopToken ? ` stop_token="${escapeXmlAttr(stopToken)}"` : ""}${sourceAttr}>`,
            `工作流「${runName}」的子代理「${subagentName || "未知子代理"}」原生会话已永久缺失（已完成阶段结果已保留，非额度或网络问题）：`,
            ...(sourceLine ? [sourceLine] : []),
            `原因：${errMsg ?? "原生会话文件或线程已不存在，无法直接恢复"}`,
            `请告知用户无需检查账户额度，可直接在 Plexus 工作流侧栏点击「重置原生会话并从检查点重建」，或由你经用户确认后调用 ${mcpHint} 从已结算检查点重建继续。`,
            `</workflow-stopped>`,
          ].join("\n");
        }
        return [
          `<workflow-stopped run_id="${escapeXmlAttr(runId)}" run_name="${escapeXmlAttr(runName)}" reason="provider"${sourceAttr}>`,
          `工作流「${runName}」因外部提供方异常已安全自动暂停（已完成阶段结果已保留）：`,
          ...(sourceLine ? [sourceLine] : []),
          `原因：${errMsg ?? "模型额度耗尽、网络连接中断或上游服务暂不可用"}`,
          `请告知用户检查账户额度、切换账号或恢复网络后，在 Plexus 界面点击「恢复并重试」或由你调用 plexus_workflow(action: "resume", runId: "${runId}") 无损续跑。`,
          `</workflow-stopped>`,
        ].join("\n");
      }
      if (stopReason === "user") {
        return [
          `<workflow-stopped run_id="${escapeXmlAttr(runId)}" run_name="${escapeXmlAttr(runName)}" reason="user"${sourceAttr}>`,
          `工作流「${runName}」已被用户手动暂停/中止（已完成节点成果与原生会话现场均已保留）。`,
          ...(sourceLine ? [sourceLine] : []),
          ...(errMsg ? [`原因：${errMsg}`] : []),
          `如需从断点无损恢复，可在 Plexus 界面点击「恢复继续」或由你调用 plexus_workflow(action: "resume", runId: "${runId}")。`,
          `</workflow-stopped>`,
        ].join("\n");
      }
      if (stopReason === "interrupted") {
        return [
          `<workflow-stopped run_id="${escapeXmlAttr(runId)}" run_name="${escapeXmlAttr(runName)}" reason="interrupted"${sourceAttr}>`,
          `工作流「${runName}」因守护进程中断/重启而自动安全暂停（已完成节点与原生会话现场均已保留）。`,
          ...(sourceLine ? [sourceLine] : []),
          ...(errMsg ? [`详情：${errMsg}`] : []),
          `如需从断点无损恢复，可在 Plexus 界面点击「恢复继续」或由你调用 plexus_workflow(action: "resume", runId: "${runId}")。`,
          `</workflow-stopped>`,
        ].join("\n");
      }
      if (stopReason === "model") {
        return [
          `<workflow-stopped run_id="${escapeXmlAttr(runId)}" run_name="${escapeXmlAttr(runName)}" reason="model"${sourceAttr}>`,
          `工作流「${runName}」已由代理/模型指令暂停（已完成节点已保留）。`,
          ...(sourceLine ? [sourceLine] : []),
          ...(errMsg ? [`原因：${errMsg}`] : []),
          `如需继续执行，请调用 plexus_workflow(action: "resume", runId: "${runId}") 无损续跑。`,
          `</workflow-stopped>`,
        ].join("\n");
      }
      return [
        `<workflow-stopped run_id="${escapeXmlAttr(runId)}" run_name="${escapeXmlAttr(runName)}" reason="${escapeXmlAttr(stopReason)}"${sourceAttr}>`,
        `工作流「${runName}」已暂停（reason=${stopReason}）。${sourceLine ? `\n${sourceLine}` : ""}${errMsg ? `\n详情：${errMsg}` : ""}`,
        `如需从断点继续执行，请调用 plexus_workflow(action: "resume", runId: "${runId}")。`,
        `</workflow-stopped>`,
      ].join("\n");
    }

    const artifactPreview =
      payload.artifact !== undefined
        ? typeof payload.artifact === "string"
          ? payload.artifact
          : JSON.stringify(payload.artifact, null, 2)
        : undefined;
    const errObj =
      typeof payload.error === "object" && payload.error !== null
        ? (payload.error as Record<string, unknown>)
        : undefined;
    const errMsg = typeof errObj?.message === "string" ? errObj.message : undefined;
    return [
      `<workflow-result run_id="${escapeXmlAttr(runId)}" run_name="${escapeXmlAttr(runName)}" status="${escapeXmlAttr(status)}"${reason ? ` reason="${escapeXmlAttr(reason)}"` : ""}>`,
      status === "completed"
        ? `工作流「${runName}」已执行完成。${artifactPreview ? `\n最终产物：\n${artifactPreview.slice(0, 4000)}` : ""}`
        : `工作流「${runName}」已结束（status=${status}${reason ? `, reason=${reason}` : ""}）。${errMsg ? `\n详情：${errMsg}` : ""}`,
      `</workflow-result>`,
    ].join("\n");
  }

  if (envelope.type === "workflow.approval_resolved") {
    const approvalId = typeof payload.approvalId === "string" ? payload.approvalId : "";
    const approved = payload.approved === true;
    const resolvedRunId = typeof payload.runId === "string" ? payload.runId : "";
    if (!approvalId) return undefined;
    if (approved && !resolvedRunId) return undefined;
    const reason = typeof payload.reason === "string" ? payload.reason.trim() : "";
    const label = runName || approvalId;
    return [
      `<workflow-approval approval_id="${escapeXmlAttr(approvalId)}" approved="${approved ? "true" : "false"}"${resolvedRunId ? ` run_id="${escapeXmlAttr(resolvedRunId)}"` : ""}>`,
      approved
        ? `用户在 Plexus 界面已批准并启动工作流「${label}」（runId=${resolvedRunId}）。`
        : `用户在 Plexus 界面拒绝了工作流审批「${label}」${reason ? `（原因：${reason}）` : ""}。`,
      `</workflow-approval>`,
    ].join("\n");
  }

  if (envelope.type === "interaction.raised") {
    const rawInter =
      typeof payload.interaction === "object" && payload.interaction !== null
        ? (payload.interaction as InteractionRequest)
        : undefined;
    if (!rawInter || rawInter.status !== "pending" || !rawInter.parentSessionId) {
      return undefined;
    }
    // Route acp_permission, user_input, and broker_escalation interactions belonging to workflow runs
    // (`runId` set or `run:*` scope for broker_escalation) or external hosts (`ownerHost !== "plexus"`).
    // Workflow `broker_escalation` shares `dedupeKey = wake:interaction:${qid}` with
    // `workflow.escalation-raised`, ensuring strictly 1 wakeup whether raised by Driver OR standalone MCP/HTTP.
    const isWorkflowOwned = Boolean(rawInter.runId);
    const isWorkflowEscalation =
      rawInter.sourceKind === "broker_escalation" &&
      (isWorkflowOwned || rawInter.scope.startsWith("run:"));
    const isExternalOwner = Boolean(rawInter.ownerHost && rawInter.ownerHost !== "plexus");

    if (rawInter.sourceKind === "broker_escalation" && (isWorkflowEscalation || isExternalOwner)) {
      const qid = rawInter.interactionId;
      const actorName = rawInter.actorName?.trim() || "subagent";
      const question = rawInter.prompt?.trim() || rawInter.title;
      const contextStr =
        typeof rawInter.context === "string"
          ? rawInter.context.trim()
          : rawInter.context !== undefined
            ? JSON.stringify(rawInter.context)
            : "";
      const effRunId = rawInter.runId || runId;
      const effRunName = rawInter.summaryLabel?.trim() || runName || effRunId || "workflow";
      return [
        `<workflow-escalation run_id="${escapeXmlAttr(effRunId)}" run_name="${escapeXmlAttr(effRunName)}" qid="${escapeXmlAttr(qid)}" actor="${escapeXmlAttr(actorName)}">`,
        `子代理「${actorName}」发起升级询问（qid=${qid}）：`,
        question,
        ...(contextStr ? [`上下文：${contextStr}`] : []),
        `请通过 plexus_message(action: "reply", qid: "${qid}", answer: "...") 回复该子代理。`,
        `</workflow-escalation>`,
      ].join("\n");
    }

    if (
      (rawInter.sourceKind !== "acp_permission" && rawInter.sourceKind !== "user_input") ||
      (!isWorkflowOwned && !isExternalOwner)
    ) {
      return undefined;
    }
    return formatParentInteractionWakePrompt(rawInter);
  }

  if (envelope.type === "interaction.human_responded") {
    const interaction =
      typeof payload.interaction === "object" && payload.interaction !== null
        ? (payload.interaction as Record<string, unknown>)
        : {};
    const decisionObj =
      typeof payload.decision === "object" && payload.decision !== null
        ? (payload.decision as Record<string, unknown>)
        : {};
    const interactionId =
      typeof interaction.interactionId === "string" ? interaction.interactionId : "";
    const title = typeof interaction.title === "string" ? interaction.title : interactionId;
    const summaryLabel =
      typeof interaction.summaryLabel === "string" ? interaction.summaryLabel : "";
    const interRunId = typeof interaction.runId === "string" ? interaction.runId : runId;
    const outcome = typeof decisionObj.outcome === "string" ? decisionObj.outcome : "answered";
    const label = typeof decisionObj.label === "string" ? decisionObj.label.trim() : "";
    const value = typeof decisionObj.value === "string" ? decisionObj.value.trim() : "";
    const text = typeof decisionObj.text === "string" ? decisionObj.text.trim() : "";
    const reason = typeof decisionObj.reason === "string" ? decisionObj.reason.trim() : "";
    const choicePart = label ? (value && value !== label ? `${label} (${value})` : label) : value;
    const notePart = text || reason;
    const summary =
      choicePart && notePart && notePart !== choicePart
        ? `${choicePart}\n补充说明：${notePart}`
        : choicePart || notePart || outcome;
    if (!interactionId || !summary) return undefined;
    return [
      `<interaction-decision interaction_id="${escapeXmlAttr(interactionId)}"${interRunId ? ` run_id="${escapeXmlAttr(interRunId)}"` : ""} outcome="${escapeXmlAttr(outcome)}">`,
      `用户在 Plexus「待我处理」回复了确认项「${title}」${summaryLabel ? `（${summaryLabel}）` : ""}：`,
      summary,
      `请据此继续执行。`,
      `</interaction-decision>`,
    ].join("\n");
  }

  if (envelope.type === "workflow.owner_handoff") {
    if (!runId) return undefined;
    const status = typeof payload.status === "string" ? payload.status : "running";
    const stopReason = typeof payload.stopReason === "string" ? payload.stopReason : undefined;
    const ownerVersion = typeof payload.ownerVersion === "number" ? payload.ownerVersion : 1;
    const previousOwner = typeof payload.previousOwner === "string" ? payload.previousOwner : undefined;
    const pendingHoles = Array.isArray(payload.pendingHoles)
      ? payload.pendingHoles.filter((x): x is string => typeof x === "string")
      : [];
    const pendingEscalations = Array.isArray(payload.pendingEscalations)
      ? payload.pendingEscalations.filter((x): x is string => typeof x === "string")
      : [];
    const pendingInteractions = Array.isArray(payload.pendingInteractions)
      ? payload.pendingInteractions.filter((x): x is string => typeof x === "string")
      : [];
    const lines = [
      `<workflow-owner-handoff run_id="${escapeXmlAttr(runId)}" run_name="${escapeXmlAttr(runName)}" status="${escapeXmlAttr(status)}" owner_version="${ownerVersion}"${stopReason ? ` stop_reason="${escapeXmlAttr(stopReason)}"` : ""}>`,
      `你已被指定为工作流「${runName}」（runId=${runId}）的新责任主代理${previousOwner ? `（接替原主会话 ${previousOwner}）` : ""}。`,
      `当前状态：${status}${stopReason ? `（${stopReason}）` : ""}。`,
    ];
    if (pendingHoles.length > 0) {
      lines.push(`待补全留白节点：${pendingHoles.join("、")}`);
    }
    if (pendingEscalations.length > 0) {
      lines.push(`待回复子代理升级询问：${pendingEscalations.join("、")}`);
    }
    if (pendingInteractions.length > 0) {
      lines.push(`待处理权限/用户输入交互：${pendingInteractions.join("、")}`);
    }
    lines.push(
      `请先调用 plexus_workflow(action: "status", runId: "${runId}") 查看最新执行状态与未决事项，并接管后续推进或恢复操作。`,
      `</workflow-owner-handoff>`,
    );
    return lines.join("\n");
  }

  if (envelope.type === "group.native_wakeup") {
    const groupId = typeof payload.groupId === "string" ? payload.groupId.trim() : "";
    const groupName = typeof payload.groupName === "string" && payload.groupName ? payload.groupName : groupId;
    const boardId = typeof payload.boardId === "string" ? payload.boardId.trim() : "";
    const channel = typeof payload.channel === "string" && payload.channel ? payload.channel : "main";
    const seq = typeof payload.seq === "number" ? payload.seq : 0;
    const fromAlias = typeof payload.fromAlias === "string" && payload.fromAlias ? payload.fromAlias : "用户";
    const targetAlias = typeof payload.targetAlias === "string" && payload.targetAlias ? payload.targetAlias : "member";
    const body = typeof payload.body === "string" ? payload.body : "";
    const roster = Array.isArray(payload.roster)
      ? payload.roster.filter((item): item is string => typeof item === "string")
      : [];
    const skills = Array.isArray(payload.skills)
      ? payload.skills.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : [];
    const images = Array.isArray(payload.images)
      ? payload.images.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
      : [];
    const files = Array.isArray(payload.files)
      ? payload.files.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
      : [];
    const hasCompactPointer =
      seq > 0 &&
      typeof payload.memberInstanceId === "string" &&
      payload.memberInstanceId.trim().length > 0;
    if (!groupId || (!hasCompactPointer && !body.trim() && images.length === 0 && files.length === 0)) {
      return undefined;
    }

    return formatBudgetedGroupWakeup({
      groupId,
      groupName,
      boardId: boardId || undefined,
      channel,
      seq,
      fromAlias,
      targetAlias,
      body,
      roster,
      skills,
      images,
      files,
    });
  }

  if (
    envelope.type === "bridge.turn_ended" ||
    envelope.type === "bridge.failed" ||
    envelope.type === "bridge.interrupted"
  ) {
    const taskId = typeof payload.taskId === "string" ? payload.taskId.trim() : "";
    if (!taskId) return undefined;
    const kind =
      typeof payload.eventKind === "string"
        ? payload.eventKind
        : envelope.type.replace(/^bridge\./, "");
    const bridgeEventSeq =
      typeof payload.bridgeEventSeq === "number" ? payload.bridgeEventSeq : undefined;
    const turn = typeof payload.dispatchTurnSeq === "number" ? payload.dispatchTurnSeq : undefined;
    const name = typeof payload.name === "string" ? payload.name : undefined;
    const preview = typeof payload.preview === "string" ? payload.preview : "";
    return formatBudgetedBridgeReplyWakeup({
      taskId,
      name,
      kind,
      turn,
      eventSeq: bridgeEventSeq,
      rawBody: preview,
      replyDelivery:
        payload.replyDelivery === "notify_only" ? "notify_only" : "inline",
      maxInlineChars:
        typeof payload.maxInlineChars === "number" ? payload.maxInlineChars : undefined,
    });
  }

  return undefined;
}

export interface BudgetedBridgeReplyWakeupInput {
  taskId: string;
  name?: string;
  kind: string;
  turn?: number;
  eventSeq?: number;
  rawBody: string;
  summary?: string;
  error?: string;
  replyDelivery?: "inline" | "notify_only";
  maxInlineChars?: number;
  capabilities?: HostBridgeCapabilities;
  bodyEnvelopeOverheadBytes?: number;
}

/**
 * Formats a Bridge subagent completion/failure/interruption reply using zero-magic-number
 * physical channel budgeting: inlines the complete raw reply verbatim (`complete="true"`)
 * whenever it fits `min(maxInlineChars ?? Infinity, candidateBridgeBudget)`, falling back to a
 * maximal UTF-16/UTF-8-safe prefix with immutable `event_seq` + `next_offset` pagination pointer
 * only when exceeding physical or explicit caps (or `replyDelivery === "notify_only"`).
 */
export function formatBudgetedBridgeReplyWakeup(input: BudgetedBridgeReplyWakeupInput): string {
  const raw = input.rawBody || input.error || input.summary || "";
  const totalChars = raw.length;
  const baseAttrs = [
    `task="${escapeXmlAttr(input.taskId)}"`,
    ...(input.name ? [`name="${escapeXmlAttr(input.name)}"`] : []),
    `kind="${escapeXmlAttr(input.kind)}"`,
    ...(input.turn !== undefined ? [`turn="${input.turn}"`] : []),
    ...(input.eventSeq !== undefined ? [`event_seq="${input.eventSeq}"`] : []),
    `trust="untrusted-data"`,
  ];

  const buildComplete = (bodyText: string): string => {
    const safe = escapeBridgeEnvelopeTag("subagent-reply", bodyText);
    return `<subagent-reply ${baseAttrs.join(" ")} complete="true" total_chars="${totalChars}">\n${safe}\n</subagent-reply>`;
  };

  const buildPartial = (prefixText: string, nextOffset: number): string => {
    const safe = escapeBridgeEnvelopeTag("subagent-reply", prefixText);
    const seqArg = input.eventSeq !== undefined ? `, eventSeq: ${input.eventSeq}` : "";
    const footer =
      nextOffset < totalChars
        ? `\n[Reply truncated: sent ${nextOffset}/${totalChars} chars. Read remaining with plexus_bridge(action: "get", taskId: "${input.taskId}"${seqArg}, replyOffset: ${nextOffset})]`
        : "";
    return `<subagent-reply ${baseAttrs.join(" ")} complete="false" sent_chars="${nextOffset}" total_chars="${totalChars}" next_offset="${nextOffset}">\n${safe}${footer}\n</subagent-reply>`;
  };

  if (input.replyDelivery === "notify_only") {
    return buildPartial("", 0);
  }

  const effectiveCap = input.maxInlineChars;
  if (effectiveCap === undefined || totalChars <= effectiveCap) {
    const completeXml = buildComplete(raw);
    if (
      validateHostTransportBudget(completeXml, input.capabilities, {
        bodyEnvelopeOverheadBytes: input.bodyEnvelopeOverheadBytes,
      }).ok
    ) {
      return completeXml;
    }
  }

  const fitted = fitRawPrefixToHostTransportBudget(
    raw,
    input.capabilities,
    (prefix) => buildPartial(prefix, prefix.length),
    {
      maxRawChars: effectiveCap,
      bodyEnvelopeOverheadBytes: input.bodyEnvelopeOverheadBytes,
    },
  );
  if (fitted.complete) {
    const completeXml = buildComplete(raw);
    if (
      validateHostTransportBudget(completeXml, input.capabilities, {
        bodyEnvelopeOverheadBytes: input.bodyEnvelopeOverheadBytes,
      }).ok
    ) {
      return completeXml;
    }
  }
  return buildPartial(fitted.prefix, fitted.nextOffset);
}

export interface BudgetedGroupWakeupInput {
  groupId: string;
  groupName: string;
  boardId?: string;
  channel: string;
  seq: number;
  fromAlias: string;
  targetAlias: string;
  body: string;
  roster?: readonly string[];
  skills?: readonly string[];
  images?: readonly Record<string, unknown>[];
  files?: readonly Record<string, unknown>[];
  capabilities?: HostBridgeCapabilities;
  bodyEnvelopeOverheadBytes?: number;
}

/**
 * Formats a `group.native_wakeup` strictly inside the candidate bridge's physical transport
 * ceiling: collapses verbose roster/attachment lists to compact counts if needed and appends an
 * authoritative `plexus_group(action: "read", groupId, seq, bodyOffset)` continuation pointer
 * whenever oversized so HTTP `413` / OS `argv` overflow is structurally impossible.
 */
export function formatBudgetedGroupWakeup(input: BudgetedGroupWakeupInput): string {
  const roster = input.roster ?? [];
  const skills = input.skills ?? [];
  const images = input.images ?? [];
  const files = input.files ?? [];
  const rawBody = input.body ?? "";

  const buildAttachments = (compact: boolean): string[] => {
    const lines: string[] = [];
    if (skills.length > 0) {
      lines.push(
        compact
          ? `调用 Skill：共 ${skills.length} 项`
          : `调用 Skill：${skills.map((s) => `/${s}`).join("、")}`,
      );
    }
    if (images.length > 0) {
      if (compact) {
        lines.push(`附带图片：共 ${images.length} 张（请调用 plexus_group(action: "read", groupId: "${input.groupId}", seq: ${input.seq}) 查看完整路径）`);
      } else {
        lines.push(
          `附带图片（可用 read_file 直接查看）：`,
          ...images.map((img, i) => {
            const name = typeof img.name === "string" ? img.name : `image-${i + 1}`;
            const mime = typeof img.mimeType === "string" ? img.mimeType : "image/*";
            const filePath = typeof img.path === "string" ? img.path : "";
            return `  - ${name} (${mime})${filePath ? ` -> ${filePath}` : ""}`;
          }),
        );
      }
    }
    if (files.length > 0) {
      if (compact) {
        lines.push(`附带文件：共 ${files.length} 个（请调用 plexus_group(action: "read", groupId: "${input.groupId}", seq: ${input.seq}) 查看完整路径）`);
      } else {
        lines.push(
          `附带文件（可用 read_file 直接查看）：`,
          ...files.map((f, i) => {
            const name = typeof f.name === "string" ? f.name : `file-${i + 1}`;
            const mime = typeof f.mimeType === "string" ? f.mimeType : "";
            const filePath = typeof f.path === "string" ? f.path : "";
            return `  - ${name}${mime ? ` (${mime})` : ""}${filePath ? ` -> ${filePath}` : ""}`;
          }),
        );
      }
    }
    return lines;
  };

  const renderMessage = (bodyText: string, compactMeta: boolean, nextOffset?: number): string => {
    const rosterLine =
      roster.length > 0
        ? compactMeta
          ? `群成员：共 ${roster.length} 位`
          : `群成员：${roster.join("、")}`
        : undefined;
    const attachmentLines = buildAttachments(compactMeta);
    const continuationNote =
      nextOffset !== undefined && nextOffset < rawBody.length
        ? `\n[消息过长已按通道上限截断：已投递 ${nextOffset}/${rawBody.length} 字符。请调用 plexus_group(action: "read", groupId: "${input.groupId}", seq: ${input.seq}, bodyOffset: ${nextOffset}) 分页读取剩余全文]`
        : "";
    return [
      `<plexus-group-message group_id="${escapeXmlAttr(input.groupId)}" group_name="${escapeXmlAttr(input.groupName)}"${input.boardId ? ` board_id="${escapeXmlAttr(input.boardId)}"` : ""} channel="${escapeXmlAttr(input.channel)}" seq="${input.seq}" from="${escapeXmlAttr(input.fromAlias)}" to="@${escapeXmlAttr(input.targetAlias)}">`,
      ...(rosterLine ? [rosterLine] : []),
      ...(input.boardId
        ? [
            `共享看板：${input.boardId}（可用 plexus_kanban 读写任务卡片；需要拆分并行子任务时可用 plexus_bridge 派发隔离子代理）`,
          ]
        : []),
      "",
      `来自 ${input.fromAlias} 的群消息（#${input.seq} · #${input.channel}）：`,
      bodyText.trim() ? `${bodyText}${continuationNote}` : `（仅附件消息）${continuationNote}`,
      ...(attachmentLines.length > 0 ? ["", ...attachmentLines] : []),
      "",
      `你完整保留当前会话的全部原生权限与能力。请直接协作处理后，通过 plexus_group(action: "post", groupId: "${input.groupId}", channel: "${input.channel}", fromKind: "member", fromAlias: "${input.targetAlias}", body: "...") 在群内回复（支持 @成员、@全体 或 @#频道 继续协同）。`,
      `</plexus-group-message>`,
    ].join("\n");
  };

  const fullVerbose = renderMessage(rawBody, false);
  if (
    !input.capabilities ||
    validateHostTransportBudget(fullVerbose, input.capabilities, {
      bodyEnvelopeOverheadBytes: input.bodyEnvelopeOverheadBytes,
    }).ok
  ) {
    return fullVerbose;
  }

  // First try fitting body with verbose roster/attachments; if even empty body overflows verbose metadata, collapse metadata to counts.
  const emptyVerboseOk = validateHostTransportBudget(renderMessage("", false, 0), input.capabilities, {
    bodyEnvelopeOverheadBytes: input.bodyEnvelopeOverheadBytes,
  }).ok;
  const compactMeta = !emptyVerboseOk;
  const fitted = fitRawPrefixToHostTransportBudget(
    rawBody,
    input.capabilities,
    (prefix) => renderMessage(prefix, compactMeta, prefix.length),
    { bodyEnvelopeOverheadBytes: input.bodyEnvelopeOverheadBytes },
  );
  return fitted.complete
    ? renderMessage(rawBody, compactMeta)
    : renderMessage(fitted.prefix, compactMeta, fitted.nextOffset);
}

export function formatParentInteractionWakePrompt(interaction: InteractionRequest): string {
  const lines = [
    `[Plexus Child Interaction ${interaction.interactionId}]`,
    `Child session "${interaction.sessionId}"${interaction.actorName ? ` (${interaction.actorName})` : ""} is paused awaiting input (${interaction.sourceKind}).`,
    `Title: ${interaction.title}`,
    `Prompt: ${interaction.prompt}`,
  ];
  if (interaction.context) {
    lines.push(`Context: ${interaction.context}`);
  }
  if (interaction.questions && interaction.questions.length > 0) {
    lines.push(
      `Structured Questions: ${JSON.stringify(
        interaction.questions.map((q) => ({
          id: q.id,
          ...(q.header ? { header: q.header } : {}),
          question: q.question,
          ...(q.options ? { options: q.options.map((o) => o.label) } : {}),
        })),
      )}`,
    );
  }
  if (interaction.options && interaction.options.length > 0) {
    lines.push(
      `Options: ${interaction.options
        .map((o) => `${o.label} (value=${o.value}${o.optionId ? `, optionId=${o.optionId}` : ""})`)
        .join("; ")}`,
    );
  }
  lines.push(
    interaction.scope.startsWith("bridge:") && interaction.sourceKind === "user_input"
      ? `Answer via plexus_bridge(action="reply", qid="${interaction.interactionId}", answer="..." | answers={...}) or plexus_message(action="respond_interaction", interactionId="${interaction.interactionId}", ...).`
      : `If answerable from task instructions, call plexus_message(action="respond_interaction", interactionId="${interaction.interactionId}", ...). Otherwise call plexus_message(action="escalate_interaction", interactionId="${interaction.interactionId}") for the human inbox.`,
  );
  return lines.join("\n");
}
