import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { InteractionRequest } from "@plexus/protocol";
import { NeedsYouView, usePlexusStore } from "../src/index.js";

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
        prompt: "请提供灰度发布观察最小小时数：",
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
    expect(screen.getByTestId("workbench-view-header")).toBeInTheDocument();
    expect(screen.getByTestId("rv-handle-inbox-queue")).toBeInTheDocument();
    expect(screen.getByTestId("rv-handle-inbox-brief")).toBeInTheDocument();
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
            actorName: "系统架构师",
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
            approvalId: "appr-demo-1",
            scriptText: 'phase("Discovery");\nconst a = agent("coder");\nreturn await a.ask("hi");',
            scriptHash: "abcdef1234567890",
            name: "主分支发布流水线",
            cwd: ".",
            phaseNames: ["Discovery"],
            modelBindings: { coder: "dsh:custom-gateway/deepseek/deepseek-v4.1-flash$max" },
            declaredArtifacts: [{ id: "table1", kind: "markdown" }],
            worldRunCommands: ["pnpm test"],
            createdAt: 2000,
          },
        ]}
        availableModels={["dsh/custom-gateway/deepseek/deepseek-v4.1-flash"]}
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
    expect(onApproveWorkflow.mock.calls[0]?.[0].approvalId).toBe("appr-demo-1");

    // Reject with reason
    fireEvent.change(screen.getByLabelText("拒绝原因（可选）..."), {
      target: { value: "需先补充暴露定义" },
    });
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(onRejectWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({ approvalId: "appr-demo-1" }),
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

  it("renders workflow_hole awaiting_agent nudge state and ready Markdown executive brief with collapsed technical details", () => {
    const onNudgeHole = vi.fn();
    const onRespond = vi.fn();

    const holeItems: InteractionRequest[] = [
      {
        interactionId: "holeint_dwfrun-2_hole#def",
        scope: "run:dwfrun-2",
        sourceKind: "workflow_hole",
        sessionId: "dwfrun-2",
        actorName: "主代理",
        title: "最终方向确认",
        prompt: "## 阶段总结\n\n- **核心结论**：两组基线均衡，推荐采用主分析方案。\n\n请选择下一步方向：",
        context: "internal-path: C:\\secret\\ledger.csv",
        status: "pending",
        runId: "dwfrun-2",
        holeSiteId: "hole#def",
        briefState: "ready",
        summaryLabel: "立项工作流",
        options: [
          { value: "plan_a", label: "推荐：采用方案 A", optionId: "opt-a", description: "直接进入主分析" },
          { value: "plan_b", label: "补充 sensitivity 检验", optionId: "opt-b" },
        ],
        createdAt: 2000,
        updatedAt: 2000,
      },
      {
        interactionId: "holeint_dwfrun-1_hole#abc",
        scope: "run:dwfrun-1",
        sourceKind: "workflow_hole",
        sessionId: "dwfrun-1",
        actorName: "主代理",
        title: "确认立项选题",
        prompt: "主代理正在整理该人工确认节点的决策简报与推荐方案，完成后将推送至此。",
        status: "pending",
        runId: "dwfrun-1",
        holeSiteId: "hole#abc",
        briefState: "awaiting_agent",
        summaryLabel: "发布流水线",
        createdAt: 1000,
        updatedAt: 1000,
      },
    ];

    render(
      <NeedsYouView
        interactions={holeItems}
        locale="zh-CN"
        onNudgeHole={onNudgeHole}
        onRespond={onRespond}
      />,
    );

    // Highest-createdAt ready brief is selected first; Markdown brief & clean summary label show, context stays collapsed
    expect(screen.getByText("待确认")).toBeInTheDocument();
    expect(screen.getByText("核心结论")).toBeInTheDocument();
    expect(screen.queryByText(/secret\\ledger\.csv/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByText("技术详情"));
    expect(screen.getByText(/secret\\ledger\.csv/)).toBeInTheDocument();

    // Select option A and add supplementary reason
    fireEvent.change(screen.getByLabelText("填写选择原因或补充说明..."), {
      target: { value: "按推荐执行" },
    });
    fireEvent.click(screen.getByRole("button", { name: "确认提交" }));
    expect(onRespond).toHaveBeenCalledWith("holeint_dwfrun-2_hole#def", {
      outcome: "selected",
      value: "plan_a",
      optionId: "opt-a",
      reason: "按推荐执行",
      text: "按推荐执行",
    });

    // Navigate to awaiting_agent entry: Decline button hidden, nudge button triggers callback
    fireEvent.keyDown(screen.getByLabelText("待我处理"), { key: "j" });
    expect(screen.queryByRole("button", { name: "拒绝 / 取消" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "提醒主代理" }));
    expect(onNudgeHole).toHaveBeenCalledWith("dwfrun-1", "hole#abc");
  });

  it("prevents stale snapshots from reviving cancelled interactions and syncs escalation.resolved onto mirrored broker_escalation entries", () => {
    const baseTime = 1_797_842_172_450;
    const escalatedItem: InteractionRequest = {
      interactionId: "esc_sticky_1",
      scope: "run:dwfrun_test",
      sourceKind: "broker_escalation",
      sessionId: "actor#21@5",
      actorName: "Reviewer-5",
      title: "Escalation from Reviewer-5",
      prompt: "Paused on provider error",
      status: "escalated",
      createdAt: baseTime,
      updatedAt: baseTime,
    };
    const cancelledItem: InteractionRequest = {
      ...escalatedItem,
      status: "cancelled",
      decision: { outcome: "cancelled", reason: "All sibling tasks finished" },
      updatedAt: baseTime + 15_000,
      resolvedAt: baseTime + 15_000,
    };

    usePlexusStore.setState({ interactions: [], interactionLiveSeqById: {}, escalations: [] });

    // Live bus raises escalation at seq 100 and cancels it at seq 130.
    usePlexusStore.getState().applyBusEnvelope({
      sequence: 100,
      scope: "run:dwfrun_test",
      type: "interaction.raised",
      payload: { interaction: escalatedItem },
      createdAt: baseTime,
    });
    usePlexusStore.getState().applyBusEnvelope({
      sequence: 130,
      scope: "run:dwfrun_test",
      type: "interaction.resolved",
      payload: { interaction: cancelledItem },
      createdAt: baseTime + 15_000,
    });
    expect(usePlexusStore.getState().interactions[0]?.status).toBe("cancelled");

    // In-flight snapshot captured at older watermark seq 110 arrives late with stale "escalated" copy.
    usePlexusStore.getState().setInteractions([escalatedItem], 110);
    // Monotonic merge MUST preserve the newer "cancelled" state!
    expect(usePlexusStore.getState().interactions[0]?.status).toBe("cancelled");

    // Also verify escalation.resolved directly transitions a mirrored pending/escalated interaction.
    usePlexusStore.setState({ interactions: [escalatedItem], interactionLiveSeqById: {} });
    usePlexusStore.getState().applyBusEnvelope({
      sequence: 200,
      scope: "run:dwfrun_test",
      type: "escalation.resolved",
      payload: {
        qid: "esc_sticky_1",
        answer: "Cancelled by system",
        answeredAt: baseTime + 20_000,
        cancelled: true,
      },
      createdAt: baseTime + 20_000,
    });
    expect(usePlexusStore.getState().interactions[0]?.status).toBe("cancelled");
  });
});
