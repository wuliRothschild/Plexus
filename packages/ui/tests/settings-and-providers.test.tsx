import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderProfile } from "@plexus/protocol";
import { ProvidersView, SettingsView } from "../src/index.js";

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

  it("renders SettingsView with appearance, language, and strict handoff policy validation without harnesses", () => {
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
  });
});
