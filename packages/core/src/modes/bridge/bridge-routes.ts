import type { BridgeTaskStatus } from "@plexus/protocol";
import type { PlexusDaemon } from "../../daemon/server.js";
import { BridgeError, type BridgeService } from "./bridge-service.js";

function handleBridgeError(sendJson: (status: number, body: unknown) => void, err: unknown): void {
  if (err instanceof BridgeError) {
    sendJson(err.status, { ok: false, error: err.message });
    return;
  }
  const msg = err instanceof Error ? err.message : String(err);
  const status = /invalid|required|cannot/i.test(msg) ? 400 : 500;
  sendJson(status, { ok: false, error: msg });
}

/**
 * Registers all `/api/bridge/*` HTTP routes cleanly onto `PlexusDaemon`.
 */
export function registerBridgeRoutes(daemon: PlexusDaemon, service: BridgeService): void {
  daemon.addRoute(async (ctx) => {
    if (!ctx.pathname.startsWith("/api/bridge")) return false;

    try {
      const authCaller = daemon.resolveAuthenticatedCaller(ctx.req, ctx.url);
      const requestCtx = {
        ...(authCaller.callerHost ? { callerHost: authCaller.callerHost } : {}),
        ...(authCaller.authenticatedTaskId
          ? { authenticatedTaskId: authCaller.authenticatedTaskId }
          : {}),
        ...(authCaller.authenticatedSessionId
          ? { authenticatedSessionId: authCaller.authenticatedSessionId }
          : {}),
        ...(authCaller.callerConflict ? { callerConflict: authCaller.callerConflict } : {}),
        ...(authCaller.isScopedToken ? { isScopedToken: true } : {}),
      };

      if (ctx.pathname === "/api/bridge/spawn" && ctx.method === "POST") {
        const body = await ctx.readJsonBody();
        const task = await service.spawn(body, requestCtx);
        ctx.sendJson(201, { ok: true, task });
        return true;
      }

      if (ctx.pathname === "/api/bridge/run" && ctx.method === "POST") {
        const body = await ctx.readJsonBody();
        const result = await service.run(body, requestCtx);
        ctx.sendJson(200, { ok: true, ...result });
        return true;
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
        const summary = service.listTasksSummary({
          ...(caller ? { caller } : {}),
          ...(status ? { status } : {}),
          ...(taskIds && taskIds.length > 0 ? { taskIds } : {}),
          ...(activeOnly ? { activeOnly: true } : {}),
          limit,
          truncatePreviews: true,
        });
        ctx.sendJson(200, {
          ok: true,
          ...summary,
        });
        return true;
      }

      if (ctx.pathname === "/api/bridge/wait" && ctx.method === "POST") {
        const body = await ctx.readJsonBody();
        const result = await service.wait(body);
        ctx.sendJson(200, { ok: true, ...result });
        return true;
      }

      if (ctx.pathname === "/api/bridge/inbox" && ctx.method === "POST") {
        const body = await ctx.readJsonBody();
        const result = await service.inbox(body);
        ctx.sendJson(200, { ok: true, ...result });
        return true;
      }

      if (ctx.pathname === "/api/bridge/pending" && ctx.method === "GET") {
        const caller = ctx.url.searchParams.get("caller") ?? "user";
        const maxLinesRaw = ctx.url.searchParams.get("maxLines");
        const maxLines = maxLinesRaw ? Number(maxLinesRaw) : 10;
        const summary = service.getPendingSummary(caller, Number.isFinite(maxLines) ? maxLines : 10);
        ctx.sendJson(200, { ok: true, ...summary });
        return true;
      }

      if (ctx.pathname === "/api/bridge/ask" && ctx.method === "POST") {
        const body = await ctx.readJsonBody();
        const res = service.ask(body);
        ctx.sendJson(201, { ok: true, ...res });
        return true;
      }

      if (ctx.pathname === "/api/bridge/tell" && ctx.method === "POST") {
        const body = await ctx.readJsonBody();
        const res = await service.tell(body);
        ctx.sendJson(200, res);
        return true;
      }

      if (ctx.pathname === "/api/bridge/gc" && ctx.method === "POST") {
        const body = await ctx.readJsonBody<{ caller?: string; olderThanMs?: number; vacuum?: boolean }>();
        const res = service.gc(body);
        ctx.sendJson(200, { ok: true, ...res });
        return true;
      }

      const taskGetMatch = /^\/api\/bridge\/tasks\/([^/]+)$/.exec(ctx.pathname);
      if (taskGetMatch && ctx.method === "GET") {
        const ref = decodeURIComponent(taskGetMatch[1]!);
        const caller = ctx.url.searchParams.get("caller") ?? undefined;
        const task = service.resolveTask(ref, caller);
        if (!task) {
          ctx.sendJson(404, { ok: false, error: `Bridge task "${ref}" not found` });
          return true;
        }
        ctx.sendJson(200, { ok: true, task });
        return true;
      }

      const taskResultMatch = /^\/api\/bridge\/tasks\/([^/]+)\/result$/.exec(ctx.pathname);
      if (taskResultMatch && ctx.method === "GET") {
        const ref = decodeURIComponent(taskResultMatch[1]!);
        const caller = ctx.url.searchParams.get("caller") ?? undefined;
        const task = service.resolveTask(ref, caller);
        if (!task) {
          ctx.sendJson(404, { ok: false, error: `Bridge task "${ref}" not found` });
          return true;
        }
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
        const res = await service.merge(ref, body);
        ctx.sendJson(200, { ok: res.merge.ok, ...res });
        return true;
      }

      const taskSendMatch = /^\/api\/bridge\/tasks\/([^/]+)\/send$/.exec(ctx.pathname);
      if (taskSendMatch && ctx.method === "POST") {
        const ref = decodeURIComponent(taskSendMatch[1]!);
        const body = await ctx.readJsonBody();
        const res = await service.send(ref, body, requestCtx);
        ctx.sendJson(200, { ok: true, ...res });
        return true;
      }

      const taskCancelMatch = /^\/api\/bridge\/tasks\/([^/]+)\/cancel$/.exec(ctx.pathname);
      if (taskCancelMatch && ctx.method === "POST") {
        const ref = decodeURIComponent(taskCancelMatch[1]!);
        const body = await ctx.readJsonBody<{ caller?: string }>();
        const res = await service.cancel(ref, body.caller);
        ctx.sendJson(200, { ok: true, ...res });
        return true;
      }

      const taskForkMatch = /^\/api\/bridge\/tasks\/([^/]+)\/fork$/.exec(ctx.pathname);
      if (taskForkMatch && ctx.method === "POST") {
        const ref = decodeURIComponent(taskForkMatch[1]!);
        const body = await ctx.readJsonBody();
        const res = await service.fork(ref, body, requestCtx);
        ctx.sendJson(201, { ok: true, ...res });
        return true;
      }

      const taskWakeMatch = /^\/api\/bridge\/tasks\/([^/]+)\/wake$/.exec(ctx.pathname);
      if (taskWakeMatch && ctx.method === "POST") {
        const ref = decodeURIComponent(taskWakeMatch[1]!);
        const body = await ctx.readJsonBody();
        const res = await service.wake(ref, body);
        ctx.sendJson(200, { ok: true, ...res });
        return true;
      }

      const replyMatch = /^\/api\/bridge\/questions\/([^/]+)\/reply$/.exec(ctx.pathname);
      if (replyMatch && ctx.method === "POST") {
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
        );
        ctx.sendJson(200, res);
        return true;
      }

      const approveMatch = /^\/api\/bridge\/approvals\/([^/]+)\/(approve|deny)$/.exec(ctx.pathname);
      if (approveMatch && ctx.method === "POST") {
        const reqId = decodeURIComponent(approveMatch[1]!);
        const allow = approveMatch[2] === "approve";
        const body = await ctx.readJsonBody<{ caller?: string; reason?: string }>();
        const res = service.resolveApproval(reqId, allow, body);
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
