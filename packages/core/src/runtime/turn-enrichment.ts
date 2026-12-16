import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join, resolve, sep } from "node:path";
import type {
  PersistedAttachmentFile,
  PersistedAttachmentImage,
  SendTurnAttachmentFile,
  SessionAttachmentFile,
  SessionAttachmentImage,
} from "@plexus/protocol";
import {
  formatInjectedSkillsSection,
  listAvailableSkills,
  resolveWorkflowSkills,
  type ResolvedSkill,
} from "../modes/workflow/skills-resolver.js";

export const MAX_TRANSCRIPT_INLINE_IMAGE_BYTES = 512 * 1024;
const SLASH_SKILL_RE = /(?:^|\s)\/([a-zA-Z0-9._:-]+)/g;

const MIME_TO_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/svg+xml": ".svg",
  "image/bmp": ".bmp",
  "application/pdf": ".pdf",
  "application/json": ".json",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "text/csv": ".csv",
  "text/html": ".html",
};

const EXT_TO_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".pdf": "application/pdf",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".tsv": "text/tab-separated-values; charset=utf-8",
  ".html": "text/html; charset=utf-8",
};

export interface PreparedMultimodalSkills {
  readonly requestedSkills: string[];
  readonly resolvedSkills: ResolvedSkill[];
  readonly skillPromptPrefix: string;
}

export interface StagedAttachmentsResult {
  readonly runtimeImages: Array<{
    mimeType: string;
    base64Data: string;
    name?: string;
    size?: number;
  }>;
  readonly runtimeFiles: SendTurnAttachmentFile[];
  readonly persistedImages: PersistedAttachmentImage[];
  readonly persistedFiles: PersistedAttachmentFile[];
}

export function extractInlineSkills(
  prompt: string,
  availableSkillNames: ReadonlySet<string>,
): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  SLASH_SKILL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SLASH_SKILL_RE.exec(prompt)) !== null) {
    const candidate = match[1]!;
    const lower = candidate.toLowerCase();
    if (availableSkillNames.has(lower) && !seen.has(lower)) {
      seen.add(lower);
      found.push(candidate);
    }
  }
  return found;
}

/**
 * Single source of truth for discovering inline `/skill` tokens, deduplicating explicit
 * skill selections, resolving `SKILL.md` contents against `cwd`, and building the injected
 * prompt prefix shared by both standalone Sessions and Group rooms.
 */
export function prepareMultimodalTurnSkills(
  prompt: string,
  explicitSkills: readonly string[] | undefined,
  cwd: string,
): PreparedMultimodalSkills {
  const catalog = listAvailableSkills(cwd);
  const catalogNames = new Set(catalog.map((s) => s.name.toLowerCase()));
  const requestedSkills = [
    ...new Set([
      ...(explicitSkills ?? []).map((s) => s.trim()).filter(Boolean),
      ...extractInlineSkills(prompt, catalogNames),
    ]),
  ];
  const resolvedSkills =
    requestedSkills.length > 0 ? resolveWorkflowSkills(requestedSkills, cwd) : [];
  const skillPromptPrefix =
    resolvedSkills.length > 0 ? `${formatInjectedSkillsSection(resolvedSkills)}\n\n` : "";
  return { requestedSkills, resolvedSkills, skillPromptPrefix };
}

function sanitizeSegment(raw: string, fallback: string): string {
  const base = basename(raw.trim()).replace(/[^a-zA-Z0-9._\u4e00-\u9fff-]+/g, "_");
  const collapsed = base.replace(/^\.+/, "").replace(/_+/g, "_").slice(0, 120);
  return collapsed || fallback;
}

function ensureExtension(fileName: string, mimeType?: string): string {
  if (extname(fileName)) return fileName;
  const normalizedMime = mimeType?.split(";")[0]?.trim().toLowerCase();
  const ext = normalizedMime ? MIME_TO_EXT[normalizedMime] : undefined;
  return ext ? `${fileName}${ext}` : fileName;
}

function isWithinDirectory(rootDir: string, candidatePath: string): boolean {
  const resolvedRoot = resolve(rootDir);
  const resolvedCandidate = resolve(candidatePath);
  const prefix = resolvedRoot.endsWith(sep) ? resolvedRoot : `${resolvedRoot}${sep}`;
  if (process.platform === "win32") {
    return resolvedCandidate.toLowerCase().startsWith(prefix.toLowerCase());
  }
  return resolvedCandidate.startsWith(prefix);
}

export function inferAttachmentMimeType(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  return EXT_TO_MIME[ext] ?? "application/octet-stream";
}

/**
 * Stages pasted images and uploaded files into a Plexus-managed directory
 * (`<baseDir>/<scopeId>/<messageId>/`) without ever writing inside user project repositories.
 */
