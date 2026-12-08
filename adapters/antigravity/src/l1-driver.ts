import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type {
  AdapterCapabilities,
  HarnessAdapter,
  ModelTarget,
  ResumeSessionInput,
  RuntimeDriver,
  SendTurnInput,
  SessionRecord,
  SpawnSessionInput,
  TurnOutcome,
  UiSurfacePlugin,
} from "@plexus/protocol";

const execFileAsync = promisify(execFile);

export type CliCommandRunner = (
  cmd: string,
  args: string[],
  opts?: { cwd?: string; signal?: AbortSignal },
) => Promise<{ stdout: string; stderr: string }>;

export interface AntigravityL1Options {
  lsAddress?: string;
  csrfToken?: string;
  agyBinary?: string;
  env?: NodeJS.ProcessEnv;
  cliRunner?: CliCommandRunner;
  fetchImpl?: typeof fetch;
  uiSurface?: UiSurfacePlugin;
}

interface TrackedAntigravitySession {
  record: SessionRecord;
  transport: "connect" | "agy-cli";
  abortController?: AbortController;
}

const defaultCliRunner: CliCommandRunner = async (cmd, args, opts) => {
  const res = await execFileAsync(cmd, args, {
    cwd: opts?.cwd,
    signal: opts?.signal,
    windowsHide: true,
    timeout: 30_000,
  });
  return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
};

function normalizeBaseUrl(rawAddress: string): string {
  const trimmed = rawAddress.trim().replace(/\/+$/, "");
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `http://${trimmed}`;
}

function extractRpcText(payload: Record<string, unknown>): string {
  if (typeof payload.text === "string" && payload.text.trim()) return payload.text;
  if (typeof payload.reply === "string" && payload.reply.trim()) return payload.reply;
  const msg = payload.message as Record<string, unknown> | undefined;
  if (msg && typeof msg.text === "string" && msg.text.trim()) return msg.text;
  if (msg && typeof msg.content === "string" && msg.content.trim()) return msg.content;
  const conv = payload.conversation as { messages?: Array<{ text?: string; role?: string }> } | undefined;
  const last = conv?.messages?.[conv.messages.length - 1];
  if (last?.text) return last.text;
  return "";
}

function tryExtractJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
    if (fenced?.[1]) {
      try {
        return JSON.parse(fenced[1].trim());
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}

/**
 * Antigravity L1 Native Runtime Driver.
 *
 * Uses official Antigravity Connect JSON HTTP RPC (`ConversationService`) when
 * `$ANTIGRAVITY_LS_ADDRESS` & `$ANTIGRAVITY_CSRF_TOKEN` are present, or falls back
 * to the official `agy` CLI. Enforces strict Model-to-Runtime Sovereignty.
 */
export class AntigravityL1RuntimeDriver implements RuntimeDriver {
  readonly harnessId = "antigravity" as const;
  readonly tier = "L1" as const;

  private readonly env: NodeJS.ProcessEnv;
  private readonly agyBinary: string;
  private readonly cliRunner: CliCommandRunner;
  private readonly fetchImpl: typeof fetch;
  private readonly explicitLsAddress?: string;
  private readonly explicitCsrfToken?: string;
  private readonly sessions = new Map<string, TrackedAntigravitySession>();

  constructor(options: AntigravityL1Options = {}) {
    this.env = options.env ?? process.env;
    this.explicitLsAddress = options.lsAddress;
    this.explicitCsrfToken = options.csrfToken;
    this.agyBinary = options.agyBinary ?? "agy";
    this.cliRunner = options.cliRunner ?? defaultCliRunner;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  private getConnectCredentials(): { baseUrl: string; csrfToken: string } | undefined {
    const lsAddress = (this.explicitLsAddress ?? this.env.ANTIGRAVITY_LS_ADDRESS)?.trim();
    const csrfToken = (this.explicitCsrfToken ?? this.env.ANTIGRAVITY_CSRF_TOKEN)?.trim();
    if (!lsAddress || !csrfToken) return undefined;
    return { baseUrl: normalizeBaseUrl(lsAddress), csrfToken };
  }

  private async hasAgyCli(): Promise<boolean> {
    try {
      await this.cliRunner(this.agyBinary, ["--version"]);
      return true;
    } catch {
      return false;
    }
  }

  async isAvailable(): Promise<boolean> {
    if (this.getConnectCredentials()) return true;
    return this.hasAgyCli();
  }

  ownsModel(target: ModelTarget): boolean {
    const provider = target.providerId.trim();
    if (provider && provider !== "antigravity" && provider !== "default") {
      return false;
    }
    return target.harnessId === "antigravity" || provider === "antigravity";
  }

  private async callConversationService<T = Record<string, unknown>>(
    creds: { baseUrl: string; csrfToken: string },
    method: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T> {
    const res = await this.fetchImpl(
      `${creds.baseUrl}/product.v1.ConversationService/${method}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": creds.csrfToken,
        },
        body: JSON.stringify(body),
        signal,
      },
    );
    const raw = await res.text();
    if (!res.ok) {
      throw new Error(
        `Antigravity ConversationService.${method} failed (${res.status}): ${raw || res.statusText}`,
      );
    }
    return (raw ? JSON.parse(raw) : {}) as T;
  }

  async spawnSession(input: SpawnSessionInput): Promise<SessionRecord> {
    if (!this.ownsModel(input.modelTarget)) {
      throw new Error(
        `Antigravity L1 driver cannot execute foreign model "${input.modelTarget.providerId}/${input.modelTarget.modelId}" (Model-to-Runtime Sovereignty enforced).`,
      );
    }

    const now = Date.now();
    const creds = this.getConnectCredentials();

    if (creds) {
      const rpcRes = await this.callConversationService<{
        conversation?: { id?: string };
        conversationId?: string;
        id?: string;
      }>(creds, "CreateConversation", {
        title: `Plexus ${input.role ?? "Agent"} (${input.sessionId})`,
        model: input.modelTarget.modelId,
        tags: ["plexus", ...(input.role ? [input.role] : [])],
        prompt: [{ text: input.systemPrompt || "Initialized Plexus native session." }],
      });

      const nativeId = rpcRes.conversation?.id ?? rpcRes.conversationId ?? rpcRes.id;
      if (!nativeId) {
        throw new Error("Antigravity CreateConversation response did not return conversation id.");
      }

      const record: SessionRecord = {
        sessionId: input.sessionId,
        harnessId: "antigravity",
        runtimeTier: "L1",
        modelTarget: input.modelTarget,
        nativeSessionId: nativeId,
        nativeDeepLink: `conversation://${nativeId}`,
        cwd: input.cwd,
        workspaceMode: "inherit",
        status: "idle",
        parentSessionId: input.parentSessionId,
        role: input.role,
        createdAt: now,
        updatedAt: now,
      };
      this.sessions.set(input.sessionId, { record, transport: "connect" });
      return record;
    }

    if (await this.hasAgyCli()) {
      const cliOut = await this.cliRunner(
        this.agyBinary,
        [
          "chat",
          "--new",
          "--model",
          input.modelTarget.modelId,
          "--json",
          input.systemPrompt || "Initialized Plexus native session.",
        ],
        { cwd: input.cwd },
      );

      let nativeId = `agy-cli-${input.sessionId}`;
      try {
        const parsed = JSON.parse(cliOut.stdout) as { conversationId?: string; id?: string };
        nativeId = parsed.conversationId ?? parsed.id ?? nativeId;
      } catch {
        const line = cliOut.stdout.trim();
        if (line && /^[a-zA-Z0-9._-]+$/.test(line)) nativeId = line;
      }

      const record: SessionRecord = {
        sessionId: input.sessionId,
        harnessId: "antigravity",
        runtimeTier: "L1",
        modelTarget: input.modelTarget,
        nativeSessionId: nativeId,
        nativeDeepLink: `conversation://${nativeId}`,
        cwd: input.cwd,
        workspaceMode: "inherit",
        status: "idle",
        parentSessionId: input.parentSessionId,
        role: input.role,
        createdAt: now,
        updatedAt: now,
      };
      this.sessions.set(input.sessionId, { record, transport: "agy-cli" });
      return record;
    }

    throw new Error(
      "Antigravity L1 runtime unavailable: set ANTIGRAVITY_LS_ADDRESS + ANTIGRAVITY_CSRF_TOKEN (active Antigravity session) or ensure 'agy' CLI is installed on PATH.",
    );
  }

  async resumeSession(input: ResumeSessionInput): Promise<SessionRecord> {
    const existing = this.sessions.get(input.sessionId);
    if (existing) {
      return existing.record;
    }

    const modelTarget: ModelTarget = input.modelTarget ?? {
      harnessId: "antigravity",
      providerId: "antigravity",
      modelId: "default",
    };
    if (!this.ownsModel(modelTarget)) {
      throw new Error(
        `Antigravity L1 driver cannot resume foreign model "${modelTarget.providerId}/${modelTarget.modelId}" (Model-to-Runtime Sovereignty enforced).`,
      );
    }

    const creds = this.getConnectCredentials();
    const transport: "connect" | "agy-cli" | undefined = creds
      ? "connect"
      : (await this.hasAgyCli())
        ? "agy-cli"
        : undefined;
    if (!transport) {
      throw new Error(
        "Antigravity L1 runtime unavailable: set ANTIGRAVITY_LS_ADDRESS + ANTIGRAVITY_CSRF_TOKEN (active Antigravity session) or ensure 'agy' CLI is installed on PATH.",
      );
    }

    const now = Date.now();
    const record: SessionRecord = {
      sessionId: input.sessionId,
      harnessId: "antigravity",
      runtimeTier: "L1",
      modelTarget,
      nativeSessionId: input.nativeSessionId,
      nativeDeepLink: `conversation://${input.nativeSessionId}`,
      cwd: input.cwd,
      workspaceMode: "inherit",
      status: "idle",
      parentSessionId: input.parentSessionId,
      role: input.role,
      createdAt: now,
      updatedAt: now,
    };
    this.sessions.set(input.sessionId, { record, transport });
    return record;
  }

  async sendTurn(
    input: SendTurnInput,
    onEvent?: (event: {
      kind: "token" | "reasoning" | "tool_start" | "tool_end" | "usage";
      data: Record<string, unknown>;
    }) => void,
  ): Promise<TurnOutcome> {
    const entry = this.sessions.get(input.sessionId);
    if (!entry) {
      throw new Error(`Unknown Antigravity session "${input.sessionId}"`);
    }

    const abortController = new AbortController();
    entry.abortController = abortController;
    if (input.signal) {
      input.signal.addEventListener("abort", () => abortController.abort(), { once: true });
    }
    entry.record = { ...entry.record, status: "running", updatedAt: Date.now() };

    const promptText = input.outputSchema
      ? `${input.prompt}\n\n---\nWhen you have finished, return your final result as a JSON value conforming to this JSON Schema:\n\n${JSON.stringify(input.outputSchema, null, 2)}\n\nReturn the conforming JSON directly — do not wrap it or add commentary.`
      : input.prompt;

    try {
      let text = "";
      let inputTokens: number | undefined;
      let outputTokens: number | undefined;
      let cachedReadTokens: number | undefined;
      let cachedWriteTokens: number | undefined;
      let thoughtTokens: number | undefined;
      let totalTokens: number | undefined;

      const assignUsage = (rawUsage: unknown) => {
        if (!rawUsage || typeof rawUsage !== "object") return;
        const u = rawUsage as Record<string, unknown>;
        const pick = (...keys: string[]) => {
          for (const k of keys) {
            const v = u[k];
            if (typeof v === "number" && Number.isFinite(v) && v >= 0) return Math.round(v);
          }
          return undefined;
        };
        inputTokens = pick("inputTokens", "input_tokens", "promptTokens", "prompt_tokens");
        outputTokens = pick("outputTokens", "output_tokens", "completionTokens", "completion_tokens");
        cachedReadTokens = pick("cachedReadTokens", "cacheReadTokens", "cache_read_input_tokens", "cachedTokens");
        cachedWriteTokens = pick("cachedWriteTokens", "cacheWriteTokens", "cache_creation_input_tokens");
        thoughtTokens = pick("thoughtTokens", "reasoningTokens", "reasoning_tokens");
        const explicitTotal = pick("totalTokens", "total_tokens", "total");
        if (explicitTotal !== undefined) {
          totalTokens = explicitTotal;
        } else if (
          inputTokens !== undefined ||
          outputTokens !== undefined ||
          cachedReadTokens !== undefined ||
          cachedWriteTokens !== undefined
        ) {
          totalTokens =
            (inputTokens ?? 0) +
            (outputTokens ?? 0) +
            (cachedReadTokens ?? 0) +
            (cachedWriteTokens ?? 0);
        }
      };

      if (entry.transport === "connect") {
        const creds = this.getConnectCredentials();
        if (!creds) {
          throw new Error("Antigravity Connect credentials lost mid-session.");
        }
        try {
          const rpcRes = await this.callConversationService<Record<string, unknown>>(
            creds,
            "SendMessage",
            {
              conversationId: entry.record.nativeSessionId,
              prompt: [{ text: promptText }],
              ...(input.images?.length
                ? {
                    attachments: input.images.map((img) => ({
                      mimeType: img.mimeType,
                      base64Data: img.base64Data,
                    })),
                  }
                : {}),
            },
            abortController.signal,
          );
          text = extractRpcText(rpcRes);
          const rpcMeta = rpcRes._meta as Record<string, unknown> | undefined;
          assignUsage(rpcRes.usage ?? rpcMeta?.usage);
        } catch (sendErr) {
          const msg = sendErr instanceof Error ? sendErr.message : String(sendErr);
          if (!/\b(404|unimplemented)\b/i.test(msg)) {
            throw sendErr;
          }
          // Fallback to documented CreateConversation + GetConversation polling when SendMessage is absent.
          const created = await this.callConversationService<{
            conversation?: { id?: string };
          }>(
            creds,
            "CreateConversation",
            {
              title: `Plexus Turn (${entry.record.sessionId})`,
              model: entry.record.modelTarget.modelId,
              tags: ["plexus"],
              prompt: [{ text: promptText }],
            },
            abortController.signal,
          );
          const turnConvId = created.conversation?.id ?? entry.record.nativeSessionId;
          if (!turnConvId) {
            throw sendErr;
          }
          const deadline = Date.now() + 120_000;
          while (Date.now() < deadline && !abortController.signal.aborted) {
            const stateRes = await this.callConversationService<{
              conversation?: {
                state?: { summary?: string; runState?: string };
                status?: string;
              };
            }>(creds, "GetConversation", { conversationId: turnConvId }, abortController.signal);
            const conv = stateRes.conversation;
            const runState = conv?.state?.runState ?? conv?.status ?? "";
            if (runState === "RUN_STATE_IDLE" || runState === "completed" || runState === "idle") {
              text = conv?.state?.summary ?? "";
              break;
            }
            if (runState === "failed" || runState === "cancelled") {
              throw new Error(`Antigravity conversation ${turnConvId} ended with ${runState}`);
            }
            await new Promise((r) => setTimeout(r, 350));
          }
        }
      } else {
        const res = await this.cliRunner(
          this.agyBinary,
          [
            "chat",
            "--conversation",
            entry.record.nativeSessionId!,
            "--model",
            entry.record.modelTarget.modelId,
            "--json",
            promptText,
          ],
          { cwd: entry.record.cwd, signal: abortController.signal },
        );
        try {
          const parsed = JSON.parse(res.stdout) as Record<string, unknown>;
          text = extractRpcText(parsed) || res.stdout.trim();
          const parsedMeta = parsed._meta as Record<string, unknown> | undefined;
          assignUsage(parsed.usage ?? parsedMeta?.usage);
        } catch {
          text = res.stdout.trim();
        }
      }

      if (text) {
        onEvent?.({ kind: "token", data: { sessionId: input.sessionId, delta: text } });
      }
      if (
        inputTokens !== undefined ||
        outputTokens !== undefined ||
        totalTokens !== undefined
      ) {
        onEvent?.({
          kind: "usage",
          data: {
            inputTokens: inputTokens ?? 0,
            outputTokens: outputTokens ?? 0,
            ...(cachedReadTokens !== undefined ? { cachedTokens: cachedReadTokens, cachedReadTokens } : {}),
            ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
            ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
            ...(totalTokens !== undefined ? { totalTokens } : {}),
            source: "provider",
          },
        });
      }

      const structuredResult = input.outputSchema ? tryExtractJson(text) : undefined;
      entry.record = { ...entry.record, status: "completed", updatedAt: Date.now() };
      return {
        status: "completed",
        text,
        ...(structuredResult !== undefined ? { structuredResult } : {}),
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
        ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
        ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
        ...(totalTokens !== undefined ? { totalTokens } : {}),
        ...(totalTokens !== undefined ? { usageSource: "provider" as const } : {}),
      };
    } catch (err) {
      const cancelled = abortController.signal.aborted;
      entry.record = {
        ...entry.record,
        status: cancelled ? "cancelled" : "failed",
        updatedAt: Date.now(),
      };
      return {
        status: cancelled ? "cancelled" : "failed",
        text: "",
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      entry.abortController = undefined;
    }
  }

  async cancelSession(sessionId: string): Promise<void> {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    entry.abortController?.abort();
    const creds = this.getConnectCredentials();
    if (entry.transport === "connect" && creds && entry.record.nativeSessionId) {
      try {
        await this.callConversationService(creds, "CancelConversation", {
          conversationId: entry.record.nativeSessionId,
        });
      } catch {
        // Ignore remote cancel if session already closed.
      }
    }
    entry.record = { ...entry.record, status: "cancelled", updatedAt: Date.now() };
  }

  async getSessionStatus(sessionId: string): Promise<SessionRecord | undefined> {
    const entry = this.sessions.get(sessionId);
    if (!entry) return undefined;
    const creds = this.getConnectCredentials();
    if (entry.transport === "connect" && creds && entry.record.nativeSessionId) {
      try {
        const res = await this.callConversationService<{ conversation?: { status?: string } }>(
          creds,
          "GetConversation",
          { conversationId: entry.record.nativeSessionId },
        );
        const remoteStatus = res.conversation?.status;
        if (
          remoteStatus === "idle" ||
          remoteStatus === "running" ||
          remoteStatus === "waiting" ||
          remoteStatus === "completed" ||
          remoteStatus === "failed" ||
          remoteStatus === "cancelled"
        ) {
          entry.record = { ...entry.record, status: remoteStatus, updatedAt: Date.now() };
        }
      } catch {
        // Preserve last local known state on transient inspection error.
      }
    }
    return entry.record;
  }
}

export class AntigravityHarnessAdapter implements HarnessAdapter {
  readonly runtime: AntigravityL1RuntimeDriver;
  readonly uiSurface?: UiSurfacePlugin;

  constructor(options: AntigravityL1Options = {}) {
    this.runtime = new AntigravityL1RuntimeDriver(options);
    this.uiSurface = options.uiSurface;
  }

  async capabilities(): Promise<AdapterCapabilities> {
    const available = await this.runtime.isAvailable();
    return {
      harnessId: "antigravity",
      displayName: "Google Antigravity",
      tiers: ["L1", "L2"],
      nativeRuntimeAvailable: available,
      nativeUiPushAvailable: true,
      supportsNativeDeepLink: true,
      ownedModelPrefixes: ["antigravity/"],
    };
  }
}
