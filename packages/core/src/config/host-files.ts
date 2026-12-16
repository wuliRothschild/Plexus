import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { parse as parseToml } from "smol-toml";
import { parseDocument } from "yaml";

export type Fields = Record<string, unknown>;

export function object(value: unknown, key: string): Fields {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected object: " + key);
  return value as Fields;
}

export function section(parent: Fields, key: string): Fields {
  if (!Object.hasOwn(parent, key)) parent[key] = {};
  return object(parent[key], key);
}

export function rows(value: unknown, key: string): Fields[] {
  if (!Array.isArray(value)) throw new Error("Expected array: " + key);
  return value.map((item) => object(item, key));
}

export function readText(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

export function jsonObject(text: string): Fields {
  return text.trim() ? object(JSON.parse(text.replace(/^\uFEFF/, "")), "configuration") : {};
}

export function toml(text: string): Fields {
  return parseToml(text.replace(/^\uFEFF/, ""));
}

export function cordisRows(text: string): Fields[] {
  if (!text.trim()) return [];
  const doc = parseDocument(text);
  if (doc.errors.length) throw new Error("Invalid Cordis patch: " + doc.errors[0]!.message);
  const patches = doc.toJS({ maxAliasCount: 100 }) as unknown;
  if (patches === null) return [];
  return rows(patches, "Cordis patches").flatMap((patch) =>
    Array.isArray(patch.insert) ? rows(patch.insert, "insert") : [patch]);
}

/** Keep the original document, including comments and host-specific YAML tags. */
export function managedBlock(text: string, name: string, body?: string): string {
  const start = "# plexus:" + name + ":start";
  const end = "# plexus:" + name + ":end";
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const from = lines.indexOf(start);
  const to = lines.indexOf(end);
  if ((from === -1) !== (to === -1) || to < from ||
    lines.lastIndexOf(start) !== from || lines.lastIndexOf(end) !== to) {
    throw new Error("Ambiguous Plexus configuration markers: " + name);
  }
  const block = body ? [start, ...body.trimEnd().split(/\r?\n/), end] : [];
  if (from === -1) {
    if (!body) return text;
    return text + (text && !text.endsWith("\n") ? eol : "") + block.join(eol) + eol;
  }
  lines.splice(from, to - from + 1, ...block);
  return lines.join(eol);
}

/** Stage all edits in memory before replacing any configuration file. */
export class HostFiles {
  private readonly changes = new Map<string, { before: string | undefined; after: string | undefined }>();

  read(path: string): string {
    const change = this.changes.get(path);
    return change ? change.after ?? "" : readText(path);
  }

  set(path: string, after: string | undefined): void {
    const current = this.changes.get(path);
    const before = current ? current.before : existsSync(path) ? readFileSync(path, "utf8") : undefined;
    if (before === after) this.changes.delete(path);
    else this.changes.set(path, { before, after });
  }

  json(path: string, value: Fields): void {
    const original = this.read(path);
    if (JSON.stringify(jsonObject(original)) === JSON.stringify(value)) return;
    const eol = original.includes("\r\n") ? "\r\n" : "\n";
    const bom = original.startsWith("\uFEFF") ? "\uFEFF" : "";
    this.set(path, bom + JSON.stringify(value, null, 2).replaceAll("\n", eol) + eol);
  }

  commit(): string[] {
    const done: string[] = [];
    try {
      for (const [path, { before, after }] of this.changes) {
        replace(path, before, after);
        done.push(path);
      }
      return done;
    } catch (error) {
      for (const path of done.reverse()) {
        const { before, after } = this.changes.get(path)!;
        replace(path, after, before);
      }
      throw error;
    }
  }
}

function replace(path: string, before: string | undefined, after: string | undefined): void {
  if ((existsSync(path) ? readFileSync(path, "utf8") : undefined) !== before) {
    throw new Error("Configuration changed during installation: " + path);
  }
  if (after === undefined) {
    unlinkSync(path);
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  const temp = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temp, after, { flag: "wx", mode: before === undefined ? 0o600 : statSync(path).mode });
    renameSync(temp, path);
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
}