export function stageManagedAttachments(opts: {
  baseDir: string;
  scopeId: string;
  messageId: string;
  images?: readonly SessionAttachmentImage[];
  files?: readonly SessionAttachmentFile[];
  buildAttachmentUrl?: (storedFileName: string) => string;
}): StagedAttachmentsResult {
  const images = opts.images ?? [];
  const files = opts.files ?? [];
  const runtimeImages: StagedAttachmentsResult["runtimeImages"] = [];
  const runtimeFiles: SendTurnAttachmentFile[] = [];
  const persistedImages: PersistedAttachmentImage[] = [];
  const persistedFiles: PersistedAttachmentFile[] = [];

  if (images.length === 0 && files.length === 0) {
    return { runtimeImages, runtimeFiles, persistedImages, persistedFiles };
  }

  const safeScope = sanitizeSegment(opts.scopeId, "scope");
  const safeMsg = sanitizeSegment(opts.messageId, "msg");
  const targetDir = join(resolve(opts.baseDir), safeScope, safeMsg);
  if (!isWithinDirectory(opts.baseDir, targetDir)) {
    throw new Error("Invalid attachment staging path");
  }

  let dirCreated = false;
  const ensureDir = () => {
    if (!dirCreated) {
      mkdirSync(targetDir, { recursive: true });
      dirCreated = true;
    }
  };

  images.forEach((img, idx) => {
    const rawName = img.name?.trim() || `image-${idx + 1}`;
    const safeName = ensureExtension(sanitizeSegment(rawName, `image-${idx + 1}`), img.mimeType);
    const storedFileName = `img-${String(idx + 1).padStart(2, "0")}-${safeName}`;
    const fullPath = join(targetDir, storedFileName);
    ensureDir();
    const buffer = Buffer.from(img.base64Data, "base64");
    writeFileSync(fullPath, buffer);
    const byteSize = img.size ?? buffer.byteLength;
    const attachmentUrl = opts.buildAttachmentUrl?.(storedFileName);

    runtimeImages.push({
      mimeType: img.mimeType,
      base64Data: img.base64Data,
      ...(img.name ? { name: img.name } : { name: safeName }),
      size: byteSize,
    });
    persistedImages.push({
      ...(img.name ? { name: img.name } : { name: safeName }),
      mimeType: img.mimeType,
      size: byteSize,
      path: fullPath,
      ...(attachmentUrl ? { attachmentUrl } : {}),
      ...(img.base64Data.length <= MAX_TRANSCRIPT_INLINE_IMAGE_BYTES
        ? { dataUrl: `data:${img.mimeType};base64,${img.base64Data}` }
        : {}),
    });
  });

  files.forEach((file, idx) => {
    let stagedPath = file.path;
    let attachmentUrl: string | undefined;
    let byteSize = file.size;

    if (typeof file.textContent === "string") {
      const safeName = sanitizeSegment(file.name, `file-${idx + 1}.txt`);
      const storedFileName = `file-${String(idx + 1).padStart(2, "0")}-${safeName}`;
      const fullPath = join(targetDir, storedFileName);
      ensureDir();
      const buffer = Buffer.from(file.textContent, "utf8");
      writeFileSync(fullPath, buffer);
      stagedPath = fullPath;
      byteSize = byteSize ?? buffer.byteLength;
      attachmentUrl = opts.buildAttachmentUrl?.(storedFileName);
    } else if (typeof file.base64Data === "string" && file.base64Data.length > 0) {
      const safeName = ensureExtension(
        sanitizeSegment(file.name, `file-${idx + 1}`),
        file.mimeType,
      );
      const storedFileName = `file-${String(idx + 1).padStart(2, "0")}-${safeName}`;
      const fullPath = join(targetDir, storedFileName);
      ensureDir();
      const buffer = Buffer.from(file.base64Data, "base64");
      writeFileSync(fullPath, buffer);
      stagedPath = fullPath;
      byteSize = byteSize ?? buffer.byteLength;
      attachmentUrl = opts.buildAttachmentUrl?.(storedFileName);
    }

    runtimeFiles.push({
      name: file.name,
      ...(file.mimeType ? { mimeType: file.mimeType } : {}),
      ...(byteSize !== undefined ? { size: byteSize } : {}),
      ...(stagedPath ? { path: stagedPath } : {}),
      ...(typeof file.textContent === "string" ? { textContent: file.textContent } : {}),
    });
    persistedFiles.push({
      name: file.name,
      ...(file.mimeType ? { mimeType: file.mimeType } : {}),
      ...(byteSize !== undefined ? { size: byteSize } : {}),
      ...(stagedPath ? { path: stagedPath } : {}),
      ...(attachmentUrl ? { attachmentUrl } : {}),
    });
  });

  return { runtimeImages, runtimeFiles, persistedImages, persistedFiles };
}

/**
 * Resolves a staged attachment path safely within `<baseDir>/<scopeId>/<messageId>/<fileName>`,
 * strictly preventing path traversal.
 */
export function resolveStagedAttachmentPath(opts: {
  baseDir: string;
  scopeId: string;
  messageId: string;
  fileName: string;
}): { fullPath: string; mimeType: string } | undefined {
  const safeScope = sanitizeSegment(opts.scopeId, "");
  const safeMsg = sanitizeSegment(opts.messageId, "");
  const safeFile = basename(opts.fileName);
  if (!safeScope || !safeMsg || !safeFile || safeFile === "." || safeFile === "..") {
    return undefined;
  }
  const fullPath = join(resolve(opts.baseDir), safeScope, safeMsg, safeFile);
  if (!isWithinDirectory(opts.baseDir, fullPath)) return undefined;
  if (!existsSync(fullPath)) return undefined;
  try {
    if (!statSync(fullPath).isFile()) return undefined;
  } catch {
    return undefined;
  }
  return { fullPath, mimeType: inferAttachmentMimeType(fullPath) };
}

/**
 * Recursively deletes all managed attachments belonging to a deleted scope (e.g., a deleted group).
 */
export function cleanupManagedAttachments(baseDir: string, scopeId: string): boolean {
  const safeScope = sanitizeSegment(scopeId, "");
  if (!safeScope) return false;
  const scopeDir = join(resolve(baseDir), safeScope);
  if (!isWithinDirectory(baseDir, scopeDir) || !existsSync(scopeDir)) {
    return false;
  }
  rmSync(scopeDir, { recursive: true, force: true });
  return true;
}
