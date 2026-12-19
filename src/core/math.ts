/**
 * PsycheFlow core — pure numerical and defensive primitives.
 *
 * Scientific contract: every function here is total (never throws), deterministic,
 * finite for finite input, and, where marked, satisfies the semigroup law
 *   F(t1 + t2) = F(t2) ∘ F(t1).
 * This module has ZERO imports — it is the bottom of the dependency graph.
 */

/** Clamp to [lo, hi]; non-finite → lo. */
export function clamp(v: unknown, lo: number, hi: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return lo;
  const a = Math.min(lo, hi);
  const b = Math.max(lo, hi);
  return Math.min(b, Math.max(a, n));
}

/** Finite number in [lo,hi], else `fallback` (itself clamped) — result is always in range. */
export function num(v: unknown, fallback: number, lo: number, hi: number): number {
  const n = Number(v);
  return clamp(Number.isFinite(n) ? n : fallback, lo, hi);
}

/** Plain mutable record, or {} for null / arrays / primitives. Shared guard for config and state. */
export function asRecord(v: unknown): Record<string, unknown> {
  return (v && typeof v === 'object' && !Array.isArray(v)) ? v as Record<string, unknown> : {};
}

/** sigmoid(x) = 1/(1+e^-x), numerically stable. */
export function sigmoid(x: number): number {
  if (!Number.isFinite(x)) return 0.5;
  if (x >= 0) {
    const z = Math.exp(-x);
    return 1 / (1 + z);
  }
  const z = Math.exp(x);
  return z / (1 + z);
}

/** logit(p) for p in (0,1), clamped away from the endpoints. */
export function logit(p: number): number {
  const q = clamp(p, 1e-4, 1 - 1e-4);
  return Math.log(q / (1 - q));
}

/**
 * Exponential relaxation toward a fixed target:
 *   x' = target + (x - target) · exp(-rate · dt), rate >= 0, dt >= 0.
 *
 * Semigroup-exact: relax(relax(x,t1),t2) = relax(x,t1+t2).
 * Used for emotion phase decay (target 0, rate λ) and for Process S
 * (Daan, Beersma & Borbély 1984: dS/dt = (S∞−S)/τw when awake, −(S−S0)/τs asleep).
 */
export function relax(x: number, target: number, rate: number, dtHours: number): number {
  const x0 = Number.isFinite(x) ? x : target;
  const r = Math.max(0, Number.isFinite(rate) ? rate : 0);
  const dt = Math.max(0, Number.isFinite(dtHours) ? dtHours : 0);
  if (r === 0 || dt === 0) return x0;
  return target + (x0 - target) * Math.exp(-r * dt);
}

/**
 * Saturating impulse:  x' = ceiling - (ceiling - x) · exp(-dose / scale).
 * Semigroup-exact in dose: additive doses compose. Used for homeostatic
 * pressure increments and for friction accrual; x approaches `ceiling` from
 * below. A non-finite or non-positive `scale` is a no-op (total function).
 */
export function saturate(x: number, dose: number, ceiling: number, scale: number): number {
  const x0 = Number.isFinite(x) ? x : 0;
  const d = Math.max(0, Number.isFinite(dose) ? dose : 0);
  if (d === 0 || !Number.isFinite(scale) || scale <= 0) return x0;
  return ceiling - (ceiling - x0) * Math.exp(-d / scale);
}

/**
 * Odd saturating response to a raw emotional magnitude:
 *   g(u) = tanh(k·u) / tanh(k), k > 0.
 * On [−1,1]: strictly monotone, odd, g(±1)=±1. The input is clamped to [−1,1]
 * FIRST — without it g(u>1) slightly exceeds 1 (asymptote 1/tanh(k) > 1), which
 * would violate the bounded-response contract. Each stimulus is damped
 * independently by the caller, so independent stimuli superpose additively
 * (the caller sums g(u_i)); tanh saturation applies PER stimulus, never to the
 * summed signal. Total for non-finite input (→ 0).
 */
export function damped(u: number, k: number): number {
  const x = Number.isFinite(u) ? clamp(u, -1, 1) : 0;
  const kk = Math.max(0.01, Number.isFinite(k) ? k : 2.5);
  return Math.tanh(kk * x) / Math.tanh(kk);
}

/**
 * Bounded LINEAR mood drift: x' = clamp(x − slope·dt, lo, hi).
 *
 * Jangraw et al. 2023 (Nature Human Behaviour; 19 cohorts, n=28,482) found that
 * self-reported mood declines LINEARLY during quiet rest; fitting an exponential
 * here changes the functional form and is not supported by that evidence. The
 * clamp stops the fitted line from extrapolating past the end of the response
 * scale. Translation followed by metric projection onto an interval is a
 * retraction semigroup, so F(t1+t2) = F(t2)∘F(t1) still holds exactly.
 */
export function linearDrift(x: number, slope: number, dtHours: number, lo = -1, hi = 0): number {
  const x0 = Number.isFinite(x) ? clamp(x, lo, hi) : 0;
  const s = Math.max(0, Number.isFinite(slope) ? slope : 0);
  const dt = Math.max(0, Number.isFinite(dtHours) ? dtHours : 0);
  return clamp(x0 - s * dt, lo, hi);
}

/** Cosine circadian signal in [-1,1], peak at `peakHour`, period 24h. */
export function circadian(hour: number, peakHour: number): number {
  const h = Number.isFinite(hour) ? hour : 0;
  const p = Number.isFinite(peakHour) ? peakHour : 0;
  return Math.cos((2 * Math.PI * (h - p)) / 24);
}
