import { execFile } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { BusEventEnvelope, UiSurfacePlugin } from "@plexus/protocol";

export interface SidecarDaemonEndpoint {
  url: string;
  token: string;
}

export interface SidecarWakeTarget {
  conversationId: string;
  message: string;
  projectId?: string;
}

export interface PlexusSidecarServerOptions {
  port?: number;
  uiToken?: string;
  env?: NodeJS.ProcessEnv;
  getDaemonEndpoint?: () => SidecarDaemonEndpoint | undefined;
  /** Invoked whenever daemon workflow events require waking the active Antigravity conversation. */
  onWakeConversation?: (target: SidecarWakeTarget) => Promise<void> | void;
  /** Defaults to true when `onWakeConversation` or `ANTIGRAVITY_AGENTAPI_EXE` is present. */
  enableDaemonWakeup?: boolean;
  /** Optional path to atomically persist handled daemon bus sequence cursor across Sidecar restarts. */
  cursorFilePath?: string;
  /** Optional read-only path to `plexus.db` for draining unacked wakeup events when daemon HTTP is offline. */
  dbPath?: string;
  /** Base backoff delay (ms) for retrying failed wakeup deliveries (defaults to 2000ms). */
  wakeRetryBaseMs?: number;
  /** Maximum total delivery attempts per wakeup event before dead-lettering (defaults to 10). */
  maxWakeAttempts?: number;
}

const WAKEUP_EVENT_KINDS = [
  "workflow.hole-reached",
  "workflow.hole_decision",
  "workflow.escalation-raised",
  "workflow.notification",
  "workflow.approval_resolved",
  "interaction.human_responded",
  "group.native_wakeup",
] as const;

const WAKEUP_EVENT_KIND_SET: ReadonlySet<string> = new Set(WAKEUP_EVENT_KINDS);

const WAKEUP_EVENT_KINDS_SQL = WAKEUP_EVENT_KINDS.map((k) => `'${k}'`).join(", ");

interface SqliteBusRow {
  sequence: number;
  scope_id: string;
  kind: string;
  sender_id: string | null;
  target_ids_json: string | null;
  payload_json: string;
  created_at: number;
}

type NodeSqliteModule = {
  DatabaseSync: new (
    path: string,
    options?: { readOnly?: boolean; timeout?: number },
  ) => {
    prepare(sql: string): {
      get(...params: unknown[]): unknown;
      all(...params: unknown[]): unknown[];
    };
    close(): void;
  };
};

let cachedSqliteModule: Promise<NodeSqliteModule | null> | undefined;

function loadNodeSqlite(): Promise<NodeSqliteModule | null> {
  if (!cachedSqliteModule) {
    const specifier = "node:sqlite";
    cachedSqliteModule = (import(specifier) as Promise<NodeSqliteModule>).catch(() => null);
  }
  return cachedSqliteModule;
}

function logSidecar(message: string): void {
  process.stderr.write(`[plexus-sidecar] ${message}\n`);
}

function readWakeCursor(filePath: string): number | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as { lastWakeSeq?: unknown };
    return typeof raw.lastWakeSeq === "number" &&
      Number.isFinite(raw.lastWakeSeq) &&
      raw.lastWakeSeq >= 0
      ? raw.lastWakeSeq
      : undefined;
  } catch {
    return undefined;
  }
}

function writeWakeCursor(filePath: string, lastWakeSeq: number): void {
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ lastWakeSeq, updatedAt: Date.now() }), "utf8");
    renameSync(tmp, filePath);
  } catch {
    // Non-fatal cursor persistence failure; keep streaming in memory.
  }
}

export interface PlexusSidecarServerHandle {
  url: string;
  port: number;
  stop: () => Promise<void>;
}

function tokensEqual(expected: string, provided: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(provided, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function readJsonRequestBody(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<Record<string, unknown>> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        rejectBody(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolveBody({});
        return;
      }
      try {
        resolveBody(JSON.parse(raw) as Record<string, unknown>);
      } catch (err) {
        rejectBody(err);
      }
    });
    req.on("error", rejectBody);
  });
}

export function runAntigravityAgentApi(
  args: string[],
  opts: { env: NodeJS.ProcessEnv; projectId?: string; signal?: AbortSignal },
): Promise<Record<string, unknown>> {
  const execEnv: NodeJS.ProcessEnv = { ...opts.env };
  if (opts.projectId) {
    execEnv.ANTIGRAVITY_PROJECT_ID = opts.projectId;
  }
  const exe = opts.env.ANTIGRAVITY_AGENTAPI_EXE?.trim();
  const file = exe || "agentapi";
  const execArgs = exe ? ["agentapi", ...args] : args;

  return new Promise((resolveExec, rejectExec) => {
    execFile(
      file,
      execArgs,
      {
        encoding: "utf8",
        env: execEnv,
        signal: opts.signal,
        windowsHide: true,
        timeout: 20_000,
      },
      (err, stdout, stderr) => {
        if (err) {
          const stderrText = stderr?.trim();
          const detail = stderrText ? `${err.message} (stderr: ${stderrText})` : err.message;
          rejectExec(new Error(detail));
          return;
        }
        const trimmed = stdout?.trim() ?? "";
        if (!trimmed) {
          resolveExec({});
          return;
        }
        try {
          const parsed = JSON.parse(trimmed) as Record<string, unknown>;
          if (parsed && typeof parsed.error === "string" && parsed.error.trim().length > 0) {
            rejectExec(new Error(`agentapi error: ${parsed.error.trim()}`));
            return;
          }
          if (
            parsed &&
            typeof parsed.error === "object" &&
            parsed.error !== null &&
            typeof (parsed.error as Record<string, unknown>).message === "string"
          ) {
            rejectExec(
              new Error(
                `agentapi error: ${String((parsed.error as Record<string, unknown>).message).trim()}`,
              ),
            );
            return;
          }
          resolveExec(parsed);
        } catch {
          resolveExec({});
        }
      },
    );
  });
}

