import {
  DEFAULT_GATEWAY_FIRST_BYTE_TIMEOUT_MS,
  DEFAULT_GATEWAY_NON_STREAM_TIMEOUT_MS,
  DEFAULT_GATEWAY_STREAM_IDLE_TIMEOUT_MS,
  DSH_MAX_TIMER_DELAY_MS,
  resolveDshStreamIdleTimeoutMs,
  type GatewayTimeoutSettings,
} from "@plexus/protocol";

export { DSH_MAX_TIMER_DELAY_MS, resolveDshStreamIdleTimeoutMs };

export function parseNonNegativeIntEnv(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  return Math.round(parsed);
}

/**
 * Clamps a finite positive timer delay to Node.js's safe 32-bit signed ceiling (`2^31 - 1` ms).
 * Values `<= 0` or non-finite return `0` (meaning unlimited / do not arm a timer).
 */
export function normalizeTimerDelayMs(rawMs: number): number {
  if (!Number.isFinite(rawMs) || rawMs <= 0) return 0;
  return Math.min(DSH_MAX_TIMER_DELAY_MS, Math.max(1, Math.round(rawMs)));
}

/**
 * Single Source of Truth resolver for streaming first-byte, mid-stream idle, and non-stream timeouts.
 * Precedence: explicit programmatic override > environment variable > persisted settings > default (`0` = unlimited).
 */
export function resolveGatewayTimeoutSettings(opts: {
  overrides?: Partial<GatewayTimeoutSettings>;
  settings?: Partial<GatewayTimeoutSettings>;
  env?: NodeJS.ProcessEnv;
} = {}): GatewayTimeoutSettings {
  const env = opts.env ?? process.env;
  const envFirstByte = parseNonNegativeIntEnv(env.PLEXUS_GATEWAY_FIRST_BYTE_TIMEOUT_MS);
  const envStreamIdle = parseNonNegativeIntEnv(env.PLEXUS_GATEWAY_STREAM_IDLE_TIMEOUT_MS);
  const envNonStream = parseNonNegativeIntEnv(env.PLEXUS_GATEWAY_NON_STREAM_TIMEOUT_MS);

  const pick = (
    overrideVal: number | undefined,
    envVal: number | undefined,
    settingsVal: number | undefined,
    fallbackVal: number,
  ): number => {
    const chosen = overrideVal ?? envVal ?? settingsVal ?? fallbackVal;
    if (!Number.isFinite(chosen) || chosen <= 0) return 0;
    return Math.round(chosen);
  };

  return {
    firstByteTimeoutMs: pick(
      opts.overrides?.firstByteTimeoutMs,
      envFirstByte,
      opts.settings?.firstByteTimeoutMs,
      DEFAULT_GATEWAY_FIRST_BYTE_TIMEOUT_MS,
    ),
    streamIdleTimeoutMs: pick(
      opts.overrides?.streamIdleTimeoutMs,
      envStreamIdle,
      opts.settings?.streamIdleTimeoutMs,
      DEFAULT_GATEWAY_STREAM_IDLE_TIMEOUT_MS,
    ),
    nonStreamTimeoutMs: pick(
      opts.overrides?.nonStreamTimeoutMs,
      envNonStream,
      opts.settings?.nonStreamTimeoutMs,
      DEFAULT_GATEWAY_NON_STREAM_TIMEOUT_MS,
    ),
  };
}
