import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AgentMessageSchema,
  CREATE_WORKFLOW_GRAPH_LIMITS,
  CreateWorkflowCausalityGraphSchema,
  HarnessProfileSchema,
  KanbanBoardSchema,
  KanbanCardSchema,
  ProviderProfileSchema,
  ResumeRejectionCodeSchema,
  StreamFrameSchema,
  TeamRunSchema,
  WorkflowNotificationSchema,
  classifyRuntimeError,
  deepMergePlainObjects,
  detectProviderErrorBannerInText,
  formatModelRef,
  isPausableProviderErrorKind,
  isSessionNotFoundError,
  normalizeModelInputModalities,
  normalizeTurnOutcome,
  parseModelRef,
  resolveProviderModelConfig,
  resolveReasoningRequestParams,
} from "../src/index.js";

describe("@plexus/protocol contracts", () => {
  it("contains zero node:* imports so it remains browser-safe", () => {
    const srcDir = join(import.meta.dirname, "..", "src");
    for (const file of readdirSync(srcDir)) {
      if (!file.endsWith(".ts")) continue;
      const content = readFileSync(join(srcDir, file), "utf8");
      expect(content).not.toMatch(/from\s+["']node:/);
    }
  });

  it("enforces bounded CreateWorkflowCausalityGraph limits", () => {
    const valid = CreateWorkflowCausalityGraphSchema.parse({
      steps: [{ id: "ask#1", kind: "ask", label: "Research", lane: "actor#1", phase: "p1" }],
      lanes: [{ id: "actor#1", name: "Researcher" }],
      participants: [{ id: "part#1", phase: "p1", lane: "actor#1", steps: ["ask#1"] }],
      handoffs: [],
      phases: [{ id: "p1", name: "Research" }],
      phaseEdges: [],
      exits: ["p1"],
      holes: [{ siteId: "hole#deadbeef", name: "gap", type: "Verdict", tail: true }],
    });
    expect(valid.steps).toHaveLength(1);

    const tooManySteps = Array.from({ length: CREATE_WORKFLOW_GRAPH_LIMITS.maxSteps + 1 }, (_, i) => ({
      id: `ask#${i + 1}`,
      kind: "ask" as const,
      label: `Step ${i + 1}`,
      lane: "actor#1",
    }));
    expect(() =>
      CreateWorkflowCausalityGraphSchema.parse({
        steps: tooManySteps,
        lanes: [{ id: "actor#1", name: "Worker" }],
        participants: [],
        handoffs: [],
      }),
    ).toThrow();
  });

  it("validates discriminated WorkflowNotification variants and caps", () => {
    expect(
      WorkflowNotificationSchema.parse({
        kind: "terminal",
        runId: "dwfrun-1",
        status: "completed",
        summary: "Done",
        resultForm: "json",
      }).kind,
    ).toBe("terminal");

    expect(
      WorkflowNotificationSchema.parse({
        kind: "escalation",
        runId: "dwfrun-1",
        qid: "dwfq-1-1",
        actor: "Architect",
        question: "Pick cache policy?",
        askedAt: Date.now(),
      }).kind,
    ).toBe("escalation");

    expect(
      WorkflowNotificationSchema.parse({
        kind: "hole",
        runId: "dwfrun-1",
        siteId: "hole#12345678",
        ordinal: 1,
        name: "nextStep",
        type: "Plan",
      }).kind,
    ).toBe("hole");

    expect(
      WorkflowNotificationSchema.parse({
        kind: "stall",
        runId: "dwfrun-1",
        sinceMs: 12_000,
        cap: 4,
      }).kind,
    ).toBe("stall");

    expect(() =>
      WorkflowNotificationSchema.parse({
        kind: "hole",
        runId: "dwfrun-1",
        siteId: "hole#1",
        ordinal: 1,
        name: "x",
        type: "T",
        prompt: "p".repeat(4_001),
      }),
    ).toThrow();
  });

  it("validates all 7 ZCode resume rejection codes", () => {
    const codes = [
      "not_found",
      "already_running",
      "superseded",
      "not_resumable",
      "script_missing",
      "compile_failed",
      "script_mismatch",
    ];
    for (const c of codes) {
      expect(ResumeRejectionCodeSchema.parse(c)).toBe(c);
    }
  });

  it("validates Bus, Stream, Kanban, Teamwork, and Provider contracts", () => {
    const msg = AgentMessageSchema.parse({
      id: "msg-1",
      scope: "board:b1",
      sequence: 1,
      kind: "mention",
      fromSessionId: "sess-lead",
      mentions: ["worker-1"],
      body: "@worker-1 start phase 1",
      createdAt: 1000,
    });
    expect(msg.kind).toBe("mention");

    const frame = StreamFrameSchema.parse({
      kind: "usage",
      sessionId: "sess-1",
      inputTokens: 1200,
      outputTokens: 300,
      prefillTokPerSec: 850,
      decodeTokPerSec: 120,
      sequence: 2,
      timestamp: 1001,
    });
    expect(frame.kind).toBe("usage");

    const board = KanbanBoardSchema.parse({
      id: "b1",
      name: "Sprint 1",
      cwd: ".",
      createdAt: 1000,
      updatedAt: 1000,
    });
    expect(board.wipLimits["In Progress"]).toBe(4);

    const card = KanbanCardSchema.parse({
      id: "c1",
      boardId: "b1",
      title: "Build core",
      workspaceMode: "share",
      createdAt: 1000,
      updatedAt: 1000,
    });
    expect(card.column).toBe("Backlog");

    const team = TeamRunSchema.parse({
      id: "t1",
      title: "Plexus Init",
      cwd: ".",
      specProvider: "none",
      createdAt: 1000,
      updatedAt: 1000,
    });
    expect(team.currentStage).toBe("Intake");

    const provider = ProviderProfileSchema.parse({
      id: "custom-gw",
      displayName: "Custom Gateway",
      protocol: "anthropic",
      baseUrl: "http://127.0.0.1:8848/v1",
      defaultModel: "test-model",
      vision: true,
    });
    expect(provider.vision).toBe(true);
    expect(() =>
      ProviderProfileSchema.parse({
        ...provider,
        isLocalGateway: true,
      }),
    ).toThrow();
    expect(() =>
      HarnessProfileSchema.parse({
        id: "kimi",
        displayName: "Kimi Code",
        command: "kimi",
        args: ["acp"],
        autoApprovePermissions: true,
      }),
    ).toThrow();
    const validHarness = HarnessProfileSchema.parse({
      id: "kimi",
      displayName: "Kimi Code",
      command: "kimi",
      args: ["acp"],
      permissionPolicy: "full-auto",
    });
    expect(validHarness.permissionPolicy).toBe("full-auto");
    expect(validHarness.advertiseFsWrite).toBe(false);
  });

  it("classifies HTTP 451 / content-moderation blocks as pausable content_blocked without false positives", () => {
    const stepfun451 = classifyRuntimeError(
      'Internal error: turn failed: 451 {"error":{"message":"The content you provided or machine outputted is blocked.","type":"censorship_blocked"}}',
    );
    expect(stepfun451.kind).toBe("content_blocked");
    expect(stepfun451.retryable).toBe(false);
    expect(isPausableProviderErrorKind(stepfun451.kind)).toBe(true);

    const azureFilter = classifyRuntimeError(
      'HTTP 400 {"error":{"code":"content_filter","message":"The response was filtered."}}',
    );
    expect(azureFilter.kind).toBe("content_blocked");
    expect(isPausableProviderErrorKind(azureFilter.kind)).toBe(true);

    const legal451 = classifyRuntimeError("upstream error: HTTP 451 Unavailable For Legal Reasons");
    expect(legal451.kind).toBe("content_blocked");

    const unrelated = classifyRuntimeError("Processed 451 tokens in line 451 before bug");
    expect(unrelated.kind).toBe("fatal");
    expect(isPausableProviderErrorKind(unrelated.kind)).toBe(false);

    // Antigravity transient executor initialization / loadCodeAssist EOF banner
    const agyPlanErr =
      "⚠ failed to construct executor: plan model not specified; you must specify a valid model";
    const classifiedAgy = classifyRuntimeError(agyPlanErr);
    expect(classifiedAgy.kind).toBe("transient");
    expect(classifiedAgy.retryable).toBe(true);
    expect(isPausableProviderErrorKind(classifiedAgy.kind)).toBe(true);
    expect(detectProviderErrorBannerInText(agyPlanErr)?.kind).toBe("transient");
    expect(detectProviderErrorBannerInText("loadCodeAssist: EOF")?.kind).toBe("transient");

    // Antigravity stale native model key banner (`unknown model key MODEL_PLACEHOLDER_*: model not found`)
    const agyUnknownKey =
      "\n⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found\n";
    const classifiedUnknownKey = classifyRuntimeError(agyUnknownKey);
    expect(classifiedUnknownKey.kind).toBe("unavailable");
    expect(isPausableProviderErrorKind(classifiedUnknownKey.kind)).toBe(true);
    expect(detectProviderErrorBannerInText(agyUnknownKey)?.kind).toBe("unavailable");

    // Generic prefixed executor/provider banners delegate cleanly to classifyRuntimeError
    expect(
      detectProviderErrorBannerInText("⚠ failed to construct executor: upstream stream closed")
        ?.kind,
    ).toBe("transient");
    expect(
      detectProviderErrorBannerInText("❌ Service unavailable while refreshing model token")?.kind,
    ).toBe("transient");

    // Code-fenced or multi-paragraph analytical prose must NOT false-positive
    expect(
      detectProviderErrorBannerInText(
        "```text\n⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found\n```",
      ),
    ).toBeUndefined();
    expect(
      detectProviderErrorBannerInText(
        "During audit we documented that the legacy config referenced an unknown model key.\nLine 2\nLine 3\nLine 4\nLine 5\nLine 6\nLine 7",
      ),
    ).toBeUndefined();
  });

  it("parses and formats canonical harness:provider/model$effort references uniformly", () => {
    const agyFull = parseModelRef("antigravity:antigravity/gemini-4-hydrogen-xhigh");
    expect(agyFull).toEqual({
      harnessId: "antigravity",
      providerId: "antigravity",
      modelId: "gemini-4-hydrogen-xhigh",
      baseValue: "antigravity:antigravity/gemini-4-hydrogen-xhigh",
      canonical: "antigravity:antigravity/gemini-4-hydrogen-xhigh",
    });

    const dshStep = parseModelRef("dsh:stepfun/step-5$max");
    expect(dshStep).toEqual({
      harnessId: "dsh",
      providerId: "stepfun",
      modelId: "step-5",
      effort: "max",
      baseValue: "dsh:stepfun/step-5",
      canonical: "dsh:stepfun/step-5$max",
    });

    const dshNestedSlash = parseModelRef("dsh:custom-gateway/deepseek/deepseek-v4.1-flash$MAX");
    expect(dshNestedSlash).toEqual({
      harnessId: "dsh",
      providerId: "custom-gateway",
      modelId: "deepseek/deepseek-v4.1-flash",
      effort: "max",
      baseValue: "dsh:custom-gateway/deepseek/deepseek-v4.1-flash",
      canonical: "dsh:custom-gateway/deepseek/deepseek-v4.1-flash$max",
    });

    const agyTwoSeg = parseModelRef("antigravity/gemini-4-hydrogen-xhigh", {
      knownHarnessIds: ["antigravity", "dsh"],
      defaultExternalHarnessId: "dsh",
      knownProviderIds: ["stepfun"],
    });
    expect(agyTwoSeg).toEqual({
      harnessId: "antigravity",
      providerId: "antigravity",
      modelId: "gemini-4-hydrogen-xhigh",
      baseValue: "antigravity:antigravity/gemini-4-hydrogen-xhigh",
      canonical: "antigravity:antigravity/gemini-4-hydrogen-xhigh",
    });

    const providerOnDefault = parseModelRef("stepfun/step-5$high", {
      knownHarnessIds: ["antigravity", "dsh"],
      defaultExternalHarnessId: "dsh",
      knownProviderIds: ["stepfun"],
    });
    expect(providerOnDefault).toEqual({
      harnessId: "dsh",
      providerId: "stepfun",
      modelId: "step-5",
      effort: "high",
      baseValue: "dsh:stepfun/step-5",
      canonical: "dsh:stepfun/step-5$high",
    });

    const harnessColon = parseModelRef("antigravity:gemini-4-hydrogen-xhigh");
    expect(harnessColon.baseValue).toBe("antigravity:antigravity/gemini-4-hydrogen-xhigh");

    expect(
      formatModelRef({
        harnessId: "antigravity",
        providerId: "antigravity",
        modelId: "gemini-4-hydrogen-xhigh",
        effort: "XHIGH",
      }),
    ).toBe("antigravity:antigravity/gemini-4-hydrogen-xhigh$xhigh");
  });

  it("detects zero-tool plain-text provider error banners without false positives on analytical prose", () => {
    const agyQuota = detectProviderErrorBannerInText(
      "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h55m12s.\n",
    );
    expect(agyQuota?.kind).toBe("usage_limit");
    // Hard quota exhaustion fails fast (`retryable: false`); transient RPM/TPM 429 stays `retryable: true`.
    expect(agyQuota?.retryable).toBe(false);
    expect(agyQuota?.retryAfterMs).toBe(((3 * 60 + 55) * 60 + 12) * 1_000);

    const transientRateLimit = detectProviderErrorBannerInText(
      "⚠ Rate limit exceeded: too many requests per minute. Retry-After: 5s",
    );
    expect(transientRateLimit?.kind).toBe("usage_limit");
    expect(transientRateLimit?.retryable).toBe(true);
    expect(transientRateLimit?.retryAfterMs).toBe(5_000);

    const doubleEscapedQuota = classifyRuntimeError(
      'Internal error: turn failed: 429 {"error":"{\\"error\\":{\\"message\\":\\"5-hour usage limit reached\\",\\"type\\":\\"exceeded_current_quota_error\\",\\"code\\":\\"exceeded_current_quota_error\\"}}"}',
    );
    expect(doubleEscapedQuota.kind).toBe("usage_limit");
    expect(doubleEscapedQuota.retryable).toBe(false);
    expect(doubleEscapedQuota.errorType).toBe("exceeded_current_quota_error");
    expect(doubleEscapedQuota.message).toBe("5-hour usage limit reached");

    const censorshipBanner = detectProviderErrorBannerInText(
      '{"error":{"message":"The content you provided or machine outputted is blocked.","type":"censorship_blocked"}}',
    );
    expect(censorshipBanner?.kind).toBe("content_blocked");

    const authBanner = detectProviderErrorBannerInText("Please sign in to continue using this runtime.");
    expect(authBanner?.kind).toBe("auth");

    // Normal analytical prose or long outputs mentioning "quota" or "rate limit" must NOT false-positive.
    expect(
      detectProviderErrorBannerInText(
        "In this cohort study, individual quota sampling was applied across 400 older adults to balance regional strata.",
      ),
    ).toBeUndefined();
    expect(
      detectProviderErrorBannerInText(
        "The paper discusses a rate limit on mitochondrial transport in aging skeletal muscle.",
      ),
    ).toBeUndefined();
    expect(
      detectProviderErrorBannerInText(`⚠ Individual quota reached. ${"x".repeat(900)}`),
    ).toBeUndefined();
  });

  it("resolves per-model modalities, capabilities, custom ordered reasoning levels, and declarative param mappings safely", () => {
    const profile = ProviderProfileSchema.parse({
      id: "kimi",
      displayName: "Kimi",
      protocol: "anthropic",
      baseUrl: "https://api.example.com/v1",
      defaultModel: "k3.1-pro",
      vision: false,
      models: [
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
      ],
    });

    const resolved = resolveProviderModelConfig(profile, "k3.1-pro");
    expect(resolved).toMatchObject({
      id: "k3.1-pro",
      contextWindow: 1_048_576,
      maxOutputTokens: 131_072,
      inputModalities: ["text", "image", "video"],
      vision: true,
      capabilities: {
        structuredOutput: true,
        nativeWebSearch: false,
        midConversationSystem: true,
      },
      reasoningLevels: ["low", "high", "max", "deep"],
    });

    // Legacy vision-only config normalizes cleanly to ["text", "image"]
    expect(normalizeModelInputModalities({ vision: true })).toEqual(["text", "image"]);
    expect(normalizeModelInputModalities({ inputModalities: ["pdf", "image"] })).toEqual([
      "text",
      "image",
      "pdf",
    ]);

    // Custom reasoning suffix parses cleanly
    const parsedCustom = parseModelRef("dsh:kimi/k3.1-pro$deep");
    expect(parsedCustom.effort).toBe("deep");
    expect(parsedCustom.baseValue).toBe("dsh:kimi/k3.1-pro");

    // Template mapping substitutes active level and skips when off
    expect(
      resolveReasoningRequestParams(resolved?.reasoningParamMapping, "max", resolved?.reasoningLevels),
    ).toEqual({
      output_config: { effort: "max" },
    });
    expect(
      resolveReasoningRequestParams(resolved?.reasoningParamMapping, "off", resolved?.reasoningLevels),
    ).toBeUndefined();

    // Level-keyed mapping matches exact level, supports wildcard, and never leaks unmatched keys
    const keyed = {
      low: { reasoning_effort: "low" },
      deep: { thinking: { type: "enabled", budget_tokens: 32_768 } },
    };
    expect(resolveReasoningRequestParams(keyed, "deep", ["low", "deep"])).toEqual({
      thinking: { type: "enabled", budget_tokens: 32_768 },
    });
    expect(resolveReasoningRequestParams(keyed, "medium", ["low", "deep"])).toBeUndefined();

    // Prototype-safe deep merge
    const merged = deepMergePlainObjects(
      { model: "k3.1-pro", output_config: { format: "json" } },
      JSON.parse('{"output_config":{"effort":"max"},"__proto__":{"polluted":true}}') as Record<
        string,
        unknown
      >,
    );
    expect(merged).toEqual({
      model: "k3.1-pro",
      output_config: { format: "json", effort: "max" },
    });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("classifies session_not_found ahead of status/RPC codes without false positives and enforces turn-level tail error banner normalization", () => {
    // 1. session_not_found precedence over embedded 429/503/-32000/-32602
    expect(isSessionNotFoundError("Session not found: abc429de-1234")).toBe(true);
    expect(classifyRuntimeError("Session not found: abc429de-1234").kind).toBe("session_not_found");
    expect(classifyRuntimeError("RPC -32000: no such session c503abcd").kind).toBe("session_not_found");
    expect(classifyRuntimeError("JSON-RPC -32602: unknown thread thr_401").kind).toBe("session_not_found");
    expect(isPausableProviderErrorKind("session_not_found")).toBe(false);

    // 2. Strictly excludes model/binary/file ENOENT errors
    expect(isSessionNotFoundError("unknown model key MODEL_PLACEHOLDER_M535: model not found")).toBe(false);
    expect(classifyRuntimeError("unknown model key MODEL_PLACEHOLDER_M535: model not found").kind).toBe(
      "unavailable",
    );
    expect(isSessionNotFoundError("spawn codex ENOENT")).toBe(false);

    // 3. Multi-turn arbitrary-length tail banner detection (repro: 40-turn / 87-tool-call output)
    const longAnalysis = Array.from({ length: 60 }, (_, i) => `Step ${i + 1}: audited module_${i}.ts cleanly.`).join("\n");
    const tailBannerText = `${longAnalysis}\n\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h41m26s.`;
    const detectedTail = detectProviderErrorBannerInText(tailBannerText);
    expect(detectedTail?.kind).toBe("usage_limit");

    // 4. Fenced code block containing banner & ordinary prose must NOT false-positive
    const fencedText = `${longAnalysis}\n\n\`\`\`text\n⚠ Individual quota reached. Please upgrade your subscription.\n\`\`\``;
    expect(detectProviderErrorBannerInText(fencedText)).toBeUndefined();
    expect(detectProviderErrorBannerInText("Error: disk capacity below 10%.")).toBeUndefined();

    // 5. Bidirectional normalizeTurnOutcome clears structuredResult on completed tail banners
    const normalizedCompleted = normalizeTurnOutcome({
      status: "completed",
      text: `{"summary":"partial"}\n\n⚠ Individual quota reached. Please upgrade your subscription.`,
      structuredResult: { summary: "partial" },
    });
    expect(normalizedCompleted.status).toBe("failed");
    expect(normalizedCompleted.errorClass).toBe("usage_limit");
    expect(normalizedCompleted.runtimeError?.kind).toBe("usage_limit");
    expect(normalizedCompleted.structuredResult).toBeUndefined();

    // 6. Failed turn with empty `error` but quota banner in `text` (HostPull path)
    const normalizedFailed = normalizeTurnOutcome({
      status: "failed",
      text: "⚠ Individual quota reached. Resets in 2h.",
    });
    expect(normalizedFailed.status).toBe("failed");
    expect(normalizedFailed.errorClass).toBe("usage_limit");
    expect(normalizedFailed.runtimeError?.kind).toBe("usage_limit");
  });
});
