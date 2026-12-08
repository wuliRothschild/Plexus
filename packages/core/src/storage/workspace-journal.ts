import {
  WORKFLOW_WORKSPACE_LIMITS,
  type WorkflowRunNodeResult,
  type WorkflowRunWorkspaceNodeError,
  type WorkflowRunWorkspaceNodeStatus,
  type WorkflowRunWorkspaceNodeSummary,
} from "@plexus/protocol";

export interface ParsedWorkspaceInput {
  op?: string;
  args?: unknown[];
  inputTruncated?: true;
}

/**
 * Truncates a UTF-8 string cleanly at code-point boundaries so the encoded byte length
 * never exceeds `maxBytes`.
 */
export function truncateUtf8Prefix(
  text: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  const budget = Math.max(0, Math.floor(maxBytes));
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= budget) {
    return { text, truncated: false };
  }
  let end = budget;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return {
    text: buf.subarray(0, end).toString("utf8"),
    truncated: true,
  };
}

export function parseWorkspaceInput(inputJson: string | null): ParsedWorkspaceInput {
  if (!inputJson) return {};
  try {
    const raw = JSON.parse(inputJson) as Record<string, unknown>;
    if (!raw || typeof raw !== "object") return {};
    const op =
      typeof raw.op === "string" && raw.op.length > 0
        ? raw.op.slice(0, WORKFLOW_WORKSPACE_LIMITS.maxOpLength)
        : undefined;
    const rawArgs = Array.isArray(raw.args) ? raw.args : undefined;
    const slicedArgs = rawArgs
      ? rawArgs.slice(0, WORKFLOW_WORKSPACE_LIMITS.maxArgs)
      : undefined;
    const truncated =
      raw.truncated === true ||
      (rawArgs !== undefined && rawArgs.length > WORKFLOW_WORKSPACE_LIMITS.maxArgs);
    return {
      ...(op ? { op } : {}),
      ...(slicedArgs ? { args: slicedArgs } : {}),
      ...(truncated ? { inputTruncated: true as const } : {}),
    };
  } catch {
    return {};
  }
}

export function parseWorkspaceError(errorJson: string | null): WorkflowRunWorkspaceNodeError | undefined {
  if (!errorJson) return undefined;
  try {
    const raw = JSON.parse(errorJson) as { code?: unknown; message?: unknown };
    const code =
      typeof raw?.code === "string" && raw.code.trim().length > 0
        ? raw.code.trim().slice(0, 64)
        : "Error";
    const message =
      typeof raw?.message === "string"
        ? raw.message.slice(0, WORKFLOW_WORKSPACE_LIMITS.maxErrorMessageLength)
        : "";
    return { code, message };
  } catch {
    return undefined;
  }
}

function isCommandOutput(
  value: unknown,
): value is { exitCode: number; stdout: string; stderr?: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return typeof obj.exitCode === "number" && typeof obj.stdout === "string";
}

export function summarizeWorkspaceResult(
  status: WorkflowRunWorkspaceNodeStatus,
  resultJson: string | null,
): WorkflowRunWorkspaceNodeSummary | undefined {
  if (status !== "completed" || resultJson === null) {
    return undefined;
  }
  const resultBytes = Buffer.byteLength(resultJson, "utf8");
  const summary: WorkflowRunWorkspaceNodeSummary = { resultBytes };
  try {
    const parsed = JSON.parse(resultJson) as unknown;
    if (Array.isArray(parsed)) {
      summary.resultCount = parsed.length;
    } else if (isCommandOutput(parsed)) {
      summary.exitCode = Math.trunc(parsed.exitCode);
      summary.stdoutBytes = Buffer.byteLength(parsed.stdout, "utf8");
      summary.stderrBytes = Buffer.byteLength(
        typeof parsed.stderr === "string" ? parsed.stderr : "",
        "utf8",
      );
    }
  } catch {
    // Keep base byte count summary when payload is non-JSON or malformed.
  }
  return summary;
}

export function boundWorkspaceNodeResult(
  status: WorkflowRunWorkspaceNodeStatus,
  resultJson: string | null,
  errorJson: string | null,
  requestedMaxBytes = WORKFLOW_WORKSPACE_LIMITS.resultMaxBytes,
): WorkflowRunNodeResult {
  const error = parseWorkspaceError(errorJson);
  if (status === "running") {
    return { status, truncated: false, totalBytes: 0 };
  }
  if (status === "failed") {
    return {
      status,
      ...(error ? { error } : {}),
      truncated: false,
      totalBytes: 0,
    };
  }
  if (resultJson === null) {
    return { status, truncated: false, totalBytes: 0 };
  }

  const budget = Math.max(
    1,
    Math.min(WORKFLOW_WORKSPACE_LIMITS.resultMaxBytes, Math.floor(requestedMaxBytes)),
  );
  const totalBytes = Buffer.byteLength(resultJson, "utf8");

  let parsed: unknown;
  try {
    parsed = JSON.parse(resultJson) as unknown;
  } catch {
    const sliced = truncateUtf8Prefix(resultJson, budget);
    return {
      status,
      result: sliced.text,
      truncated: sliced.truncated,
      totalBytes,
    };
  }

  if (totalBytes <= budget) {
    return {
      status,
      result: parsed,
      truncated: false,
      totalBytes,
    };
  }

  if (typeof parsed === "string") {
    const sliced = truncateUtf8Prefix(parsed, budget);
    return {
      status,
      result: sliced.text,
      truncated: true,
      totalBytes,
    };
  }

  if (isCommandOutput(parsed)) {
    const rawStderr = typeof parsed.stderr === "string" ? parsed.stderr : "";
    const contentBudget = Math.max(64, budget - 64);
    const stderrBytes = Buffer.byteLength(rawStderr, "utf8");
    const maxStderrTarget = Math.min(stderrBytes, Math.floor(contentBudget / 3));
    const stdoutBudget = Math.max(0, contentBudget - maxStderrTarget);
    const stdout = truncateUtf8Prefix(parsed.stdout, stdoutBudget);
    const usedStdoutBytes = Buffer.byteLength(stdout.text, "utf8");
    const stderrBudget = Math.max(0, contentBudget - usedStdoutBytes);
    const stderr = truncateUtf8Prefix(rawStderr, stderrBudget);
    return {
      status,
      result: {
        exitCode: Math.trunc(parsed.exitCode),
        stdout: stdout.text,
        stderr: stderr.text,
      },
      truncated: stdout.truncated || stderr.truncated || totalBytes > budget,
      totalBytes,
    };
  }

  if (Array.isArray(parsed)) {
    const boundedItems: unknown[] = [];
    let used = 2; // []
    for (const item of parsed) {
      const encoded = JSON.stringify(item) ?? "null";
      const itemBytes = Buffer.byteLength(encoded, "utf8") + (boundedItems.length > 0 ? 1 : 0);
      if (used + itemBytes > budget) {
        if (boundedItems.length === 0 && typeof item === "string") {
          boundedItems.push(truncateUtf8Prefix(item, Math.max(1, budget - 8)).text);
        }
        break;
      }
      boundedItems.push(item);
      used += itemBytes;
    }
    return {
      status,
      result: boundedItems,
      truncated: true,
      totalBytes,
    };
  }

  const pretty = JSON.stringify(parsed, null, 2) ?? String(parsed);
  const sliced = truncateUtf8Prefix(pretty, budget);
  return {
    status,
    result: sliced.text,
    truncated: true,
    totalBytes,
  };
}
