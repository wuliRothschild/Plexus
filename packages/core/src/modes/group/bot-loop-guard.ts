import type { BotLoopGuardConfig } from "@plexus/protocol";

export interface BotLoopGuardDecision {
  readonly allowed: boolean;
  readonly state: "disabled" | "ok" | "tripped" | "cooldown";
  readonly cooldownUntil?: number;
  readonly remainingInWindow: number;
}

/**
 * Per-group sliding-window budget for autonomous agent-to-agent dispatches.
 * Distilled from Hermes `bot_loop_guard.py`:
 * - Counts autonomous member-authored dispatches within `windowSeconds`.
 * - Trips into a `cooldownSeconds` pause once `maxEvents` land inside the window.
 * - Human user messages immediately reset cooldown so operators always stay in control.
 */
export class BotLoopGuard {
  private readonly timestamps = new Map<string, number[]>();
  private readonly cooldowns = new Map<string, number>();

  getCooldownUntil(groupId: string, now = Date.now()): number | undefined {
    const until = this.cooldowns.get(groupId);
    if (until === undefined) return undefined;
    if (until <= now) {
      this.cooldowns.delete(groupId);
      return undefined;
    }
    return until;
  }

  isBlocked(groupId: string, config: BotLoopGuardConfig, now = Date.now()): boolean {
    if (!config.enabled) return false;
    return this.getCooldownUntil(groupId, now) !== undefined;
  }

  admit(groupId: string, config: BotLoopGuardConfig, now = Date.now()): BotLoopGuardDecision {
    if (!config.enabled) {
      return { allowed: true, state: "disabled", remainingInWindow: config.maxEvents };
    }

    const activeCooldown = this.getCooldownUntil(groupId, now);
    if (activeCooldown !== undefined) {
      return {
        allowed: false,
        state: "cooldown",
        cooldownUntil: activeCooldown,
        remainingInWindow: 0,
      };
    }

    const windowMs = config.windowSeconds * 1000;
    const cutoff = now - windowMs;
    const prev = this.timestamps.get(groupId) ?? [];
    const recent = prev.filter((ts) => ts > cutoff);

    if (recent.length >= config.maxEvents) {
      const cooldownUntil = now + config.cooldownSeconds * 1000;
      this.cooldowns.set(groupId, cooldownUntil);
      this.timestamps.set(groupId, []);
      return {
        allowed: false,
        state: "tripped",
        cooldownUntil,
        remainingInWindow: 0,
      };
    }

    recent.push(now);
    this.timestamps.set(groupId, recent);
    return {
      allowed: true,
      state: "ok",
      remainingInWindow: Math.max(0, config.maxEvents - recent.length),
    };
  }

  reset(groupId: string): void {
    this.cooldowns.delete(groupId);
    this.timestamps.delete(groupId);
  }

  delete(groupId: string): void {
    this.cooldowns.delete(groupId);
    this.timestamps.delete(groupId);
  }
}
