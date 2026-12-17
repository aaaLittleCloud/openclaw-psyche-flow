/**
 * openclaw-psyche-flow — mood math: instant deltas and schedule-driven exponential approach.
 *
 * Mathematical contract:
 *  - The 8 shares form a probability vector: 7 non-calm shares live in the simplex {x ≥ 0, Σx ≤ 1}
 *    and calm is the remainder. normalizeShares projects onto that simplex by EUCLIDEAN projection,
 *    so an impossible input (e.g. targeted approach plus untargeted decay summing to 1.6) becomes the
 *    nearest valid distribution instead of breaking the total.
 *  - All intermediate math is double precision. Rounding happens ONLY at the display boundary
 *    (displayShares / integer percents), never inside the approach recursion — otherwise the
 *    exponential semigroup identity approach(t1+t2) = approach(approach(t1), t2) is destroyed.
 *  - Instant delta damping is g(d) = tanh(1.4·d): odd, monotone, smooth, slope 1.4 at 0 (small
 *    changes get a small boost), saturating below 1 for |d| ≤ 1.
 */
import { DELTA_IDS } from './emotions.js';
import { clamp } from './utils.js';

/** All 8 ids in the canonical order (non-calm first, calm last). */
const ALL_IDS: readonly string[] = [...DELTA_IDS, 'calm'];

/** Round a share to 2 decimals; epsilon avoids 0.145 → 0.14. Display-only helper. */
export function round2(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON * Math.sign(n)) * 100) / 100;
}

const finiteNonNegative = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0;
};

/**
 * Euclidean projection of the 7 non-calm shares onto {x ≥ 0, Σx ≤ 1}.
 * When Σx ≤ 1 the input is unchanged. When Σx > 1, sort descending and subtract the largest
 * feasible threshold θ = (Σ_{i≤j} x_(i) − 1)/j from all active coordinates, clipping negatives.
 * This is the nearest valid point (in L2), preserving ordering as much as possible.
 */
function projectToSimplex(values: unknown): number[] {
  const v = DELTA_IDS.map((id) => finiteNonNegative(
    values && typeof values === 'object' && !Array.isArray(values)
      ? (values as Record<string, unknown>)[id]
      : 0,
  ));
  const sum = v.reduce((a, b) => a + b, 0);
  if (sum <= 1) return v;
  const sorted = v.slice().sort((a, b) => b - a);
  let cumulative = 0;
  let theta = 0;
  for (let j = 0; j < sorted.length; j += 1) {
    cumulative += sorted[j];
    const candidate = (cumulative - 1) / (j + 1);
    if (sorted[j] - candidate > 0) theta = candidate;
    else break;
  }
  const projected = v.map((x) => Math.max(0, x - theta));
  // Theta arithmetic leaves a tiny FP residual; rescale so the simplex boundary is exact.
  const total = projected.reduce((a, b) => a + b, 0);
  return total > 0 ? projected.map((x) => x / total) : projected;
}

/**
 * Normalize 8 shares to a valid probability vector in FULL DOUBLE PRECISION.
 * Invalid values → 0, non-calm shares are projected onto the simplex, calm = 1 − Σ non-calm.
 * No rounding here: this function is used inside the time-approximation chain.
 */
export function normalizeShares(values: unknown): Record<string, number> {
  const projected = projectToSimplex(values);
  const out: Record<string, number> = {};
  DELTA_IDS.forEach((id, i) => { out[id] = projected[i]; });
  out.calm = clamp(1 - projected.reduce((a, b) => a + b, 0), 0, 1);
  return out;
}

/**
 * Display boundary: round all 8 shares to 2 decimals with an exact total of 1.00.
 * The non-calm shares are rounded first; calm takes the remainder. If rounding pushes the non-calm
 * total above 100 cents, subtract 1 cent from the largest entries until it fits (ties by id order).
 */
export function displayShares(values: unknown): Record<string, number> {
  const base = normalizeShares(values);
  const cents: Record<string, number> = {};
  let total = 0;
  for (const id of DELTA_IDS) {
    const c = Math.max(0, Math.min(100, Math.round((base[id] + Number.EPSILON) * 100)));
    cents[id] = c;
    total += c;
  }
  while (total > 100) {
    let pick = DELTA_IDS[0];
    for (const id of DELTA_IDS) if (cents[id] > cents[pick]) pick = id;
    cents[pick] -= 1;
    total -= 1;
  }
  cents.calm = 100 - total;
  const out: Record<string, number> = {};
  for (const id of ALL_IDS) out[id] = cents[id] / 100;
  return out;
}

