/**
 * openclaw-psyche-flow — sleepiness model.
 *
 * A single sleepiness variable (0 = fully awake, 100 = exhausted). Sleepiness moves from two sources:
 *  ① model-defined rate — while the agent is awake, sleepiness drifts by `state.sleepinessRate`
 *     (per-hour rate, ±, negative = recover). The model sets the rate at each emotion update based on
 *     the conversation and the current activity's mental load; between updates the last rate holds.
 *  ② reply drain — replies add sleepiness per character (sleepinessCfg.drainPerReplyChar).
 * Pure functions, never throw.
 */
import { clamp, num } from './utils.js';

/** Sleepiness config (model-driven rate lives on state, not here). */
export interface SleepinessCfg {
  drainPerReplyChar: number;
}

/**
 * Sanitize sleepiness config: {drainPerReplyChar 0..1 default 0.01 (added per reply char, positive =
 * sleepier)}. The per-hour drift rate is held on state as `sleepinessRate`.
 */
export function sanitizeSleepinessCfg(raw: unknown): SleepinessCfg {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw as Record<string, unknown> : {};
  return { drainPerReplyChar: num(r.drainPerReplyChar, 0.01, 0, 1) };
}

/** Rate bounds (per hour): the model's sleepinessRate is clamped here and on write. */
export const SLEEPINESS_RATE_MIN = -20;
export const SLEEPINESS_RATE_MAX = 20;

/** Sanitize a model-defined sleepiness rate: finite → clamp to ±20/h, invalid → 0 (hold steady). */
export function sanitizeSleepinessRate(raw: unknown): number {
  const n = Number(raw);
  return Number.isFinite(n) ? clamp(n, SLEEPINESS_RATE_MIN, SLEEPINESS_RATE_MAX) : 0;
}

/** Minimal state shape consumable by advanceSleepiness. */
export interface SleepinessStateLike {
  sleepiness?: unknown;
  sleepinessAt?: unknown;
  sleepinessRate?: unknown;
}

/**
 * Advance sleepiness over Δt=(now-sleepinessAt) by the model-defined hourly rate:
 * sleepiness += rate·ΔtHours (linear), then clamp 0..100. Δt is capped at 7 days so a long absence
 * cannot integrate an unbounded stretch; between emotion updates the last rate holds.
 * Returns {sleepiness, sleepinessAt} without mutating the input.
 */
const RATE_CAP_MS = 7 * 1440 * 60_000;
export function advanceSleepiness(state: SleepinessStateLike, now: unknown): { sleepiness: number; sleepinessAt: number } {
  const st = (state && typeof state === 'object' && !Array.isArray(state)) ? state as Record<string, unknown> : {};
  const to = Number.isFinite(now as number) ? Number(now) : Date.now();
  const from = Number.isFinite(st.sleepinessAt as number) ? Number(st.sleepinessAt) : to;
  const nextAt = to > from ? to : from;
  let v = Number.isFinite(Number(st.sleepiness)) ? clamp(Number(st.sleepiness), 0, 100) : 0;
  if (to > from) {
    const dtMs = Math.min(to - from, RATE_CAP_MS);
    const rate = sanitizeSleepinessRate(st.sleepinessRate);
    v += rate * (dtMs / 3_600_000);
  }
  return { sleepiness: clamp(v, 0, 100), sleepinessAt: nextAt };
}

/** Reply drain: sleepiness += textLength·drainPerReplyChar (positive = sleepier), clamp 0..100, returns the new value (does not mutate the input). */
export function drainForReply(state: SleepinessStateLike, cfg: unknown, textLength: unknown): number {
  const c = sanitizeSleepinessCfg(cfg);
  const st = (state && typeof state === 'object' && !Array.isArray(state)) ? state as Record<string, unknown> : {};
  const len = Number.isFinite(textLength as number) ? Math.max(0, Number(textLength)) : 0;
  const v = Number.isFinite(Number(st.sleepiness)) ? clamp(Number(st.sleepiness), 0, 100) : 0;
  return clamp(v + len * c.drainPerReplyChar, 0, 100);
}
