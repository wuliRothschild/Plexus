import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { PermissionCeiling } from "@plexus/protocol";

const DEFAULT_MAX_EDIT_PATHS = 256;
const FILE_INPUT_KEYS = ["path", "filePath", "file_path", "targetPath", "target_path"] as const;

/**
 * Resolves the canonical filesystem path using `realpathSync.native` on the nearest
 * existing ancestor directory so symlinks and Windows directory junctions cannot mask escapes.
 */
export function resolveRealCanonicalPath(targetPath: string): string {
  const abs = resolve(targetPath);
  const missingSegments: string[] = [];
  let cursor = abs;

  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    missingSegments.unshift(basename(cursor));
    cursor = parent;
  }

  const realBase = existsSync(cursor) ? realpathSync.native(cursor) : cursor;
  return missingSegments.length > 0 ? join(realBase, ...missingSegments) : realBase;
}

/** Confines a candidate path inside `rootDir`, rejecting lexical `..` and symlink/junction escapes. */
export function confineWorkspacePath(rootDir: string, targetPath: string): string {
  const realRoot = resolveRealCanonicalPath(rootDir);
  const candidate = isAbsolute(targetPath) ? targetPath : join(realRoot, targetPath);
  const realTarget = resolveRealCanonicalPath(candidate);

  const normRoot = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
  const normTarget = process.platform === "win32" ? realTarget.toLowerCase() : realTarget;
  const rel = relative(normRoot, normTarget);

  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
    return realTarget;
  }
  throw new Error(`Path "${targetPath}" resolves outside workspace root "${realRoot}"`);
}

export function collectAcpChangedPaths(
  toolCall: Record<string, unknown> | undefined,
  maxPaths = DEFAULT_MAX_EDIT_PATHS,
): { status: "ok"; paths: string[] } | { status: "unknown"; reason: string } {
  if (!toolCall) {
    return { status: "unknown", reason: "Missing toolCall metadata" };
  }

  const collected = new Set<string>();

  if (Array.isArray(toolCall.locations)) {
    for (const loc of toolCall.locations) {
      if (typeof loc === "object" && loc !== null && typeof (loc as { path?: unknown }).path === "string") {
        const p = (loc as { path: string }).path.trim();
        if (p) collected.add(p);
      }
    }
  }

  if (Array.isArray(toolCall.content)) {
    for (const item of toolCall.content) {
      if (
        typeof item === "object" &&
        item !== null &&
        (item as { type?: unknown }).type === "diff" &&
        typeof (item as { path?: unknown }).path === "string"
      ) {
        const p = (item as { path: string }).path.trim();
        if (p) collected.add(p);
      }
    }
  }

  if (typeof toolCall.rawInput === "object" && toolCall.rawInput !== null) {
    const rawInput = toolCall.rawInput as Record<string, unknown>;
    for (const key of FILE_INPUT_KEYS) {
      const val = rawInput[key];
      if (typeof val === "string" && val.trim()) {
        collected.add(val.trim());
      }
    }
    if (Array.isArray(rawInput.files)) {
      for (const fileItem of rawInput.files) {
        if (typeof fileItem === "string" && fileItem.trim()) {
          collected.add(fileItem.trim());
        } else if (
          typeof fileItem === "object" &&
          fileItem !== null &&
          typeof (fileItem as { path?: unknown }).path === "string"
        ) {
          const p = (fileItem as { path: string }).path.trim();
          if (p) collected.add(p);
        }
      }
    }
  }

  if (collected.size === 0) {
    return { status: "unknown", reason: "No explicit paths found in toolCall" };
  }
  if (collected.size > maxPaths) {
    return { status: "unknown", reason: `Tool call touched more than ${maxPaths} paths` };
  }
  return { status: "ok", paths: [...collected] };
}

function isFileEditToolCall(toolCall: Record<string, unknown> | undefined): boolean {
  if (!toolCall) return false;
  const kind = typeof toolCall.kind === "string" ? toolCall.kind.toLowerCase() : "";
  if (kind === "execute" || kind === "delete" || kind === "fetch") return false;
  if (kind === "edit") return true;

  if (Array.isArray(toolCall.content)) {
    const hasDiff = toolCall.content.some(
      (item) => typeof item === "object" && item !== null && (item as { type?: unknown }).type === "diff",
    );
    if (hasDiff) return true;
  }

  const name = typeof toolCall.name === "string" ? toolCall.name.toLowerCase() : "";
  const title = typeof toolCall.title === "string" ? toolCall.title.toLowerCase() : "";
  return (
    name === "write_file" ||
    name === "edit_file" ||
    name === "replace_file_content" ||
    name === "multi_replace_file_content" ||
    name === "apply_patch" ||
    title.startsWith("edit ") ||
    title.startsWith("write ")
  );
}

/**
 * Evaluates ACP tool permissions under the `auto-edit` policy fail-closed:
 * workspace escapes always deny; non-edit, missing, or oversized path sets ask.
 */
export function evaluateEditPermission(input: {
  cwdRoot: string;
  permissionCeiling: PermissionCeiling;
  toolCall?: Record<string, unknown>;
  maxPaths?: number;
}): "allow" | "ask" | "deny" {
  if (input.permissionCeiling === "read-only") {
    return "deny";
  }

  const collected = collectAcpChangedPaths(input.toolCall, input.maxPaths);
  if (collected.status === "unknown") {
    return "ask";
  }

  for (const targetPath of collected.paths) {
    try {
      confineWorkspacePath(input.cwdRoot, targetPath);
    } catch {
      return "deny";
    }
  }

  return isFileEditToolCall(input.toolCall) ? "allow" : "ask";
}
