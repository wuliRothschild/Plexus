---
name: plexus-teamwork
description: "Orchestrate structured multi-role engineering delivery pipelines with explicit verification gates and optional OpenSpec integration. Use whenever the user mentions Teamwork, team collaboration, multi-role engineering, stage gates, verification gates, 大型项目团队协作, 多角色协作, 阶段门禁, or calls plexus_team / `plexus team` — works equally with OpenSpec, Markdown checklists, or spec-free mode (`none`)."
---

# Plexus Teamwork Delivery

Run multi-role engineering initiatives across open N-stage pipelines (`StageSpec[]`) with independent verification gates, configurable `loopBackTo` rework transitions, unified `Needs You` human/lead gate approvals, and cross-harness role delegation.

## 1. Open N-Stage Pipeline Model

The default 6-stage preset flows as:

```text
Intake ──▶ Specification ──▶ Plan & Shard ──▶ Execution ──▶ Independent Verification ──▶ Delivery
```

You can also supply custom `stages: StageSpec[]` on `create_run` for arbitrary pipelines:
- `id` & optional `label` / `description`
- `mode`: `"manual" | "workflow" | "kanban" | "hybrid"`
- `roles`: open domain role strings (for example `"lead"`, `"architect"`, `"implementer"`, `"verifier"`, `"clinical-reviewer"`, etc.)
- `validateSpec`: whether `advance_stage` runs spec-provider completeness checks on this stage
- `loopBackTo`: allowed earlier stage IDs when verification/review requires rework via `loop_back`
- `requiresHumanApproval`: marks stages requiring explicit `request_gate_approval` / human confirmation

Every `advance_stage` check enforces all required verification gates recorded on the active stage (`passed: true` with independent `verifier` evidence).

## 2. Choosing Specification Mode (`specProvider`)

Select the specification adapter matching the repository — never force OpenSpec where it is absent:

| Mode | When to use | Behavior |
| --- | --- | --- |
| `openspec` | Repo already uses OpenSpec (`openspec/` exists) | Syncs `tasks.md` checkboxes and checks OpenSpec artifact completeness (`proposal.md`, `specs/`, `design.md`, `tasks.md`). |
| `markdown` | Plain docs without OpenSpec | Tracks `.plexus/team-specs/<changeId>.md` checklists cleanly. |
| `none` | Spec-free direct execution | Runs stages and gates purely in SQLite with **zero** OpenSpec files or UI chrome. |

## 3. Concrete Role, Gate, Loop-Back & Delegation Calls

### MCP (`plexus_team`, `plexus_message`)

Initialize an open N-stage or default team run:
```json
{
  "action": "create_run",
  "title": "Refactor Streaming Router",
  "cwd": ".",
  "specProvider": "none",
  "stages": [
    { "id": "plan", "label": "Plan", "mode": "workflow", "roles": ["lead", "architect"] },
    { "id": "build", "label": "Build", "mode": "kanban", "roles": ["implementer"] },
    { "id": "verify", "label": "Verify", "mode": "workflow", "roles": ["verifier"], "loopBackTo": ["plan", "build"], "requiresHumanApproval": true }
  ]
}
```

Assign open roles (respecting Model-to-Runtime Sovereignty across configured Agent Harnesses):
```json
{ "action": "assign_role", "teamRunId": "<teamRunId>", "name": "Verifier", "role": "verifier" }
```

Record verification, request human/lead gate approval (`InteractionStore`), advance, or loop back:
```json
{ "action": "record_gate", "teamRunId": "<teamRunId>", "gateId": "gate_verify", "passed": true, "evidence": "pnpm test passed (105/105)" }
```
```json
{ "action": "request_gate_approval", "teamRunId": "<teamRunId>", "gateId": "gate_verify", "prompt": "Approve release candidate?", "requesterSessionId": "lead" }
```
```json
{ "action": "advance_stage", "teamRunId": "<teamRunId>" }
```
```json
{ "action": "loop_back", "teamRunId": "<teamRunId>", "targetStage": "build", "reason": "Integration regression in streaming router" }
```

Delegate sub-streams cleanly to Kanban sprints (`delegate_kanban`) or Dynamic Workflows (`plexus_workflow`), and await async feedback with `plexus_message` (`wait` / `read` / `respond_interaction`).

### CLI (`plexus team`)

```bash
plexus team create --title "Platform Hardening" --cwd . --spec-provider none [--stages '[...]']
plexus team assign <teamRunId> --name Lead --role lead
plexus team gate <teamRunId> --gate tests --evidence "all green"
plexus team advance <teamRunId>
plexus team loop-back <teamRunId> --to build --reason "Fix failing edge-case tests"
```