/**
 * Formats workflow lifecycle events into ZCode-parity XML notifications delivered
 * directly back into the owning Antigravity main conversation.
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
      `<workflow-hole run_id="${runId}" run_name="${runName}" hole_site_id="${siteId}" name="${name}">`,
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
      `<workflow-hole-decision run_id="${runId}" run_name="${runName}" hole_site_id="${siteId}">`,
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
      `<workflow-escalation run_id="${runId}" run_name="${runName}" qid="${qid}" actor="${actorName}">`,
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
      const sourceAttr = stopSource ? ` source="${stopSource.replace(/"/g, "&quot;")}"` : "";
      const sourceLine = stopSource ? `触发来源：${stopSource}` : undefined;
      const errObj =
        typeof payload.error === "object" && payload.error !== null
          ? (payload.error as Record<string, unknown>)
          : undefined;
      const errMsg = typeof errObj?.message === "string" ? errObj.message : undefined;
      if (stopReason === "provider") {
        return [
          `<workflow-stopped run_id="${runId}" run_name="${runName}" reason="provider"${sourceAttr}>`,
          `工作流「${runName}」因外部提供方异常已安全自动暂停（已完成阶段结果已保留）：`,
          ...(sourceLine ? [sourceLine] : []),
          `原因：${errMsg ?? "模型额度耗尽、网络连接中断或上游服务暂不可用"}`,
          `请告知用户检查账户额度、切换账号或恢复网络后，在 Plexus 界面点击「恢复并重试」或由你调用 plexus_workflow(action: "resume", runId: "${runId}") 无损续跑。`,
          `</workflow-stopped>`,
        ].join("\n");
      }
      if (stopReason === "user") {
        return [
          `<workflow-stopped run_id="${runId}" run_name="${runName}" reason="user"${sourceAttr}>`,
          `工作流「${runName}」已被用户手动暂停/中止（已完成节点成果与原生会话现场均已保留）。`,
          ...(sourceLine ? [sourceLine] : []),
          ...(errMsg ? [`原因：${errMsg}`] : []),
          `如需从断点无损恢复，可在 Plexus 界面点击「恢复继续」或由你调用 plexus_workflow(action: "resume", runId: "${runId}")。`,
          `</workflow-stopped>`,
        ].join("\n");
      }
      if (stopReason === "interrupted") {
        return [
          `<workflow-stopped run_id="${runId}" run_name="${runName}" reason="interrupted"${sourceAttr}>`,
          `工作流「${runName}」因守护进程中断/重启而自动安全暂停（已完成节点与原生会话现场均已保留）。`,
          ...(sourceLine ? [sourceLine] : []),
          ...(errMsg ? [`详情：${errMsg}`] : []),
          `如需从断点无损恢复，可在 Plexus 界面点击「恢复继续」或由你调用 plexus_workflow(action: "resume", runId: "${runId}")。`,
          `</workflow-stopped>`,
        ].join("\n");
      }
      if (stopReason === "model") {
        return [
          `<workflow-stopped run_id="${runId}" run_name="${runName}" reason="model"${sourceAttr}>`,
          `工作流「${runName}」已由代理/模型指令暂停（已完成节点已保留）。`,
          ...(sourceLine ? [sourceLine] : []),
          ...(errMsg ? [`原因：${errMsg}`] : []),
          `如需继续执行，请调用 plexus_workflow(action: "resume", runId: "${runId}") 无损续跑。`,
          `</workflow-stopped>`,
        ].join("\n");
      }
      return [
        `<workflow-stopped run_id="${runId}" run_name="${runName}" reason="${stopReason}"${sourceAttr}>`,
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
      `<workflow-result run_id="${runId}" run_name="${runName}" status="${status}"${reason ? ` reason="${reason}"` : ""}>`,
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
      `<workflow-approval approval_id="${approvalId}" approved="${approved ? "true" : "false"}"${resolvedRunId ? ` run_id="${resolvedRunId}"` : ""}>`,
      approved
        ? `用户在 Plexus 界面已批准并启动工作流「${label}」（runId=${resolvedRunId}）。`
        : `用户在 Plexus 界面拒绝了工作流审批「${label}」${reason ? `（原因：${reason}）` : ""}。`,
      `</workflow-approval>`,
    ].join("\n");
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
      `<interaction-decision interaction_id="${interactionId}"${interRunId ? ` run_id="${interRunId}"` : ""} outcome="${outcome}">`,
      `用户在 Plexus「待我处理」回复了确认项「${title}」${summaryLabel ? `（${summaryLabel}）` : ""}：`,
      summary,
      `请据此继续执行。`,
      `</interaction-decision>`,
    ].join("\n");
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
    if (!groupId || (!body.trim() && images.length === 0 && files.length === 0)) return undefined;

    const attachmentLines: string[] = [];
    if (skills.length > 0) {
      attachmentLines.push(`调用 Skill：${skills.map((s) => `/${s}`).join("、")}`);
    }
    if (images.length > 0) {
      attachmentLines.push(
        `附带图片（可用 read_file 直接查看）：`,
        ...images.map((img, i) => {
          const name = typeof img.name === "string" ? img.name : `image-${i + 1}`;
          const mime = typeof img.mimeType === "string" ? img.mimeType : "image/*";
          const filePath = typeof img.path === "string" ? img.path : "";
          return `  - ${name} (${mime})${filePath ? ` -> ${filePath}` : ""}`;
        }),
      );
    }
    if (files.length > 0) {
      attachmentLines.push(
        `附带文件（可用 read_file 直接查看）：`,
        ...files.map((f, i) => {
          const name = typeof f.name === "string" ? f.name : `file-${i + 1}`;
          const mime = typeof f.mimeType === "string" ? f.mimeType : "";
          const filePath = typeof f.path === "string" ? f.path : "";
          return `  - ${name}${mime ? ` (${mime})` : ""}${filePath ? ` -> ${filePath}` : ""}`;
        }),
      );
    }

    return [
      `<plexus-group-message group_id="${groupId}" group_name="${groupName}"${boardId ? ` board_id="${boardId}"` : ""} channel="${channel}" seq="${seq}" from="${fromAlias}" to="@${targetAlias}">`,
      ...(roster.length > 0 ? [`群成员：${roster.join("、")}`] : []),
      ...(boardId ? [`共享看板：${boardId}（可用 plexus_kanban 读写任务卡片；需要拆分并行子任务时可用 plexus_bridge 派发隔离子代理）`] : []),
      "",
      `来自 ${fromAlias} 的群消息（#${seq} · #${channel}）：`,
      body.trim() ? body : "（仅附件消息）",
      ...(attachmentLines.length > 0 ? ["", ...attachmentLines] : []),
      "",
      `你完整保留当前会话的全部原生权限与能力。请直接协作处理后，通过 plexus_group(action: "post", groupId: "${groupId}", channel: "${channel}", fromKind: "member", fromAlias: "${targetAlias}", body: "...") 在群内回复（支持 @成员、@全体 或 @#频道 继续协同）。`,
      `</plexus-group-message>`,
    ].join("\n");
  }

  return undefined;
}

/**
 * Resolves Antigravity's official `sidecar_sdk/preload.js` from app data dir without
 * mutating host installation binaries or launching browsers.
 */
export function findSidecarPreloadJs(env: NodeJS.ProcessEnv = process.env): string {
  const candidates = [
    env.ANTIGRAVITY_APP_DATA_DIR &&
      join(env.ANTIGRAVITY_APP_DATA_DIR, "lib", "node_modules", "sidecar_sdk", "preload.js"),
    join(homedir(), ".gemini", "antigravity", "lib", "node_modules", "sidecar_sdk", "preload.js"),
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      try {
        return readFileSync(candidate, "utf8");
      } catch {
        return "";
      }
    }
  }
  return "";
}

/**
 * Renders the flat matte Antigravity `SIDECAR_UI_ENTRYPOINT_AUX_PANE` web surface wired to
 * `window.sidecar.ui.toggleConversation`, `window.sidecar.onWorkspaceChange`,
 * `window.sidecar.agent.sendMessage`, `/api/snapshot`, and Plexus live SSE updates.
 */
