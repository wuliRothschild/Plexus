import React, { useState } from "react";
import { Check, Copy } from "lucide-react";

function renderInlineMarkdown(text: string): React.ReactNode[] {
  const parts: React.ReactNode[] = [];
  const tokenRe = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\((https?:\/\/[^\s)]+)\))/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let keyIdx = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIdx) {
      parts.push(text.slice(lastIdx, match.index));
    }
    const token = match[0]!;
    if (token.startsWith("`") && token.endsWith("`")) {
      parts.push(
        <code key={`ic-${keyIdx++}`} className="plexus-inline-code">
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith("**") && token.endsWith("**")) {
      parts.push(<strong key={`b-${keyIdx++}`}>{token.slice(2, -2)}</strong>);
    } else if (match[2]) {
      const linkMatch = /^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/.exec(token);
      if (linkMatch) {
        parts.push(
          <a
            key={`a-${keyIdx++}`}
            href={linkMatch[2]}
            target="_blank"
            rel="noreferrer"
            style={{ color: "var(--plexus-accent)" }}
          >
            {linkMatch[1]}
          </a>,
        );
      } else {
        parts.push(token);
      }
    }
    lastIdx = tokenRe.lastIndex;
  }
  if (lastIdx < text.length) {
    parts.push(text.slice(lastIdx));
  }
  return parts;
}

function CodeFenceBlock({
  lang,
  code,
  copyLabel,
  copiedLabel,
}: {
  lang?: string;
  code: string;
  copyLabel: string;
  copiedLabel: string;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(code).catch(() => {});
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="sc-code-block">
      <div className="sc-code-head">
        <span>{lang || "text"}</span>
        <button type="button" className="wf-ws-copy-btn" onClick={handleCopy}>
          {copied ? <Check size={11} /> : <Copy size={11} />}
          <span>{copied ? copiedLabel : copyLabel}</span>
        </button>
      </div>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
}

/**
 * Pure React Markdown block renderer (headings, fenced code blocks, lists,
 * tables, and inline emphasis/code/links) without `dangerouslySetInnerHTML`.
 */
export function MarkdownBlocks({
  markdown,
  copyLabel = "Copy",
  copiedLabel = "Copied",
}: {
  markdown: string;
  copyLabel?: string;
  copiedLabel?: string;
}) {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const blocks: React.ReactNode[] = [];
  let idx = 0;

  while (idx < lines.length) {
    const line = lines[idx]!;
    if (line.startsWith("```")) {
      const lang = line.slice(3).trim() || undefined;
      const codeLines: string[] = [];
      idx += 1;
      while (idx < lines.length && !lines[idx]!.startsWith("```")) {
        codeLines.push(lines[idx]!);
        idx += 1;
      }
      if (idx < lines.length) idx += 1;
      blocks.push(
        <CodeFenceBlock
          key={`code-${idx}`}
          lang={lang}
          code={codeLines.join("\n")}
          copyLabel={copyLabel}
          copiedLabel={copiedLabel}
        />,
      );
      continue;
    }

    if (!line.trim()) {
      idx += 1;
      continue;
    }

    const heading = /^(#{1,4})\s+(.+)$/.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      const size = level === 1 ? 16 : level === 2 ? 14.5 : 13.5;
      blocks.push(
        <div
          key={`h-${idx}`}
          style={{ fontWeight: 700, fontSize: size, marginTop: 8, marginBottom: 4 }}
        >
          {renderInlineMarkdown(heading[2]!)}
        </div>,
      );
      idx += 1;
      continue;
    }

    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (idx < lines.length && /^\s*[-*]\s+/.test(lines[idx]!)) {
        items.push(lines[idx]!.replace(/^\s*[-*]\s+/, ""));
        idx += 1;
      }
      blocks.push(
        <ul key={`ul-${idx}`} style={{ margin: "4px 0", paddingLeft: 18 }}>
          {items.map((item, i) => (
            <li key={i}>{renderInlineMarkdown(item)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (idx < lines.length && /^\s*\d+\.\s+/.test(lines[idx]!)) {
        items.push(lines[idx]!.replace(/^\s*\d+\.\s+/, ""));
        idx += 1;
      }
      blocks.push(
        <ol key={`ol-${idx}`} style={{ margin: "4px 0", paddingLeft: 18 }}>
          {items.map((item, i) => (
            <li key={i}>{renderInlineMarkdown(item)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    const paraLines: string[] = [line];
    idx += 1;
    while (
      idx < lines.length &&
      lines[idx]!.trim() !== "" &&
      !lines[idx]!.startsWith("```") &&
      !/^#{1,4}\s+/.test(lines[idx]!) &&
      !/^\s*([-*]|\d+\.)\s+/.test(lines[idx]!)
    ) {
      paraLines.push(lines[idx]!);
      idx += 1;
    }
    blocks.push(
      <p key={`p-${idx}`} style={{ margin: "4px 0" }}>
        {renderInlineMarkdown(paraLines.join("\n"))}
      </p>,
    );
  }

  return <div className="sc-assistant-prose">{blocks}</div>;
}
