import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import {
  formatModelRef,
  normalizeOrderedReasoningLevels,
  parseModelRef,
  resolveProviderModelConfig,
  type HarnessAdapter,
  type HarnessProfile,
  type ProviderProfile,
  type RuntimeCatalogModel,
  type RuntimeModelCatalogEntry,
  type RuntimeModelCatalogResponse,
} from "@plexus/protocol";
import type { HarnessRegistryStore } from "../config/harnesses.js";
import type { ProviderRegistryStore } from "../config/providers.js";

const execFileAsync = promisify(execFile);

const KNOWN_EFFORTS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const SUFFIX_EFFORT_RE = /-(low|medium|high|xhigh|max)$/i;

function normalizeEffortList(raw: readonly string[] | undefined): string[] | undefined {
  if (!raw || raw.length === 0) return undefined;
  const order = ["low", "medium", "high", "xhigh", "max", "minimal"];
  const unique = Array.from(
    new Set(
      raw
        .map((x) => x.trim().toLowerCase())
        .filter((x) => x.length > 0 && x !== "off" && x !== "none" && x !== "disabled" && KNOWN_EFFORTS.has(x)),
    ),
  );
  if (unique.length === 0) return undefined;
  unique.sort((a, b) => {
    const ia = order.indexOf(a);
    const ib = order.indexOf(b);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });
  return unique;
}

function slugifyProvider(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function stripYamlQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function mergeCatalogModels(
  harnessId: string,
  lists: ReadonlyArray<{ sourcePriority: number; models: readonly RuntimeCatalogModel[] }>,
): RuntimeCatalogModel[] {
  const orderedKeys: string[] = [];
  const merged = new Map<string, { priority: number; model: RuntimeCatalogModel }>();

  for (const group of lists) {
    for (const item of group.models) {
      const modelId = item.modelId.trim();
      if (!modelId) continue;
      const providerId = item.providerId.trim() || harnessId;
      const key = `${providerId.toLowerCase()}/${modelId}`;
      const normalizedEfforts = SUFFIX_EFFORT_RE.test(modelId)
        ? undefined
        : item.source === "provider"
          ? normalizeOrderedReasoningLevels(item.reasoningLevels)
          : normalizeEffortList(item.reasoningLevels);
      const canonicalValue = formatModelRef({ harnessId, providerId, modelId });

      const existing = merged.get(key);
      if (!existing) {
        orderedKeys.push(key);
        merged.set(key, {
          priority: group.sourcePriority,
          model: {
            ...item,
            value: canonicalValue,
            providerId,
            modelId,
            ...(normalizedEfforts ? { reasoningLevels: normalizedEfforts } : {}),
          },
        });
        continue;
      }

      const combinedEfforts = SUFFIX_EFFORT_RE.test(modelId)
        ? undefined
        : item.source === "provider" && normalizedEfforts && normalizedEfforts.length > 0
          ? normalizedEfforts
          : existing.model.source === "provider" &&
              existing.model.reasoningLevels &&
              existing.model.reasoningLevels.length > 0
            ? existing.model.reasoningLevels
            : normalizeOrderedReasoningLevels([
                ...(existing.model.reasoningLevels ?? []),
                ...(normalizedEfforts ?? []),
              ]);
      const preferIncoming = group.sourcePriority < existing.priority;
      const best = preferIncoming ? item : existing.model;
      const other = preferIncoming ? existing.model : item;
      const bestLabel =
        best.label && best.label !== best.modelId
          ? best.label
          : other.label || best.modelId;
      const contextWindow = best.contextWindow ?? other.contextWindow;
      const maxOutputTokens = best.maxOutputTokens ?? other.maxOutputTokens;
      const inputModalities = best.inputModalities ?? other.inputModalities;
      const capabilities = best.capabilities ?? other.capabilities;

      merged.set(key, {
        priority: Math.min(existing.priority, group.sourcePriority),
        model: {
          value: canonicalValue,
          providerId: best.providerId || providerId,
          ...(best.providerLabel || other.providerLabel
            ? { providerLabel: best.providerLabel || other.providerLabel }
            : {}),
          modelId,
          label: bestLabel,
          ...(contextWindow !== undefined ? { contextWindow } : {}),
          ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
          ...(inputModalities ? { inputModalities } : {}),
          ...(capabilities ? { capabilities } : {}),
          ...(combinedEfforts ? { reasoningLevels: combinedEfforts } : {}),
          source: best.source,
        },
      });
    }
  }

  return orderedKeys.map((k) => merged.get(k)!.model);
}

/**
 * Parses tab-separated CLI model listings (e.g. `agy models`: `<modelId>\t<DisplayName>`).
 */
export function parseCliTabModelsOutput(stdout: string, harnessId: string): RuntimeCatalogModel[] {
  const out: RuntimeCatalogModel[] = [];
  const seen = new Set<string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.includes("\t")) continue;
    const parts = line.split("\t").map((p) => p.trim()).filter(Boolean);
    if (parts.length === 0) continue;
    const modelId = parts[0]!;
    if (/\s/.test(modelId) || /^(fetching|error|usage|warning)/i.test(modelId)) continue;
    if (seen.has(modelId)) continue;
    seen.add(modelId);
    const displayName = parts.slice(1).join(" ").trim();
    out.push({
      value: formatModelRef({ harnessId, providerId: harnessId, modelId }),
      providerId: harnessId,
      modelId,
      label: displayName && displayName !== modelId ? `${displayName} · ${modelId}` : modelId,
      source: "native",
    });
  }
  return out;
}

