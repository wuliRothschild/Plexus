import React, { memo, useCallback, useState, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";
import { getMessages } from "../../i18n/messages.js";
import { usePlexusStore } from "../../store/plexus-store.js";
import {
  useWorkflowRunNodeResult,
  type LoadWorkflowNodeResultFn,
} from "./workflowWorkspaceData.js";
import {
  formatWorkflowMessage,
  formatWorkspaceBytes,
  formatWorkspaceDuration,
  type WorkspaceCardModel,
} from "./workflowWorkspaceTranscript.js";

const WORKSPACE_RESULT_MAX_LINES = 200;

function boundLines(text: string): { text: string; shown: number; total: number } {
  const lines = text.split("\n");
  if (lines.length <= WORKSPACE_RESULT_MAX_LINES) {
    return { text, shown: lines.length, total: lines.length };
  }
  return {
    text: lines.slice(0, WORKSPACE_RESULT_MAX_LINES).join("\n"),
    shown: WORKSPACE_RESULT_MAX_LINES,
    total: lines.length,
  };
}

function isRunResult(
  value: unknown,
): value is { exitCode: number; stdout: string; stderr?: string } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const fields = value as Record<string, unknown>;
  return typeof fields.exitCode === "number" && typeof fields.stdout === "string";
}

function isGrepMatch(value: unknown): value is { path: string; line: number; text: string } {
  if (value === null || typeof value !== "object") return false;
  const fields = value as Record<string, unknown>;
  return typeof fields.path === "string" && typeof fields.line === "number";
}

function DiffLines({ text }: { text: string }) {
  return (
    <pre className="wf-ws-pre">
      {text.split("\n").map((line, index) => {
        const cls =
          line.startsWith("+") && !line.startsWith("+++")
            ? "wf-ws-diff-line is-add"
            : line.startsWith("-") && !line.startsWith("---")
              ? "wf-ws-diff-line is-del"
              : line.startsWith("@@") || line.startsWith("diff ")
                ? "wf-ws-diff-line is-meta"
                : "wf-ws-diff-line";
        return (
          <span className={cls} key={index}>
            {line}
          </span>
        );
      })}
    </pre>
  );
}

function CopyButton({ text }: { text: string }) {
  const locale = usePlexusStore((s) => s.locale);
  const s = getMessages(locale).workflow.script;
  const [copied, setCopied] = useState(false);
  const copy = useCallback(() => {
    if (!text) return;
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  }, [text]);
  return (
    <button
      className="wf-ws-copy-btn"
      data-testid="workflow-workspace-copy"
      onClick={copy}
      type="button"
    >
      {copied ? <Check size={12} /> : <Copy size={12} />}
      <span>{copied ? s.copiedBtn : s.copyBtn}</span>
    </button>
  );
}

function Footer({ parts, note, copy }: { parts: ReactNode[]; note?: string; copy: string }) {
  return (
    <div className="wf-ws-card-footer" data-testid="workflow-workspace-card-footer">
      <div className="wf-ws-card-footer-row">
        {parts.map((part, index) => (
          <span className="wf-ws-footer-part" key={index}>
            {index > 0 ? <span aria-hidden="true">·</span> : null}
            <span>{part}</span>
          </span>
        ))}
        <span style={{ flex: 1 }} />
        <CopyButton text={copy} />
      </div>
      {note ? <p className="wf-ws-footer-note">{note}</p> : null}
    </div>
  );
}

