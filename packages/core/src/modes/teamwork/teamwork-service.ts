import { randomUUID } from "node:crypto";
import {
  DEFAULT_TEAMWORK_STAGE_SPECS,
  StageSpecSchema,
  TeamRunSchema,
  type InteractionOption,
  type KanbanBoard,
  type SpecProviderKind,
  type SpecValidationResult,
  type StageGate,
  type StageLoopEvent,
  type StageSpec,
  type TeamMember,
  type TeamRun,
  type TeamworkStage,
} from "@plexus/protocol";
import type { PlexusDaemon } from "../../daemon/server.js";
import type { KanbanService } from "../kanban/kanban-service.js";
import type { LaunchWorkflowInput, WorkflowRunService } from "../workflow/run-service.js";
import { autoDetectSpecProvider, createSpecProvider } from "./spec-providers.js";

function sanitizeStageGateId(stageId: string, index: number, used: Set<string>): string {
  const slug = stageId.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  let candidate = slug ? `gate_${slug}` : `gate_stage_${index + 1}`;
  if (used.has(candidate)) {
    candidate = `${candidate}_${index + 1}`;
  }
  used.add(candidate);
  return candidate;
}

function defaultStageGates(stages: readonly StageSpec[] = DEFAULT_TEAMWORK_STAGE_SPECS): StageGate[] {
  const used = new Set<string>();
  return stages.map((stage, index) => ({
    id: sanitizeStageGateId(stage.id, index, used),
    stage: stage.id,
    description: `Complete ${stage.label ?? stage.id} verification gate`,
    passed: false,
    required: true,
  }));
}

interface RawTeamRunRow {
  team_run_id: string;
  title: string;
  cwd: string;
  stage: TeamworkStage;
  spec_provider: SpecProviderKind;
  spec_ref: string | null;
  gate_status_json: string;
  delegations_json: string;
  status: TeamRun["status"];
  created_at: number;
  updated_at: number;
}

interface RawTeamRoleRow {
  team_run_id: string;
  role: TeamMember["role"];
  actor_name: string;
  harness_id: string;
  model: string | null;
  session_id: string | null;
}

interface StoredTeamDelegations {
  linkedWorkflowRunIds?: string[];
  linkedBoardIds?: string[];
  rosterMeta?: TeamMember[];
  stages?: StageSpec[];
  loopHistory?: StageLoopEvent[];
}