interface AcpSelectOptionLike {
  value?: unknown;
  name?: unknown;
  options?: unknown;
}

function flattenAcpSelectOptions(rawOptions: unknown): Array<{ value: string; name?: string }> {
  if (!Array.isArray(rawOptions)) return [];
  const out: Array<{ value: string; name?: string }> = [];
  for (const entry of rawOptions) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as AcpSelectOptionLike;
    if (Array.isArray(rec.options)) {
      out.push(...flattenAcpSelectOptions(rec.options));
    } else if (typeof rec.value === "string" && rec.value.trim()) {
      out.push({
        value: rec.value.trim(),
        ...(typeof rec.name === "string" && rec.name.trim() ? { name: rec.name.trim() } : {}),
      });
    }
  }
  return out;
}

/**
 * Extracts passive model metadata returned by ACP `session/new`, `session/resume`, or `session/load`.
 */
export function extractAcpSessionModels(
  harnessId: string,
  sessionRes: {
    models?: { availableModels?: Array<{ modelId?: string; name?: string | null }> } | null;
    configOptions?: unknown[] | null;
  },
): RuntimeCatalogModel[] {
  const configOptions = Array.isArray(sessionRes.configOptions) ? sessionRes.configOptions : [];
  let globalEfforts: string[] | undefined;

  for (const rawOpt of configOptions) {
    if (!rawOpt || typeof rawOpt !== "object") continue;
    const opt = rawOpt as { category?: unknown; id?: unknown; type?: unknown; options?: unknown };
    if (
      opt.type === "select" &&
      (opt.category === "thought_level" ||
        opt.id === "thought_level" ||
        opt.id === "reasoning_effort")
    ) {
      globalEfforts = normalizeEffortList(
        flattenAcpSelectOptions(opt.options).map((o) => o.value),
      );
      break;
    }
  }

  const collected: RuntimeCatalogModel[] = [];

  const pushEntry = (providerId: string, modelId: string, label?: string) => {
    const cleanMod = modelId.trim();
    if (!cleanMod || cleanMod.toLowerCase() === "default") return;
    const cleanProv = providerId.trim() || harnessId;
    const efforts = SUFFIX_EFFORT_RE.test(cleanMod) ? undefined : globalEfforts;
    collected.push({
      value: formatModelRef({ harnessId, providerId: cleanProv, modelId: cleanMod }),
      providerId: cleanProv,
      modelId: cleanMod,
      label: label && label !== cleanMod ? `${label} · ${cleanMod}` : cleanMod,
      ...(efforts ? { reasoningLevels: efforts } : {}),
      source: "native",
    });
  };

  for (const rawOpt of configOptions) {
    if (!rawOpt || typeof rawOpt !== "object") continue;
    const opt = rawOpt as { category?: unknown; id?: unknown; type?: unknown; options?: unknown };
    if (opt.type !== "select" || (opt.category !== "model" && opt.id !== "model")) continue;
    for (const item of flattenAcpSelectOptions(opt.options)) {
      if (item.value.startsWith("[")) {
        try {
          const parsed = JSON.parse(item.value) as unknown;
          if (
            Array.isArray(parsed) &&
            parsed.length >= 2 &&
            typeof parsed[0] === "string" &&
            typeof parsed[1] === "string"
          ) {
            pushEntry(parsed[0], parsed[1], item.name);
            continue;
          }
        } catch {
          // Ignore malformed JSON option and fall back to string parsing.
        }
      }
      const slashIdx = item.value.indexOf("/");
      if (slashIdx > 0) {
        pushEntry(item.value.slice(0, slashIdx), item.value.slice(slashIdx + 1), item.name);
      } else {
        pushEntry(harnessId, item.value, item.name);
      }
    }
  }

  for (const avail of sessionRes.models?.availableModels ?? []) {
    const mod = avail.modelId?.trim();
    if (!mod) continue;
    pushEntry(harnessId, mod, avail.name ?? undefined);
  }

  return mergeCatalogModels(harnessId, [{ sourcePriority: 0, models: collected }]);
}

/**
 * Strictly read-only TOML scanner for Kimi Code `[models."<key>"]` declarations.
 */
