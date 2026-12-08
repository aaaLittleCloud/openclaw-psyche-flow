/**
 * openclaw-psyche-flow — shared pure utilities.
 *
 * clamp / deepClone / deepFreeze are split out of DSH's lib/config.mjs to avoid a
 * circular dependency between config.ts and emotions/energy/schedule/events.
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

/** Deep clone (JSON-compatible arrays/objects/primitives only). */
export function deepClone<T>(value: T): T {
  if (Array.isArray(value)) return value.map(deepClone) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      // Use defineProperty instead of out[k]= to avoid prototype pollution via __proto__/constructor keys.
      Object.defineProperty(out, k, {
        value: deepClone(v),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out as T;
  }
  return value;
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
