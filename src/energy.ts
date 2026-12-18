/**
 * openclaw-psyche-flow — sleepiness model.
 *
 * A single sleepiness variable (0 = fully awake, 100 = exhausted). Sleepiness moves from two sources:
 *  ① schedule rate — while a schedule slot is active, its signed sleepinessRate drives sleepiness toward
 *     one of the two limits: positive → 100, negative → 0, zero holds. The approach is exponential, so a
 *     limit is neared smoothly and never overshot; outside a slot sleepiness holds.
 *  ② output fatigue ("drain") — typed text adds sleepiness per character
 *     (sleepinessCfg.drainPerReplyChar), voice per spoken character (sleepinessCfg.voiceDrainPerChar),
 *     stickers per item (sleepinessCfg.stickerDrainPerItem), and other media per item
 *     (sleepinessCfg.mediaDrainPerItem). Voice text is billed to voice, not to typed text as well,
 *     so one utterance is never charged twice. "Drain" means energy drain, so it raises the sleepiness
 *     value and never lowers it.
 * The model can never write sleepiness directly. Pure functions, never throw; values have 2 decimals
 * at the display boundary, full double precision in between.
 */
import { clamp, num } from './utils.js';

/** Sleepiness config: per-medium fatigue rates. */
export interface SleepinessCfg {
  /** Typed text: sleepiness added per character. */
  drainPerReplyChar: number;
  /** Voice: sleepiness added per spoken character (voice text is not also billed as typed text). */
  voiceDrainPerChar: number;
  /** Stickers: sleepiness added per sticker item. */
  stickerDrainPerItem: number;
  /** Other media (image/file/video): sleepiness added per item. */
  mediaDrainPerItem: number;
}

/**
 * Sanitize sleepiness config. Text and voice rates are 0..1 per character; sticker is 0..20 per item;
 * other media is 0..20 per item. Defaults: 0.02 / 0.02 / 0.01 / 0.5.
 */
export function sanitizeSleepinessCfg(raw: unknown): SleepinessCfg {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw as Record<string, unknown> : {};
  return {
    drainPerReplyChar: num(r.drainPerReplyChar, 0.02, 0, 1),
    voiceDrainPerChar: num(r.voiceDrainPerChar, 0.02, 0, 1),
    stickerDrainPerItem: num(r.stickerDrainPerItem, 0.01, 0, 20),
    mediaDrainPerItem: num(r.mediaDrainPerItem, 0.5, 0, 20),
  };
}

/** Minimal state shape consumable by drainForTurn. */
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

/** Per-medium output counts for one completed agent turn. */
export interface OutputDrainCounts {
  /** Typed-text characters, excluding characters already billed as voice. */
  textLength?: number;
  /** Spoken characters; billed with voiceDrainPerChar, never with drainPerReplyChar. */
  voiceChars?: number;
  /** Sticker items, billed with stickerDrainPerItem. */
  stickerCount?: number;
  /** Other media items (image/file/video), billed with mediaDrainPerItem. */
  mediaCount?: number;
}

/** Fully materialized per-medium counts returned by the host hook. */
export interface TurnOutputCounts {
  textLength: number;
  voiceChars: number;
  stickerCount: number;
  mediaCount: number;
}

/**
 * Output fatigue ("drain") across media: each count is billed with its own rate and the total is added
 * to sleepiness, clamped 0..100. Voice text is passed as voiceChars, not textLength, so it is never
 * double-billed. Full double precision; negative / non-finite counts are treated as zero.
 */
export function drainForTurn(
  state: SleepinessStateLike,
  cfg: unknown,
  counts: OutputDrainCounts,
): number {
  const c = sanitizeSleepinessCfg(cfg);
  const st = (state && typeof state === 'object' && !Array.isArray(state)) ? state as Record<string, unknown> : {};
  const src = (counts && typeof counts === 'object' && !Array.isArray(counts))
    ? counts as Record<string, unknown> : {};
  const nonNegative = (v: unknown): number => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(0, n) : 0;
  };
  const v = Number.isFinite(Number(st.sleepiness)) ? clamp(Number(st.sleepiness), 0, 100) : 0;
  const drain = nonNegative(src.textLength) * c.drainPerReplyChar
    + nonNegative(src.voiceChars) * c.voiceDrainPerChar
    + nonNegative(src.stickerCount) * c.stickerDrainPerItem
    + nonNegative(src.mediaCount) * c.mediaDrainPerItem;
  return clamp(v + drain, 0, 100);
}
