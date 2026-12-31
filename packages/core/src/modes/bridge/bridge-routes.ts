import type { BridgeTaskStatus } from "@plexus/protocol";
import type { PlexusDaemon } from "../../daemon/server.js";
import { BridgeError, type BridgeService } from "./bridge-service.js";
import { ExternalDispatchCapacityError } from "./external-dispatch.js";

function handleBridgeError(sendJson: (status: number, body: unknown) => void, err: unknown): void {
  if (err instanceof BridgeError) {
    sendJson(err.status, {
      ok: false,
      error: err.message,
      ...(err.code ? { code: err.code } : {}),
      ...(err.details ? { ...err.details, details: err.details } : {}),
    });
    return;
  }
  if (err instanceof ExternalDispatchCapacityError) {
    sendJson(err.status, {
      ok: false,
      error: err.message,
      code: err.code,
      ...err.details,
      details: err.details,
    });
    return;
  }
  const msg = err instanceof Error ? err.message : String(err);
  const status = /invalid|required|cannot/i.test(msg) ? 400 : 500;
  sendJson(status, { ok: false, error: msg });
}

function parseOptionalIntParam(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.floor(n) : undefined;
}

/**
 * Registers all `/api/bridge/*` HTTP routes cleanly onto `PlexusDaemon`.
 */
