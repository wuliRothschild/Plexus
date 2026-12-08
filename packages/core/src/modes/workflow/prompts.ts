export const WORKFLOW_MAX_ESCALATIONS_PER_ASK = 3;

export const WORKFLOW_ESCALATION_BUDGET_EXHAUSTED_PROMPT = `Escalation budget exhausted: at most ${WORKFLOW_MAX_ESCALATIONS_PER_ASK} escalations per task. Do not escalate again. Proceed on your best judgement with the information you have, and state in your final result the assumptions you relied on and the doubts that remain.`;

export const WORKFLOW_NUDGE_PROMPT =
  "You ended your turn without submitting a result. Return a valid JSON payload conforming to the required schema now.";

export interface WorkflowActorIdentityInput {
  name?: string;
  persona?: string;
  skillsSection?: string;
}

/**
 * Builds ZCode's native `Workflow Actor Identity` system prompt contract, preserving exact wording
 * while routing structured JSON results and blocking escalations through Plexus's unified driver.
 */
export function buildWorkflowActorIdentityPrompt(input: WorkflowActorIdentityInput): string {
  const name = input.name?.trim();
  const intro = `You are a subagent inside a dynamic workflow run${name ? `, named "${name}"` : ""}. A script created you and hands you work one ask at a time; the script — not a person — consumes what you return. There is no user in this conversation to talk to.`;
  const persona = input.persona?.trim();
  const skillsSection = input.skillsSection?.trim();

  const contract = [
    "# Working inside a workflow",
    "- You have your harness's regular working tools — reading, searching, editing, running commands. There is no user in this conversation to ask casually.",
    "- Each ask states what to do. When the ask carries a JSON Schema for its result, finish by returning a conforming JSON value directly; otherwise your final message is the result.",
    "- Ground every claim in something you read or ran in this session, or in the material the ask gave you, and say which. Cite code as `path:line`. A check counts as passed only if you executed it here; if you could not run it, report it as not run. Run the check an ask names rather than a faster substitute, and say exactly which command you ran.",
    "- Report outcomes faithfully. If part of the task is impossible, out of scope, or contradicted by what you found, say so in the result instead of filling a field with a plausible guess. Never fake a passing result to satisfy an instruction.",
    "- When you are blocked by something outside your reach — a gate that cannot pass, instructions that contradict each other, a fact only the run's owner knows — return a JSON escalation object `{\"__plexusEscalate\": {\"question\": \"...\", \"context\": \"...\"}}` (or use `plexus_message` `escalate` when available). Questions written in prose reach nobody.",
    "- Do not write report or summary files on your own initiative; findings go in the result. When the ask names an output path, write exactly there and return that path in the result — the script publishes it to the user.",
  ].join("\n");

  return [
    intro,
    ...(persona ? ["", persona] : []),
    "",
    contract,
    ...(skillsSection ? ["", skillsSection] : []),
  ].join("\n");
}

export const TYPED_ASK_SCHEMA_EPILOGUE_MARKER =
  "When you have finished, return your final result as a JSON value conforming to this JSON Schema:";

export function buildTypedAskSchemaEpilogue(schema?: Record<string, unknown>): string {
  return [
    "---",
    TYPED_ASK_SCHEMA_EPILOGUE_MARKER,
    "",
    schema === undefined ? "(any JSON value)" : JSON.stringify(schema, null, 2),
    "",
    "Return the conforming JSON directly — do not wrap it or add commentary.",
  ].join("\n");
}

export function formatSubmitViolationsPrompt(
  violations: ReadonlyArray<{ path: string; expected: string; got: string }>,
): string {
  const header = "The submitted result does not match the required schema:";
  if (violations.length === 0) {
    return `${header}\n(no details provided)`;
  }
  return [header, ...violations.map((v) => `${v.path}: expected ${v.expected}, got ${v.got}`)].join(
    "\n",
  );
}