export function readKimiConfigModels(
  harnessId: string,
  opts: { userHome?: string } = {},
): RuntimeCatalogModel[] {
  const userHome = opts.userHome ?? process.env.USERPROFILE ?? process.env.HOME ?? homedir();
  const candidates = [
    join(userHome, ".kimi-code", "config.toml"),
    join(userHome, ".kimi", "config.toml"),
  ];
  const collected: RuntimeCatalogModel[] = [];

  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue;
    let content = "";
    try {
      content = readFileSync(filePath, "utf8");
    } catch {
      continue;
    }

    let current: {
      provider?: string;
      model?: string;
      efforts?: string[];
      contextWindow?: number;
      maxOutputTokens?: number;
    } | null = null;
    const flush = () => {
      if (!current?.model) return;
      const prov = current.provider || harnessId;
      const efforts = normalizeEffortList(current.efforts);
      collected.push({
        value: formatModelRef({ harnessId, providerId: prov, modelId: current.model }),
        providerId: prov,
        modelId: current.model,
        label: current.model,
        ...(current.contextWindow !== undefined ? { contextWindow: current.contextWindow } : {}),
        ...(current.maxOutputTokens !== undefined
          ? { maxOutputTokens: current.maxOutputTokens }
          : {}),
        ...(efforts ? { reasoningLevels: efforts } : {}),
        source: "native",
      });
    };

    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      if (line.startsWith("[")) {
        flush();
        const modMatch = /^\[models\.(?:"([^"]+)"|'([^']+)'|([^\]]+))\]$/.exec(line);
        current = modMatch ? {} : null;
        continue;
      }
      if (!current) continue;
      const provMatch = /^provider\s*=\s*(?:"([^"]+)"|'([^']+)')/.exec(line);
      if (provMatch) {
        current.provider = provMatch[1] ?? provMatch[2];
        continue;
      }
      const modelMatch = /^model\s*=\s*(?:"([^"]+)"|'([^']+)')/.exec(line);
      if (modelMatch) {
        current.model = modelMatch[1] ?? modelMatch[2];
        continue;
      }
      const ctxMatch = /^(?:max_context_size|context_window|context_length)\s*=\s*(\d+)/.exec(line);
      if (ctxMatch?.[1]) {
        const n = Number(ctxMatch[1]);
        if (Number.isInteger(n) && n > 0) current.contextWindow = n;
        continue;
      }
      const outMatch = /^(?:max_output_tokens|max_tokens)\s*=\s*(\d+)/.exec(line);
      if (outMatch?.[1]) {
        const n = Number(outMatch[1]);
        if (Number.isInteger(n) && n > 0) current.maxOutputTokens = n;
        continue;
      }
      const effMatch = /^support_efforts\s*=\s*\[([^\]]*)\]/.exec(line);
      if (effMatch?.[1]) {
        const items: string[] = [];
        for (const token of effMatch[1].matchAll(/"([^"]+)"|'([^']+)'/g)) {
          const val = (token[1] ?? token[2] ?? "").trim();
          if (val) items.push(val);
        }
        current.efforts = items;
      }
    }
    flush();
  }

  return mergeCatalogModels(harnessId, [{ sourcePriority: 0, models: collected }]);
}

/**
 * Strictly read-only YAML scanner for DSH `--profile <name>` `cordis.patch.yml` model declarations.
 */
