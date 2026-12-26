import {
  appendFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";

export interface DaemonDiagnosticLoggerOptions {
  readonly logsDir: string;
  /** Maximum size in bytes before rotating a log file (default 2 MiB). */
  readonly maxBytes?: number;
  /** Number of rotated archive generations to keep alongside the active file (default 3). */
  readonly maxBackups?: number;
}

export type DiagnosticLevel = "INFO" | "WARN" | "ERROR" | "FATAL";

function serializeMeta(meta?: Record<string, unknown>): string {
  if (!meta || Object.keys(meta).length === 0) return "";
  try {
    return ` ${JSON.stringify(meta)}`;
  } catch {
    return "";
  }
}

function formatErrorStack(err: unknown): string {
  if (err instanceof Error) {
    return err.stack || `${err.name}: ${err.message}`;
  }
  try {
    return typeof err === "string" ? err : JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/**
 * Synchronous, size-bounded rotating file logger for `PlexusDaemon` lifecycle events,
 * shutdown provenance, uncaught exceptions, unhandled rejections, and OS signals.
 * Writes synchronously so fatal crash records reach disk before process exit.
 */
export class DaemonDiagnosticLogger {
  readonly logsDir: string;
  readonly daemonLogPath: string;
  readonly crashLogPath: string;
  private readonly maxBytes: number;
  private readonly maxBackups: number;

  constructor(opts: DaemonDiagnosticLoggerOptions) {
    this.logsDir = opts.logsDir;
    this.daemonLogPath = join(opts.logsDir, "daemon.log");
    this.crashLogPath = join(opts.logsDir, "daemon-crash.log");
    this.maxBytes = Math.max(4_096, Math.round(opts.maxBytes ?? 2 * 1024 * 1024));
    this.maxBackups = Math.max(1, Math.min(10, Math.round(opts.maxBackups ?? 3)));
  }

  private rotateIfNeeded(filePath: string, incomingBytes: number): void {
    try {
      if (!existsSync(filePath)) return;
      const st = statSync(filePath);
      if (st.size + incomingBytes <= this.maxBytes) return;

      for (let idx = this.maxBackups; idx >= 1; idx -= 1) {
        const src = idx === 1 ? filePath : `${filePath}.${idx - 1}`;
        const dst = `${filePath}.${idx}`;
        if (existsSync(dst)) {
          try {
            unlinkSync(dst);
          } catch {
            // Ignore rotation unlink race.
          }
        }
        if (existsSync(src)) {
          try {
            renameSync(src, dst);
          } catch {
            // Ignore rotation rename race.
          }
        }
      }
    } catch {
      // Never throw from diagnostic logging.
    }
  }

  private appendLine(filePath: string, line: string): void {
    try {
      mkdirSync(this.logsDir, { recursive: true });
      const text = line.endsWith("\n") ? line : `${line}\n`;
      this.rotateIfNeeded(filePath, Buffer.byteLength(text, "utf8"));
      appendFileSync(filePath, text, "utf8");
    } catch {
      // Never allow logging failures to disrupt daemon execution.
    }
  }

  log(level: DiagnosticLevel, event: string, meta?: Record<string, unknown>): void {
    const ts = new Date().toISOString();
    const line = `${ts} [${level}] [pid=${process.pid}] ${event}${serializeMeta(meta)}`;
    this.appendLine(this.daemonLogPath, line);
  }

  info(event: string, meta?: Record<string, unknown>): void {
    this.log("INFO", event, meta);
  }

  warn(event: string, meta?: Record<string, unknown>): void {
    this.log("WARN", event, meta);
  }

  error(event: string, meta?: Record<string, unknown>): void {
    this.log("ERROR", event, meta);
  }

  recordCrash(kind: string, err: unknown, meta?: Record<string, unknown>): void {
    const ts = new Date().toISOString();
    const stack = formatErrorStack(err);
    const header = `${ts} [FATAL] [pid=${process.pid}] ${kind}${serializeMeta(meta)}`;
    const block = `${header}\n${stack}\n`;
    this.appendLine(this.daemonLogPath, header);
    this.appendLine(this.crashLogPath, block);
  }
}
