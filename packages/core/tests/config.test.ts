import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  interpolateEnvString,
  projectSavedWorkflowsDir,
  ProviderRegistryStore,
  resolvePlexusPaths,
  resolveProviderApiKey,
} from "../src/config/index.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("portable config & path resolver", () => {
  it("resolves PLEXUS_HOME and explicit plexusHome override on any platform without hardcoded paths", () => {
    const paths = resolvePlexusPaths({
      env: { PLEXUS_HOME: "/custom/plexus-data" },
      platform: "linux",
      userHomeDir: "/home/alice",
    });
    expect(paths.homeDir).toContain("plexus-data");
    expect(paths.dbPath).toBe(join(paths.homeDir, "plexus.db"));
    expect(paths.providersConfigPath).toBe(join(paths.configDir, "providers.json"));
    expect(projectSavedWorkflowsDir("/repo/demo")).toBe(join(resolve("/repo/demo"), ".plexus", "workflows"));

    const direct = resolvePlexusPaths({
      plexusHome: "/isolated/test-home",
      platform: "win32",
      userHomeDir: "C:/Users/bob",
    });
    expect(direct.homeDir).toBe(resolve("/isolated/test-home"));
    expect(direct.configDir).toBe(join(resolve("/isolated/test-home"), "config"));
  });

  it("uses XDG conventions on Linux and LOCALAPPDATA on Windows", () => {
    const linux = resolvePlexusPaths({
      env: { XDG_DATA_HOME: "/xdg/data", XDG_CONFIG_HOME: "/xdg/cfg" },
      platform: "linux",
      userHomeDir: "/home/bob",
    });
    expect(linux.homeDir).toMatch(/xdg[\\/]data[\\/]plexus$/);
    expect(linux.configDir).toMatch(/xdg[\\/]cfg[\\/]plexus$/);

    const darwin = resolvePlexusPaths({
      env: {},
      platform: "darwin",
      userHomeDir: "/Users/carol",
    });
    expect(darwin.homeDir).toMatch(/Library[\\/]Application Support[\\/]Plexus$/);

    const win = resolvePlexusPaths({
      env: { LOCALAPPDATA: "D:\\AppDataLocal" },
      platform: "win32",
      userHomeDir: "C:\\Users\\demo",
    });
    expect(win.homeDir).toMatch(/AppDataLocal[\\/]Plexus$/);
  });

  it("stores providers atomically and resolves API keys via env vars cleanly", () => {
    const dir = mkdtempSync(join(tmpdir(), "plexus-cfg-"));
    tempDirs.push(dir);
    const configPath = join(dir, "config", "providers.json");

    const store = new ProviderRegistryStore(configPath);
    const created = store.upsert({
      id: "custom-openai",
      displayName: "Custom OpenAI Provider",
      protocol: "openai",
      baseUrl: "https://api.example.com/v1",
      apiKeyEnvVar: "EXAMPLE_API_KEY",
      defaultModel: "example-model",
      contextWindow: 131_072,
      maxOutputTokens: 32_768,
      thinking: { mode: "effort", effort: "high" },
      vision: false,
    });
    expect(created.id).toBe("custom-openai");

    const reloaded = new ProviderRegistryStore(configPath);
    expect(reloaded.get("custom-openai")?.defaultModel).toBe("example-model");
    expect(
      resolveProviderApiKey(reloaded.get("custom-openai")!, { EXAMPLE_API_KEY: "sk-test-123" }),
    ).toBe("sk-test-123");
    expect(
      interpolateEnvString("http://${HOST}:${PORT}", { HOST: "127.0.0.1", PORT: "9000" }),
    ).toBe("http://127.0.0.1:9000");
    expect(reloaded.remove("custom-openai")).toBe(true);
    expect(reloaded.list()).toHaveLength(0);
  });
});