export function readDshConfigModels(
  harnessId: string,
  opts: { args?: readonly string[]; userHome?: string } = {},
): RuntimeCatalogModel[] {
  const userHome = opts.userHome ?? process.env.USERPROFILE ?? process.env.HOME ?? homedir();
  const args = opts.args ?? [];
  let profileName = "acp";
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--profile" && typeof args[i + 1] === "string" && args[i + 1]!.trim()) {
      profileName = args[i + 1]!.trim();
      break;
    }
    if (a.startsWith("--profile=")) {
      const candidate = a.slice("--profile=".length).trim();
      if (candidate) {
        profileName = candidate;
        break;
      }
    }
  }
  if (/[/\\]/.test(profileName) || profileName === "..") {
    profileName = "acp";
  }

  const patchPath = join(userHome, ".dsh", "profiles", profileName, "cordis.patch.yml");
  if (!existsSync(patchPath)) return [];

  let content = "";
  try {
    content = readFileSync(patchPath, "utf8");
  } catch {
    return [];
  }

  const collected: RuntimeCatalogModel[] = [];
  const lines = content.split(/\r?\n/);
  let providersIndent = -1;
  let provIndent = -1;
  let currentProvId: string | undefined;
  let currentProvLabel: string | undefined;
  let modelsIndent = -1;
  let currentModelId: string | undefined;
  let currentContextWindow: number | undefined;
  let currentMaxOutputTokens: number | undefined;
  let currentInputs: Array<"text" | "image" | "video" | "pdf"> = [];
  let inputIndent = -1;
  let currentEfforts: string[] = [];
  let effortsIndent = -1;

  const normalizeModality = (raw: string): "text" | "image" | "video" | "pdf" | undefined => {
    const cleaned = stripYamlQuotes(raw).toLowerCase();
    if (cleaned === "text" || cleaned === "image" || cleaned === "video" || cleaned === "pdf") {
      return cleaned;
    }
    return undefined;
  };

  const flushModel = () => {
    if (!currentProvId || !currentModelId) return;
    const efforts = normalizeEffortList(currentEfforts);
    const dedupInputs = Array.from(new Set(currentInputs));
    collected.push({
      value: formatModelRef({ harnessId, providerId: currentProvId, modelId: currentModelId }),
      providerId: currentProvId,
      ...(currentProvLabel ? { providerLabel: currentProvLabel } : {}),
      modelId: currentModelId,
      label: currentModelId,
      ...(currentContextWindow !== undefined ? { contextWindow: currentContextWindow } : {}),
      ...(currentMaxOutputTokens !== undefined ? { maxOutputTokens: currentMaxOutputTokens } : {}),
      ...(dedupInputs.length > 0 ? { inputModalities: dedupInputs } : {}),
      ...(efforts ? { reasoningLevels: efforts } : {}),
      source: "native",
    });
    currentModelId = undefined;
    currentContextWindow = undefined;
    currentMaxOutputTokens = undefined;
    currentInputs = [];
    inputIndent = -1;
    currentEfforts = [];
    effortsIndent = -1;
  };

  for (const rawLine of lines) {
    const withoutComment = rawLine.replace(/#.*$/, "");
    if (!withoutComment.trim()) continue;
    const indent = withoutComment.length - withoutComment.trimStart().length;
    const trimmed = withoutComment.trim();

    if (providersIndent === -1) {
      if (trimmed === "providers:") {
        providersIndent = indent;
      }
      continue;
    }

    if (indent <= providersIndent && !trimmed.startsWith("-")) {
      flushModel();
      providersIndent = -1;
      provIndent = -1;
      currentProvId = undefined;
      modelsIndent = -1;
      continue;
    }

    if (effortsIndent !== -1 && indent <= effortsIndent) {
      effortsIndent = -1;
    }
    if (inputIndent !== -1 && indent <= inputIndent) {
      inputIndent = -1;
    }
    if (modelsIndent !== -1 && indent <= modelsIndent && !trimmed.startsWith("-")) {
      flushModel();
      modelsIndent = -1;
    }

    if (provIndent === -1 || indent === provIndent) {
      const pMatch = /^([^:\s][^:]*):\s*$/.exec(trimmed);
      if (pMatch && !trimmed.startsWith("-")) {
        flushModel();
        provIndent = indent;
        currentProvId = stripYamlQuotes(pMatch[1]!);
        currentProvLabel = undefined;
        modelsIndent = -1;
        continue;
      }
    }

    if (!currentProvId || indent <= provIndent) continue;

    if (modelsIndent === -1) {
      const dispMatch = /^displayName:\s*(.+)$/.exec(trimmed);
      if (dispMatch?.[1]) {
        currentProvLabel = stripYamlQuotes(dispMatch[1]);
        continue;
      }
      if (trimmed === "models:") {
        modelsIndent = indent;
        continue;
      }
      continue;
    }

    const itemIdMatch = /^-\s*id:\s*(.+)$/.exec(trimmed);
    if (itemIdMatch?.[1]) {
      flushModel();
      currentModelId = stripYamlQuotes(itemIdMatch[1]);
      continue;
    }
    if (!currentModelId) continue;

    const cwMatch = /^contextWindow:\s*(\d+)\s*$/.exec(trimmed);
    if (cwMatch?.[1]) {
      const n = Number(cwMatch[1]);
      if (Number.isInteger(n) && n > 0) currentContextWindow = n;
      continue;
    }
    const maxTokMatch = /^maxTokens:\s*(\d+)\s*$/.exec(trimmed);
    if (maxTokMatch?.[1]) {
      const n = Number(maxTokMatch[1]);
      if (Number.isInteger(n) && n > 0) currentMaxOutputTokens = n;
      continue;
    }
    const inlineInputMatch = /^input:\s*\[([^\]]*)\]\s*$/.exec(trimmed);
    if (inlineInputMatch) {
      for (const tok of inlineInputMatch[1]!.split(",")) {
        const mod = normalizeModality(tok);
        if (mod) currentInputs.push(mod);
      }
      continue;
    }
    if (trimmed === "input:") {
      inputIndent = indent;
      continue;
    }
    if (inputIndent !== -1 && indent > inputIndent) {
      const liMatch = /^-\s*(.+)$/.exec(trimmed);
      if (liMatch?.[1]) {
        const mod = normalizeModality(liMatch[1]);
        if (mod) currentInputs.push(mod);
      }
      continue;
    }
    if (trimmed === "reasoningEfforts:") {
      effortsIndent = indent;
      continue;
    }
    if (effortsIndent !== -1 && indent > effortsIndent) {
      const eMatch = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(trimmed);
      if (eMatch) {
        const key = eMatch[1]!.trim().toLowerCase();
        const val = stripYamlQuotes(eMatch[2] ?? "").toLowerCase();
        if (val && val !== "null" && val !== "~" && val !== "off" && KNOWN_EFFORTS.has(key)) {
          currentEfforts.push(key);
        }
      }
    }
  }

  flushModel();
  return mergeCatalogModels(harnessId, [{ sourcePriority: 0, models: collected }]);
}

