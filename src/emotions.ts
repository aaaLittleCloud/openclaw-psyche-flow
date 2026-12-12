/**
 * openclaw-psyche-flow — emotion distribution model (ported from DSH lib/emotions.mjs, MOOD-V2 §1/§2/§4).
 *
 * 8 emotions (joy/sadness/anger/calm/fear/disgust/surprise/contempt) form a percentage distribution
 * that always sums to 1; non-calm emotions decay exponentially back to their baseline by half-life,
 * and calm = the remainder, then renormalized. All pure functions: time is always a millisecond
 * timestamp, never throws.
 */

import { EMOTION_NAMES } from './prompts.js';

/** The 8 emotion ids (fixed order). */
export const EMOTION_IDS = Object.freeze([
  'joy', 'sadness', 'anger', 'calm', 'fear', 'disgust', 'surprise', 'contempt',
]);

export { EMOTION_NAMES };

export type EmotionId = (typeof EMOTION_IDS)[number];
export type EmotionMap = Record<EmotionId, number>;

/** A single emotion category config. */
export interface EmotionCategory {
  id: EmotionId;
  name: string;
  halfLifeHours: number | null;
  baseline: number;
}

/** §2 default category table (calm has no half-life, remainder renormalized; half-lives sped up by ~1/3 overall). */
const DEFAULT_CATEGORIES: Readonly<EmotionCategory[]> = Object.freeze([
  { id: 'joy', name: '愉悦', halfLifeHours: 4, baseline: 0.06 },
  { id: 'sadness', name: '悲伤', halfLifeHours: 6, baseline: 0.03 },
  { id: 'anger', name: '愤怒', halfLifeHours: 1.5, baseline: 0.02 },
  { id: 'calm', name: '平静', halfLifeHours: null, baseline: 0.8 },
  { id: 'fear', name: '恐惧', halfLifeHours: 2, baseline: 0.02 },
  { id: 'disgust', name: '厌恶', halfLifeHours: 3, baseline: 0.01 },
  { id: 'surprise', name: '惊讶', halfLifeHours: 0.5, baseline: 0.05 },
  { id: 'contempt', name: '轻蔑', halfLifeHours: 4, baseline: 0.01 },
]);

/** Baseline distribution (long idle regresses here; sums to 1.00). */
const BASELINE_VALUES: Readonly<EmotionMap> = Object.freeze({
  calm: 0.8, joy: 0.06, surprise: 0.05, sadness: 0.03,
  anger: 0.02, fear: 0.02, disgust: 0.01, contempt: 0.01,
});

/** Numeric field: non-finite falls back to default, otherwise clamped to [min,max]. */
function num(v: unknown, def: number, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

/** Baseline distribution object (returns a fresh object each time). */
export function DEFAULT_EMOTIONS(): EmotionMap {
  return { ...BASELINE_VALUES };
}

/** Internal: resolve a categories array into id → {halfLifeHours, baseline} (missing items use defaults). */
function resolveCategories(categories: unknown): Record<EmotionId, { halfLifeHours: number | null; baseline: number }> {
  const map: Record<EmotionId, { halfLifeHours: number | null; baseline: number }> = {} as Record<
    EmotionId,
    { halfLifeHours: number | null; baseline: number }
  >;
  for (const cat of DEFAULT_CATEGORIES) {
    map[cat.id] = { halfLifeHours: cat.halfLifeHours, baseline: cat.baseline };
  }
  if (Array.isArray(categories)) {
    for (const item of categories as Array<Partial<EmotionCategory>>) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      if (typeof item.id !== 'string' || !EMOTION_IDS.includes(item.id as EmotionId)) continue;
      const id = item.id as EmotionId;
      const def = map[id];
      let halfLifeHours = def.halfLifeHours;
      if (id !== 'calm') {
        const n = Number(item.halfLifeHours);
        if (Number.isFinite(n)) halfLifeHours = num(n, def.halfLifeHours as number, 0.1, 720);
      }
      map[id] = {
        halfLifeHours: id === 'calm' ? null : halfLifeHours,
        baseline: num(item.baseline, def.baseline, 0, 1),
      };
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
 * Sanitize emotion config → the §2 full structure:
 * {updateEnabled, blend 0..1, debounceMinutes 0.05..1440, timeoutMs 1000..60000,
 *  minConfidence 0..100 default 50, categories[8 items, EMOTION_IDS order, missing uses default; calm.halfLifeHours always null]}.
 */
export interface EmotionConfig {
  updateEnabled: boolean;
  blend: number;
  debounceMinutes: number;
  timeoutMs: number;
  minConfidence: number;
  minTurns: number;
  categories: EmotionCategory[];
}

/** Agent-level emotion-update params (without categories; category config lives in AgentState.emotionCategories). */
export interface EmotionUpdateCfg {
  updateEnabled: boolean;
  blend: number;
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
        baseline: num(item ? item.baseline : NaN, def.baseline, 0, 1),
      };
    });
  } else {
    categories = DEFAULT_CATEGORIES.map((c) => ({ ...c }));
  }
  return {
    updateEnabled: typeof r.updateEnabled === 'boolean' ? r.updateEnabled : true,
    blend: num(r.blend, 0.6, 0, 1),
    debounceMinutes: num(r.debounceMinutes, 2, 0.05, 1440),
    timeoutMs: Math.round(num(r.timeoutMs, 8000, 1000, 60000)),
    minConfidence: num(r.minConfidence, 50, 0, 100),
    minTurns: Math.round(num(r.minTurns, 3, 1, 50)),
    categories,
  };
}

