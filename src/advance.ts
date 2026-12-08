/**
 * openclaw-psyche-flow — 会话状态时间驱动推进链（对齐 DSH 版 index.js provider）。
 *
 * 原版顺序：advanceEmotions（情绪衰减）→ advanceSleepiness（困倦推进）
 * → applyActivityEmotionDrift（活动情绪漂移，用推进前的 updatedAt 算 elapsedHours）
 * → rollDailyEvents（随机事件掷骰，会话级开关/列表）→ expireEvents（效果过期）。
 * 全部返回新 state，不修改入参。
 */
import { advanceEmotions, blendToward } from './emotions.js';
import { advanceSleepiness } from './energy.js';
import { currentActivity, type ScheduleItem } from './schedule.js';
import { rollDailyEvents, expireEvents } from './events.js';
import { resolveSessionState } from './state.js';
import type { SessionState } from './types.js';
import type { ResolvedConfig } from './config.js';

/**
 * 日程分类情绪漂移（SCHEDULE-TYPES §2/§4）：当前活动条目在 scheduleTypes 中有非 null
 * emotionBias 时，情绪分布以 0.20/小时混合率向 bias 漂移（系数钳 ≤0.8）；elapsedHours≤0 不漂移。
 * prevUpdatedAt 为推进前的 updatedAt（由调用方传入）。
 */
export function applyActivityEmotionDrift(
  state: SessionState,
  now: number,
  prevUpdatedAt: number,
  scheduleItems: ScheduleItem[],
  scheduleTypes: ResolvedConfig['scheduleTypes'],
  timezone: string,
): SessionState {
  try {
    const activity = currentActivity(scheduleItems, now, timezone);
    if (!activity || activity.kind !== 'item') return state;
    const typeDef = scheduleTypes.find((def) => def.id === activity.item.type);
    if (!typeDef || !typeDef.emotionBias || typeof typeDef.emotionBias !== 'object') return state;
    const elapsedHours = (now - prevUpdatedAt) / 3600e3;
    if (!(elapsedHours > 0)) return state;
    return {
      ...state,
      emotions: blendToward(state.emotions, typeDef.emotionBias, Math.min(0.8, 0.2 * elapsedHours)),
    };
  } catch {
    return state;
  }
}

/**
 * 完整推进（provider / before_prompt_build 唯一入口）：
 * 情绪衰减 + 困倦推进 + 活动情绪漂移 + 随机事件掷骰（会话级覆盖，回退全局）+ 效果过期。
 * 配置覆盖字段经 resolveSessionState 回退全局 config；返回的 state 保留原始覆盖/unset 形态
 * （`...state` 透传），不会把回退值固化为显式覆盖。
 */
export function advanceSessionState(
  state: SessionState,
  config: ResolvedConfig,
  scheduleItems: ScheduleItem[],
  now: number,
): SessionState {
  const resolved = resolveSessionState(state, config);
  const prevUpdatedAt = Number.isFinite(state.updatedAt) ? state.updatedAt : now;

  const advM = advanceEmotions(resolved.emotionCategories, resolved.emotions, state.updatedAt, now);
  const advE = advanceSleepiness(state, resolved.sleepinessCfg, scheduleItems, now, resolved.timezone, resolved.scheduleTypes);

  let next: SessionState = {
    ...state,
    emotions: advM.values,
    updatedAt: advM.updatedAt,
    sleepiness: advE.sleepiness,
    sleepinessAt: advE.sleepinessAt,
  };

  next = applyActivityEmotionDrift(next, now, prevUpdatedAt, scheduleItems, resolved.scheduleTypes, resolved.timezone);

  // 随机事件：会话级开关与列表（覆盖全局 config 的模板值）
  next = rollDailyEvents(
    next,
    { randomEventsEnabled: resolved.randomEventsEnabled, randomEvents: resolved.randomEvents },
    now,
    resolved.timezone,
  );
  next = expireEvents(next, now);
  return next;
}