export function renderSidecarAuxPaneHtml(daemonUrl?: string): string {
  const safeDaemon = JSON.stringify(daemonUrl ?? "");
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Plexus</title>
  <script src="/preload.js"></script>
  <style>
    :root {
      color-scheme: dark;
      --bg: #2e333d;
      --stage: #242830;
      --card: #323742;
      --card-2: #393f4c;
      --border: rgba(242, 244, 248, 0.08);
      --border-strong: rgba(138, 148, 166, 0.24);
      --text: #f2f4f8;
      --muted: #7e8799;
      --accent: #e8913a;
      --green: #7aae66;
      --red: #e06c75;
      --mono: "Google Sans Code", "JetBrains Mono", ui-monospace, monospace;
      --sans: "Google Sans Flex", "Inter", "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 10px;
      font-family: var(--sans);
      background: var(--bg);
      color: var(--text);
      font-size: 12px;
      line-height: 1.45;
      -webkit-font-smoothing: antialiased;
    }
    .card {
      background: var(--stage);
      border: 1px solid var(--border);
      border-radius: 9px;
      padding: 10px 12px;
      margin-bottom: 8px;
    }
    details.card > summary {
      list-style: none;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    details.card > summary::-webkit-details-marker { display: none; }
    .row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 2px 7px;
      border-radius: 6px;
      background: var(--card);
      border: 1px solid var(--border);
      font-size: 11px;
      color: #b4bccb;
      font-variant-numeric: tabular-nums;
    }
    .dot {
      width: 7px;
      height: 7px;
      border-radius: 999px;
      display: inline-block;
      background: var(--accent);
    }
    .dot[data-live="true"] { background: var(--green); }
    .btn {
      background: var(--accent);
      color: #1a1d24;
      border: none;
      border-radius: 6px;
      padding: 4px 10px;
      font-weight: 600;
      cursor: pointer;
      font-size: 11px;
      transition: background-color 140ms ease, transform 110ms ease;
    }
    .btn:hover { background: #f09e4c; }
    .btn:active { transform: scale(0.98); }
    .btn-ghost {
      background: var(--card);
      color: var(--text);
      border: 1px solid var(--border-strong);
      border-radius: 6px;
      padding: 3px 8px;
      cursor: pointer;
      font-size: 11px;
    }
    .list { display: flex; flex-direction: column; gap: 5px; margin-top: 8px; }
    .item {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 7px;
      padding: 6px 8px;
    }
    .input {
      width: 100%;
      background: var(--stage);
      color: var(--text);
      border: 1px solid var(--border-strong);
      border-radius: 6px;
      padding: 4px 7px;
      font-size: 11px;
      font-family: var(--sans);
    }
    .section-title {
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.02em;
      color: var(--muted);
    }
    code { font-family: var(--mono); font-size: 11px; color: #f5b971; }
  </style>
</head>
<body>
  <div class="card">
    <div class="row">
      <div class="row" style="gap:7px;">
        <svg width="16" height="16" viewBox="24 20 80 88" fill="none" aria-hidden="true">
          <path d="M49.62 30.30 L64.00 22.00 L100.37 43.00 L100.37 59.60 L86.00 51.30 L64.00 38.60 L49.62 46.90 Z" fill="#f2f4f8" />
          <path d="M49.62 30.30 L64.00 22.00 L100.37 43.00 L100.37 59.60 L86.00 51.30 L64.00 38.60 L49.62 46.90 Z" fill="#8a94a6" transform="rotate(120 64 64)" />
          <path d="M49.62 30.30 L64.00 22.00 L100.37 43.00 L100.37 59.60 L86.00 51.30 L64.00 38.60 L49.62 46.90 Z" fill="#e8913a" transform="rotate(240 64 64)" />
        </svg>
        <span id="conn-dot" class="dot"></span>
        <strong>Plexus</strong>
      </div>
      <span id="conn-badge" class="badge">连接中</span>
    </div>
    <div id="ws-label" style="margin-top:6px; color:var(--muted); font-size:11px;">工作区：默认</div>
  </div>

  <details id="approvals-card" class="card" open style="display:none;">
    <summary>
      <span class="section-title">待审批工作流</span>
    </summary>
    <div id="approvals-list" class="list"></div>
  </details>

  <details class="card" open>
    <summary>
      <span class="section-title">工作流</span>
      <button id="refresh-btn" class="btn-ghost" type="button">刷新</button>
    </summary>
    <div id="workflows-list" class="list">
      <div class="item" style="color:var(--muted);">暂无工作流</div>
    </div>
  </details>

  <details class="card" open>
    <summary>
      <span class="section-title">会话</span>
      <button id="prompt-btn" class="btn" type="button">检查状态</button>
    </summary>
    <div id="sessions-list" class="list">
      <div class="item" style="color:var(--muted);">暂无会话</div>
    </div>
  </details>

  <details class="card" open>
    <summary>
      <span class="section-title">事件</span>
    </summary>
    <div id="events-list" class="list"></div>
  </details>

  <script>
    (function () {
      const daemonUrl = ${safeDaemon};
      const params = new URLSearchParams(window.location.search);
      const token = params.get("token") || "";
      const connDot = document.getElementById("conn-dot");
      const connBadge = document.getElementById("conn-badge");
      const wsLabel = document.getElementById("ws-label");
      const approvalsCard = document.getElementById("approvals-card");
      const approvalsEl = document.getElementById("approvals-list");
      const workflowsEl = document.getElementById("workflows-list");
      const sessionsEl = document.getElementById("sessions-list");
      const eventsEl = document.getElementById("events-list");
      const sessions = new Map();
      let activeCwd = "";

      function sidecarPost(path, body) {
        return fetch(path + "?token=" + encodeURIComponent(token), {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Sidecar-Token": token },
          body: JSON.stringify(body || {}),
        });
      }

      function registerActiveConversation() {
        const convId = window.sidecar && window.sidecar.conversationId;
        if (!convId && !activeCwd) return;
        void sidecarPost("/api/register-conversation", {
          conversationId: convId || undefined,
          cwd: activeCwd || undefined,
        }).catch(function () {});
      }

      function toggleNativeConversation(nativeId) {
        if (!nativeId) return;
        window.sidecar?.ui?.toggleConversation?.(nativeId);
      }

      if (window.sidecar?.onWorkspaceChange) {
        window.sidecar.onWorkspaceChange(function (ws) {
          const first = Array.isArray(ws) ? ws[0] : ws;
          const rawLabel = first?.path || first?.name || String(first || "");
          activeCwd = rawLabel.startsWith("file://") ? decodeURIComponent(rawLabel.replace(/^file:\/\/\/?/, "")) : rawLabel;
          wsLabel.textContent = "工作区：" + (activeCwd || "默认");
          registerActiveConversation();
        });
      }
      registerActiveConversation();

      document.getElementById("prompt-btn").addEventListener("click", function () {
        window.sidecar?.agent?.sendMessage?.("请使用 plexus_workflow / plexus_kanban / plexus_team 检查并汇报当前 Plexus 任务状态。");
      });

      function renderApprovals(list) {
        approvalsEl.innerHTML = "";
        if (!list || list.length === 0) {
          approvalsCard.style.display = "none";
          return;
        }
        approvalsCard.style.display = "";
        for (const appr of list.slice(0, 4)) {
          const card = document.createElement("div");
          card.className = "item";
          const header = document.createElement("div");
          header.className = "row";
          const title = document.createElement("strong");
          title.textContent = appr.name || appr.approvalId;
          const actions = document.createElement("div");
          actions.className = "row";
          actions.style.gap = "4px";
          const okBtn = document.createElement("button");
          okBtn.className = "btn";
          okBtn.type = "button";
          okBtn.textContent = "批准运行";
          okBtn.addEventListener("click", function () {
            void sidecarPost("/api/approvals/" + encodeURIComponent(appr.approvalId) + "/approve", {}).then(loadSnapshot);
          });
          const noBtn = document.createElement("button");
          noBtn.className = "btn-ghost";
          noBtn.type = "button";
          noBtn.textContent = "拒绝";
          noBtn.addEventListener("click", function () {
            void sidecarPost("/api/approvals/" + encodeURIComponent(appr.approvalId) + "/reject", {}).then(loadSnapshot);
          });
          actions.appendChild(okBtn);
          actions.appendChild(noBtn);
          header.appendChild(title);
          header.appendChild(actions);
          card.appendChild(header);
          approvalsEl.appendChild(card);
        }
      }

      function renderWorkflows(list) {
        workflowsEl.innerHTML = "";
        if (!list || list.length === 0) {
          const empty = document.createElement("div");
          empty.className = "item";
          empty.style.color = "var(--muted)";
          empty.textContent = "暂无工作流";
          workflowsEl.appendChild(empty);
          return;
        }
        for (const wf of list.slice(0, 6)) {
          const row = document.createElement("div");
          row.className = "item row";
          const title = document.createElement("span");
          title.textContent = wf.name || wf.runId;
          const right = document.createElement("div");
          right.className = "row";
          right.style.gap = "5px";
          const status = document.createElement("span");
          status.className = "badge";
          status.textContent = wf.status || "pending";
          right.appendChild(status);
          if (wf.status === "stopped" && wf.stopReason !== "superseded") {
            const resumeBtn = document.createElement("button");
            resumeBtn.className = "btn";
            resumeBtn.type = "button";
            resumeBtn.textContent = "恢复重试";
            resumeBtn.addEventListener("click", function () {
              void sidecarPost("/api/workflows/" + encodeURIComponent(wf.runId) + "/resume", {}).then(loadSnapshot);
            });
            right.appendChild(resumeBtn);
          }
          row.appendChild(title);
          row.appendChild(right);
          workflowsEl.appendChild(row);
        }
      }

      function renderSessions() {
        sessionsEl.innerHTML = "";
        if (sessions.size === 0) {
          const empty = document.createElement("div");
          empty.className = "item";
          empty.style.color = "var(--muted)";
          empty.textContent = "暂无会话";
          sessionsEl.appendChild(empty);
          return;
        }
        for (const s of sessions.values()) {
          const row = document.createElement("div");
          row.className = "item row";
          const info = document.createElement("span");
          const modelStr = s.modelTarget ? (s.modelTarget.providerId + "/" + s.modelTarget.modelId) : "";
          info.textContent = (s.runtimeTier || "L1") + " · " + (s.harnessId || "") + (modelStr ? " · " + modelStr : "") + " · " + (s.status || "");
          row.appendChild(info);
          if (s.nativeSessionId) {
            const btn = document.createElement("button");
            btn.className = "btn";
            btn.type = "button";
            btn.textContent = "打开原生窗口";
            btn.addEventListener("click", function () { toggleNativeConversation(s.nativeSessionId); });
            row.appendChild(btn);
          }
          sessionsEl.appendChild(row);
        }
      }

      async function loadSnapshot() {
        try {
          const res = await fetch("/api/snapshot?token=" + encodeURIComponent(token));
          if (!res.ok) return;
          const snap = await res.json();
          if (snap.connected) {
            connDot.dataset.live = "true";
            connBadge.textContent = "已连接";
          }
          if (Array.isArray(snap.pendingApprovals)) renderApprovals(snap.pendingApprovals);
          if (Array.isArray(snap.workflows)) renderWorkflows(snap.workflows);
          if (Array.isArray(snap.sessions)) {
            sessions.clear();
            for (const s of snap.sessions) sessions.set(s.sessionId, s);
            renderSessions();
          }
        } catch {}
      }

      document.getElementById("refresh-btn").addEventListener("click", function () {
        void loadSnapshot();
      });

      void loadSnapshot();
      const es = new EventSource("/api/events?token=" + encodeURIComponent(token));
      es.onopen = function () {
        connDot.dataset.live = "true";
        connBadge.textContent = daemonUrl ? "已连接 · " + daemonUrl : "已连接";
        void loadSnapshot();
      };
      es.addEventListener("bus", function (evt) {
        const msg = JSON.parse(evt.data);
        if (msg.type === "session.updated" && msg.payload && msg.payload.session) {
          sessions.set(msg.payload.session.sessionId, msg.payload.session);
          renderSessions();
        }
        if (msg.type === "session.open_native" && msg.payload && msg.payload.nativeSessionId) {
          toggleNativeConversation(msg.payload.nativeSessionId);
        }
        if (
          msg.type === "workflow.progress" ||
          msg.type === "workflow.notification" ||
          msg.type === "workflow.approval_pending" ||
          msg.type === "workflow.approval_resolved"
        ) {
          void loadSnapshot();
        }
        const item = document.createElement("div");
        item.className = "item";
        const code = document.createElement("code");
        code.textContent = "#" + msg.sequence + " " + msg.type;
        item.appendChild(code);
        eventsEl.prepend(item);
        while (eventsEl.children.length > 20) eventsEl.removeChild(eventsEl.lastChild);
      });
    })();
  </script>
</body>
</html>`;
}

async function fetchDaemonJson(
  daemon: SidecarDaemonEndpoint,
  path: string,
): Promise<Record<string, unknown> | undefined> {
  try {
    const res = await fetch(`${daemon.url.replace(/\/+$/, "")}${path}`, {
      headers: { Authorization: `Bearer ${daemon.token}` },
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return undefined;
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

async function postDaemonJson(
  daemon: SidecarDaemonEndpoint,
  path: string,
  body: Record<string, unknown>,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const res = await fetch(`${daemon.url.replace(/\/+$/, "")}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${daemon.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    parsed = { raw: text };
  }
  return { status: res.status, data: parsed };
}

/**
 * Starts the local loopback Sidecar web server adhering to Antigravity's official
 * `has_web_ui: true` + `ANTIGRAVITY_SIDECAR_WEB_PORT` + `ANTIGRAVITY_SIDECAR_UI_TOKEN` contract,
 * plus bidirectional workflow wakeup via `agentapi send-message`.
 */
export async function startPlexusSidecarServer(
  options: PlexusSidecarServerOptions = {},
): Promise<PlexusSidecarServerHandle> {
  const env = options.env ?? process.env;
  const requestedPort =
    options.port !== undefined ? options.port : Number(env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0);
  const uiToken = (options.uiToken ?? env.ANTIGRAVITY_SIDECAR_UI_TOKEN ?? "").trim();
  const preloadJs = findSidecarPreloadJs(env);
  const upstreamControllers = new Set<AbortController>();
  const activeResponses = new Set<ServerResponse>();

  let activeConversationId = env.ANTIGRAVITY_CONVERSATION_ID?.trim() || "";
  let activeProjectId = env.ANTIGRAVITY_PROJECT_ID?.trim() || "";
  const projectCache = new Map<string, string>();
  if (activeConversationId && activeProjectId) {
    projectCache.set(activeConversationId, activeProjectId);
  }

  const resolveProjectId = async (convId: string, explicitProjectId?: string): Promise<string | undefined> => {
    if (explicitProjectId?.trim()) return explicitProjectId.trim();
    if (projectCache.has(convId)) return projectCache.get(convId);
    if (!env.ANTIGRAVITY_AGENTAPI_EXE?.trim()) return activeProjectId || undefined;
    try {
      const metaData = await runAntigravityAgentApi(["get-conversation-metadata", convId], { env });
      const resp = metaData?.response as Record<string, unknown> | undefined;
      const metaEvt = (resp?.conversationMetadata ?? resp?.conversation_metadata) as
        | Record<string, unknown>
        | undefined;
      const meta = metaEvt?.metadata as Record<string, unknown> | undefined;
      const pid =
        (typeof meta?.projectId === "string" ? meta.projectId : undefined) ??
        (typeof meta?.project_id === "string" ? meta.project_id : undefined);
      if (pid) {
        projectCache.set(convId, pid);
        return pid;
      }
    } catch {
      // Fall back cleanly if metadata lookup is unavailable.
    }
    return activeProjectId || undefined;
  };

  const wakeHandler: (target: SidecarWakeTarget) => Promise<void> | void =
    options.onWakeConversation ??
    (async (target) => {
      if (!env.ANTIGRAVITY_AGENTAPI_EXE?.trim()) return;
      const projectId = await resolveProjectId(target.conversationId, target.projectId);
      await runAntigravityAgentApi(["send-message", target.conversationId, target.message], {
        env,
        projectId,
      });
    });

  const isAuthorized = (req: IncomingMessage, url: URL): boolean => {
    if (!uiToken) return true;
    const rawHeader = req.headers["x-sidecar-token"];
    const headerToken = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    const provided = (headerToken ?? url.searchParams.get("token") ?? "").trim();
    return Boolean(provided && tokensEqual(uiToken, provided));
  };

  const server = createServer(async (req, res) => {
    const portNum = (server.address() as AddressInfo | null)?.port ?? requestedPort;
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${portNum}`);
    const daemon = options.getDaemonEndpoint?.();

    if (req.method === "GET" && url.pathname === "/preload.js") {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
      res.end(preloadJs);
      return;
    }

    if (req.method === "GET" && url.pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(renderSidecarAuxPaneHtml(daemon?.url));
      return;
    }

    if (req.method === "POST" && url.pathname.startsWith("/_sidecar/")) {
      if (!isAuthorized(req, url)) {
        res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Unauthorized sidecar token" }));
        return;
      }
      try {
        const data = await readJsonRequestBody(req);
        if (url.pathname === "/_sidecar/send-message") {
          const convId = String(data.conversationId || activeConversationId || "").trim();
          const msg = String(data.message || "");
          if (!convId || !msg) {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ error: "conversationId and message are required" }));
            return;
          }
          activeConversationId = convId;
          const args = ["send-message"];
          if (typeof data.title === "string" && data.title) args.push("--title", data.title);
          if (data.asUser === true) {
            args.push("--as-user");
            const rawModel = typeof data.model === "string" ? data.model.trim() : "";
            if (rawModel && rawModel.toLowerCase() !== "default") {
              args.push(`--model=${rawModel}`);
            }
          }
          args.push(convId, msg);
          const resolvedProjectId = await resolveProjectId(
            convId,
            typeof data.projectId === "string" ? data.projectId : undefined,
          );
          const result = await runAntigravityAgentApi(args, {
            env,
            projectId: resolvedProjectId,
          });
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(result));
          return;
        }
        if (url.pathname === "/_sidecar/new-conversation") {
          const args = ["new-conversation"];
          if (typeof data.model === "string" && data.model) args.push("--model", data.model);
          args.push(String(data.message || ""));
          const result = await runAntigravityAgentApi(args, {
            env,
            projectId: typeof data.projectId === "string" ? data.projectId : undefined,
          });
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(result));
          return;
        }
        if (url.pathname === "/_sidecar/get-conversation-metadata") {
          const convId = String(data.conversationId || activeConversationId || "").trim();
          const result = await runAntigravityAgentApi(["get-conversation-metadata", convId], { env });
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(result));
          return;
        }
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
        return;
      }
    }

    if (req.method === "POST" && url.pathname === "/api/register-conversation") {
      if (!isAuthorized(req, url)) {
        res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Unauthorized sidecar token" }));
        return;
      }
      const data = await readJsonRequestBody(req);
      if (typeof data.conversationId === "string" && data.conversationId.trim()) {
        activeConversationId = data.conversationId.trim();
      }
      if (typeof data.projectId === "string" && data.projectId.trim()) {
        activeProjectId = data.projectId.trim();
        if (activeConversationId) projectCache.set(activeConversationId, activeProjectId);
      }
      if (daemon && (activeConversationId || typeof data.cwd === "string")) {
        void postDaemonJson(daemon, "/api/host/context", {
          harnessId: "antigravity",
          ...(activeConversationId ? { conversationId: activeConversationId } : {}),
          ...(activeProjectId ? { projectId: activeProjectId } : {}),
          ...(typeof data.cwd === "string" && data.cwd.trim() ? { cwd: data.cwd.trim() } : {}),
          sidecarUrl: `http://127.0.0.1:${portNum}`,
          ...(uiToken ? { sidecarToken: uiToken } : {}),
          ...(env.ANTIGRAVITY_LS_ADDRESS?.trim()
            ? { lsAddress: env.ANTIGRAVITY_LS_ADDRESS.trim() }
            : {}),
          ...(env.ANTIGRAVITY_CSRF_TOKEN?.trim()
            ? { csrfToken: env.ANTIGRAVITY_CSRF_TOKEN.trim() }
            : {}),
          ...(env.ANTIGRAVITY_AGENTAPI_EXE?.trim()
            ? { agentApiExe: env.ANTIGRAVITY_AGENTAPI_EXE.trim() }
            : {}),
          ...(env.ANTIGRAVITY_APP_DATA_DIR?.trim()
            ? { appDataDir: env.ANTIGRAVITY_APP_DATA_DIR.trim() }
            : {}),
        }).catch(() => {});
      }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, conversationId: activeConversationId || null }));
      return;
    }

    if (req.method === "POST" && daemon) {
      const apprMatch = /^\/api\/approvals\/([^/]+)\/(approve|reject)$/.exec(url.pathname);
      if (apprMatch) {
        if (!isAuthorized(req, url)) {
          res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "Unauthorized sidecar token" }));
          return;
        }
        const data = await readJsonRequestBody(req);
        const forwarded = await postDaemonJson(
          daemon,
          `/api/workflows/pending-approvals/${encodeURIComponent(decodeURIComponent(apprMatch[1]!))}/${apprMatch[2]}`,
          data,
        );
        res.writeHead(forwarded.status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(forwarded.data));
        return;
      }

      const resumeMatch = /^\/api\/workflows\/([^/]+)\/resume$/.exec(url.pathname);
      if (resumeMatch) {
        if (!isAuthorized(req, url)) {
          res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "Unauthorized sidecar token" }));
          return;
        }
        const data = await readJsonRequestBody(req);
        const forwarded = await postDaemonJson(
          daemon,
          `/api/workflows/${encodeURIComponent(decodeURIComponent(resumeMatch[1]!))}/resume`,
          data,
        );
        res.writeHead(forwarded.status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(forwarded.data));
        return;
      }
    }

    if (req.method === "GET" && url.pathname === "/api/status") {
      if (!isAuthorized(req, url)) {
        res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Unauthorized sidecar token" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          ok: true,
          daemonUrl: daemon?.url ?? null,
          connected: Boolean(daemon),
        }),
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/snapshot") {
      if (!isAuthorized(req, url)) {
        res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Unauthorized sidecar token" }));
        return;
      }
      if (!daemon) {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ connected: false, workflows: [], sessions: [], pendingApprovals: [] }));
        return;
      }
      const [wf, sess, appr] = await Promise.all([
        fetchDaemonJson(daemon, "/api/workflows"),
        fetchDaemonJson(daemon, "/api/sessions"),
        fetchDaemonJson(daemon, "/api/workflows/pending-approvals"),
      ]);
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          connected: true,
          workflows: Array.isArray(wf?.runs) ? wf.runs : [],
          sessions: Array.isArray(sess?.sessions) ? sess.sessions : [],
          pendingApprovals: Array.isArray(appr?.approvals) ? appr.approvals : [],
        }),
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/events") {
      if (!isAuthorized(req, url)) {
        res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Unauthorized sidecar token" }));
        return;
      }
      if (!daemon) {
        res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Plexus daemon not connected" }));
        return;
      }

      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });
      res.write(": sidecar-connected\n\n");
      activeResponses.add(res);

      const controller = new AbortController();
      upstreamControllers.add(controller);

      const cleanup = () => {
        controller.abort();
        upstreamControllers.delete(controller);
        activeResponses.delete(res);
        if (!res.writableEnded) res.end();
      };
      req.on("close", cleanup);

      try {
        const afterSeq = url.searchParams.get("afterSeq") ?? "0";
        const upstream = await fetch(
          `${daemon.url.replace(/\/+$/, "")}/events?afterSeq=${encodeURIComponent(afterSeq)}`,
          {
            headers: { Authorization: `Bearer ${daemon.token}` },
            signal: controller.signal,
          },
        );
        const reader = upstream.body?.getReader();
        if (reader) {
          const decoder = new TextDecoder();
          while (true) {
            const { done, value } = await reader.read();
            if (done || controller.signal.aborted || res.writableEnded) break;
            res.write(decoder.decode(value, { stream: true }));
          }
        }
      } catch {
        // Ignore abort on stream close.
      } finally {
        cleanup();
      }
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(requestedPort, "127.0.0.1", () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  const boundPort = (server.address() as AddressInfo).port;

  let wakeupStopped = false;
  let wakeupAbort: AbortController | undefined;
  let wakeupRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let failedWakeRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let sqliteDrainInFlight = false;
  let lastSseConnected: boolean | undefined;

  const deliveredWakeSeqs = new Set<number>();
  const pendingFailedWakeups = new Map<
    number,
    { envelope: BusEventEnvelope; targetConvId: string; message: string; attempts: number; nextRetryAt: number }
  >();
  let ackedSeq: number | undefined;
  let streamSeq: number | undefined;
  let lastPersistedSeq: number | undefined;
  let nonWakeupSincePersist = 0;
  let retryDelayMs = 1000;

  const wakeRetryBaseMs = Math.max(10, Math.trunc(options.wakeRetryBaseMs ?? 2_000));
  const maxWakeAttempts = Math.max(1, Math.trunc(options.maxWakeAttempts ?? 10));
  const inlineBurstAttempts = Math.min(3, maxWakeAttempts);
  const inlineBurstDelays =
    wakeRetryBaseMs < 250 ? [Math.max(5, Math.floor(wakeRetryBaseMs / 2)), wakeRetryBaseMs] : [250, 750];

  const markDeliveredSeq = (seq: number) => {
    deliveredWakeSeqs.add(seq);
    if (deliveredWakeSeqs.size > 512) {
      const oldest = deliveredWakeSeqs.values().next().value;
      if (oldest !== undefined) deliveredWakeSeqs.delete(oldest);
    }
  };

  const persistCursorIfAdvanced = (force = false) => {
    if (!options.cursorFilePath || ackedSeq === undefined) return;
    if (lastPersistedSeq !== undefined && ackedSeq <= lastPersistedSeq && !force) return;
    writeWakeCursor(options.cursorFilePath, ackedSeq);
    lastPersistedSeq = ackedSeq;
    nonWakeupSincePersist = 0;
  };

  const resetForDatabaseEpoch = (headSeq: number) => {
    deliveredWakeSeqs.clear();
    pendingFailedWakeups.clear();
    if (failedWakeRetryTimer) {
      clearTimeout(failedWakeRetryTimer);
      failedWakeRetryTimer = undefined;
    }
    ackedSeq = headSeq;
    streamSeq = headSeq;
    persistCursorIfAdvanced(true);
  };

  const recomputeAckedSeq = (forcePersist = false) => {
    if (streamSeq === undefined) return;
    let nextAck = streamSeq;
    if (pendingFailedWakeups.size > 0) {
      let minPending = Number.POSITIVE_INFINITY;
      for (const seq of pendingFailedWakeups.keys()) {
        if (seq < minPending) minPending = seq;
      }
      nextAck = Math.min(nextAck, Math.max(0, minPending - 1));
    }
    if (ackedSeq === undefined || nextAck > ackedSeq) {
      ackedSeq = nextAck;
      if (forcePersist || nonWakeupSincePersist >= 50) {
        persistCursorIfAdvanced();
      }
    } else if (forcePersist) {
      persistCursorIfAdvanced();
    }
  };

  const resolveWakeTarget = (envelope: BusEventEnvelope): string => {
    const payload = envelope.payload ?? {};
    const explicitTargetConv =
      typeof payload.targetConversationId === "string" ? payload.targetConversationId.trim() : "";
    if (explicitTargetConv) {
      return explicitTargetConv;
    }
    const interaction =
      typeof payload.interaction === "object" && payload.interaction !== null
        ? (payload.interaction as Record<string, unknown>)
        : undefined;
    const rawParent =
      (typeof payload.parentSessionId === "string" ? payload.parentSessionId.trim() : "") ||
      (typeof interaction?.parentSessionId === "string"
        ? interaction.parentSessionId.trim()
        : "");
    return rawParent && !rawParent.startsWith("team_")
      ? rawParent
      : activeConversationId || env.ANTIGRAVITY_CONVERSATION_ID?.trim() || "";
  };

  const scheduleFailedWakeRetry = () => {
    if (wakeupStopped || pendingFailedWakeups.size === 0) return;
    if (failedWakeRetryTimer) {
      clearTimeout(failedWakeRetryTimer);
      failedWakeRetryTimer = undefined;
    }
    const now = Date.now();
    let earliest = Number.POSITIVE_INFINITY;
    for (const item of pendingFailedWakeups.values()) {
      if (item.nextRetryAt < earliest) earliest = item.nextRetryAt;
    }
    const waitMs = Math.max(10, earliest - now);
    failedWakeRetryTimer = setTimeout(() => {
      failedWakeRetryTimer = undefined;
      void retryDueWakeups();
    }, waitMs);
    failedWakeRetryTimer.unref?.();
  };

  const attemptWakeDelivery = async (
    seq: number,
    envelope: BusEventEnvelope,
    targetConvId: string,
    message: string,
    priorAttempts: number,
    burstSize: number,
  ): Promise<boolean> => {
    let attempts = priorAttempts;
    let lastError = "Unknown error";
    const maxThisPass = Math.min(maxWakeAttempts, priorAttempts + burstSize);

    while (attempts < maxThisPass) {
      if (wakeupStopped) return false;
      const passIndex = attempts - priorAttempts;
      if (passIndex > 0) {
        const delay = inlineBurstDelays[passIndex - 1] ?? inlineBurstDelays[inlineBurstDelays.length - 1] ?? 250;
        await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, delay));
        if (wakeupStopped) return false;
      }
      attempts += 1;
      try {
        const envelopeProjectId =
          typeof envelope.payload?.projectId === "string" && envelope.payload.projectId.trim()
            ? envelope.payload.projectId.trim()
            : undefined;
        const resolvedProjectId = envelopeProjectId ?? activeProjectId;
        await wakeHandler({
          conversationId: targetConvId,
          message,
          ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
        });
        pendingFailedWakeups.delete(seq);
        markDeliveredSeq(seq);
        recomputeAckedSeq(true);
        logSidecar(`Delivered wakeup seq=${seq} type=${envelope.type} target=${targetConvId}`);
        return true;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }

    if (attempts >= maxWakeAttempts) {
      pendingFailedWakeups.delete(seq);
      markDeliveredSeq(seq);
      recomputeAckedSeq(true);
      logSidecar(
        `Dead-lettered wakeup seq=${seq} type=${envelope.type} target=${targetConvId} after ${attempts}/${maxWakeAttempts} attempts: ${lastError}`,
      );
      return false;
    }

    const backoffPower = Math.max(0, attempts - inlineBurstAttempts);
    const delayMs = Math.min(30_000, Math.round(wakeRetryBaseMs * Math.pow(2, backoffPower)));
    pendingFailedWakeups.set(seq, {
      envelope,
      targetConvId,
      message,
      attempts,
      nextRetryAt: Date.now() + delayMs,
    });
    logSidecar(
      `Failed wakeup seq=${seq} type=${envelope.type} target=${targetConvId} (attempt ${attempts}/${maxWakeAttempts}, retry in ${delayMs}ms): ${lastError}`,
    );
    scheduleFailedWakeRetry();
    return false;
  };

  const retryDueWakeups = async (forceAll = false) => {
    if (wakeupStopped || pendingFailedWakeups.size === 0) return;
    const now = Date.now();
    const due = [...pendingFailedWakeups.entries()]
      .sort((a, b) => a[0] - b[0])
      .filter(([, item]) => forceAll || item.nextRetryAt <= now);
    for (const [seq, item] of due) {
      if (wakeupStopped) return;
      if (!pendingFailedWakeups.has(seq)) continue;
      await attemptWakeDelivery(seq, item.envelope, item.targetConvId, item.message, item.attempts, 1);
    }
    if (pendingFailedWakeups.size > 0) {
      scheduleFailedWakeRetry();
    }
  };

  const scheduleWakeupRetry = () => {
    if (wakeupStopped) return;
    if (wakeupRetryTimer) clearTimeout(wakeupRetryTimer);
    const delay = retryDelayMs;
    retryDelayMs = Math.min(5000, Math.round(retryDelayMs * 1.8));
    wakeupRetryTimer = setTimeout(() => {
      void connectAndStreamWakeup();
    }, delay);
    wakeupRetryTimer.unref?.();
  };

  const shouldEnableWakeup =
    options.enableDaemonWakeup ?? Boolean(options.onWakeConversation || env.ANTIGRAVITY_AGENTAPI_EXE?.trim());

  const dispatchBusEnvelope = async (envelope: BusEventEnvelope) => {
    const seq = envelope.sequence;
    if (!Number.isFinite(seq) || seq < 0) return;

    if (deliveredWakeSeqs.has(seq)) {
      streamSeq = Math.max(streamSeq ?? 0, seq);
      recomputeAckedSeq();
      return;
    }

    const existingPending = pendingFailedWakeups.get(seq);
    if (existingPending) {
      streamSeq = Math.max(streamSeq ?? 0, seq);
      if (Date.now() >= existingPending.nextRetryAt) {
        await attemptWakeDelivery(
          seq,
          existingPending.envelope,
          existingPending.targetConvId,
          existingPending.message,
          existingPending.attempts,
          1,
        );
      }
      return;
    }

    if (ackedSeq !== undefined && seq <= ackedSeq) return;

    streamSeq = Math.max(streamSeq ?? 0, seq);
    const message = formatWorkflowWakeupMessage(envelope);
    if (!message) {
      if (WAKEUP_EVENT_KIND_SET.has(envelope.type)) {
        logSidecar(
          `Skipped wakeup seq=${seq} type=${envelope.type}: formatted message is empty (payload=${JSON.stringify(envelope.payload ?? {}).slice(0, 240)})`,
        );
      }
      nonWakeupSincePersist += 1;
      recomputeAckedSeq();
      return;
    }

    const targetConvId = resolveWakeTarget(envelope);
    if (!targetConvId) {
      if (WAKEUP_EVENT_KIND_SET.has(envelope.type)) {
        logSidecar(
          `Skipped wakeup seq=${seq} type=${envelope.type}: no target conversationId resolved`,
        );
      }
      nonWakeupSincePersist += 1;
      recomputeAckedSeq();
      return;
    }

    await attemptWakeDelivery(seq, envelope, targetConvId, message, 0, inlineBurstAttempts);
  };

  const drainOfflineWakeupsFromSqlite = async (): Promise<void> => {
    if (wakeupStopped || sqliteDrainInFlight || !options.dbPath || !existsSync(options.dbPath)) return;
    sqliteDrainInFlight = true;
    try {
      const sqlite = await loadNodeSqlite();
      if (!sqlite || wakeupStopped) return;
      let maxSeq = 0;
      let rows: SqliteBusRow[] = [];
      const db = new sqlite.DatabaseSync(options.dbPath, { readOnly: true, timeout: 1000 });
      try {
        const head = db.prepare(`SELECT COALESCE(MAX(sequence), 0) AS max_seq FROM plexus_bus_events`).get() as
          | { max_seq?: number }
          | undefined;
        maxSeq = typeof head?.max_seq === "number" && Number.isFinite(head.max_seq) ? head.max_seq : 0;

        if (ackedSeq === undefined) {
          const savedSeq = options.cursorFilePath ? readWakeCursor(options.cursorFilePath) : undefined;
          if (savedSeq !== undefined) {
            ackedSeq = Math.min(savedSeq, maxSeq);
            streamSeq = ackedSeq;
            lastPersistedSeq = savedSeq <= maxSeq ? savedSeq : undefined;
            if (savedSeq > maxSeq) persistCursorIfAdvanced(true);
          } else {
            // Fresh install with no persisted cursor: start from current DB head so historical runs never spam.
            ackedSeq = maxSeq;
            streamSeq = maxSeq;
            persistCursorIfAdvanced(true);
            return;
          }
        } else if (maxSeq < ackedSeq) {
          resetForDatabaseEpoch(maxSeq);
          return;
        }

        if (maxSeq <= ackedSeq) return;
        rows = db
          .prepare(
            `SELECT sequence, scope_id, kind, sender_id, target_ids_json, payload_json, created_at
             FROM plexus_bus_events
             WHERE sequence > ? AND kind IN (${WAKEUP_EVENT_KINDS_SQL})
             ORDER BY sequence ASC
             LIMIT 100`,
          )
          .all(ackedSeq) as SqliteBusRow[];
      } finally {
        db.close();
      }

      for (const row of rows) {
        if (wakeupStopped) return;
        let payload: Record<string, unknown>;
        try {
          const parsed = JSON.parse(row.payload_json);
          payload = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
        } catch {
          continue;
        }
        let targetIds: string[] | undefined;
        if (row.target_ids_json) {
          try {
            const parsedTargets = JSON.parse(row.target_ids_json);
            if (Array.isArray(parsedTargets)) {
              targetIds = parsedTargets.filter((item): item is string => typeof item === "string");
            }
          } catch {
            // Ignore malformed target_ids_json.
          }
        }
        await dispatchBusEnvelope({
          sequence: row.sequence,
          createdAt: row.created_at,
          scope: row.scope_id,
          type: row.kind,
          ...(row.sender_id ? { senderId: row.sender_id } : {}),
          ...(targetIds ? { targetIds } : {}),
          payload,
        });
      }

      if (rows.length < 100 && maxSeq > (streamSeq ?? 0)) {
        streamSeq = maxSeq;
      }
      recomputeAckedSeq(true);
    } catch {
      // Read-only fallback is best-effort (e.g. DB initializing/busy); next poll will retry.
    } finally {
      sqliteDrainInFlight = false;
    }
  };

  const connectAndStreamWakeup = async () => {
    if (wakeupStopped) return;
    const daemon = options.getDaemonEndpoint?.();
    if (!daemon) {
      if (lastSseConnected !== false) {
        lastSseConnected = false;
        logSidecar("Daemon endpoint unavailable; polling offline SQLite fallback and waiting for daemon.");
      }
      await drainOfflineWakeupsFromSqlite();
      scheduleWakeupRetry();
      return;
    }

    const health = await fetchDaemonJson(daemon, "/api/health");
    const latestSeq =
      health && typeof health.latestSequence === "number" ? health.latestSequence : undefined;

    if (ackedSeq === undefined) {
      const savedSeq = options.cursorFilePath ? readWakeCursor(options.cursorFilePath) : undefined;
      if (savedSeq !== undefined) {
        ackedSeq = latestSeq !== undefined ? Math.min(savedSeq, latestSeq) : savedSeq;
        streamSeq = ackedSeq;
        if (latestSeq !== undefined && savedSeq > latestSeq) {
          persistCursorIfAdvanced(true);
        } else {
          lastPersistedSeq = savedSeq;
        }
      } else if (latestSeq !== undefined) {
        ackedSeq = latestSeq;
        streamSeq = latestSeq;
        persistCursorIfAdvanced(true);
      }
    } else if (latestSeq !== undefined && latestSeq < ackedSeq) {
      resetForDatabaseEpoch(latestSeq);
    }

    const controller = new AbortController();
    wakeupAbort = controller;

    let upstream: globalThis.Response;
    try {
      const afterSeq = ackedSeq ?? 0;
      upstream = await fetch(
        `${daemon.url.replace(/\/+$/, "")}/events?afterSeq=${encodeURIComponent(String(afterSeq))}`,
        {
          headers: {
            Authorization: `Bearer ${daemon.token}`,
            "X-Plexus-Client": "antigravity-sidecar",
          },
          signal: controller.signal,
        },
      );
    } catch {
      if (lastSseConnected !== false) {
        lastSseConnected = false;
        logSidecar(`Daemon SSE unreachable at ${daemon.url}; draining offline SQLite fallback and retrying.`);
      }
      await drainOfflineWakeupsFromSqlite();
      scheduleWakeupRetry();
      return;
    }

    if (!upstream.ok || !upstream.body) {
      try {
        await upstream.body?.cancel();
      } catch {}
      if (lastSseConnected !== false) {
        lastSseConnected = false;
        logSidecar(`Daemon SSE rejected with HTTP ${upstream.status}; retrying.`);
      }
      await drainOfflineWakeupsFromSqlite();
      scheduleWakeupRetry();
      return;
    }

    ackedSeq ??= 0;
    streamSeq ??= ackedSeq;
    retryDelayMs = 1000;
    if (lastSseConnected !== true) {
      lastSseConnected = true;
      logSidecar(`Connected daemon SSE at ${daemon.url} (afterSeq=${ackedSeq}).`);
    }
    // Register live Antigravity runtime bridge + credentials in daemon memory so Desktop-spawned
    // daemons without ANTIGRAVITY_* startup env can continue conversations in place seamlessly.
    void postDaemonJson(daemon, "/api/host/context", {
      harnessId: "antigravity",
      ...(activeConversationId ? { conversationId: activeConversationId } : {}),
      ...(activeProjectId ? { projectId: activeProjectId } : {}),
      sidecarUrl: `http://127.0.0.1:${boundPort}`,
      ...(uiToken ? { sidecarToken: uiToken } : {}),
      ...(env.ANTIGRAVITY_LS_ADDRESS?.trim()
        ? { lsAddress: env.ANTIGRAVITY_LS_ADDRESS.trim() }
        : {}),
      ...(env.ANTIGRAVITY_CSRF_TOKEN?.trim()
        ? { csrfToken: env.ANTIGRAVITY_CSRF_TOKEN.trim() }
        : {}),
      ...(env.ANTIGRAVITY_AGENTAPI_EXE?.trim()
        ? { agentApiExe: env.ANTIGRAVITY_AGENTAPI_EXE.trim() }
        : {}),
      ...(env.ANTIGRAVITY_APP_DATA_DIR?.trim()
        ? { appDataDir: env.ANTIGRAVITY_APP_DATA_DIR.trim() }
        : {}),
    }).catch(() => {});

    const pump = async () => {
      try {
        const reader = upstream.body?.getReader();
        if (!reader) return;
        const decoder = new TextDecoder();
        let buffer = "";
        while (!wakeupStopped && !controller.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split(/\r?\n\r?\n/);
          buffer = frames.pop() ?? "";
          for (const frame of frames) {
            const lines = frame.split(/\r?\n/);
            let evtName = "";
            const dataLines: string[] = [];
            for (const line of lines) {
              if (line.startsWith("event:")) evtName = line.slice(6).trim();
              else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
            }
            if (evtName === "bus" && dataLines.length > 0) {
              try {
                const envObj = JSON.parse(dataLines.join("\n")) as BusEventEnvelope;
                await dispatchBusEnvelope(envObj);
              } catch {
                // Ignore malformed SSE payload cleanly.
              }
            }
          }
        }
      } catch {
        // Ignore stream abort/close.
      } finally {
        recomputeAckedSeq(true);
        if (!wakeupStopped) {
          if (lastSseConnected !== false) {
            lastSseConnected = false;
            logSidecar(`Daemon SSE closed (ackedSeq=${ackedSeq ?? 0}); draining offline SQLite fallback.`);
          }
          await drainOfflineWakeupsFromSqlite();
          scheduleWakeupRetry();
        }
      }
    };

    void pump();
  };

  logSidecar(
    `Started pid=${process.pid} port=${boundPort} wakeup=${shouldEnableWakeup ? "on" : "off"} agentapi=${env.ANTIGRAVITY_AGENTAPI_EXE?.trim() ? "env" : "none"} cursor=${options.cursorFilePath ? "on" : "off"} dbFallback=${options.dbPath ? "on" : "off"}`,
  );

  if (shouldEnableWakeup) {
    if (options.getDaemonEndpoint?.()) {
      await connectAndStreamWakeup();
    } else {
      await drainOfflineWakeupsFromSqlite();
      scheduleWakeupRetry();
    }
  }

  return {
    url: `http://127.0.0.1:${boundPort}`,
    port: boundPort,
    stop: async () => {
      wakeupStopped = true;
      if (wakeupRetryTimer) clearTimeout(wakeupRetryTimer);
      if (failedWakeRetryTimer) clearTimeout(failedWakeRetryTimer);
      wakeupAbort?.abort();
      for (const ctrl of [...upstreamControllers]) ctrl.abort();
      for (const r of [...activeResponses]) {
        if (!r.writableEnded) r.end();
      }
      persistCursorIfAdvanced();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

export function resolvePluginBundleDir(): string {
  const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  return join(pkgRoot, "plugin");
}

export function loadAntigravityPluginManifest(pluginDir = resolvePluginBundleDir()) {
  return {
    plugin: JSON.parse(readFileSync(join(pluginDir, "plugin.json"), "utf8")) as Record<
      string,
      unknown
    >,
    mcpConfig: JSON.parse(readFileSync(join(pluginDir, "mcp_config.json"), "utf8")) as Record<
      string,
      unknown
    >,
    sidecar: JSON.parse(
      readFileSync(join(pluginDir, "sidecars", "plexus", "sidecar.json"), "utf8"),
    ) as Record<string, unknown>,
  };
}

export class AntigravityUiSurfacePlugin implements UiSurfacePlugin {
  readonly harnessId = "antigravity" as const;
  readonly surfaceType = "sidecar" as const;

  constructor(private readonly pluginDir = resolvePluginBundleDir()) {}

  describeManifest(): Record<string, unknown> {
    return loadAntigravityPluginManifest(this.pluginDir);
  }
}