/**
 * Damping on a signed instant delta d ∈ [-1,1]: g(d) = tanh(1.4·d).
 * Small changes get a 1.4× slope at the origin; large changes saturate smoothly (<0.89 at |d|=1).
 * Full double precision — rounding belongs at the display boundary, not here.
 */
export function dampedDelta(raw: unknown): number {
  if (raw === undefined || raw === null || !Number.isFinite(Number(raw))) return 0;
  const d = clamp(Number(raw), -1, 1);
  return Math.tanh(1.4 * d);
}

/**
 * Apply instant deltas to a normalized distribution.
 * - Only DELTA_IDS keys accepted; calm ignored; at most `cap` emotions (default 3) by |delta|.
 * - Each delta passes through dampedDelta; increases draw from calm, decreases return to calm.
 * - Calm can never go negative; the result is projected back onto the simplex.
 * Returns { values, applied, ignored } in full double precision, without mutating input.
 */
export function applyMoodDeltas(
  values: unknown,
  deltas: unknown,
  cap = 3,
): { values: Record<string, number>; applied: number; ignored: number } {
  const base = normalizeShares(values);
  const src = (deltas && typeof deltas === 'object' && !Array.isArray(deltas))
    ? deltas as Record<string, unknown> : {};
  const limit = Math.max(0, Math.floor(Number(cap)) || 0);
  const candidates = DELTA_IDS
    .map((id) => ({ id, delta: dampedDelta(src[id]) }))
    .filter((x) => x.delta !== 0)
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta)
      || DELTA_IDS.indexOf(a.id) - DELTA_IDS.indexOf(b.id));
  const accepted = candidates.slice(0, limit);
  const ignored = candidates.length - accepted.length;

  const out: Record<string, number> = { ...base };
  let calm = out.calm;
  // Increases first (need calm budget), then decreases (return calm) — deterministic.
  for (const step of [...accepted].sort((a, b) => (b.delta > 0 ? 1 : 0) - (a.delta > 0 ? 1 : 0))) {
    const cur = out[step.id] ?? 0;
    if (step.delta > 0) {
      const give = Math.min(step.delta, Math.max(0, calm));
      out[step.id] = cur + give;
      calm -= give;
    } else {
      const give = Math.min(-step.delta, Math.max(0, cur));
      out[step.id] = cur - give;
      calm += give;
    }
  }
  out.calm = clamp(calm, 0, 1);
  return { values: normalizeShares(out), applied: accepted.length, ignored };
}

/** Contrast threshold, exponent cap and FP tolerance for the one-shot sharpening update. */
export const SHARPEN_RATIO = 1.2;
export const SHARPEN_MAX_GAMMA = 5;
const SHARPEN_EPS = 1e-9;

/**
 * One-shot contrast sharpening of the non-calm distribution. If the two largest non-calm shares
 * are closer than SHARPEN_RATIO (a near-tie), apply ONE power law w_i^γ to every non-calm share
 * and renormalize to the original non-calm total; calm is the remainder and never changes.
 *
 * γ = min(SHARPEN_MAX_GAMMA, ln(RATIO)/ln(r)) with r = w1/w2 ≥ 1. The power law is monotone, so
 * ordering is preserved (the leader stays the leader) and the top-two ratio rises toward RATIO —
 * one application is enough whenever γ is not capped. When γ caps (very close r) or r = 1, the top
 * two may stay tied: no monotone map can separate mathematically equal values, so the tie is kept
 * by design (smaller non-calm shares are still suppressed).
 *
 * Full double precision; never mutates the input; deterministic. Applied at state-write time, not
 * at display time, so every view (injection, /psyche, verbose) reads the same distribution.
 */
