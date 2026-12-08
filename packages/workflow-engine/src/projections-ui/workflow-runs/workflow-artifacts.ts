export type WorkflowRunArtifactKind =
  | "file"
  | "markdown"
  | "chart"
  | "table"
  | "metrics"
  | "board";

export const WORKFLOW_ARTIFACT_LIMITS = {
  maxIdLength: 64,
  maxTitleLength: 120,
  maxDescriptionLength: 500,
  maxVersions: 16,
  maxItemsPerPage: 500,
  defaultItemsPerPage: 200,
  maxPageBytes: 4 * 1024 * 1024,
  maxFieldsPerRequest: 32,
  maxFieldPathLength: 256,
  maxFieldValueBytes: 4096,
} as const;

export function readWorkflowArtifactField(item: unknown, path: string): unknown {
  let cursor: unknown = item;
  for (const segment of path.split(".")) {
    if (cursor === null || cursor === undefined) return undefined;
    if (Array.isArray(cursor)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= cursor.length) return undefined;
      cursor = cursor[index];
      continue;
    }
    if (typeof cursor !== "object") return undefined;
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  return cursor;
}

export type { WorkflowRunArtifactSummary } from "./workflow-runs.js";
