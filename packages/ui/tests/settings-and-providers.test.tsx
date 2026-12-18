import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_BRIDGE_MAX_CONCURRENT_PER_CALLER,
  type ProviderProfile,
  type SessionRecord,
} from "@plexus/protocol";
import { ProvidersView, SessionInspectorView, SettingsView, usePlexusStore } from "../src/index.js";

afterEach(() => {
  cleanup();
});

describe("@plexus/ui Providers edit & SettingsView", () => {
  it("edits an existing provider while preserving its models catalog", () => {
    const onSaveProvider = vi.fn();
    const initialProvider: ProviderProfile = {
      id: "demo-p",
      displayName: "Demo Provider",
      protocol: "openai",
      baseUrl: "https://api.example.com/v1",
      defaultModel: "m-1",
      models: [{ id: "m-1", enabled: true, vision: true }, { id: "m-2", enabled: true, vision: false }],
      vision: true,
      apiKeyEnvVar: "DEMO_KEY",
    };

    render(
      <ProvidersView
        adapters={[]}
        providers={[initialProvider]}
        onSaveProvider={onSaveProvider}
      />,
    );

    expect(screen.getByTestId("workbench-view-header")).toBeInTheDocument();
    expect(screen.getByTestId("providers-kpi-strip")).toBeInTheDocument();
    expect(screen.getByTestId("rv-handle-providers-list")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Edit provider demo-p" }));
    const endpointInput = screen.getByLabelText("https://api.example.com/v1") as HTMLInputElement;
    fireEvent.change(endpointInput, { target: { value: "https://api2.example.com/v1" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    expect(onSaveProvider).toHaveBeenCalledTimes(1);
    const saved = onSaveProvider.mock.calls[0]?.[0] as ProviderProfile;
    expect(saved.id).toBe("demo-p");
    expect(saved.baseUrl).toBe("https://api2.example.com/v1");
    expect(saved.models).toHaveLength(2);
    expect(saved.vision).toBe(true);
  });

  it("renders ProvidersView unified Agent Harness CRUD with ZCode App Server transport and preserves env on edit", () => {
    const onSaveHarness = vi.fn();
    render(
      <ProvidersView
        adapters={[]}
        providers={[]}
        harnesses={[
          {
            id: "zcode",
            displayName: "ZCode",
            transport: "zcode-app-server",
            command: "C:\\Program Files\\ZCode\\ZCode.exe",
            args: ["zcode.cjs", "app-server", "--stdio"],
            env: { ELECTRON_RUN_AS_NODE: "1" },
            modelInjection: { mode: "none" },
            permissionPolicy: "auto-edit",
            advertiseFsWrite: false,
            injectPlexusMcp: true,
            enabled: true,
            defaultForExternalModels: false,
          },
        ]}
        gatewayBaseUrl="http://127.0.0.1:4321/gateway"
        onSaveHarness={onSaveHarness}
        mcpPreview={{
          sourcesChecked: ["C:\\Users\\demo\\.zcode\\cli\\config.json"],
          servers: [],
          warnings: [],
        }}
      />,
    );

    expect(screen.getByTestId("workbench-view-header")).toBeInTheDocument();
    expect(screen.getByTestId("rv-handle-providers-harnesses")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Edit harness zcode" }));
    fireEvent.change(screen.getByLabelText("显示名称"), { target: { value: "ZCode CLI" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    expect(onSaveHarness).toHaveBeenCalledTimes(1);
    const edited = onSaveHarness.mock.calls[0]?.[0];
    expect(edited.id).toBe("zcode");
    expect(edited.displayName).toBe("ZCode CLI");
    expect(edited.transport).toBe("zcode-app-server");
    expect(edited.env).toEqual({ ELECTRON_RUN_AS_NODE: "1" });
    expect("autoApprovePermissions" in edited).toBe(false);
  });

  it("renders SettingsView with appearance, language, and strict handoff policy validation without harnesses", async () => {
    const onChangeAppearance = vi.fn();
    const onChangeLocale = vi.fn();
    const onSaveHandoffPolicy = vi.fn();

    render(
      <SettingsView
        appearance={{ theme: "slate", motion: "full", density: "comfortable" }}
        onChangeAppearance={onChangeAppearance}
        locale="zh-CN"
        onChangeLocale={onChangeLocale}
        handoffPolicy={{ mode: "ratio", ratio: 0.25 }}
        onSaveHandoffPolicy={onSaveHandoffPolicy}
      />,
    );

    expect(screen.getByTestId("workbench-view-header")).toBeInTheDocument();
    expect(screen.queryByLabelText("Harness ID")).not.toBeInTheDocument();
    expect(screen.queryByTestId("model-runtime-select")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "默认走 Plexus" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "深邃曜石" }));
    expect(onChangeAppearance).toHaveBeenCalledWith({
      theme: "obsidian",
      motion: "full",
      density: "comfortable",
    });

    fireEvent.click(screen.getByRole("button", { name: "English" }));
    expect(onChangeLocale).toHaveBeenCalledWith("en");

    fireEvent.change(screen.getByLabelText("预算策略"), { target: { value: "fixed" } });
    fireEvent.change(screen.getByLabelText("最大交接 Token 数"), { target: { value: "-333000" } });
    fireEvent.click(screen.getByRole("button", { name: "保存交接策略" }));
    expect(onSaveHandoffPolicy).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("最大交接 Token 数"), { target: { value: "32000" } });
    fireEvent.click(screen.getByRole("button", { name: "保存交接策略" }));
    expect(onSaveHandoffPolicy).toHaveBeenCalledWith({
      mode: "fixed",
      ratio: 0.25,
      maxTokens: 32000,
    });
    expect(await screen.findByText("已保存")).toBeInTheDocument();
  });

  it("renders Default Subagent Routing in ProvidersView with unified RuntimeModelSelector, validation, and host sync", async () => {
    const onSaveSubagentRouting = vi.fn();
    const onSyncHostIntegrations = vi.fn();

    render(
      <ProvidersView
        adapters={[]}
        providers={[]}
        subagentRouting={{
          mode: "native",
          defaultTier: "work",
          strictIntercept: true,
          exemptBuiltins: ["browser", "image-generator"],
        }}
        onSaveSubagentRouting={onSaveSubagentRouting}
        runtimeCatalog={[
          {
            harnessId: "dsh",
            displayName: "DeepSeek Harness",
            available: true,
            isDefaultExternal: true,
            models: [
              {
                value: "dsh:dsh/qwen4-35b",
                providerId: "dsh",
                modelId: "qwen4-35b",
                label: "qwen4-35b",
                reasoningLevels: ["medium", "high", "xhigh"],
                source: "native",
              },
            ],
            updatedAt: 1,
          },
        ]}
        hostIntegrations={[
          {
            id: "antigravity",
            displayName: "Antigravity",
            detected: true,
            hooksPath: "/demo/hooks.json",
            hooksSynced: true,
          },
        ]}
        onSyncHostIntegrations={onSyncHostIntegrations}
      />,
    );

    // Switch to plexus_default without selecting a model -> inline validation rejects save
    fireEvent.click(screen.getByRole("button", { name: "默认走 Plexus" }));
    fireEvent.click(screen.getByRole("button", { name: "保存默认子代理" }));
    expect(onSaveSubagentRouting).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toBeInTheDocument();

    // Pick runtime -> model -> effort via unified RuntimeModelSelector -> save
    fireEvent.change(screen.getByTestId("model-runtime-select"), { target: { value: "dsh" } });
    fireEvent.change(screen.getByTestId("model-id-select"), {
      target: { value: "dsh:dsh/qwen4-35b" },
    });
    fireEvent.change(screen.getByTestId("model-effort-select"), { target: { value: "xhigh" } });
    fireEvent.click(screen.getByRole("button", { name: "保存默认子代理" }));

    expect(onSaveSubagentRouting).toHaveBeenCalledWith({
      mode: "plexus_default",
      defaultTarget: "dsh:dsh/qwen4-35b$xhigh",
      defaultTier: "work",
      strictIntercept: true,
      exemptBuiltins: ["browser", "image-generator"],
    });
    expect(await screen.findByText("已保存")).toBeInTheDocument();

    const syncBtn = screen.getByRole("button", { name: "同步运行时钩子" });
    fireEvent.click(syncBtn);
    expect(onSyncHostIntegrations).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(syncBtn).not.toBeDisabled());
  });

  it("opens ModelConfigModal from ProvidersView, validates inputs, and saves custom context, output, modalities, capabilities, reasoning levels, and param mapping", () => {
    const onSaveProvider = vi.fn();
    const initialProvider: ProviderProfile = {
      id: "kimi",
      displayName: "Kimi",
      protocol: "anthropic",
      baseUrl: "https://api.example.com/v1",
      defaultModel: "k3.1-pro",
      models: [{ id: "k3.1-pro", enabled: true, vision: false }],
      vision: false,
    };

    render(
      <ProvidersView
        adapters={[]}
        providers={[initialProvider]}
        onSaveProvider={onSaveProvider}
      />,
    );

    // Open ModelConfigModal directly from provider table model chip
    fireEvent.click(screen.getByRole("button", { name: "Configure model kimi/k3.1-pro" }));
    expect(screen.getByTestId("model-config-modal")).toBeInTheDocument();

    // Reject invalid negative context window inline
    fireEvent.change(screen.getByLabelText("上下文窗口"), { target: { value: "-1024" } });
    const modal = screen.getByTestId("model-config-modal");
    const submitModal = () => {
      const saveButtons = screen.getAllByRole("button", { name: "保存" });
      fireEvent.click(saveButtons[saveButtons.length - 1]!);
    };
    submitModal();
    expect(onSaveProvider).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toBeInTheDocument();

    // Fill valid context window & max output tokens
    fireEvent.change(screen.getByLabelText("上下文窗口"), { target: { value: "1048576" } });
    fireEvent.change(screen.getByLabelText("最大输出 Token"), { target: { value: "131072" } });

    // Toggle input modalities: image + video (text stays locked)
    fireEvent.click(screen.getByLabelText("图片"));
    fireEvent.click(screen.getByLabelText("视频"));

    // Toggle model capabilities
    fireEvent.click(screen.getByLabelText("结构化输出"));
    fireEvent.click(screen.getByLabelText("对话中系统消息"));

    // Add ordered reasoning levels including a custom token
    fireEvent.click(screen.getByRole("button", { name: "添加推理等级" }));
    fireEvent.click(screen.getByRole("button", { name: "+ low" }));
    fireEvent.click(screen.getByRole("button", { name: "+ high" }));
    fireEvent.click(screen.getByRole("button", { name: "+ max" }));
    const customLevelInput = screen.getByLabelText("输入等级名（回车添加）");
    fireEvent.change(customLevelInput, { target: { value: "deep" } });
    fireEvent.keyDown(customLevelInput, { key: "Enter" });

    // Reject malformed JSON in reasoningParamMapping
    fireEvent.change(screen.getByLabelText("推理参数映射"), { target: { value: "{bad json" } });
    submitModal();
    expect(onSaveProvider).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toBeInTheDocument();

    // Insert protocol-standard template & save
    fireEvent.click(screen.getByRole("button", { name: "插入协议模板" }));
    submitModal();

    expect(modal).not.toBeInTheDocument();
    expect(onSaveProvider).toHaveBeenCalledTimes(1);
    const saved = onSaveProvider.mock.calls[0]?.[0] as ProviderProfile;
    expect(saved.vision).toBe(true);
    expect(saved.models).toEqual([
      {
        id: "k3.1-pro",
        enabled: true,
        contextWindow: 1_048_576,
        maxOutputTokens: 131_072,
        vision: true,
        inputModalities: ["text", "image", "video"],
        capabilities: {
          structuredOutput: true,
          nativeWebSearch: false,
          midConversationSystem: true,
        },
        reasoningLevels: ["low", "high", "max", "deep"],
        reasoningParamMapping: {
          output_config: {
            effort: "{{reasoningLevel}}",
          },
        },
      },
    ]);
  });

  it("renders and saves Bridge concurrency and Gateway timeout settings in SettingsView", async () => {
    const onSaveBridgeSettings = vi.fn();
    const onSaveGatewaySettings = vi.fn();

    render(
      <SettingsView
        appearance={{ theme: "slate", motion: "full", density: "comfortable" }}
        locale="zh-CN"
        bridgeSettings={{
          maxConcurrentPerCaller: DEFAULT_BRIDGE_MAX_CONCURRENT_PER_CALLER,
          maxActivePerCaller: 0,
          defaultTimeoutMs: 0,
        }}
        gatewaySettings={{
          firstByteTimeoutMs: 0,
          streamIdleTimeoutMs: 0,
          nonStreamTimeoutMs: 0,
        }}
        onSaveBridgeSettings={onSaveBridgeSettings}
        onSaveGatewaySettings={onSaveGatewaySettings}
      />,
    );

    const maxConcurrentInput = screen.getByLabelText(/Bridge 单调用方并发上限/) as HTMLInputElement;
    expect(maxConcurrentInput.value).toBe("65535");
    const defaultTimeoutInput = screen.getByLabelText(/Bridge 单轮硬超时上限/) as HTMLInputElement;
    expect(defaultTimeoutInput.value).toBe("0");
    fireEvent.change(maxConcurrentInput, { target: { value: "128" } });
    fireEvent.change(screen.getByLabelText(/Bridge 同时执行槽位上限/), {
      target: { value: "16" },
    });
    fireEvent.change(defaultTimeoutInput, { target: { value: "0" } });
    fireEvent.change(screen.getByLabelText(/流式首字/), { target: { value: "0" } });
    fireEvent.change(screen.getByLabelText(/流式传输中段空闲超时/), { target: { value: "600000" } });

    fireEvent.click(screen.getByRole("button", { name: "保存运行时限制" }));

    await waitFor(() => {
      expect(onSaveBridgeSettings).toHaveBeenCalledWith({
        maxConcurrentPerCaller: 128,
        maxActivePerCaller: 16,
        defaultTimeoutMs: 0,
      });
      expect(onSaveGatewaySettings).toHaveBeenCalledWith({
        firstByteTimeoutMs: 0,
        streamIdleTimeoutMs: 600_000,
        nonStreamTimeoutMs: 0,
      });
    });
  });

  it("supports deleting a session from SessionInspectorView header and updates Zustand store on session.deleted", async () => {
    const onDeleteSession = vi.fn();
    const sess: SessionRecord = {
      sessionId: "sess_del_ui_1",
      harnessId: "antigravity",
      runtimeTier: "L1",
      modelTarget: {
        harnessId: "antigravity",
        providerId: "antigravity",
        modelId: "gemini-4-neon-high",
      },
      cwd: ".",
      workspaceMode: "inherit",
      status: "idle",
      role: "agy-1",
      createdAt: 1,
      updatedAt: 2,
    };

    usePlexusStore.getState().setSessions([sess]);
    usePlexusStore.getState().setSessionTranscript(sess.sessionId, []);

    render(
      <SessionInspectorView
        sessions={[sess]}
        activeSessionId={sess.sessionId}
        sessionStreams={{}}
        onDeleteSession={onDeleteSession}
      />,
    );

    fireEvent.click(screen.getByTestId("session-delete-btn"));
    fireEvent.click(screen.getByTestId("session-confirm-delete-btn"));
    expect(onDeleteSession).toHaveBeenCalledWith("sess_del_ui_1");

    usePlexusStore.getState().applyBusEnvelope({
      sequence: 99,
      createdAt: Date.now(),
      scope: "session:sess_del_ui_1",
      type: "session.deleted",
      payload: { sessionId: "sess_del_ui_1" },
    });
    expect(usePlexusStore.getState().sessions).toEqual([]);
  });
});
