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
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      // 用 defineProperty 而非 out[k]=，规避 __proto__/constructor 等键触发的原型污染。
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

/** 深冻结（返回原对象，便于链式使用）。 */
export function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  }
  return value;
}

/** 移除 Unicode 控制字符（Cc）与格式字符（Cf，含换行、零宽、bidi 覆盖符），防止注入提示词时被逃逸。 */
const CONTROL_CHARS_RE = /\p{Cc}|\p{Cf}/gu;

/**
 * 清洗将进入提示词/上下文的用户可控文本：去控制/格式字符 + trim + 可选按字截断。
 * 非字符串输入回空串；绝不 throw。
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
