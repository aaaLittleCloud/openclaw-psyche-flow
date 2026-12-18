/**
 * PsycheFlow 1.0 — irritation: an independent scalar for friction caused by sustained output.
 *
 * Disgust is a pure Plutchik emotion (only psyche_feel / events write it). Output friction accrues into
 * this independent 0..100 scalar with its own exponential decay and never touches the emotion distribution.
 *
 * ACCRUAL: saturating, Σ-points added through I ← 100 − (100−I)·exp(−A/100), the continuous limit of
 * "increment proportional to remaining headroom". Semigroup-safe, never overshoots 100, full precision.
 * DECAY: I ← I·exp(−dt/τ), τ = halfLife/ln2.
 */
import { clamp, num } from '../utils.js';

export interface IrritationCfg {
  /** Rates in 0..100 display points (text/voice per char, sticker/media per item). */
  textPerChar: number;
  voicePerChar: number;
  stickerPerItem: number;
  mediaPerItem: number;
  /** Half-life in hours for irritation to decay (0.1..720, default 4.5). */
  halfLifeHours: number;
}

export const DEFAULT_IRRITATION_CFG: Readonly<IrritationCfg> = Object.freeze({
  textPerChar: 0.05,
  voicePerChar: 0.05,
  stickerPerItem: 0.02,
  mediaPerItem: 1,
  halfLifeHours: 4.5,
});

export function sanitizeIrritationCfg(raw: unknown): IrritationCfg {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw as Record<string, unknown> : {};
  const c = DEFAULT_IRRITATION_CFG;
  return {
    textPerChar: num(r.textPerChar, c.textPerChar, 0, 1),
    voicePerChar: num(r.voicePerChar, c.voicePerChar, 0, 1),
    stickerPerItem: num(r.stickerPerItem, c.stickerPerItem, 0, 20),
    mediaPerItem: num(r.mediaPerItem, c.mediaPerItem, 0, 20),
    halfLifeHours: num(r.halfLifeHours, c.halfLifeHours, 0.1, 720),
  };
}

/** Decay irritation over dt hours. */
export function decayIrritation(I: unknown, cfg: unknown, dtHours: number): number {
  const i = clamp(Number(I), 0, 100);
  const c = sanitizeIrritationCfg(cfg);
  const dt = Number.isFinite(dtHours) ? Math.max(0, dtHours) : 0;
  if (dt <= 0 || i <= 0) return i;
  const tau = c.halfLifeHours / Math.LN2;
  return clamp(i * Math.exp(-dt / tau), 0, 100);
}

/** Points from a turn's output counts under the irritation rates. */
export function pointsFor(counts: unknown, cfg: IrritationCfg): number {
  const n = (counts && typeof counts === 'object') ? counts as Record<string, unknown> : {};
  const nn = (v: unknown): number => {
    const x = Number(v);
    return Number.isFinite(x) ? Math.max(0, x) : 0;
  };
  return nn(n.textLength) * cfg.textPerChar
    + nn(n.voiceChars) * cfg.voicePerChar
    + nn(n.stickerCount) * cfg.stickerPerItem
    + nn(n.mediaCount) * cfg.mediaPerItem;
}

/**
 * Add a turn's accrual with saturation: I ← 100 − (100−I)·exp(−A/100), A in display points.
 * The output counts are billed with the irritation rates (not the sleepiness rates).
 */
export function addIrritation(I: unknown, counts: unknown, cfg: unknown): number {
  const c = sanitizeIrritationCfg(cfg);
  const A = pointsFor(counts, c);
  const i = clamp(Number(I), 0, 100);
  if (A <= 0) return i;
  return clamp(100 - (100 - i) * Math.exp(-A / 100), 0, 100);
}
