/**
 * openclaw-psyche-flow — 困倦感模型（移植自 DSH 版 lib/energy.mjs，UNIFIED-SLEEPINESS §1/§2）。
 *
 * 单一变量 sleepiness（0=完全清醒，100=困到极限）；无"精力⇄困倦感"倒置。
 * 活动期间按日程类型的 sleepinessPerHour 每小时增减（睡眠/休息降低，工作/运动升高）；
 * 无活动或 normal 时向清醒常态 RESTING_SLEEPINESS=25 收敛 10%/小时；回复按字数增加困倦感。
 * 纯函数：advanceSleepiness 返回 {sleepiness, sleepinessAt}，drainForReply 返回新值，均不修改入参。
 */
import { clamp } from './utils.js';
import { currentActivity, type ScheduleType } from './schedule.js';

/** 数值字段：非有限数回退默认值，否则钳制到 [min,max]。 */
function num(v: unknown, def: number, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return clamp(n, min, max);
}

/** 清醒常态（收敛目标，固定常量：默认 25 = 清醒）。 */
export const RESTING_SLEEPINESS = 25;

/** 困倦感配置。 */
export interface SleepinessCfg {
  drainPerReplyChar: number;
}

/** 日程类型定义（每时困倦变化率 + 情绪偏向）。 */
export interface ScheduleTypeDef {
  id: ScheduleType;
  name: string;
  sleepinessPerHour: number;
  emotionBias: Record<string, number> | null;
}

/**
 * 清洗困倦感配置：{drainPerReplyChar 0..1 默认 0.01}（正向 = 更困：回复每字 + 该值）。
 */
export function sanitizeSleepinessCfg(raw: unknown): SleepinessCfg {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw as Record<string, unknown> : {};
  return {
    drainPerReplyChar: num(r.drainPerReplyChar, 0.01, 0, 1),
  };
}

/** 默认每时困倦变化率（scheduleTypes 缺省时的兜底，与 DSH DEFAULTS.scheduleTypes 对齐）。 */
const DEFAULT_SLEEPINESS_PER_HOUR: Readonly<Record<ScheduleType, number>> = Object.freeze({
  sleep: -12,
  rest: -6,
  work: 6,
  sport: 8,
  social: 3,
  leisure: 2,
  normal: 0,
});

/** 可供 advanceSleepiness 消费的最小状态形态。 */
export interface SleepinessStateLike {
  sleepiness?: unknown;
  sleepinessAt?: unknown;
}

/**
 * 推进困倦感：Δt=(now-sleepinessAt)/3600e3 小时内，
 * 当前活动为 non-normal 且能找到类型定义 → v += sleepinessPerHour·Δt；
 * 无活动或 normal → 向 25 收敛 10%/小时（v+=(25-v)·0.1·Δt）；clamp 0..100。
 */
export function advanceSleepiness(
  state: SleepinessStateLike,
  cfg: unknown,
  scheduleItems: unknown,
  now: unknown,
  timezone: unknown,
  scheduleTypes?: ScheduleTypeDef[],
): { sleepiness: number; sleepinessAt: number } {
  void cfg; // 与 DSH 同签名：cfg 由 drainForReply 消费，这里仅为兼容保留。
  const st = (state && typeof state === 'object' && !Array.isArray(state)) ? state as Record<string, unknown> : {};
  const to = Number.isFinite(now as number) ? Number(now) : Date.now();
  const from = Number.isFinite(st.sleepinessAt as number) ? Number(st.sleepinessAt) : to;
  const nextAt = to > from ? to : from;
  let v = Number.isFinite(Number(st.sleepiness)) ? clamp(Number(st.sleepiness), 0, 100) : RESTING_SLEEPINESS;
  if (to > from) {
    const dt = (to - from) / 3600e3;
    const ca = currentActivity(scheduleItems, to, timezone);
    if (ca.kind === 'item' && ca.item.type !== 'normal') {
      const def = Array.isArray(scheduleTypes)
        ? scheduleTypes.find((d) => d && typeof d === 'object' && d.id === ca.item.type)
        : undefined;
      if (def && Number.isFinite(def.sleepinessPerHour)) {
        v += clamp(def.sleepinessPerHour, -20, 20) * dt;
      } else if (!Array.isArray(scheduleTypes)) {
        const rate = DEFAULT_SLEEPINESS_PER_HOUR[ca.item.type];
        if (Number.isFinite(rate)) v += clamp(rate, -20, 20) * dt;
      }
      // 未配置类型 → rate 0，无增减、无收敛
    } else {
      v += (RESTING_SLEEPINESS - v) * 0.1 * dt;
    }
    v = clamp(v, 0, 100);
  }
  return { sleepiness: clamp(v, 0, 100), sleepinessAt: nextAt };
}

/** 回复消耗：sleepiness += textLength·drainPerReplyChar（正向更困），clamp 0..100，返回新值（不修改入参）。 */
export function drainForReply(state: SleepinessStateLike, cfg: unknown, textLength: unknown): number {
  const c = sanitizeSleepinessCfg(cfg);
  const st = (state && typeof state === 'object' && !Array.isArray(state)) ? state as Record<string, unknown> : {};
  const len = Number.isFinite(textLength as number) ? Math.max(0, Number(textLength)) : 0;
  const v = Number.isFinite(Number(st.sleepiness)) ? clamp(Number(st.sleepiness), 0, 100) : RESTING_SLEEPINESS;
  return clamp(v + len * c.drainPerReplyChar, 0, 100);
}

/**
 * 困倦感标签（档位不变）：
 * 0-19 精神饱满 / 20-39 清醒 / 40-59 有点困 / 60-79 困倦 / 80-100 困得不行。
 */
export function sleepinessLabel(v: unknown): string {
  const s = Number.isFinite(v as number) ? clamp(Number(v), 0, 100) : 0;
  if (s < 20) return '精神饱满';
  if (s < 40) return '清醒';
  if (s < 60) return '有点困';
  if (s < 80) return '困倦';
  return '困得不行';
}
