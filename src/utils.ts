/**
 * openclaw-psyche-flow — shared pure utilities.
 *
 * All functions are pure and never throw.
 */

/** Clamp a number: non-finite input returns min; min>max are swapped. */
export function clamp(v: unknown, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return min;
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return Math.min(hi, Math.max(lo, n));
}

/** Numeric field: non-finite input falls back to def, otherwise clamped to [min,max]. */
export function num(v: unknown, def: number, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return clamp(n, min, max);
}

/**
 * Monotonic timestamp: the later of `now` and `previous`, so a clock rollback can never move a
 * state clock backwards. Used everywhere a write anchors an emotion or sleepiness clock to `now`;
 * mirrors the same rule inside advanceEmotions / advanceSleepiness.
 */
export function laterTimestamp(now: number, previous: unknown): number {
  const p = Number(previous);
  return now > p ? now : p;
}

/** Deep freeze (returns the same object for chaining). */
export function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  }
  return value;
}

/** Strip Unicode control (Cc) and format (Cf, incl. newline, zero-width, bidi overrides) chars to prevent prompt-injection escapes. */
const CONTROL_CHARS_RE = /\p{Cc}|\p{Cf}/gu;

/**
 * Sanitize user-controllable text before it enters the prompt/context: strip control/format
 * chars + trim + optional per-codepoint truncation. Non-string input → empty string; never throws.
 */
export function sanitizeInlineText(input: unknown, maxChars?: number): string {
  let s = typeof input === 'string' ? input : '';
  s = s.replace(CONTROL_CHARS_RE, '').trim();
  if (maxChars !== undefined && maxChars > 0) {
    const chars = [...s];
    if (chars.length > maxChars) s = chars.slice(0, maxChars).join('');
  }
  return s;
}