interface RawZCodeRule {
  providerId?: string;
  providerName?: string;
  modelId?: string;
  modelMatch?: string;
  config?: {
    personalModelIds?: string[];
    optionSpecs?: { reasoningLevel?: { values?: unknown } };
  };
}

/**
 * Strictly read-only parser for ZCode `provider_config.json` & `zcode-builtin.json`.
 */
export function readZCodeConfigModels(
  harnessId: string,
  opts: { personalConfigPath?: string; builtinConfigPath?: string } = {},
): RuntimeCatalogModel[] {
  const builtinRules: RawZCodeRule[] = [];
  if (opts.builtinConfigPath && existsSync(opts.builtinConfigPath)) {
    try {
      const raw = JSON.parse(readFileSync(opts.builtinConfigPath, "utf8")) as {
        config?: { modelConfigRules?: { modelRules?: RawZCodeRule[] } };
      };
      if (Array.isArray(raw.config?.modelConfigRules?.modelRules)) {
        builtinRules.push(...raw.config.modelConfigRules.modelRules);
      }
    } catch {
      // Ignore unreadable builtin config cleanly.
    }
  }

  const collected: RuntimeCatalogModel[] = [];
  if (opts.personalConfigPath && existsSync(opts.personalConfigPath)) {
    try {
      const raw = JSON.parse(readFileSync(opts.personalConfigPath, "utf8")) as {
        config?: {
          providerConfigRules?: { providerRules?: RawZCodeRule[] };
          modelConfigRules?: {
            providerModelRules?: RawZCodeRule[];
            manualProviderModelRules?: RawZCodeRule[];
          };
        };
      };
      const providerRules = raw.config?.providerConfigRules?.providerRules ?? [];
      const modelRules = [
        ...(raw.config?.modelConfigRules?.providerModelRules ?? []),
        ...(raw.config?.modelConfigRules?.manualProviderModelRules ?? []),
      ];

      for (const pr of providerRules) {
        const rawProvId = pr.providerId?.trim();
        if (!rawProvId) continue;
        const providerLabel = pr.providerName?.trim() || rawProvId;
        const canonicalProvId = slugifyProvider(providerLabel) || rawProvId;
        const modelIds = Array.from(
          new Set([
            ...(pr.config?.personalModelIds ?? []),
            ...modelRules
              .filter((r) => r.providerId === rawProvId && typeof r.modelId === "string")
              .map((r) => r.modelId!),
          ]),
        );

        for (const mod of modelIds) {
          const modelId = mod.trim();
          if (!modelId) continue;
          const efforts: string[] = [];
          for (const mr of modelRules.filter((r) => r.providerId === rawProvId && r.modelId === modelId)) {
            const vals = mr.config?.optionSpecs?.reasoningLevel?.values;
            if (Array.isArray(vals)) {
              for (const v of vals) {
                if (typeof v === "string") efforts.push(v);
              }
            }
          }
          for (const br of builtinRules) {
            if (!br.modelMatch) continue;
            try {
              if (new RegExp(`^(?:${br.modelMatch})$`, "i").test(modelId)) {
                const vals = br.config?.optionSpecs?.reasoningLevel?.values;
                if (Array.isArray(vals)) {
                  for (const v of vals) {
                    if (typeof v === "string") efforts.push(v);
                  }
                }
              }
            } catch {
              // Skip invalid regex rule cleanly.
            }
          }
          const normalizedEfforts = normalizeEffortList(efforts);
          collected.push({
            value: formatModelRef({ harnessId, providerId: canonicalProvId, modelId }),
            providerId: canonicalProvId,
            ...(providerLabel ? { providerLabel } : {}),
            modelId,
            label: modelId,
            ...(normalizedEfforts ? { reasoningLevels: normalizedEfforts } : {}),
            source: "native",
          });
        }
      }
    } catch {
      // Ignore unreadable personal ZCode provider config cleanly.
    }
  }

  return mergeCatalogModels(harnessId, [{ sourcePriority: 0, models: collected }]);
}

export function isCliModelsCapableExecutable(command: string): boolean {
  const base = basename(command.trim()).toLowerCase();
  return base === "agy" || base === "agy.exe" || base === "antigravity" || base === "antigravity.exe";
}

/**
 * Discovers live available models from CLI binaries supporting a read-only `models` subcommand
 * (such as `agy.exe models`), strictly without creating sessions or using a shell wrapper.
 */