export const WorkspaceCardBody = memo(function WorkspaceCardBody({
  card,
  runId,
  onLoadNodeResult,
}: {
  card: WorkspaceCardModel;
  runId: string;
  onLoadNodeResult?: LoadWorkflowNodeResultFn;
}) {
  const locale = usePlexusStore((s) => s.locale);
  const s = getMessages(locale).workflow.script;
  const { node } = card;
  const { result, loading, error } = useWorkflowRunNodeResult({
    runId,
    siteId: node.siteId,
    ordinal: node.ordinal,
    enabled: node.status === "completed",
    loader: onLoadNodeResult,
  });

  const durationMs = Math.max(0, node.updatedAt - node.createdAt);
  const truncatedNote = (shown: string, total: string) =>
    formatWorkflowMessage(s.resultTruncated, { shown, total });
  const linesOf = (count: number) =>
    formatWorkflowMessage(s.resultLines, { count });

  let body: ReactNode = null;
  let footer: ReactNode = null;

  if (loading) {
    body = <p className="wf-ws-note">{s.resultLoading}</p>;
  } else if (error !== null) {
    body = (
      <p className="wf-ws-note is-error">
        {formatWorkflowMessage(s.resultLoadFailed, { error })}
      </p>
    );
  } else if (node.status === "failed") {
    body = (
      <pre className="wf-ws-pre is-error">
        {node.error?.message ?? node.error?.code ?? ""}
      </pre>
    );
  } else if (node.status === "running") {
    body = <p className="wf-ws-note">{s.verbRunning}…</p>;
  } else if (result?.result !== undefined) {
    const value = result.result;
    if (isRunResult(value)) {
      const stdout = boundLines(value.stdout);
      const stderr = boundLines(value.stderr ?? "");
      body = (
        <>
          {stdout.text.length > 0 ? (
            <pre className="wf-ws-pre">{stdout.text}</pre>
          ) : stderr.text.length === 0 ? (
            <p className="wf-ws-note">{s.resultNoOutput}</p>
          ) : null}
          {stderr.text.length > 0 ? (
            <div className="wf-ws-stderr-box" data-testid="workflow-workspace-stderr">
              <div className="wf-ws-stderr-head">{s.stderrLabel}</div>
              <pre className="wf-ws-pre wf-ws-stderr-pre">{stderr.text}</pre>
            </div>
          ) : null}
        </>
      );
      const parts: ReactNode[] = [
        <span
          className={value.exitCode === 0 ? "wf-ws-exit is-ok" : "wf-ws-exit is-fail"}
          key="exit"
        >
          {formatWorkflowMessage(s.exitCodePrefix, { code: value.exitCode })}
        </span>,
        formatWorkspaceDuration(durationMs),
        formatWorkspaceBytes(node.summary?.stdoutBytes ?? result.totalBytes),
      ];
      const note =
        stdout.total > stdout.shown || result.truncated
          ? truncatedNote(linesOf(stdout.shown), formatWorkspaceBytes(result.totalBytes))
          : undefined;
      footer = <Footer parts={parts} note={note} copy={value.stdout} />;
    } else if (Array.isArray(value)) {
      const items = value.slice(0, WORKSPACE_RESULT_MAX_LINES);
      const grep = card.op === "grep";
      body =
        value.length === 0 ? (
          <p className="wf-ws-note">{s.resultEmpty}</p>
        ) : (
          <ul className="wf-ws-match-list">
            {items.map((item, index) => (
              <li
                className="wf-ws-match-item"
                key={index}
                title={isGrepMatch(item) ? item.text : undefined}
              >
                <span className="wf-ws-match-num">
                  {isGrepMatch(item) ? item.line : index + 1}
                </span>
                {isGrepMatch(item) ? (
                  <span className="wf-ws-match-text">
                    <span>{item.path}</span>
                    <span className="wf-ws-match-sub">{item.text.trim()}</span>
                  </span>
                ) : (
                  <span className="wf-ws-match-text">{String(item)}</span>
                )}
              </li>
            ))}
            {value.length > items.length ? (
              <li className="wf-ws-match-more">
                {formatWorkflowMessage(s.resultMore, { count: value.length - items.length })}
              </li>
            ) : null}
          </ul>
        );
      const total = node.summary?.resultCount ?? value.length;
      const parts: ReactNode[] = [
        formatWorkflowMessage(grep ? s.resultMatches : s.resultFiles, { count: total }),
        formatWorkspaceDuration(durationMs),
      ];
      const note =
        items.length < total || result.truncated
          ? truncatedNote(String(items.length), String(total))
          : undefined;
      const copy = items
        .map((item) =>
          isGrepMatch(item) ? `${item.path}:${item.line} ${item.text}` : String(item),
        )
        .join("\n");
      footer = <Footer parts={parts} note={note} copy={copy} />;
    } else if (typeof value === "string") {
      const bounded = boundLines(value);
      body =
        value.length === 0 ? (
          <p className="wf-ws-note">{s.resultNoOutput}</p>
        ) : card.op === "git-diff" ? (
          <DiffLines text={bounded.text} />
        ) : (
          <pre className="wf-ws-pre">{bounded.text}</pre>
        );
      const parts: ReactNode[] = [
        formatWorkspaceDuration(durationMs),
        formatWorkspaceBytes(result.totalBytes),
      ];
      const note =
        bounded.total > bounded.shown || result.truncated
          ? truncatedNote(linesOf(bounded.shown), formatWorkspaceBytes(result.totalBytes))
          : undefined;
      footer = <Footer parts={parts} note={note} copy={bounded.text} />;
    } else {
      const text = JSON.stringify(value, null, 2);
      body = <pre className="wf-ws-pre">{text}</pre>;
      footer = (
        <Footer
          parts={[formatWorkspaceDuration(durationMs), formatWorkspaceBytes(result.totalBytes)]}
          copy={text}
        />
      );
    }
  }

  return (
    <div className="wf-ws-body" data-testid="workflow-workspace-card-body" data-ws-body>
      {card.command !== undefined ? (
        <div className="wf-ws-cmd-bar">
          <span className="wf-ws-cmd-prompt">$</span>
          <pre className="wf-ws-cmd-text">{card.command}</pre>
        </div>
      ) : null}
      {body}
      {footer}
    </div>
  );
});
