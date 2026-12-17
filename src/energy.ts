/**
 * openclaw-psyche-flow — sleepiness model.
 *
 * A single sleepiness variable (0 = fully awake, 100 = exhausted). Sleepiness moves from two sources:
 *  ① schedule rate — while a schedule slot is active, its signed sleepinessRate drives sleepiness toward
 *     one of the two limits: positive → 100, negative → 0, zero holds. The approach is exponential, so a
 *     limit is neared smoothly and never overshot; outside a slot sleepiness holds.
 *  ② reply fatigue ("drain") — replies ADD sleepiness per character (sleepinessCfg.drainPerReplyChar);
 *     "drain" means energy drain, so it raises the sleepiness value and never lowers it.
 * The model can never write sleepiness directly. Pure functions, never throw; values have 2 decimals
 * at the display boundary, full double precision in between.
 */
import { clamp, num } from './utils.js';

/** Sleepiness config: reply drain rate. */
export interface SleepinessCfg {
  drainPerReplyChar: number;
}

/**
 * Sanitize sleepiness config: drainPerReplyChar 0..1, default 0.01 (added per reply char).
 */
export function sanitizeSleepinessCfg(raw: unknown): SleepinessCfg {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw as Record<string, unknown> : {};
  return { drainPerReplyChar: num(r.drainPerReplyChar, 0.01, 0, 1) };
}

/** Minimal state shape consumable by drainForReply. */
export interface SleepinessStateLike {
  sleepiness?: unknown;
}

/**
 * Rate-driven sleepiness approach over dt hours:
 *   limit = rate ≥ 0 ? 100 : 0
 *   v ← limit + (v − limit)·exp(−|rate|·dt)
 * rate ∈ [-1, 1] (per hour): 0 holds, +1 nears 100 with τ=1h, −1 nears 0 with τ=1h. The limit is
 * approached asymptotically — never reached by approach alone, never overshot. Full double precision:
 * splitting dt preserves the result. Non-finite inputs are treated as v=0 / rate=0 / dt=0.
 */
export function advanceSleepiness(current: unknown, rate: unknown, dtHours: unknown): number {
  const rawV = Number(current);
  const v = Number.isFinite(rawV) ? clamp(rawV, 0, 100) : 0;
  const rawRate = Number(rate);
  const r = Number.isFinite(rawRate) ? clamp(rawRate, -1, 1) : 0;
  const dt = Math.max(0, Number.isFinite(Number(dtHours)) ? Number(dtHours) : 0);
  if (r === 0 || dt <= 0) return v;
  const limit = r > 0 ? 100 : 0;
  return clamp(limit + (v - limit) * Math.exp(-Math.abs(r) * dt), 0, 100);
}

/** Reply fatigue ("drain"): sleepiness += textLength·drainPerReplyChar (energy drain → more sleepiness), clamped 0..100. Full double precision. */
export function drainForReply(state: SleepinessStateLike, cfg: unknown, textLength: unknown): number {
  const c = sanitizeSleepinessCfg(cfg);
  const st = (state && typeof state === 'object' && !Array.isArray(state)) ? state as Record<string, unknown> : {};
  const len = Number.isFinite(textLength as number) ? Math.max(0, Number(textLength)) : 0;
  const v = Number.isFinite(Number(st.sleepiness)) ? clamp(Number(st.sleepiness), 0, 100) : 0;
  return clamp(v + len * c.drainPerReplyChar, 0, 100);
}