export async function discoverCliModels(
  command: string,
  harnessId: string,
  opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<{ models: RuntimeCatalogModel[]; error?: string }> {
  if (!command.trim()) return { models: [] };
  try {
    const { stdout } = await execFileAsync(command, ["models"], {
      env: opts.env ?? process.env,
      timeout: opts.timeoutMs ?? 5_000,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });
    return { models: parseCliTabModelsOutput(String(stdout ?? ""), harnessId) };
  } catch (err) {
    return {
      models: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface RuntimeModelCatalogServiceDeps {
  harnesses: HarnessRegistryStore;
  providers: ProviderRegistryStore;
  listAdapters: () => Array<{ harnessId: string; adapter: HarnessAdapter }>;
  readObservedModels?: () => string[];
  ttlMs?: number;
}

function modelsFromProviders(
  harnessId: string,
  providers: readonly ProviderProfile[],
): RuntimeCatalogModel[] {
  const out: RuntimeCatalogModel[] = [];
  for (const p of providers) {
    const enabledEntries = p.models?.filter((m) => m.enabled !== false) ?? [];
    if (enabledEntries.length === 0 && p.defaultModel?.trim()) {
      const modelId = p.defaultModel.trim();
      const resolved = resolveProviderModelConfig(p, modelId);
      out.push({
        value: formatModelRef({ harnessId, providerId: p.id, modelId }),
        providerId: p.id,
        providerLabel: p.displayName || p.id,
        modelId,
        label: modelId,
        ...(resolved?.contextWindow !== undefined ? { contextWindow: resolved.contextWindow } : {}),
        ...(resolved?.maxOutputTokens !== undefined
          ? { maxOutputTokens: resolved.maxOutputTokens }
          : {}),
        ...(resolved?.inputModalities ? { inputModalities: resolved.inputModalities } : {}),
        ...(resolved?.capabilities ? { capabilities: resolved.capabilities } : {}),
        source: "provider",
      });
    } else {
      for (const m of enabledEntries) {
        const modelId = m.id.trim();
        if (!modelId) continue;
        const resolved = resolveProviderModelConfig(p, modelId);
        const efforts = normalizeOrderedReasoningLevels(resolved?.reasoningLevels);
        out.push({
          value: formatModelRef({ harnessId, providerId: p.id, modelId }),
          providerId: p.id,
          providerLabel: p.displayName || p.id,
          modelId,
          label: modelId,
          ...(resolved?.contextWindow !== undefined
            ? { contextWindow: resolved.contextWindow }
            : {}),
          ...(resolved?.maxOutputTokens !== undefined
            ? { maxOutputTokens: resolved.maxOutputTokens }
            : {}),
          ...(resolved?.inputModalities ? { inputModalities: resolved.inputModalities } : {}),
          ...(resolved?.capabilities ? { capabilities: resolved.capabilities } : {}),
          ...(efforts ? { reasoningLevels: efforts } : {}),
          source: "provider",
        });
      }
    }
  }
  return out;
}

/**
 * Dynamically builds the unified two-level Runtime -> Model (+ Effort) catalog across all
 * configured and live adapters with zero static model hardcoding and zero orphan sessions.
 */
export class RuntimeModelCatalogService {
  private cached: RuntimeModelCatalogResponse | undefined;
  private inflight: Promise<RuntimeModelCatalogResponse> | undefined;
  private readonly ttlMs: number;

  constructor(private readonly deps: RuntimeModelCatalogServiceDeps) {
    this.ttlMs = deps.ttlMs ?? 60_000;
  }

  invalidate(): void {
    this.cached = undefined;
  }

  async getCatalog(opts: { refresh?: boolean } = {}): Promise<RuntimeModelCatalogResponse> {
    const now = Date.now();
    if (!opts.refresh && this.cached && now - this.cached.updatedAt < this.ttlMs) {
      return this.cached;
    }
    if (this.inflight && !opts.refresh) {
      return this.inflight;
    }

    const work = this.buildCatalog(Boolean(opts.refresh));
    this.inflight = work;
    try {
      const result = await work;
      this.cached = result;
      return result;
    } finally {
      if (this.inflight === work) {
        this.inflight = undefined;
      }
    }
  }

  private async buildCatalog(refresh: boolean): Promise<RuntimeModelCatalogResponse> {
    const configuredProfiles = this.deps.harnesses.list().filter((h) => h.enabled);
    const registeredAdapters = this.deps.listAdapters();
    const adapterById = new Map<string, HarnessAdapter>(
      registeredAdapters.map((entry) => [entry.harnessId, entry.adapter]),
    );
    const profileById = new Map<string, HarnessProfile>(
      configuredProfiles.map((p) => [p.id, p]),
    );

    const orderedHarnessIds: string[] = configuredProfiles.map((p) => p.id);
    for (const entry of registeredAdapters) {
      if (!profileById.has(entry.harnessId) && !orderedHarnessIds.includes(entry.harnessId)) {
        orderedHarnessIds.push(entry.harnessId);
      }
    }

    const providerList = this.deps.providers.list();
    const knownProviderIds = providerList.map((p) => p.id);
    const defaultExternalHarnessId = configuredProfiles.find((h) => h.defaultForExternalModels)?.id;

    // Group observed historical models by parsed harnessId.
    const observedByHarness = new Map<string, RuntimeCatalogModel[]>();
    const rawObserved = this.deps.readObservedModels?.() ?? [];
    for (const raw of rawObserved) {
      const parsed = parseModelRef(raw, {
        knownHarnessIds: orderedHarnessIds,
        defaultExternalHarnessId,
        knownProviderIds,
      });
      if (!parsed.harnessId || !parsed.modelId) continue;
      const list = observedByHarness.get(parsed.harnessId) ?? [];
      list.push({
        value: parsed.baseValue,
        providerId: parsed.providerId,
        modelId: parsed.modelId,
        label: parsed.modelId,
        ...(parsed.effort ? { reasoningLevels: [parsed.effort] } : {}),
        source: "observed",
      });
      observedByHarness.set(parsed.harnessId, list);
    }

    const entries = await Promise.all(
      orderedHarnessIds.map(async (harnessId, orderIdx): Promise<{ orderIdx: number; entry: RuntimeModelCatalogEntry }> => {
        const profile = profileById.get(harnessId);
        const adapter = adapterById.get(harnessId);
        const caps = adapter ? await adapter.capabilities().catch(() => undefined) : undefined;
        const available = adapter ? await adapter.runtime.isAvailable().catch(() => false) : false;

        let nativeModels: RuntimeCatalogModel[] = [];
        let probeError: string | undefined;
        if (adapter?.runtime.listModels) {
          try {
            nativeModels = await adapter.runtime.listModels({ refresh });
          } catch (err) {
            probeError = err instanceof Error ? err.message : String(err);
          }
        }

        let providerModels: RuntimeCatalogModel[] = [];
        if (profile) {
          const allowsExternal =
            profile.modelInjection.mode !== "none" ||
            profile.defaultForExternalModels === true ||
            profile.transport === "zcode-app-server";
          if (allowsExternal) {
            providerModels = modelsFromProviders(harnessId, providerList);
          }
        } else if (adapter) {
          const owned = providerList.flatMap((p) =>
            modelsFromProviders(harnessId, [p]).filter((m) =>
              adapter.runtime.ownsModel({
                harnessId,
                providerId: m.providerId,
                modelId: m.modelId,
              }),
            ),
          );
          providerModels = owned;
        }

        const observedModels = observedByHarness.get(harnessId) ?? [];
        const merged = mergeCatalogModels(harnessId, [
          { sourcePriority: 0, models: nativeModels },
          { sourcePriority: 1, models: providerModels },
          { sourcePriority: 2, models: observedModels },
        ]);

        const now = Date.now();
        return {
          orderIdx,
          entry: {
            harnessId,
            displayName: profile?.displayName ?? caps?.displayName ?? harnessId,
            ...(profile?.transport ? { transport: profile.transport } : {}),
            available,
            isDefaultExternal: Boolean(profile?.defaultForExternalModels),
            models: merged,
            ...(probeError ? { probeError } : {}),
            updatedAt: now,
          },
        };
      }),
    );

    entries.sort((a, b) => {
      if (a.entry.available !== b.entry.available) {
        return a.entry.available ? -1 : 1;
      }
      return a.orderIdx - b.orderIdx;
    });

    // Cross-pollinate discovered contextWindow / maxOutputTokens / inputModalities across harnesses
    // for identical (providerId, modelId) or unambiguous modelId without any hardcoded vendor table.
    const metaByProvModel = new Map<
      string,
      {
        contextWindow?: number;
        maxOutputTokens?: number;
        inputModalities?: RuntimeCatalogModel["inputModalities"];
      }
    >();
    const metaByModelId = new Map<
      string,
      {
        contextWindow?: number;
        maxOutputTokens?: number;
        inputModalities?: RuntimeCatalogModel["inputModalities"];
      }
    >();
    const recordMeta = (m: RuntimeCatalogModel) => {
      const pmKey = `${m.providerId.toLowerCase()}/${m.modelId.toLowerCase()}`;
      const mKey = m.modelId.toLowerCase();
      for (const [map, key] of [
        [metaByProvModel, pmKey],
        [metaByModelId, mKey],
      ] as const) {
        const cur = map.get(key) ?? {};
        if (cur.contextWindow === undefined && m.contextWindow !== undefined) {
          cur.contextWindow = m.contextWindow;
        }
        if (cur.maxOutputTokens === undefined && m.maxOutputTokens !== undefined) {
          cur.maxOutputTokens = m.maxOutputTokens;
        }
        if (!cur.inputModalities && m.inputModalities && m.inputModalities.length > 0) {
          cur.inputModalities = m.inputModalities;
        }
        if (cur.contextWindow !== undefined || cur.maxOutputTokens !== undefined || cur.inputModalities) {
          map.set(key, cur);
        }
      }
    };
    for (const e of entries) {
      for (const m of e.entry.models) recordMeta(m);
    }

    const enrichedRuntimes = entries.map((e) => ({
      ...e.entry,
      models: e.entry.models.map((m) => {
        if (m.contextWindow !== undefined && m.maxOutputTokens !== undefined && m.inputModalities) {
          return m;
        }
        const meta =
          metaByProvModel.get(`${m.providerId.toLowerCase()}/${m.modelId.toLowerCase()}`) ??
          metaByModelId.get(m.modelId.toLowerCase());
        if (!meta) return m;
        return {
          ...m,
          ...(m.contextWindow === undefined && meta.contextWindow !== undefined
            ? { contextWindow: meta.contextWindow }
            : {}),
          ...(m.maxOutputTokens === undefined && meta.maxOutputTokens !== undefined
            ? { maxOutputTokens: meta.maxOutputTokens }
            : {}),
          ...(!m.inputModalities && meta.inputModalities
            ? { inputModalities: meta.inputModalities }
            : {}),
        };
      }),
    }));

    return {
      runtimes: enrichedRuntimes,
      updatedAt: Date.now(),
    };
  }
}

export interface CompactCatalogModelSummary {
  providerId: string;
  modelId: string;
  label?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  inputModalities?: RuntimeCatalogModel["inputModalities"];
  reasoningLevels?: string[];
  source: RuntimeCatalogModel["source"];
}

export interface CompactRuntimeCatalogEntry {
  harnessId: string;
  displayName: string;
  transport?: string;
  available: boolean;
  isDefaultExternal: boolean;
  supportsSharedProviders: boolean;
  modelCount: number;
  nativeModels: CompactCatalogModelSummary[];
  probeError?: string;
  updatedAt: number;
}

/**
 * Formats a `RuntimeModelCatalogResponse` + rolling health snapshot with optional `harnessId`
 * filtering and `compact` shared-provider deduplication so MCP/CLI callers stay well under
 * payload budgets while retaining full model capabilities and per-harness health telemetry.
 */
export function formatModelCatalogResponse<
  THealth extends { harnessId?: string; providerId: string; modelId: string },
>(
  catalog: RuntimeModelCatalogResponse,
  health: readonly THealth[],
  opts: { harnessId?: string; compact?: boolean } = {},
): Record<string, unknown> {
  const filterHarness = opts.harnessId?.trim().toLowerCase() || undefined;
  const filteredRuntimes = filterHarness
    ? catalog.runtimes.filter((r) => r.harnessId.toLowerCase() === filterHarness)
    : catalog.runtimes;

  const allowedProviders = new Set<string>();
  if (filterHarness) {
    for (const r of filteredRuntimes) {
      for (const m of r.models) {
        allowedProviders.add(m.providerId.toLowerCase());
      }
    }
  }
  const filteredHealth = filterHarness
    ? health.filter(
        (h) =>
          h.harnessId?.toLowerCase() === filterHarness ||
          (!h.harnessId && allowedProviders.has(h.providerId.toLowerCase())),
      )
    : [...health];

  if (!opts.compact) {
    return {
      runtimes: filteredRuntimes,
      updatedAt: catalog.updatedAt,
      health: filteredHealth,
    };
  }

  const sharedProviderMap = new Map<string, CompactCatalogModelSummary>();
  const compactRuntimes: CompactRuntimeCatalogEntry[] = filteredRuntimes.map((runtime) => {
    let hasSharedProviders = false;
    const nativeModels: CompactCatalogModelSummary[] = [];

    for (const m of runtime.models) {
      const summary: CompactCatalogModelSummary = {
        providerId: m.providerId,
        modelId: m.modelId,
        ...(m.label && m.label !== m.modelId ? { label: m.label } : {}),
        ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
        ...(m.maxOutputTokens !== undefined ? { maxOutputTokens: m.maxOutputTokens } : {}),
        ...(m.inputModalities ? { inputModalities: m.inputModalities } : {}),
        ...(m.reasoningLevels ? { reasoningLevels: m.reasoningLevels } : {}),
        source: m.source,
      };
      if (m.source === "provider") {
        hasSharedProviders = true;
        const key = `${m.providerId.toLowerCase()}/${m.modelId}`;
        if (!sharedProviderMap.has(key)) {
          sharedProviderMap.set(key, summary);
        }
      } else {
        nativeModels.push(summary);
      }
    }

    return {
      harnessId: runtime.harnessId,
      displayName: runtime.displayName,
      ...(runtime.transport ? { transport: runtime.transport } : {}),
      available: runtime.available,
      isDefaultExternal: runtime.isDefaultExternal,
      supportsSharedProviders: hasSharedProviders,
      modelCount: runtime.models.length,
      nativeModels,
      ...(runtime.probeError ? { probeError: runtime.probeError } : {}),
      updatedAt: runtime.updatedAt,
    };
  });

  return {
    compact: true,
    ...(filterHarness ? { harnessId: filterHarness } : {}),
    runtimes: compactRuntimes,
    sharedProviderModels: [...sharedProviderMap.values()],
    health: filteredHealth,
    updatedAt: catalog.updatedAt,
  };
}
