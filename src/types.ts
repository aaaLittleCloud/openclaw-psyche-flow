/**
 * openclaw-psyche-flow — 共享领域类型（无任何 import，供各模块引用，避免循环依赖）。
 *
 * 会话态为 openKeyedStoreV2 中 session:<sessionKey> 的值，经 sanitizeSessionState 形状校验。
 */
import type { EmotionMap, EmotionCategory, EmotionUpdateCfg } from './emotions.js';
import type { SleepinessCfg, ScheduleTypeDef } from './energy.js';
import type { ScheduleItem } from './schedule.js';

/** 随机事件（定时心情事件）。 */
export interface RandomEvent {
  id: string;
  name: string;
  text: string;
  cron: string;
  probability: number;
  cooldownDays: number;
  durationMinutes: number;
  sleepinessDelta: number;
  emotionDeltas: Record<string, number>;
  exclusiveGroup: string;
}

/** 进行中的事件效果。 */
export interface ActiveEffect {
  eventId: string;
  id: string;
  name: string;
  text: string;
  endsAt: number;
}

/** 单条心情历史。 */
export interface MoodHistoryEntry {
  at: number;
  reason: string;
}

/** 会话级状态（持久化形态，经过形状校验）。 */
export interface SessionState {
  version: 1;
  sessionId: string;
  updatedAt: number;
  sleepiness: number;
  sleepinessAt: number;
  sleepinessCfg: SleepinessCfg;
  timezone: string;
  budgetChars: number;
  refreshMinutes: number;
  emotionUpdate: EmotionUpdateCfg;
  emotions: EmotionMap;
  emotionCategories: EmotionCategory[];
  lastMoodUpdate: { at: number; reason: string };
  moodHistory: MoodHistoryEntry[];
  activeEffects: ActiveEffect[];
  eventLastHit: Record<string, number>;
  eventLastMinute: Record<string, string>;
  scheduleItems: ScheduleItem[];
  scheduleTypes: ScheduleTypeDef[];
  randomEvents: RandomEvent[];
  randomEventsEnabled: boolean;
  injectionEnabled: boolean;
}

/** 供 rollDailyEvents 消费的随机事件配置形态（随机事件开关 + 列表）。 */
export interface RandomEventsConfigLike {
  randomEventsEnabled?: unknown;
  randomEvents?: unknown;
}
