/**
 * openclaw-psyche-flow — 共享纯工具。
 *
 * 从 DSH 版 lib/config.mjs 拆出 clamp / deepClone / deepFreeze，避免 config.ts 与
 * emotions/energy/schedule/events 之间形成循环依赖。全部纯函数、绝不 throw。
 */

/** 数值钳制：非有限数返回 min；min>max 自动交换。 */
export function clamp(v: unknown, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return min;
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return Math.min(hi, Math.max(lo, n));
}

/** 深拷贝（仅支持 JSON 兼容的数组/对象/原始值）。 */
export function deepClone<T>(value: T): T {
  if (Array.isArray(value)) return value.map(deepClone) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = deepClone(v);
    return out as T;
  }
  return value;
}

/** 深冻结（返回原对象，便于链式使用）。 */
export function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  }
  return value;
}
