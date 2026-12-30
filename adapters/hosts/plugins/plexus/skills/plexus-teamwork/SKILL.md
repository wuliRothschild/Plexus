---
name: plexus-teamwork
description: Orchestrate open N-stage multi-role delivery pipelines with explicit verification gates, rework loop-backs, and optional specification tracking. Use when running gated engineering deliveries, multi-role review pipelines, or coordinating stages via `plexus_team` or `plexus team`.
---

# Plexus Teamwork

Run multi-role delivery initiatives across open N-stage pipelines (`StageSpec[]`) with independent verification gates, `loop_back` rework transitions, human or lead gate approvals, and Kanban or workflow delegation.

## Stage Pipeline & Gates

Default 6-stage preset

```text
Intake ──▶ Specification ──▶ Plan & Shard ──▶ Execution ──▶ Independent Verification ──▶ Delivery
```

Pass custom `stages: StageSpec[]` on `create_run` when the initiative needs a custom topology, configuring these fields per stage.

- `id`, optional `label`, and `description`
- `mode`: `"manual"`, `"workflow"`, `"kanban"`, or `"hybrid"`
- `roles`: open domain role identifiers (such as `"lead"`, `"architect"`, `"implementer"`, `"verifier"`)
- `validateSpec`: whether `advance_stage` runs specification completeness checks
- `loopBackTo`: allowed earlier stage IDs when verification requires rework via `loop_back`
- `requiresHumanApproval`: marks stages requiring `request_gate_approval` before advancing

`advance_stage` checks that every required gate on the active stage has recorded `passed: true` with independent verification evidence. Delegate parallel execution streams to Kanban (`delegate_kanban`) or Dynamic Workflows (`plexus_workflow`), and await async updates with `plexus_message` (`wait` / `read` / `respond_interaction`).

## Specification Adapters

Match `specProvider` to what the repository already uses so spec files are created only where appropriate.

| Mode | When to use | Behavior |
| --- | --- | --- |
| `openspec` | Repository already uses OpenSpec (`openspec/` exists) | Syncs `tasks.md` checkboxes and checks OpenSpec artifact completeness (`proposal.md`, `specs/`, `design.md`, `tasks.md`). |
| `markdown` | Plain Markdown checklists without OpenSpec | Tracks `.plexus/team-specs/<changeId>.md` checklists. |
| `none` | Spec-free direct delivery | Persists stages and gates solely in SQLite with no extra spec files. |

## Tool & CLI Reference

MCP (`plexus_team`, `plexus_message`)

```json
{
  "action": "create_run",
  "title": "<initiative-title>",
  "cwd": ".",
  "specProvider": "none",
  "stages": [
    { "id": "plan", "label": "Plan", "mode": "workflow", "roles": ["lead", "architect"] },
    { "id": "build", "label": "Build", "mode": "kanban", "roles": ["implementer"] },
    { "id": "verify", "label": "Verify", "mode": "workflow", "roles": ["verifier"], "loopBackTo": ["plan", "build"], "requiresHumanApproval": true }
  ]
}
{ "action": "assign_role", "teamRunId": "<teamRunId>", "name": "<member-name>", "role": "verifier" }
{ "action": "record_gate", "teamRunId": "<teamRunId>", "gateId": "<gateId>", "passed": true, "evidence": "<verification-command-and-result>" }
{ "action": "request_gate_approval", "teamRunId": "<teamRunId>", "gateId": "<gateId>", "prompt": "<approval-question>" }
{ "action": "advance_stage", "teamRunId": "<teamRunId>" }
{ "action": "loop_back", "teamRunId": "<teamRunId>", "targetStage": "build", "reason": "<rework-reason>" }
{ "action": "delegate_kanban", "teamRunId": "<teamRunId>", "name": "<board-name>" }
```

CLI (`plexus team`)

```bash
plexus team create --title "<initiative-title>" --cwd . --spec-provider none [--stages '<json>']
plexus team assign <teamRunId> --name <member-name> --role <role>
plexus team gate <teamRunId> --gate <gateId> --evidence "<verification-result>"
plexus team advance <teamRunId>
plexus team loop-back <teamRunId> --to <stageId> --reason "<rework-reason>"
```
