/**
 * openclaw-psyche-flow — emotion distribution model.
 *
 * 8 emotions (joy/sadness/anger/calm/fear/disgust/surprise/contempt) form a percentage distribution
 * that always sums to 1; non-calm emotions decay exponentially to ZERO by half-life (no artificial
 * "baseline" floor — an emotion that is 0 stays 0), and calm = the remainder, then renormalized.
 * All pure functions: time is always a millisecond timestamp, never throws.
 */

import { clamp, num } from './utils.js';
import { EMOTION_NAMES } from './prompts.js';

/** The 8 emotion ids (fixed order). */
export const EMOTION_IDS = Object.freeze([
  'joy', 'sadness', 'anger', 'calm', 'fear', 'disgust', 'surprise', 'contempt',
]);

export { EMOTION_NAMES };

export type EmotionId = (typeof EMOTION_IDS)[number];
export type EmotionMap = Record<EmotionId, number>;

/** A single emotion category config (id + display name + decay half-life; calm has no half-life). */
export interface EmotionCategory {
  id: EmotionId;
  name: string;
  halfLifeHours: number | null;
}

/** Default category table (calm has no half-life, remainder renormalized; half-lives sped up by ~1/3 overall). */
const DEFAULT_CATEGORIES: Readonly<EmotionCategory[]> = Object.freeze([
  { id: 'joy', name: 'Joy', halfLifeHours: 4 },
  { id: 'sadness', name: 'Sadness', halfLifeHours: 6 },
  { id: 'anger', name: 'Anger', halfLifeHours: 1.5 },
  { id: 'calm', name: 'Calm', halfLifeHours: null },
  { id: 'fear', name: 'Fear', halfLifeHours: 2 },
  { id: 'disgust', name: 'Disgust', halfLifeHours: 3 },
  { id: 'surprise', name: 'Surprise', halfLifeHours: 0.5 },
  { id: 'contempt', name: 'Contempt', halfLifeHours: 4 },
]);

/** Neutral emotion distribution: fully calm (0 for every non-calm emotion) — returns a fresh object each time. */
export function DEFAULT_EMOTIONS(): EmotionMap {
  return {
    joy: 0, sadness: 0, anger: 0, calm: 1,
    fear: 0, disgust: 0, surprise: 0, contempt: 0,
  };
}

/** Internal: resolve a categories array into id → half-life hours (calm = null; missing items use defaults). */
function resolveCategories(categories: unknown): Record<EmotionId, number | null> {
  const map: Record<EmotionId, number | null> = {} as Record<EmotionId, number | null>;
  for (const cat of DEFAULT_CATEGORIES) {
    map[cat.id] = cat.halfLifeHours;
  }
  if (Array.isArray(categories)) {
    for (const item of categories as Array<Partial<EmotionCategory>>) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      if (typeof item.id !== 'string' || !EMOTION_IDS.includes(item.id as EmotionId)) continue;
      const id = item.id as EmotionId;
      if (id !== 'calm') {
        const def = DEFAULT_CATEGORIES.find((c) => c.id === id) as EmotionCategory;
        const n = Number(item.halfLifeHours);
        if (Number.isFinite(n)) map[id] = num(n, def.halfLifeHours as number, 0.1, 720);
      }
    }
  }
  return map;
}

/** Parse a model confidence value (finite number 0..100, clamped; invalid input → 0). */
export function parseConfidence(v: unknown): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.min(100, Math.max(0, n));
}

/**
 * Sanitize emotion config → the full structure:
 * {updateEnabled, debounceMinutes 0.05..1440, timeoutMs 1000..60000,
 *  minConfidence 0..100 default 50, categories[8 items, EMOTION_IDS order, missing uses default; calm.halfLifeHours always null]}.
 */
export interface EmotionConfig {
  updateEnabled: boolean;
  debounceMinutes: number;
  timeoutMs: number;
  minConfidence: number;
  minTurns: number;
  categories: EmotionCategory[];
}

/** Agent-level emotion-update params (without categories; category config lives in AgentState.emotionCategories). */
export interface EmotionUpdateCfg {
  updateEnabled: boolean;
  debounceMinutes: number;
  timeoutMs: number;
  minConfidence: number;
  minTurns: number;
}

export function sanitizeEmotionConfig(raw: unknown): EmotionConfig {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw as Record<string, unknown> : {};
  let categories: EmotionCategory[];
  const rawCategories = r.categories;
  if (Array.isArray(rawCategories)) {
    const byId = new Map<string, Partial<EmotionCategory>>();
    for (const item of rawCategories as Array<Partial<EmotionCategory>>) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      if (typeof item.id !== 'string' || !EMOTION_IDS.includes(item.id as EmotionId)) continue;
      byId.set(item.id, item);
    }
    categories = EMOTION_IDS.map((id) => {
      const item = byId.get(id);
      const def = DEFAULT_CATEGORIES.find((c) => c.id === id) as EmotionCategory;
      const name = item && typeof item.name === 'string' && item.name.trim() !== ''
        ? item.name.trim()
        : EMOTION_NAMES[id];
      let halfLifeHours = def.halfLifeHours;
      if (id !== 'calm') {
        const n = item ? Number(item.halfLifeHours) : NaN;
        if (Number.isFinite(n)) halfLifeHours = num(n, def.halfLifeHours as number, 0.1, 720);
      }
      return {
        id,
        name,
        halfLifeHours: id === 'calm' ? null : halfLifeHours,
      };
    });
  } else {
    categories = DEFAULT_CATEGORIES.map((c) => ({ ...c }));
  }
  return {
    updateEnabled: typeof r.updateEnabled === 'boolean' ? r.updateEnabled : true,
    debounceMinutes: num(r.debounceMinutes, 2, 0.05, 1440),
    timeoutMs: Math.round(num(r.timeoutMs, 8000, 1000, 60000)),
    minConfidence: num(r.minConfidence, 50, 0, 100),
    minTurns: Math.round(num(r.minTurns, 3, 1, 50)),
    categories,
  };
}

