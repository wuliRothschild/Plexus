export interface SubagentModelCardLabelOptions {
  formatMessage?: (descriptor: { id: string }, values?: Record<string, string | number>) => string;
  providerName?: (providerId: string) => string | undefined;
}

export function workflowSubagentModelCardLabel(
  subagentModel: string | undefined,
  options?: SubagentModelCardLabelOptions,
): { name: string; title: string } | undefined {
  if (!subagentModel || subagentModel.trim().length === 0) return undefined;
  const [rawTarget, level] = subagentModel.split("$");
  const slashIdx = rawTarget?.indexOf("/") ?? -1;
  const providerId = slashIdx > 0 ? rawTarget!.slice(0, slashIdx) : undefined;
  const modelId = slashIdx >= 0 ? rawTarget!.slice(slashIdx + 1) : rawTarget ?? subagentModel;
  const providerLabel = providerId ? options?.providerName?.(providerId) : undefined;
  const name = providerLabel ? `${providerLabel} / ${modelId}` : modelId;
  const title = level ? `${name} (${level})` : name;
  return { name, title };
}
