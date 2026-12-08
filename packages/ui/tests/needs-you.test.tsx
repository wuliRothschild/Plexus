import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { InteractionRequest } from "@plexus/protocol";
import { NeedsYouView } from "../src/index.js";

afterEach(() => {
  cleanup();
});

describe("@plexus/ui NeedsYouView keyboard triage", () => {
  it("supports j/k/1-9/Enter triage, enforces requireReason, submits answers, and renders SSR cleanly", () => {
    const onRespond = vi.fn();
    const items: InteractionRequest[] = [
      {
        interactionId: "int-1",
        scope: "run:1",
        sourceKind: "workflow_ask",
        sessionId: "sess-1",
        actorName: "统计员",
        title: "检验方法选择",
        prompt: "正态性检验未通过，请确认下一步分析策略：",
        status: "pending",
        options: [
          { value: "nonparam", label: "改用非参数检验", optionId: "opt-1", description: "Mann-Whitney U / Wilcoxon" },
          { value: "exclude", label: "剔除离群样本", optionId: "opt-2", requireReason: true },
        ],
        createdAt: 1000,
        updatedAt: 1000,
      },
      {
        interactionId: "int-2",
        scope: "run:1",
        sourceKind: "broker_escalation",
        sessionId: "sess-2",
        actorName: "审稿人",
        title: "补充纳入排除标准说明",
        prompt: "请提供骨科术后随访最小月数：",
        status: "escalated",
        createdAt: 2000,
        updatedAt: 2000,
      },
    ];

    const ssrHtml = renderToString(
      React.createElement(NeedsYouView, { interactions: items, locale: "zh-CN" }),
    );
    expect(ssrHtml).toContain("待我处理");
    expect(ssrHtml).toContain("检验方法选择");

    render(<NeedsYouView interactions={items} locale="zh-CN" onRespond={onRespond} />);
    const container = screen.getByLabelText("待我处理");

    // Pick option 2 (requireReason: true) via shortcut '2', attempt Enter -> blocked by validation alert
    fireEvent.keyDown(container, { key: "2" });
    fireEvent.keyDown(container, { key: "Enter" });
    expect(onRespond).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("所选方案要求填写原因说明。");

    // Fill reason and submit
    fireEvent.change(screen.getByLabelText("填写选择原因或补充说明..."), {
      target: { value: "保留全部病例做敏感性分析后再决定" },
    });
    fireEvent.click(screen.getByRole("button", { name: "确认提交" }));
    expect(onRespond).toHaveBeenCalledWith("int-1", {
      outcome: "selected",
      value: "exclude",
      optionId: "opt-2",
      reason: "保留全部病例做敏感性分析后再决定",
      text: "保留全部病例做敏感性分析后再决定",
    });

    // Navigate with 'j' to item 2 (free-text escalation), fill answer, submit
    fireEvent.keyDown(container, { key: "j" });
    fireEvent.change(screen.getByLabelText("输入给代理的答复..."), {
      target: { value: "最少随访 12 个月" },
    });
    fireEvent.keyDown(container, { key: "Enter" });
    expect(onRespond).toHaveBeenLastCalledWith("int-2", {
      outcome: "answered",
      text: "最少随访 12 个月",
    });
  });

  it("shelves pending workflow approvals alongside interactions for non-blocking approve/reject", () => {
    const onApproveWorkflow = vi.fn();
    const onRejectWorkflow = vi.fn();
    const onRespond = vi.fn();

    render(
      <NeedsYouView
        interactions={[
          {
            interactionId: "int-10",
            scope: "run:10",
            sourceKind: "workflow_ask",
            sessionId: "sess-10",
            actorName: "临床研究员",
            title: "选择敏感性分析窗口",
            prompt: "请确认时间窗：",
            status: "pending",
            options: [{ value: "2y", label: "2 年滞后窗", optionId: "opt-2y" }],
            createdAt: 1000,
            updatedAt: 1000,
          },
        ]}
        pendingApprovals={[
          {
            approvalId: "appr-sample-1",
            scriptText: 'phase("Discovery");\nconst a = agent("coder");\nreturn await a.ask("hi");',
            scriptHash: "abcdef1234567890",
            name: "核心分析工作流",
            cwd: ".",
            phaseNames: ["Discovery"],
            modelBindings: { coder: "dsh:acme-gateway/deepseek/deepseek-chat-flash$max" },
            declaredArtifacts: [{ id: "table1", kind: "markdown" }],
            worldRunCommands: ["Rscript run.R"],
            createdAt: 2000,
          },
        ]}
        availableModels={["dsh/acme-gateway/deepseek/deepseek-chat-flash"]}
        locale="zh-CN"
        onApproveWorkflow={onApproveWorkflow}
        onRejectWorkflow={onRejectWorkflow}
        onRespond={onRespond}
      />,
    );

    // Highest-createdAt workflow approval is selected first in the 5-in-1 triage list
    expect(screen.getByText("启动审批")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "查看脚本源码" }));
    expect(screen.getByText(/phase\("Discovery"\)/)).toBeInTheDocument();

    // Approve with defaults
    fireEvent.click(screen.getByRole("button", { name: "开始运行" }));
    expect(onApproveWorkflow).toHaveBeenCalledOnce();
    expect(onApproveWorkflow.mock.calls[0]?.[0].approvalId).toBe("appr-sample-1");

    // Reject with reason
    fireEvent.change(screen.getByLabelText("拒绝原因（可选）..."), {
      target: { value: "需先补充暴露定义" },
    });
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(onRejectWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({ approvalId: "appr-sample-1" }),
      "需先补充暴露定义",
    );

    // Switch down with 'j' to coexisting workflow_ask interaction and submit via Enter
    const container = screen.getByLabelText("待我处理");
    fireEvent.keyDown(container, { key: "j" });
    fireEvent.keyDown(container, { key: "Enter" });
    expect(onRespond).toHaveBeenCalledWith("int-10", {
      outcome: "selected",
      value: "2y",
      optionId: "opt-2y",
    });
  });
});
