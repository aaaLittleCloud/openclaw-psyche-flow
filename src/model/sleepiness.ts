/**
 * PsycheFlow 1.0 — two-process sleepiness model (Borbély).
 *
 * Process S (homeostatic): rises toward 100 while awake, falls toward 0 during a recovery slot, both by
 * exponential relaxation with rate |sleepinessRate| (per hour). Output fatigue adds to S directly.
 * Process C (circadian): a sinusoid over local clock hour, peaking at `circadianPeakHour` (default 04:00,
 * the circadian low). The displayed sleepiness = clamp(S + amplitude·C, 0, 100).
 *
 * S always moves by its own baseline pressure outside schedule slots; the schedule changes only the
 * direction and rate. All functions are pure, never throw and use full double precision (exponential
 * relaxation is semigroup-safe).
 */
import { clamp, num } from '../utils.js';

/** Sleepiness config: four output fatigue rates + circadian parameters. */
export interface SleepinessCfg {
  drainPerChar: number;
  voiceDrainPerChar: number;
  stickerDrainPerItem: number;
  mediaDrainPerItem: number;
  /** Circadian contribution amplitude in points (0..30, default 8). */
  circadianAmplitude: number;
  /** Local hour (0..23) at which the circadian sleepiness contribution peaks (default 4). */
  circadianPeakHour: number;
  /** Baseline wake-pressure rate per hour when no slot is active (0..1, default 0.05). */
  baselinePressureRate: number;
}

export const DEFAULT_SLEEPINESS_CFG: Readonly<SleepinessCfg> = Object.freeze({
  drainPerChar: 0.02,
  voiceDrainPerChar: 0.02,
  stickerDrainPerItem: 0.01,
  mediaDrainPerItem: 0.5,
  circadianAmplitude: 8,
  circadianPeakHour: 4,
  baselinePressureRate: 0.05,
});

export function sanitizeSleepinessCfg(raw: unknown): SleepinessCfg {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw as Record<string, unknown> : {};
  const c = DEFAULT_SLEEPINESS_CFG;
  return {
    drainPerChar: num(r.drainPerChar, c.drainPerChar, 0, 1),
    voiceDrainPerChar: num(r.voiceDrainPerChar, c.voiceDrainPerChar, 0, 1),
    stickerDrainPerItem: num(r.stickerDrainPerItem, c.stickerDrainPerItem, 0, 20),
    mediaDrainPerItem: num(r.mediaDrainPerItem, c.mediaDrainPerItem, 0, 20),
    circadianAmplitude: num(r.circadianAmplitude, c.circadianAmplitude, 0, 30),
    circadianPeakHour: Math.round(num(r.circadianPeakHour, c.circadianPeakHour, 0, 23)),
    baselinePressureRate: num(r.baselinePressureRate, c.baselinePressureRate, 0, 1),
  };
}

/** Per-medium output counts for one completed turn. */
export interface OutputCounts {
  textLength: number;
  voiceChars: number;
  stickerCount: number;
  mediaCount: number;
}

export const ZERO_COUNTS: Readonly<OutputCounts> = Object.freeze({
  textLength: 0, voiceChars: 0, stickerCount: 0, mediaCount: 0,
});

/** Circadian contribution in [-amplitude, amplitude] at a local hour. */
export function circadianContribution(hour: unknown, cfg: unknown): number {
  const c = sanitizeSleepinessCfg(cfg);
  const h = Number.isFinite(Number(hour)) ? Number(hour) : c.circadianPeakHour;
  return c.circadianAmplitude * Math.cos((2 * Math.PI * (h - c.circadianPeakHour)) / 24);
}

/** Displayed sleepiness = homeostatic S + circadian C, clamped. */
export function displaySleepiness(S: unknown, hour: unknown, cfg: unknown): number {
  const s = clamp(Number(S), 0, 100);
  return clamp(s + circadianContribution(hour, cfg), 0, 100);
}

/**
 * Advance homeostatic pressure S over dt hours under an effective rate:
 *   limit = rate ≥ 0 ? 100 : 0;  S ← limit + (S − limit)·exp(−|rate|·dt)
 * When no slot is active the baseline pressure rate (positive) applies, so S always drifts up while awake.
 */
export function advanceHomeostatic(S: unknown, rate: unknown, dtHours: number): number {
  const s = clamp(Number(S), 0, 100);
  const r = clamp(Number(rate), -1, 1);
  const dt = Number.isFinite(dtHours) ? Math.max(0, dtHours) : 0;
  if (r === 0 || dt <= 0) return s;
  const limit = r > 0 ? 100 : 0;
  return clamp(limit + (s - limit) * Math.exp(-Math.abs(r) * dt), 0, 100);
}

/** Output fatigue in points; voice text is billed only as voice (never double-counted as typed). */
export function fatiguePoints(counts: unknown, cfg: unknown): number {
  const c = sanitizeSleepinessCfg(cfg);
  const n = (counts && typeof counts === 'object') ? counts as Record<string, unknown> : {};
  const nn = (v: unknown): number => {
    const x = Number(v);
    return Number.isFinite(x) ? Math.max(0, x) : 0;
  };
  return nn(n.textLength) * c.drainPerChar
    + nn(n.voiceChars) * c.voiceDrainPerChar
    + nn(n.stickerCount) * c.stickerDrainPerItem
    + nn(n.mediaCount) * c.mediaDrainPerItem;
}

/** Add output fatigue to homeostatic pressure: S ← clamp(S + points). */
export function addFatigue(S: unknown, counts: unknown, cfg: unknown): number {
  return clamp(clamp(Number(S), 0, 100) + fatiguePoints(counts, cfg), 0, 100);
}