export function sharpenEmotions(values: unknown): Record<string, number> {
  const base = normalizeShares(values);
  const active = DELTA_IDS
    .map((id) => ({ id, w: base[id] ?? 0 }))
    .filter((x) => x.w > 0)
    .sort((a, b) => b.w - a.w || DELTA_IDS.indexOf(a.id) - DELTA_IDS.indexOf(b.id));
  if (active.length < 2) return base;
  const r = active[0].w / active[1].w;
  // Tolerance keeps a distribution already sharpened to ~RATIO from re-triggering on FP noise.
  if (!Number.isFinite(r) || r >= SHARPEN_RATIO - SHARPEN_EPS) return base;

  const gamma = Math.min(SHARPEN_MAX_GAMMA, Math.log(SHARPEN_RATIO) / Math.log(r));
  const sumBefore = active.reduce((s, x) => s + x.w, 0);
  const powered = active.map((x) => Math.pow(x.w, gamma));
  const powerSum = powered.reduce((s, p) => s + p, 0);
  if (!(powerSum > 0)) return base;

  const out: Record<string, number> = { ...base };
  active.forEach((x, i) => { out[x.id] = sumBefore * (powered[i] / powerSum); });
  out.calm = clamp(1 - sumBefore, 0, 1);
  return normalizeShares(out);
}

/**
 * Exponential approach of one share toward a target over dt hours:
 *   p ← target + (p − target)·exp(−dt/τ)
 * τ clamped to 0.1..720 hours. No intermediate rounding: splitting dt preserves the result.
 */
export function approachShare(current: unknown, target: unknown, dtHours: unknown, tauHours: unknown): number {
  const p = finiteNonNegative(current);
  const t = finiteNonNegative(target);
  const dt = Math.max(0, Number.isFinite(Number(dtHours)) ? Number(dtHours) : 0);
  const tau = clamp(Number.isFinite(Number(tauHours)) ? Number(tauHours) : 2, 0.1, 720);
  if (dt <= 0) return p;
  return clamp(t + (p - t) * Math.exp(-dt / tau), 0, 1);
}

/** At most 3 valid non-calm target ids, in DELTA_IDS order — shared by approach and regime merge. */
export function pickEmotionTargets(targets: unknown): string[] {
  const raw = (targets && typeof targets === 'object' && !Array.isArray(targets))
    ? targets as Record<string, unknown> : {};
  return DELTA_IDS
    .filter((id) => raw[id] !== undefined && raw[id] !== null && Number.isFinite(Number(raw[id])))
    .slice(0, 3);
}

/**
 * Apply schedule emotion targets: targeted ids approach their target; untargeted ids hold.
 * calm = remainder, then the whole vector is projected onto the simplex. Full double precision.
 */
export function approachEmotions(
  values: unknown,
  targets: unknown,
  dtHours: unknown,
  tauHours = 2,
): Record<string, number> {
  const base = normalizeShares(values);
  const raw = (targets && typeof targets === 'object' && !Array.isArray(targets))
    ? targets as Record<string, unknown> : {};
  const picked = pickEmotionTargets(targets);
  const out: Record<string, number> = { ...base };
  const dt = Math.max(0, Number.isFinite(Number(dtHours)) ? Number(dtHours) : 0);
  for (const id of picked) {
    out[id] = approachShare(base[id] ?? 0, Number(raw[id]), dt, tauHours);
  }
  out.calm = clamp(1 - DELTA_IDS.reduce((s, id) => s + (out[id] ?? 0), 0), 0, 1);
  return normalizeShares(out);
}

/**
 * Per-emotion regime merge: targeted ids take their approached value; every other non-calm id
 * takes its half-life-decayed value. Both inputs are full 8-key distributions. If the merged sum
 * exceeds 1, the nearest feasible distribution is chosen by simplex projection (calm = remainder).
 */
export function mergeEmotionRegimes(
  approached: unknown,
  decayed: unknown,
  targets: unknown,
): Record<string, number> {
  const app = normalizeShares(approached);
  const dec = normalizeShares(decayed);
  const picked = new Set(pickEmotionTargets(targets));
  const out: Record<string, number> = { ...app };
  for (const id of DELTA_IDS) {
    if (!picked.has(id)) out[id] = dec[id] ?? 0;
  }
  out.calm = clamp(1 - DELTA_IDS.reduce((s, id) => s + (out[id] ?? 0), 0), 0, 1);
  return normalizeShares(out);
}
