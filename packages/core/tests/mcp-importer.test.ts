import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scanHostMcpConfigs } from "../src/index.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Read-only host MCP configuration importer", () => {
  it("preserves ${ENV_VAR} placeholders, redacts plaintext secrets, skips plexus, handles bad JSON, and never modifies source files", () => {
    const dir = mkdtempSync(join(tmpdir(), "plexus-mcp-import-"));
    tempDirs.push(dir);

    const claudeCfg = join(dir, "claude.json");
    const originalContent = JSON.stringify(
      {
        mcpServers: {
          plexus: { command: "node", args: ["plexus.js"] },
          zotero: {
            command: "npx",
            args: ["-y", "zotero-mcp"],
            env: {
              ZOTERO_API_KEY: "real-secret-value-1234",
              ZOTERO_LIBRARY_ID: "${ZOTERO_LIBRARY_ID}",
              LOG_LEVEL: "info",
            },
          },
        },
      },
      null,
      2,
    );
    writeFileSync(claudeCfg, originalContent, "utf8");
    const mtimeBefore = statSync(claudeCfg).mtimeMs;

    const brokenCfg = join(dir, "broken.json");
    writeFileSync(brokenCfg, "{ invalid json", "utf8");
    const missingCfg = join(dir, "does-not-exist.json");

    const res = scanHostMcpConfigs({
      paths: [claudeCfg, brokenCfg, missingCfg],
    });

    expect(res.sourcesChecked).toEqual([claudeCfg, brokenCfg, missingCfg]);
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings[0]).toContain("Failed to parse");
    expect(res.servers).toHaveLength(1);

    const imported = res.servers[0]!;
    expect(imported.name).toBe("zotero");
    expect(imported.env).toEqual({
      ZOTERO_API_KEY: "${ZOTERO_API_KEY}",
      ZOTERO_LIBRARY_ID: "${ZOTERO_LIBRARY_ID}",
      LOG_LEVEL: "info",
    });
    expect(imported.redactedKeys).toEqual(["ZOTERO_API_KEY"]);

    // Strictly read-only: source file content and mtime unchanged
    expect(readFileSync(claudeCfg, "utf8")).toBe(originalContent);
    expect(statSync(claudeCfg).mtimeMs).toBe(mtimeBefore);
  });

  it("reads ZCode CLI config format (mcp.servers) read-only without mutating files", () => {
    const dir = mkdtempSync(join(tmpdir(), "plexus-zcode-mcp-import-"));
    tempDirs.push(dir);

    const zcodeCfg = join(dir, "config.json");
    writeFileSync(
      zcodeCfg,
      JSON.stringify({
        mcp: {
          servers: {
            plexus: { type: "stdio", command: "node", args: ["plexus.js"] },
            illustrator: {
              type: "stdio",
              command: "python",
              args: ["-m", "illustrator_mcp"],
              env: { SECRET_TOKEN: "plain-secret-value" },
            },
          },
        },
      }),
      "utf8",
    );

    const res = scanHostMcpConfigs({ paths: [zcodeCfg] });
    expect(res.warnings).toEqual([]);
    expect(res.servers).toHaveLength(1);
    expect(res.servers[0]!.name).toBe("illustrator");
    expect(res.servers[0]!.env.SECRET_TOKEN).toBe("${SECRET_TOKEN}");
    expect(res.servers[0]!.redactedKeys).toEqual(["SECRET_TOKEN"]);
  });
});