/**
 * Normalize: clamp the 8 values ≥0 then divide by the sum, always summing to 1; all-zero → baseline
 * distribution. Missing/invalid values are treated as 0.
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
 * Extract the fallback baseline from emotion category config and normalize into an initial
 * distribution: baseline is the single source of truth (both the regression target and the new-agent
 * initial distribution). Missing/invalid categories fall back to defaults; output is always a
 * normalized 8-emotion distribution.
 */
export function baselineEmotions(categories: unknown): EmotionMap {
  const cats = resolveCategories(categories);
  const values = {} as Record<EmotionId, number>;
  for (const id of EMOTION_IDS) values[id] = cats[id].baseline;
  return normalizeEmotions(values);
}

/**
 * Apply event effect: add deltas (percentage points) onto the distribution, clamp each ≥0 then
 * renormalize. Missing/invalid values or deltas do not throw.
 */
export function applyEmotionDeltas(values: unknown, deltas: unknown): EmotionMap {
  const base = normalizeEmotions(values);
  const d = (deltas && typeof deltas === 'object' && !Array.isArray(deltas)) ? deltas as Record<string, unknown> : {};
  const out: Record<EmotionId, number> = {} as Record<EmotionId, number>;
  for (const id of EMOTION_IDS) {
    const dn = Number(d[id]);
    out[id] = Math.max(0, base[id] + (Number.isFinite(dn) ? dn : 0));
  }
  return normalizeEmotions(out);
}

/**
 * Blend toward a target distribution: rate clamped 0..1; per emotion v ← v + (t−v)·rate; output is
 * normalizeEmotions; a missing/invalid target key keeps v unchanged (SCHEDULE-TYPES §3, for emotion drift).
 */
export function blendToward(emotions: unknown, target: unknown, rate: unknown): EmotionMap {
  const base = normalizeEmotions(emotions);
  const t = (target && typeof target === 'object' && !Array.isArray(target)) ? target as Record<string, unknown> : {};
  const r = Number.isFinite(rate as number) ? Math.min(1, Math.max(0, Number(rate))) : 0;
  const out: Record<EmotionId, number> = {} as Record<EmotionId, number>;
  for (const id of EMOTION_IDS) {
    const tn = Number(t[id]);
    if (Number.isFinite(tn)) out[id] = base[id] + (Math.max(0, tn) - base[id]) * r;
    else out[id] = base[id];
  }
  return normalizeEmotions(out);
}

/**
 * Advance on read: for each non-calm emotion i, p ← base + (p−base)·exp(−Δt/τ) (Δt hours);
 * calm = max(0, 1 − Σ non-calm p); finally renormalized. Returns {values, updatedAt:now}.
 * Missing values start from baseline; now ≤ updatedAt → no decay (normalize only).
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
    const cat = cats[id];
    const n = Number(src[id]);
    const v = Number.isFinite(n) ? Math.max(0, n) : cat.baseline;
    let p = v;
    if (dtHours > 0) {
      const tau = (cat.halfLifeHours as number) / Math.LN2;
      p = cat.baseline + (v - cat.baseline) * Math.exp(-dtHours / tau);
    }
    p = Math.max(0, p);
    out[id] = p;
    nonCalmSum += p;
  }
  out.calm = Math.max(0, 1 - nonCalmSum);
  return { values: normalizeEmotions(out), updatedAt: to };
}

export interface TopEmotion {
  id: EmotionId;
  name: string;
  percent: number;
}

/**
 * Top n emotions (by share descending, ties by EMOTION_IDS order): [{id, name, percent(integer)}].
 * `names` overrides the display name per id (e.g. custom emotionCategories); missing ids fall back to
 * EMOTION_NAMES. The id is always the stable English id, never the display name.
 */
export function topEmotions(values: unknown, n = 3, names?: Readonly<Record<string, string>>): TopEmotion[] {
  const dist = normalizeEmotions(values);
  const cap = Number.isInteger(n) ? Math.max(1, n) : 3;
  return EMOTION_IDS
    .map((id) => ({ id, name: names?.[id] ?? EMOTION_NAMES[id], value: dist[id], percent: Math.round(dist[id] * 100) }))
    .sort((a, b) => b.value - a.value || EMOTION_IDS.indexOf(a.id) - EMOTION_IDS.indexOf(b.id))
    .slice(0, cap)
    .map(({ id, name, percent }) => ({ id, name, percent }));
}