/**
 * Normalize: clamp the 8 values ≥0 then divide by the sum, always summing to 1; all-zero → the neutral
 * (fully calm) distribution. Missing/invalid values are treated as 0.
 */
export function normalizeEmotions(values: unknown): EmotionMap {
  const src = (values && typeof values === 'object' && !Array.isArray(values)) ? values as Record<string, unknown> : {};
  const raw: Record<EmotionId, number> = {} as Record<EmotionId, number>;
  let sum = 0;
  for (const id of EMOTION_IDS) {
    const n = Number(src[id]);
    const v = Number.isFinite(n) ? Math.max(0, n) : 0;
    raw[id] = v;
    sum += v;
  }
  if (sum === 0) return DEFAULT_EMOTIONS();
  const out = {} as Record<EmotionId, number>;
  for (const id of EMOTION_IDS) out[id] = raw[id] / sum;
  return out;
}

/**
 * Psychology growth model: each non-calm emotion grows toward saturation at a model-defined hourly rate.
 * p ← p + rate·(1 − p)·Δt — fast when the emotion is low (activating away from calm), slow as it
 * approaches 1 (saturation). calm has no growth parameter (it is the remainder) and only shrinks as
 * non-calm emotions grow. Output is renormalized so the 8 values still sum to 1. Pure, never throws.
 */
export function applyEmotionGrowth(values: unknown, growth: unknown, dtHours: unknown): EmotionMap {
  const base = normalizeEmotions(values);
  const g = (growth && typeof growth === 'object' && !Array.isArray(growth)) ? growth as Record<string, unknown> : {};
  const dt = Number.isFinite(dtHours as number) ? Math.max(0, Number(dtHours)) : 0;
  const out: Record<EmotionId, number> = {} as Record<EmotionId, number>;
  for (const id of EMOTION_IDS) {
    if (id === 'calm') { out[id] = base[id]; continue; }
    const rate = clamp(Number(g[id]), 0, 1);
    out[id] = base[id] + rate * (1 - base[id]) * dt;
  }
  return normalizeEmotions(out);
}

/**
 * Advance on read: for each non-calm emotion i, p ← p·exp(−Δt/τ) (Δt hours) — decays to ZERO, no
 * baseline floor; calm = max(0, 1 − Σ non-calm p); finally renormalized. Returns {values, updatedAt:now}.
 * Missing values are treated as 0; now ≤ updatedAt → no decay (normalize only).
 */
export function advanceEmotions(
  categories: unknown,
  values: unknown,
  updatedAt: unknown,
  now: unknown,
): { values: EmotionMap; updatedAt: number } {
  const cats = resolveCategories(categories);
  const src = (values && typeof values === 'object' && !Array.isArray(values)) ? values as Record<string, unknown> : {};
  const to = Number.isFinite(now as number) ? Number(now) : Date.now();
  const from = Number.isFinite(updatedAt as number) ? Number(updatedAt) : to;
  const dtHours = to > from ? (to - from) / 3600e3 : 0;
  const out: Record<EmotionId, number> = {} as Record<EmotionId, number>;
  let nonCalmSum = 0;
  for (const id of EMOTION_IDS) {
    if (id === 'calm') continue;
    const n = Number(src[id]);
    const v = Number.isFinite(n) ? Math.max(0, n) : 0;
    let p = v;
    if (dtHours > 0) {
      const tau = (cats[id] as number) / Math.LN2;
      p = v * Math.exp(-dtHours / tau);
    }
    p = Math.max(0, p);
    out[id] = p;
    nonCalmSum += p;
  }
  out.calm = Math.max(0, 1 - nonCalmSum);
  // Monotonic clock: on clock rollback (to < from) keep the later `from`, consistent with
  // advanceSleepiness (sleepinessAt = to > from ? to : from); never regress updatedAt backwards.
  return { values: normalizeEmotions(out), updatedAt: to > from ? to : from };
}

export interface TopEmotion {
  id: EmotionId;
  name: string;
  percent: number;
}

/**
 * Top n emotions (by share descending, ties by EMOTION_IDS order): [{id, name, percent(integer)}].
 * `names` overrides the display name per id (e.g. custom emotionCategories); missing ids fall back to
 * EMOTION_NAMES; `exclude` drops ids before ranking (e.g. ['calm'] to surface the emotions that vary).
 * The id is always the stable English id, never the display name.
 */
export function topEmotions(
  values: unknown,
  n = 3,
  names?: Readonly<Record<string, string>>,
  exclude?: readonly string[],
): TopEmotion[] {
  const dist = normalizeEmotions(values);
  const cap = Number.isInteger(n) ? Math.max(1, n) : 3;
  const excl = new Set(exclude ?? []);
  return EMOTION_IDS
    .filter((id) => !excl.has(id))
    .map((id) => ({ id, name: names?.[id] ?? EMOTION_NAMES[id], value: dist[id], percent: Math.round(dist[id] * 100) }))
    .sort((a, b) => b.value - a.value || EMOTION_IDS.indexOf(a.id) - EMOTION_IDS.indexOf(b.id))
    .slice(0, cap)
    .map(({ id, name, percent }) => ({ id, name, percent }));
}
