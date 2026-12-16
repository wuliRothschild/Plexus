import { evaluatePreToolUseHook, readPersistedSettingsOffline } from "./routing-hook.js";
import type { PlexusPaths } from "./paths.js";

// Cordis loads the plugin by file URL. No copy of the host's SDK is required.
export const name = "plexus-routing";
export const inject = ["tools"];

interface Execution {
  name: string;
  arguments: Record<string, unknown>;
}

interface CordisContext {
  on(event: "tools/execute", handler: (exec: Execution, next: () => Promise<unknown>) => Promise<unknown>): void;
}

export interface DshPluginOptions {
  paths?: PlexusPaths;
  env?: NodeJS.ProcessEnv;
}

export function apply(ctx: CordisContext, opts: DshPluginOptions = {}): void {
  ctx.on("tools/execute", async (exec, next) => {
    if (exec.name !== "subagent") return next();
    const env = opts.env ?? process.env;
    const policy = readPersistedSettingsOffline(opts.paths, env).subagentRouting;
    const decision = evaluatePreToolUseHook(
      { toolCall: { name: exec.name, args: exec.arguments } },
      policy,
      { hostId: "dsh", env },
    );
    if (decision.decision !== "deny") return next();
    const message = decision.reason ?? "Delegate through Plexus.";
    return {
      content: [{ type: "text", text: message }],
      isError: true,
      error: { message, info: { name: "PlexusRouting", code: "PLEXUS_ROUTING" } },
    };
  });
}