function decodeTeamRun(row: RawTeamRunRow, roleRows: RawTeamRoleRow[]): TeamRun {
  const gates = JSON.parse(row.gate_status_json) as StageGate[];
  const delegations = JSON.parse(row.delegations_json) as StoredTeamDelegations;

  const roster: TeamMember[] =
    delegations.rosterMeta && delegations.rosterMeta.length > 0
      ? delegations.rosterMeta
      : roleRows.map((r, idx) => ({
          id: `${r.role}_${idx}`,
          name: r.actor_name,
          role: r.role,
          ...(r.model
            ? {
                target: {
                  harnessId: r.harness_id as NonNullable<TeamMember["target"]>["harnessId"],
                  providerId: r.model.split("/")[0] ?? "default",
                  modelId: r.model.split("/")[1] ?? r.model,
                },
              }
            : {}),
          ...(r.session_id ? { sessionId: r.session_id } : {}),
        }));

  return {
    id: row.team_run_id,
    title: row.title,
    cwd: row.cwd,
    stages:
      delegations.stages && delegations.stages.length > 0
        ? delegations.stages
        : DEFAULT_TEAMWORK_STAGE_SPECS,
    currentStage: row.stage,
    specProvider: row.spec_provider,
    ...(row.spec_ref ? { specChangeId: row.spec_ref } : {}),
    roster,
    gates,
    loopHistory: delegations.loopHistory ?? [],
    linkedWorkflowRunIds: delegations.linkedWorkflowRunIds ?? [],
    linkedBoardIds: delegations.linkedBoardIds ?? [],
    status: row.status,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/**
 * Coordinates open N-stage Teamwork pipelines with explicit verification gates,
 * `InteractionStore` gate approvals, configurable `loopBackTo` edges, open roles,
 * cross-mode delegation, and pluggable OpenSpec / Markdown / None spec providers.
 */
export class TeamworkService {
  constructor(private readonly daemon: PlexusDaemon) {
    this.daemon.interactions.onResolved((req, decision, responderId) => {
      if (req.sourceKind !== "teamwork_gate") return;
      const runId = req.scope.startsWith("team:") ? req.scope.slice(5) : undefined;
      if (!runId) return;
      const run = this.getRun(runId);
      if (!run) return;
      const gate = run.gates.find((g) => g.interactionId === req.interactionId);
      if (!gate) return;

      const selectedVal = decision.value ?? decision.optionId ?? "";
      const note = decision.reason?.trim() || decision.text?.trim();
      if (decision.outcome === "cancelled" || selectedVal === "reject") {
        this.recordGate(runId, gate.id, {
          passed: false,
          verifierSessionId: responderId,
          evidence: note ?? "Rejected in review gate",
        });
        return;
      }

      if (selectedVal.startsWith("loop_back:")) {
        const targetStage = selectedVal.slice("loop_back:".length);
        this.recordGate(runId, gate.id, {
          passed: false,
          verifierSessionId: responderId,
          evidence: note ?? `Looped back to ${targetStage}`,
        });
        if (targetStage) {
          this.loopBack(runId, targetStage, { reason: note });
        }
        return;
      }

      this.recordGate(runId, gate.id, {
        passed: true,
        verifierSessionId: responderId,
        ...(note ? { evidence: note } : {}),
      });
    });
  }

  async createRun(input: {
    id?: string;
    title: string;
    cwd: string;
    stages?: StageSpec[];
    initialStage?: TeamworkStage;
    specProvider?: SpecProviderKind;
    specChangeId?: string;
    roster?: TeamMember[];
    gates?: StageGate[];
  }): Promise<TeamRun> {
    const id = input.id ?? `team_${randomUUID()}`;
    const provider = input.specProvider
      ? createSpecProvider(input.specProvider)
      : await autoDetectSpecProvider(input.cwd);

    const rawStages =
      input.stages && input.stages.length > 0
        ? input.stages.map((s) => StageSpecSchema.parse(s))
        : DEFAULT_TEAMWORK_STAGE_SPECS;
    const initialStage = input.initialStage ?? rawStages[0]!.id;
    const gates = input.gates ?? defaultStageGates(rawStages);
    const roster = input.roster ?? [];
    const now = Date.now();

    const validated = TeamRunSchema.parse({
      id,
      title: input.title,
      cwd: input.cwd,
      stages: rawStages,
      currentStage: initialStage,
      specProvider: provider.kind,
      ...(input.specChangeId ? { specChangeId: input.specChangeId } : {}),
      roster,
      gates,
      loopHistory: [],
      linkedWorkflowRunIds: [],
      linkedBoardIds: [],
      status: "active",
      createdAt: now,
      updatedAt: now,
    });

    this.daemon.db.transaction(() => {
      this.daemon.db.run(
        `INSERT INTO plexus_team_runs (
          team_run_id, title, cwd, stage, spec_provider, spec_ref,
          gate_status_json, delegations_json, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
        validated.id,
        validated.title,
        validated.cwd,
        validated.currentStage,
        validated.specProvider,
        validated.specChangeId ?? null,
        JSON.stringify(validated.gates),
        JSON.stringify({
          linkedWorkflowRunIds: [],
          linkedBoardIds: [],
          rosterMeta: validated.roster,
          stages: validated.stages,
          loopHistory: [],
        }),
        validated.createdAt,
        validated.updatedAt,
      );
      for (const member of validated.roster) {
        this.insertRoleRow(validated.id, member);
      }
    });

    const created = this.getRun(validated.id)!;
    this.daemon.bus.publish({
      scope: `team:${validated.id}`,
      type: "team.run_created",
      payload: { teamRun: created },
    });
    return created;
  }

  getRun(teamRunId: string): TeamRun | undefined {
    const row = this.daemon.db
      .prepare(`SELECT * FROM plexus_team_runs WHERE team_run_id = ?`)
      .get(teamRunId) as RawTeamRunRow | undefined;
    if (!row) return undefined;
    const roleRows = this.daemon.db
      .prepare(`SELECT * FROM plexus_team_roles WHERE team_run_id = ? ORDER BY id ASC`)
      .all(teamRunId) as unknown as RawTeamRoleRow[];
    return decodeTeamRun(row, roleRows);
  }

  listRuns(): TeamRun[] {
    const rows = this.daemon.db
      .prepare(`SELECT * FROM plexus_team_runs ORDER BY updated_at DESC`)
      .all() as unknown as RawTeamRunRow[];
    return rows.map((row) => {
      const roles = this.daemon.db
        .prepare(`SELECT * FROM plexus_team_roles WHERE team_run_id = ? ORDER BY id ASC`)
        .all(row.team_run_id) as unknown as RawTeamRoleRow[];
      return decodeTeamRun(row, roles);
    });
  }

  renameRun(teamRunId: string, title: string): TeamRun {
    const trimmed = title.trim();
    if (!trimmed) {
      throw new Error("Team run title cannot be empty");
    }
    const existing = this.getRun(teamRunId);
    if (!existing) throw new Error(`Unknown team run "${teamRunId}"`);
    this.daemon.db.run(
      `UPDATE plexus_team_runs SET title = ?, updated_at = ? WHERE team_run_id = ?`,
      trimmed,
      Date.now(),
      teamRunId,
    );
    const updated = this.getRun(teamRunId)!;
    this.daemon.bus.publish({
      scope: `team:${teamRunId}`,
      type: "team.run_updated",
      payload: { teamRunId, teamRun: updated },
    });
    return updated;
  }

  deleteRun(teamRunId: string): boolean {
    const existing = this.getRun(teamRunId);
    if (!existing) return false;
    const deleted = this.daemon.db.transaction(() => {
      this.daemon.db.run(`DELETE FROM plexus_team_roles WHERE team_run_id = ?`, teamRunId);
      const { changes } = this.daemon.db.run(
        `DELETE FROM plexus_team_runs WHERE team_run_id = ?`,
        teamRunId,
      );
      return Number(changes) > 0;
    });
    if (!deleted) return false;
    if (this.daemon.db.isOpen) {
      for (const item of this.daemon.interactions.list({
        scope: `team:${teamRunId}`,
        statuses: ["pending", "escalated"],
      })) {
        this.daemon.interactions.cancel(item.interactionId, "Team run deleted");
      }
    }
    this.daemon.bus.publish({
      scope: "global",
      type: "team.run_deleted",
      payload: { teamRunId },
    });
    return true;
  }

  assignRole(teamRunId: string, member: TeamMember): TeamRun {
    return this.daemon.db.transaction(() => {
      const run = this.getRun(teamRunId);
      if (!run) throw new Error(`Unknown team run "${teamRunId}"`);
      const nextRoster = [...run.roster.filter((m) => m.id !== member.id), member];
      this.insertRoleRow(teamRunId, member);
      this.updateDelegations(teamRunId, run, { rosterMeta: nextRoster });
      const updated = this.getRun(teamRunId)!;
      this.daemon.bus.publish({
        scope: `team:${teamRunId}`,
        type: "team.role_assigned",
        payload: { teamRunId, member, teamRun: updated },
      });
      return updated;
    });
  }

  recordGate(
    teamRunId: string,
    gateId: string,
    update: { passed: boolean; verifierSessionId?: string; evidence?: string },
  ): TeamRun {
    return this.daemon.db.transaction(() => {
      const run = this.getRun(teamRunId);
      if (!run) throw new Error(`Unknown team run "${teamRunId}"`);
      let found = false;
      const nextGates = run.gates.map((gate) => {
        if (gate.id !== gateId) return gate;
        found = true;
        return {
          ...gate,
          passed: update.passed,
          ...(update.verifierSessionId ? { verifierSessionId: update.verifierSessionId } : {}),
          ...(update.evidence ? { evidence: update.evidence } : {}),
          checkedAt: Date.now(),
        };
      });
      if (!found) throw new Error(`Gate "${gateId}" not found on team run "${teamRunId}"`);

      this.daemon.db.run(
        `UPDATE plexus_team_runs SET gate_status_json = ?, updated_at = ? WHERE team_run_id = ?`,
        JSON.stringify(nextGates),
        Date.now(),
        teamRunId,
      );
      const updated = this.getRun(teamRunId)!;
      this.daemon.bus.publish({
        scope: `team:${teamRunId}`,
        type: "team.gate_updated",
        payload: { teamRunId, gateId, passed: update.passed, teamRun: updated },
      });
      return updated;
    });
  }

  requestGateApproval(
    teamRunId: string,
    gateId: string,
    opts?: {
      requesterSessionId?: string;
      parentSessionId?: string;
      prompt?: string;
      context?: string;
    },
  ) {
    return this.daemon.db.transaction(() => {
      const run = this.getRun(teamRunId);
      if (!run) throw new Error(`Unknown team run "${teamRunId}"`);
      const gate = run.gates.find((g) => g.id === gateId);
      if (!gate) throw new Error(`Gate "${gateId}" not found on team run "${teamRunId}"`);
      const stages = run.stages && run.stages.length > 0 ? run.stages : DEFAULT_TEAMWORK_STAGE_SPECS;
      const stageSpec = stages.find((s) => s.id === gate.stage);

      const options: InteractionOption[] = [
        {
          value: "approve",
          optionId: "approve",
          label: "通过闸口 / Approve gate",
          kind: "allow_once",
          description: gate.description,
        },
        {
          value: "reject",
          optionId: "reject",
          label: "驳回并阻塞 / Reject gate",
          kind: "reject_once",
          requireReason: true,
        },
        ...(stageSpec?.loopBackTo ?? []).map((target) => ({
          value: `loop_back:${target}`,
          optionId: `loop_back:${target}`,
          label: `退回阶段 ${target} / Loop back to ${target}`,
          description: `Return pipeline from "${gate.stage}" to "${target}"`,
          requireReason: true,
        })),
      ];

      const raised = this.daemon.interactions.raise({
        scope: `team:${teamRunId}`,
        sourceKind: "teamwork_gate",
        sessionId: opts?.requesterSessionId ?? `team:${teamRunId}`,
        ...(opts?.parentSessionId ? { parentSessionId: opts.parentSessionId } : {}),
        actorName: gate.stage,
        title: `Gate ${gate.stage}: ${gate.description}`,
        prompt:
          opts?.prompt ??
          `Approve stage gate "${gate.id}" for "${run.title}" (${gate.stage}) or request revision.`,
        ...(opts?.context ? { context: opts.context } : {}),
        options,
        initialStatus: opts?.parentSessionId ? "pending" : "escalated",
      });

      const nextGates = run.gates.map((g) =>
        g.id === gateId ? { ...g, interactionId: raised.record.interactionId } : g,
      );
      this.daemon.db.run(
        `UPDATE plexus_team_runs SET gate_status_json = ?, updated_at = ? WHERE team_run_id = ?`,
        JSON.stringify(nextGates),
        Date.now(),
        teamRunId,
      );
      const updated = this.getRun(teamRunId)!;
      this.daemon.bus.publish({
        scope: `team:${teamRunId}`,
        type: "team.gate_updated",
        payload: { teamRunId, gateId, interactionId: raised.record.interactionId, teamRun: updated },
      });
      return { teamRun: updated, interaction: raised.record, waitForDecision: raised.waitForDecision };
    });
  }

  async validateSpecGate(teamRunId: string): Promise<SpecValidationResult> {
    const run = this.getRun(teamRunId);
    if (!run) throw new Error(`Unknown team run "${teamRunId}"`);
    const provider = createSpecProvider(run.specProvider);
    return provider.validateGate(run.cwd, run.specChangeId);
  }

  async advanceStage(teamRunId: string): Promise<TeamRun> {
    const run = this.getRun(teamRunId);
    if (!run) throw new Error(`Unknown team run "${teamRunId}"`);
    if (run.status === "completed") return run;

    const currentGates = run.gates.filter(
      (g) => g.stage === run.currentStage && g.required !== false,
    );
    const failedGates = currentGates.filter((g) => !g.passed);
    if (failedGates.length > 0) {
      throw new Error(
        `Cannot leave stage "${run.currentStage}": unpassed gate(s) ${failedGates.map((g) => g.id).join(", ")}`,
      );
    }

    const stages = run.stages && run.stages.length > 0 ? run.stages : DEFAULT_TEAMWORK_STAGE_SPECS;
    const idx = stages.findIndex((s) => s.id === run.currentStage);
    if (idx < 0) {
      throw new Error(`Current stage "${run.currentStage}" not found in run stages`);
    }
    const currentSpec = stages[idx]!;
    const shouldValidateSpec =
      run.specProvider !== "none" &&
      (currentSpec.validateSpec ??
        (run.currentStage === "Specification" || run.currentStage === "Independent Verification"));
    if (shouldValidateSpec) {
      const specRes = await this.validateSpecGate(teamRunId);
      if (!specRes.ok) {
        throw new Error(`Spec validation failed (${specRes.provider}): ${specRes.issues.join("; ")}`);
      }
    }

    const isFinal = idx === stages.length - 1;
    const nextStage: TeamworkStage = isFinal ? run.currentStage : stages[idx + 1]!.id;
    const nextStatus: TeamRun["status"] = isFinal ? "completed" : "active";

    this.daemon.db.run(
      `UPDATE plexus_team_runs SET stage = ?, status = ?, updated_at = ? WHERE team_run_id = ?`,
      nextStage,
      nextStatus,
      Date.now(),
      teamRunId,
    );

    const updated = this.getRun(teamRunId)!;
    this.daemon.bus.publish({
      scope: `team:${teamRunId}`,
      type: "team.stage_changed",
      payload: { teamRunId, from: run.currentStage, to: nextStage, status: nextStatus, teamRun: updated },
    });
    return updated;
  }

  loopBack(
    teamRunId: string,
    targetStage: TeamworkStage,
    opts?: { reason?: string; resetIntermediateGates?: boolean },
  ): TeamRun {
    return this.daemon.db.transaction(() => {
      const run = this.getRun(teamRunId);
      if (!run) throw new Error(`Unknown team run "${teamRunId}"`);
      const stages = run.stages && run.stages.length > 0 ? run.stages : DEFAULT_TEAMWORK_STAGE_SPECS;
      const currentIdx = stages.findIndex((s) => s.id === run.currentStage);
      const targetIdx = stages.findIndex((s) => s.id === targetStage);
      if (currentIdx < 0 || targetIdx < 0) {
        throw new Error(`Stage "${targetStage}" not found on team run "${teamRunId}"`);
      }
      const currentSpec = stages[currentIdx]!;
      if (!currentSpec.loopBackTo.includes(targetStage)) {
        throw new Error(
          `Stage "${run.currentStage}" does not allow loopBackTo "${targetStage}"`,
        );
      }

      const stageWindow = new Set(
        stages
          .slice(Math.min(targetIdx, currentIdx), Math.max(targetIdx, currentIdx) + 1)
          .map((s) => s.id),
      );
      const resetGates = opts?.resetIntermediateGates !== false;
      const nextGates = resetGates
        ? run.gates.map((gate) =>
            stageWindow.has(gate.stage)
              ? { ...gate, passed: false, checkedAt: Date.now() }
              : gate,
          )
        : run.gates;

      const loopEvent: StageLoopEvent = {
        from: run.currentStage,
        to: targetStage,
        ...(opts?.reason ? { reason: opts.reason } : {}),
        at: Date.now(),
      };
      const nextHistory = [...(run.loopHistory ?? []), loopEvent];

      this.daemon.db.run(
        `UPDATE plexus_team_runs SET stage = ?, status = 'active', gate_status_json = ?, updated_at = ? WHERE team_run_id = ?`,
        targetStage,
        JSON.stringify(nextGates),
        Date.now(),
        teamRunId,
      );
      this.updateDelegations(teamRunId, run, { loopHistory: nextHistory });

      const updated = this.getRun(teamRunId)!;
      this.daemon.bus.publish({
        scope: `team:${teamRunId}`,
        type: "team.stage_looped_back",
        payload: { teamRunId, ...loopEvent, teamRun: updated },
      });
      this.daemon.bus.publish({
        scope: `team:${teamRunId}`,
        type: "team.stage_changed",
        payload: {
          teamRunId,
          from: run.currentStage,
          to: targetStage,
          status: updated.status,
          teamRun: updated,
        },
      });
      return updated;
    });
  }

  async delegateWorkflow(
    teamRunId: string,
    workflowService: WorkflowRunService,
    input: Omit<LaunchWorkflowInput, "parentSessionId"> & { confirmed: boolean },
  ): Promise<{ teamRun: TeamRun; workflowRunId: string }> {
    const run = this.getRun(teamRunId);
    if (!run) throw new Error(`Unknown team run "${teamRunId}"`);
    const handle = await workflowService.launch({
      ...input,
      parentSessionId: teamRunId,
      cwd: input.cwd || run.cwd,
    });
    const nextLinks = [...run.linkedWorkflowRunIds, handle.runId];
    this.updateDelegations(teamRunId, run, { linkedWorkflowRunIds: nextLinks });
    const updated = this.getRun(teamRunId)!;
    this.daemon.bus.publish({
      scope: `team:${teamRunId}`,
      type: "team.workflow_delegated",
      payload: { teamRunId, workflowRunId: handle.runId, teamRun: updated },
    });
    return { teamRun: updated, workflowRunId: handle.runId };
  }

  delegateKanban(
    teamRunId: string,
    kanbanService: KanbanService,
    input: { name: string; readOnlyCoordinator?: boolean },
  ): { teamRun: TeamRun; board: KanbanBoard } {
    const run = this.getRun(teamRunId);
    if (!run) throw new Error(`Unknown team run "${teamRunId}"`);
    const board = kanbanService.createBoard({
      name: input.name,
      cwd: run.cwd,
      policy: { readOnlyCoordinator: input.readOnlyCoordinator ?? false },
    });
    const nextBoards = [...run.linkedBoardIds, board.id];
    this.updateDelegations(teamRunId, run, { linkedBoardIds: nextBoards });
    const updated = this.getRun(teamRunId)!;
    this.daemon.bus.publish({
      scope: `team:${teamRunId}`,
      type: "team.kanban_delegated",
      payload: { teamRunId, boardId: board.id, teamRun: updated },
    });
    return { teamRun: updated, board };
  }

  registerRoutes(
    daemon: PlexusDaemon,
    deps?: { workflows?: WorkflowRunService; kanban?: KanbanService },
  ): void {
    daemon.addRoute(async (ctx) => {
      if (ctx.pathname === "/api/teamwork/runs" && ctx.method === "GET") {
        ctx.sendJson(200, { runs: this.listRuns() });
        return true;
      }
      if (ctx.pathname === "/api/teamwork/runs" && ctx.method === "POST") {
        const body = await ctx.readJsonBody<Parameters<TeamworkService["createRun"]>[0]>();
        ctx.sendJson(201, { run: await this.createRun(body) });
        return true;
      }
      const getMatch = /^\/api\/teamwork\/runs\/([^/]+)$/.exec(ctx.pathname);
      if (getMatch && ctx.method === "GET") {
        const id = decodeURIComponent(getMatch[1]!);
        const run = this.getRun(id);
        if (!run) {
          ctx.sendJson(404, { error: `Team run "${id}" not found` });
          return true;
        }
        ctx.sendJson(200, { run });
        return true;
      }
      if (getMatch && ctx.method === "PATCH") {
        const id = decodeURIComponent(getMatch[1]!);
        try {
          const body = await ctx.readJsonBody<{ title?: string; name?: string }>();
          const nextTitle = (body.title ?? body.name ?? "").trim();
          const run = this.renameRun(id, nextTitle);
          ctx.sendJson(200, { ok: true, run });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const status = message.startsWith("Unknown team run") ? 404 : 400;
          ctx.sendJson(status, { ok: false, error: message });
        }
        return true;
      }
      if (getMatch && ctx.method === "DELETE") {
        const id = decodeURIComponent(getMatch[1]!);
        const deleted = this.deleteRun(id);
        if (!deleted) {
          ctx.sendJson(404, { ok: false, error: `Team run "${id}" not found` });
          return true;
        }
        ctx.sendJson(200, { ok: true, deleted: true, teamRunId: id });
        return true;
      }
      const roleMatch = /^\/api\/teamwork\/runs\/([^/]+)\/roles$/.exec(ctx.pathname);
      if (roleMatch && ctx.method === "POST") {
        const id = decodeURIComponent(roleMatch[1]!);
        const body = await ctx.readJsonBody<TeamMember>();
        ctx.sendJson(200, { run: this.assignRole(id, body) });
        return true;
      }
      const gateReqMatch = /^\/api\/teamwork\/runs\/([^/]+)\/gates\/request-approval$/.exec(
        ctx.pathname,
      );
      if (gateReqMatch && ctx.method === "POST") {
        const id = decodeURIComponent(gateReqMatch[1]!);
        const body = await ctx.readJsonBody<{
          gateId: string;
          requesterSessionId?: string;
          parentSessionId?: string;
          prompt?: string;
          context?: string;
        }>();
        const res = this.requestGateApproval(id, body.gateId, body);
        ctx.sendJson(201, { teamRun: res.teamRun, interaction: res.interaction });
        return true;
      }
      const gateMatch = /^\/api\/teamwork\/runs\/([^/]+)\/gates$/.exec(ctx.pathname);
      if (gateMatch && ctx.method === "POST") {
        const id = decodeURIComponent(gateMatch[1]!);
        const body = await ctx.readJsonBody<{
          gateId: string;
          passed: boolean;
          verifierSessionId?: string;
          evidence?: string;
        }>();
        ctx.sendJson(200, { run: this.recordGate(id, body.gateId, body) });
        return true;
      }
      const advMatch = /^\/api\/teamwork\/runs\/([^/]+)\/advance$/.exec(ctx.pathname);
      if (advMatch && ctx.method === "POST") {
        const id = decodeURIComponent(advMatch[1]!);
        ctx.sendJson(200, { run: await this.advanceStage(id) });
        return true;
      }
      const loopMatch = /^\/api\/teamwork\/runs\/([^/]+)\/loop-back$/.exec(ctx.pathname);
      if (loopMatch && ctx.method === "POST") {
        const id = decodeURIComponent(loopMatch[1]!);
        const body = await ctx.readJsonBody<{
          targetStage: string;
          reason?: string;
          resetIntermediateGates?: boolean;
        }>();
        ctx.sendJson(200, {
          run: this.loopBack(id, body.targetStage, {
            reason: body.reason,
            resetIntermediateGates: body.resetIntermediateGates,
          }),
        });
        return true;
      }
      const delKanbanMatch = /^\/api\/teamwork\/runs\/([^/]+)\/delegate\/kanban$/.exec(ctx.pathname);
      if (delKanbanMatch && ctx.method === "POST" && deps?.kanban) {
        const id = decodeURIComponent(delKanbanMatch[1]!);
        const body = await ctx.readJsonBody<{ name: string; readOnlyCoordinator?: boolean }>();
        ctx.sendJson(201, this.delegateKanban(id, deps.kanban, body));
        return true;
      }
      const delWfMatch = /^\/api\/teamwork\/runs\/([^/]+)\/delegate\/workflow$/.exec(ctx.pathname);
      if (delWfMatch && ctx.method === "POST" && deps?.workflows) {
        const id = decodeURIComponent(delWfMatch[1]!);
        const body = await ctx.readJsonBody<Omit<LaunchWorkflowInput, "parentSessionId">>();
        ctx.sendJson(202, await this.delegateWorkflow(id, deps.workflows, body));
        return true;
      }
      return false;
    });
  }

  private insertRoleRow(teamRunId: string, member: TeamMember): void {
    this.daemon.db.run(
      `INSERT INTO plexus_team_roles (team_run_id, role, actor_name, harness_id, model, session_id)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(team_run_id, role, actor_name) DO UPDATE SET
         harness_id = excluded.harness_id,
         model = excluded.model,
         session_id = excluded.session_id`,
      teamRunId,
      member.role,
      member.name,
      member.target?.harnessId ??
        this.daemon.harnesses.getDefaultExternalHarness()?.id ??
        this.daemon.listAdapters()[0]?.harnessId ??
        "unassigned",
      member.target ? `${member.target.providerId}/${member.target.modelId}` : null,
      member.sessionId ?? null,
    );
  }

  private updateDelegations(
    teamRunId: string,
    run: TeamRun,
    patch: Partial<StoredTeamDelegations>,
  ): void {
    const payload: StoredTeamDelegations = {
      linkedWorkflowRunIds: patch.linkedWorkflowRunIds ?? run.linkedWorkflowRunIds,
      linkedBoardIds: patch.linkedBoardIds ?? run.linkedBoardIds,
      rosterMeta: patch.rosterMeta ?? run.roster,
      stages: patch.stages ?? run.stages ?? DEFAULT_TEAMWORK_STAGE_SPECS,
      loopHistory: patch.loopHistory ?? run.loopHistory ?? [],
    };
    this.daemon.db.run(
      `UPDATE plexus_team_runs SET delegations_json = ?, updated_at = ? WHERE team_run_id = ?`,
      JSON.stringify(payload),
      Date.now(),
      teamRunId,
    );
  }
}