export function registerBridgeRoutes(daemon: PlexusDaemon, service: BridgeService): void {
  daemon.addRoute(async (ctx) => {
    if (!ctx.pathname.startsWith("/api/bridge")) return false;

    try {
      const requestCtx = daemon.resolveBridgeRequestContext(ctx.req, ctx.url);

      if (ctx.pathname === "/api/bridge/spawn" && ctx.method === "POST") {
        const releasePending = daemon.beginPendingWork();
        try {
          const body = await ctx.readJsonBody();
          const task = await service.spawn(body, requestCtx);
          ctx.sendJson(201, { ok: true, task });
          return true;
        } finally {
          releasePending();
        }
      }

      if (ctx.pathname === "/api/bridge/run" && ctx.method === "POST") {
        const releasePending = daemon.beginPendingWork();
        try {
          const body = await ctx.readJsonBody();
          const result = await service.run(body, requestCtx);
          ctx.sendJson(200, { ok: true, ...result });
          return true;
        } finally {
          releasePending();
        }
      }

      if (ctx.pathname === "/api/bridge/tasks" && ctx.method === "GET") {
        const caller = ctx.url.searchParams.get("caller") ?? undefined;
        const status = (ctx.url.searchParams.get("status") ?? undefined) as BridgeTaskStatus | undefined;
        const taskIdsParam = ctx.url.searchParams.get("taskIds");
        const taskIds = taskIdsParam
          ? taskIdsParam
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
        const activeOnlyParam = ctx.url.searchParams.get("activeOnly");
        const activeOnly = activeOnlyParam === "1" || activeOnlyParam === "true";
        const limitRaw = ctx.url.searchParams.get("limit");
        const parsedLimit = limitRaw !== null ? Number(limitRaw) : undefined;
        const limit =
          parsedLimit !== undefined && Number.isFinite(parsedLimit) && parsedLimit > 0
            ? Math.floor(parsedLimit)
            : 20;
        const summary = service.listTasksSummary(
          {
            ...(caller ? { caller } : {}),
            ...(status ? { status } : {}),
            ...(taskIds && taskIds.length > 0 ? { taskIds } : {}),
            ...(activeOnly ? { activeOnly: true } : {}),
            limit,
            truncatePreviews: true,
          },
          requestCtx,
        );
        ctx.sendJson(200, {
          ok: true,
          ...summary,
        });
        return true;
      }

      if (ctx.pathname === "/api/bridge/wait" && ctx.method === "POST") {
        const body = await ctx.readJsonBody();
        const result = await service.wait(body, requestCtx);
        ctx.sendJson(200, { ok: true, ...result });
        return true;
      }

      if (ctx.pathname === "/api/bridge/inbox" && ctx.method === "POST") {
        const body = await ctx.readJsonBody();
        const result = await service.inbox(body, requestCtx);
        ctx.sendJson(200, { ok: true, ...result });
        return true;
      }

      if (ctx.pathname === "/api/bridge/pending" && ctx.method === "GET") {
        const caller = ctx.url.searchParams.get("caller") ?? undefined;
        const maxLinesRaw = ctx.url.searchParams.get("maxLines");
        const maxLines = maxLinesRaw ? Number(maxLinesRaw) : 10;
        const summary = service.getPendingSummary(
          caller,
          Number.isFinite(maxLines) ? maxLines : 10,
          requestCtx,
        );
        ctx.sendJson(200, { ok: true, ...summary });
        return true;
      }

      if (ctx.pathname === "/api/bridge/ask" && ctx.method === "POST") {
        const body = await ctx.readJsonBody();
        const res = service.ask(body, requestCtx);
        ctx.sendJson(201, { ok: true, ...res });
        return true;
      }

      if (ctx.pathname === "/api/bridge/tell" && ctx.method === "POST") {
        const releasePending = daemon.beginPendingWork();
        try {
          const body = await ctx.readJsonBody();
          const res = await service.tell(body, requestCtx);
          ctx.sendJson(200, res);
          return true;
        } finally {
          releasePending();
        }
      }

      if (ctx.pathname === "/api/bridge/attach" && ctx.method === "POST") {
        const releasePending = daemon.beginPendingWork();
        try {
          const body = await ctx.readJsonBody();
          const result = await service.attach(body, requestCtx);
          ctx.sendJson(201, { ok: true, ...result });
          return true;
        } finally {
          releasePending();
        }
      }

      if (ctx.pathname === "/api/bridge/gc" && ctx.method === "POST") {
        const body = await ctx.readJsonBody<{ caller?: string; olderThanMs?: number; vacuum?: boolean }>();
        const res = service.gc(body, requestCtx);
        ctx.sendJson(200, { ok: true, ...res });
        return true;
      }

      const taskGetMatch = /^\/api\/bridge\/tasks\/([^/]+)$/.exec(ctx.pathname);
      if (taskGetMatch && ctx.method === "GET") {
        const ref = decodeURIComponent(taskGetMatch[1]!);
        const caller = ctx.url.searchParams.get("caller") ?? undefined;
        const view = ctx.url.searchParams.get("view") ?? undefined;
        const eventSeq = parseOptionalIntParam(ctx.url.searchParams.get("eventSeq"));
        const replyOffset = parseOptionalIntParam(ctx.url.searchParams.get("replyOffset"));
        const replyLimit = parseOptionalIntParam(ctx.url.searchParams.get("replyLimit"));
        if (
          view === "get" ||
          eventSeq !== undefined ||
          replyOffset !== undefined ||
          replyLimit !== undefined
        ) {
          const res = service.getTask(
            ref,
            {
              ...(caller ? { caller } : {}),
              ...(eventSeq !== undefined ? { eventSeq } : {}),
              ...(replyOffset !== undefined ? { replyOffset } : {}),
              ...(replyLimit !== undefined ? { replyLimit } : {}),
            },
            requestCtx,
          );
          ctx.sendJson(200, res);
          return true;
        }
        const task = service.resolveTask(ref, caller, requestCtx);
        if (!task) {
          ctx.sendJson(404, { ok: false, error: `Bridge task "${ref}" not found` });
          return true;
        }
        service.authorizeBridgeTaskAccess(task.taskId, requestCtx);
        ctx.sendJson(200, { ok: true, task });
        return true;
      }

      const taskHistoryMatch = /^\/api\/bridge\/tasks\/([^/]+)\/history$/.exec(ctx.pathname);
      if (taskHistoryMatch && ctx.method === "GET") {
        const ref = decodeURIComponent(taskHistoryMatch[1]!);
        const caller = ctx.url.searchParams.get("caller") ?? undefined;
        const beforeTurn = parseOptionalIntParam(ctx.url.searchParams.get("beforeTurn"));
        const limit = parseOptionalIntParam(ctx.url.searchParams.get("limit"));
        const res = service.getHistory(
          ref,
          {
            ...(caller ? { caller } : {}),
            ...(beforeTurn !== undefined ? { beforeTurn } : {}),
            ...(limit !== undefined ? { limit } : {}),
          },
          requestCtx,
        );
        ctx.sendJson(200, res);
        return true;
      }

      const taskResultMatch = /^\/api\/bridge\/tasks\/([^/]+)\/result$/.exec(ctx.pathname);
      if (taskResultMatch && ctx.method === "GET") {
        const ref = decodeURIComponent(taskResultMatch[1]!);
        const caller = ctx.url.searchParams.get("caller") ?? undefined;
        const task = service.resolveTask(ref, caller, requestCtx);
        if (!task) {
          ctx.sendJson(404, { ok: false, error: `Bridge task "${ref}" not found` });
          return true;
        }
        service.authorizeBridgeTaskAccess(task.taskId, requestCtx);
        ctx.sendJson(200, {
          ok: true,
          taskId: task.taskId,
          status: task.status,
          turnsCompleted: task.turnsCompleted,
          result: task.lastResult ?? "",
          ...(task.lastError ? { error: task.lastError } : {}),
          ...(task.worktreePath ? { worktreePath: task.worktreePath } : {}),
          ...(task.workspaceStatus ? { workspaceStatus: task.workspaceStatus } : {}),
          ...(task.filesChanged ? { filesChanged: task.filesChanged } : {}),
          ...(task.diffStat !== undefined ? { diffStat: task.diffStat } : {}),
        });
        return true;
      }

      const taskMergeMatch = /^\/api\/bridge\/tasks\/([^/]+)\/merge$/.exec(ctx.pathname);
      if (taskMergeMatch && ctx.method === "POST") {
        const ref = decodeURIComponent(taskMergeMatch[1]!);
        const body = await ctx.readJsonBody();
        const res = await service.merge(ref, body, requestCtx);
        ctx.sendJson(200, { ok: res.merge.ok, ...res });
        return true;
      }

      const taskSendMatch = /^\/api\/bridge\/tasks\/([^/]+)\/send$/.exec(ctx.pathname);
      if (taskSendMatch && ctx.method === "POST") {
        const releasePending = daemon.beginPendingWork();
        try {
          const ref = decodeURIComponent(taskSendMatch[1]!);
          const body = await ctx.readJsonBody();
          const res = await service.send(ref, body, requestCtx);
          ctx.sendJson(200, { ok: true, ...res });
          return true;
        } finally {
          releasePending();
        }
      }

      const taskSwitchAgentMatch = /^\/api\/bridge\/tasks\/([^/]+)\/switch-agent$/.exec(
        ctx.pathname,
      );
      if (taskSwitchAgentMatch && ctx.method === "POST") {
        const releasePending = daemon.beginPendingWork();
        try {
          const ref = decodeURIComponent(taskSwitchAgentMatch[1]!);
          const body = await ctx.readJsonBody();
          const res = await service.switchAgent(ref, body, requestCtx);
          ctx.sendJson(200, { ok: true, ...res });
          return true;
        } finally {
          releasePending();
        }
      }

      const taskStopMatch = /^\/api\/bridge\/tasks\/([^/]+)\/stop$/.exec(ctx.pathname);
      if (taskStopMatch && ctx.method === "POST") {
        const ref = decodeURIComponent(taskStopMatch[1]!);
        const body = await ctx.readJsonBody();
        const res = await service.stop(ref, body, requestCtx);
        ctx.sendJson(200, { ok: true, ...res });
        return true;
      }

      const taskDetachMatch = /^\/api\/bridge\/tasks\/([^/]+)\/detach$/.exec(ctx.pathname);
      if (taskDetachMatch && ctx.method === "POST") {
        const ref = decodeURIComponent(taskDetachMatch[1]!);
        const body = await ctx.readJsonBody();
        const res = await service.detach(ref, body, requestCtx);
        ctx.sendJson(200, res);
        return true;
      }

      const taskCancelMatch = /^\/api\/bridge\/tasks\/([^/]+)\/cancel$/.exec(ctx.pathname);
      if (taskCancelMatch && ctx.method === "POST") {
        const ref = decodeURIComponent(taskCancelMatch[1]!);
        const body = await ctx.readJsonBody<{ caller?: string }>();
        const res = await service.cancel(ref, body.caller, requestCtx);
        ctx.sendJson(200, { ok: true, ...res });
        return true;
      }

      const taskForkMatch = /^\/api\/bridge\/tasks\/([^/]+)\/fork$/.exec(ctx.pathname);
      if (taskForkMatch && ctx.method === "POST") {
        const releasePending = daemon.beginPendingWork();
        try {
          const ref = decodeURIComponent(taskForkMatch[1]!);
          const body = await ctx.readJsonBody();
          const res = await service.fork(ref, body, requestCtx);
          ctx.sendJson(201, { ok: true, ...res });
          return true;
        } finally {
          releasePending();
        }
      }

      const taskWakeMatch = /^\/api\/bridge\/tasks\/([^/]+)\/wake$/.exec(ctx.pathname);
      if (taskWakeMatch && ctx.method === "POST") {
        const releasePending = daemon.beginPendingWork();
        try {
          const ref = decodeURIComponent(taskWakeMatch[1]!);
          const body = await ctx.readJsonBody();
          const res = await service.wake(ref, body, requestCtx);
          ctx.sendJson(200, { ok: true, ...res });
          return true;
        } finally {
          releasePending();
        }
      }

      const replyMatch = /^\/api\/bridge\/questions\/([^/]+)\/reply$/.exec(ctx.pathname);
      if (replyMatch && ctx.method === "POST") {
        const releasePending = daemon.beginPendingWork();
        try {
          const qid = decodeURIComponent(replyMatch[1]!);
          const body = await ctx.readJsonBody<{
            answer?: string;
            answers?: Record<string, string[]>;
            cancel?: boolean;
            caller?: string;
          }>();
          const hasAnswers =
            body.answers && typeof body.answers === "object" && Object.keys(body.answers).length > 0;
          if (!body.cancel && !body.answer?.trim() && !hasAnswers) {
            ctx.sendJson(400, { ok: false, error: "answer or answers is required" });
            return true;
          }
          const res = await service.reply(
            qid,
            {
              ...(body.answer?.trim() ? { answer: body.answer.trim() } : {}),
              ...(hasAnswers ? { answers: body.answers } : {}),
              ...(body.cancel ? { cancel: true } : {}),
            },
            body.caller,
            requestCtx,
          );
          ctx.sendJson(200, res);
          return true;
        } finally {
          releasePending();
        }
      }

      const approveMatch = /^\/api\/bridge\/approvals\/([^/]+)\/(approve|deny)$/.exec(ctx.pathname);
      if (approveMatch && ctx.method === "POST") {
        const reqId = decodeURIComponent(approveMatch[1]!);
        const allow = approveMatch[2] === "approve";
        const body = await ctx.readJsonBody<{ caller?: string; reason?: string }>();
        const res = service.resolveApproval(reqId, allow, body, requestCtx);
        ctx.sendJson(200, res);
        return true;
      }

      return false;
    } catch (err) {
      handleBridgeError(ctx.sendJson, err);
      return true;
    }
  });
}
