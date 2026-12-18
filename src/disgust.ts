/**
 * openclaw-psyche-flow — automatic disgust (annoyance) accrual from output.
 *
 * Disgust has one extra input path beyond the symmetric emotion update chain: sustained output
 * accrues a small display-point cost per text/voice character and per sticker/media item. This is a
 * billing variable like sleepiness, not a reported mood change. It saturates rather than growing
 * linearly: the increase is transferred only from calm into disgust, so S = calm + disgust stays
 * constant and disgust can never exceed it. Writing Δd = base·calm/S per character and integrating
 * gives the closed form calm·exp(−A/S), which is exactly the per-character rule accumulated over
 * the whole turn — it never overshoots even for one very long reply. The other six non-calm emotions
 * are untouched. The same one-shot contrast update used by every other emotion write runs here too.
 * Rates use the 0..100 display-point scale (0.05 points = 0.0005 share).
 */
import { num } from './utils.js';
import { normalizeEmotions, type EmotionMap } from './emotions.js';
import { sharpenEmotions } from './mood-math.js';
import type { TurnOutputCounts } from './energy.js';

/** Disgust accrual rates, in 0..100 display points. */
export interface DisgustCfg {
  /** Display points added per typed-text character. */
  textPerChar: number;
  /** Display points added per spoken character; voice text is never also billed as typed text. */
  voicePerChar: number;
  /** Display points added per sticker item. */
  stickerPerItem: number;
  /** Display points added per other media item (image/file/video). */
  mediaPerItem: number;
}

/** Defaults: text/voice 0.05 points per char, 0.02 per sticker, 1 per other media item. */
export const DEFAULT_DISGUST_CFG: Readonly<DisgustCfg> = Object.freeze({
  textPerChar: 0.05,
  voicePerChar: 0.05,
  stickerPerItem: 0.02,
  mediaPerItem: 1,
});

/** Sanitize disgust config. Character rates are 0..1 points; item rates are 0..20 points. */
export function sanitizeDisgustCfg(raw: unknown): DisgustCfg {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw as Record<string, unknown> : {};
  return {
    textPerChar: num(r.textPerChar, DEFAULT_DISGUST_CFG.textPerChar, 0, 1),
    voicePerChar: num(r.voicePerChar, DEFAULT_DISGUST_CFG.voicePerChar, 0, 1),
    stickerPerItem: num(r.stickerPerItem, DEFAULT_DISGUST_CFG.stickerPerItem, 0, 20),
    mediaPerItem: num(r.mediaPerItem, DEFAULT_DISGUST_CFG.mediaPerItem, 0, 20),
  };
}

/** Minimal state shape consumable by drainDisgustForTurn. */
export interface EmotionStateLike {
  emotions?: unknown;
}

/**
 * Accrue disgust from one completed turn's output counts. The total is converted from display points
 * to an internal share A (÷100). With S = calm + disgust (the only two shares involved), the exact
 * accumulation is calm ← calm·exp(−A/S), disgust ← S − calm: the same per-character rule
 * Δ = base·calm/S integrated over the whole turn. Disgust rises toward S and saturates there; calm
 * falls toward zero but never reaches it. The other six emotions are untouched. S ≤ 0 (no budget)
 * or A ≤ 0 (no output) are no-ops. Never throws; full precision.
 */
export function drainDisgustForTurn(
  state: EmotionStateLike,
  cfg: unknown,
  counts: TurnOutputCounts,
): EmotionMap {
  const c = sanitizeDisgustCfg(cfg);
  const src = (state && typeof state === 'object' && !Array.isArray(state))
    ? state as Record<string, unknown> : {};
  const n = counts && typeof counts === 'object' ? counts : {} as TurnOutputCounts;
  const nonNegative = (v: unknown): number => {
    const x = Number(v);
    return Number.isFinite(x) ? Math.max(0, x) : 0;
  };
  const points = nonNegative(n.textLength) * c.textPerChar
    + nonNegative(n.voiceChars) * c.voicePerChar
    + nonNegative(n.stickerCount) * c.stickerPerItem
    + nonNegative(n.mediaCount) * c.mediaPerItem;

  const base = normalizeEmotions(src.emotions);
  const S = base.calm + base.disgust;
  const A = points / 100;
  if (S <= 0 || A <= 0) return sharpenEmotions(base) as EmotionMap;

  const out: EmotionMap = { ...base };
  out.calm = base.calm * Math.exp(-A / S);
  out.disgust = S - out.calm;
  return sharpenEmotions(out) as EmotionMap;
}
