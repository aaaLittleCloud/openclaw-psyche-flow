/**
 * openclaw-psyche-flow — 会话状态：默认工厂 + 形状清洗 + 配置回退解析。
 *
 * 从 DSH 版 lib/config.mjs 的 defaultSessionState / sanitizeSessionState 裁剪而来：
 * 去掉 persona / memory / episodic 相关字段（改由 OpenClaw 的 SOUL.md / memory-core 承担）。
 *
 * 「配置覆盖」字段（sleepinessCfg / timezone / budgetChars / refreshMinutes / emotionUpdate /
 * emotionCategories / scheduleTypes / randomEvents / randomEventsEnabled / voiceOutput）默认
 * 不落盘（unset），仅 agent 通过 config_set scope=session 显式覆盖后才写入；读取时用
 * resolveSessionState(state, config) 回退全局值。sanitize 函数绝不 throw、不修改入参。
 */
import crypto from 'node:crypto';
import { clamp, sanitizeInlineText } from './utils.js';
import {
  baselineEmotions, normalizeEmotions, sanitizeEmotionConfig,
  type EmotionUpdateCfg, type EmotionCategory,
} from './emotions.js';
import { sanitizeSleepinessCfg, type SleepinessCfg, type ScheduleTypeDef } from './energy.js';
import { sanitizeScheduleItems, isValidTimezone } from './schedule.js';
import { sanitizeEvents } from './events.js';
import { sanitizeScheduleTypes, type ResolvedConfig } from './config.js';
import type { SessionState, RandomEvent, ActiveEffect, MoodHistoryEntry } from './types.js';
import type { EmotionMap } from './emotions.js';

/** 会话态文件版本号（恒 1）。 */
export const STATE_VERSION = 1 as const;

/** 初始困倦值（0=完全清醒；与 energy.ts 只增不减模型一致）。 */
const DEFAULT_SLEEPINESS = 0;

/** 会话级情绪更新参数默认值（sanitize 回退用；与全局 emotions 默认一致）。 */
const DEFAULT_EMOTION_UPDATE: EmotionUpdateCfg = {
  updateEnabled: true,
  blend: 0.6,
  debounceMinutes: 2,
  timeoutMs: 8000,
  minConfidence: 50,
};

/**
 * 默认会话状态工厂（updatedAt/sleepinessAt 取同一时刻；情绪 = 基线分布）。
 * 仅包含运行时字段；「配置覆盖」字段一律不写（unset），读取时回退全局 config。
 * 传入 config 时，新会话继承其模板的初始困倦（initialSleepiness）与初始情绪基线
 * （emotions.categories.baseline）；会话专属日程（scheduleItems）恒从空开始。
 */
export function defaultSessionState(sessionId: unknown, config?: ResolvedConfig | null): SessionState {
  const now = Date.now();
  const cfg = config ?? null;
  return {
    version: 1,
    sessionId: String(sessionId ?? ''),
    updatedAt: now,
    sleepiness: cfg ? cfg.initialSleepiness : DEFAULT_SLEEPINESS,
    sleepinessAt: now,
    emotions: baselineEmotions(cfg ? cfg.emotions.categories : null),
    lastMoodUpdate: { at: 0, reason: '' },
    moodHistory: [],
    activeEffects: [],
    eventLastHit: {},
    eventLastMinute: {},
    scheduleItems: [],
    injectionEnabled: true,
  };
}

function cleanEmotionMap(raw: unknown): EmotionMap {
  return normalizeEmotions(raw);
}

/** 清洗会话级情绪更新参数（非法值回退模板）。 */
function sanitizeEmotionUpdateCfg(raw: unknown, fallback: EmotionUpdateCfg): EmotionUpdateCfg {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw as Record<string, unknown> : {};
  const num = (v: unknown, def: number, min: number, max: number): number => {
    const n = Number(v);
    return Number.isFinite(n) ? clamp(n, min, max) : def;
  };
  return {
    updateEnabled: typeof r.updateEnabled === 'boolean' ? r.updateEnabled : fallback.updateEnabled,
    blend: num(r.blend, fallback.blend, 0, 1),
    debounceMinutes: num(r.debounceMinutes, fallback.debounceMinutes, 0.05, 1440),
    timeoutMs: Math.round(num(r.timeoutMs, fallback.timeoutMs, 1000, 60000)),
    minConfidence: num(r.minConfidence, fallback.minConfidence, 0, 100),
  };
}

/**
 * 清洗会话状态：结构缺失补默认、非法值钳制；绝不 throw、不修改入参。
 * 「配置覆盖」字段仅在原始对象显式存在时才保留并清洗，否则不写（unset，回退全局）。
 * 已按 OpenClaw 版裁剪：persona / memories / episodic / episodes / dayDraft 等字段一律不保留。
 */
export function sanitizeSessionState(raw: unknown): SessionState {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw as Record<string, unknown> : {};
  const now = Date.now();
  const fallback = defaultSessionState(r.sessionId ?? '');

  const hasSleepiness = Number.isFinite(Number(r.sleepiness));
  const hasEnergy = Number.isFinite(Number(r.energy));
  const sleepiness = hasSleepiness
    ? clamp(Number(r.sleepiness), 0, 100)
    : hasEnergy
      ? clamp(100 - Number(r.energy), 0, 100)
      : fallback.sleepiness;
  const sleepinessAt = Number.isFinite(r.sleepinessAt)
    ? Number(r.sleepinessAt)
    : Number.isFinite(r.energyAt)
      ? Number(r.energyAt)
      : now;

  // 「配置覆盖」字段：显式存在才保留并清洗；否则 unset（回退全局）。
  const sleepinessCfg: SleepinessCfg | undefined =
    r.sleepinessCfg !== undefined ? sanitizeSleepinessCfg(r.sleepinessCfg) : undefined;
  const timezone = r.timezone !== undefined && isValidTimezone(r.timezone)
    ? String(r.timezone).trim()
    : undefined;
  const budgetChars = r.budgetChars !== undefined && Number.isFinite(Number(r.budgetChars))
    ? Math.round(clamp(Number(r.budgetChars), 200, 4000))
    : undefined;
  const refreshMinutes = r.refreshMinutes !== undefined && Number.isFinite(Number(r.refreshMinutes))
    ? Math.round(clamp(Number(r.refreshMinutes), 1, 60))
    : undefined;
  const emotionUpdate = r.emotionUpdate !== undefined
    ? sanitizeEmotionUpdateCfg(r.emotionUpdate, DEFAULT_EMOTION_UPDATE)
    : undefined;
  const emotionCategories = r.emotionCategories !== undefined
    ? sanitizeEmotionConfig({ categories: r.emotionCategories }).categories
    : undefined;
  const scheduleTypes = r.scheduleTypes !== undefined ? sanitizeScheduleTypes(r.scheduleTypes) : undefined;
  const randomEvents = r.randomEvents !== undefined ? sanitizeEvents(r.randomEvents) : undefined;
  const randomEventsEnabled = typeof r.randomEventsEnabled === 'boolean' ? r.randomEventsEnabled : undefined;
  const voiceOutput = typeof r.voiceOutput === 'boolean' ? r.voiceOutput : undefined;

  const activeEffects: ActiveEffect[] = [];
  if (Array.isArray(r.activeEffects)) {
    for (const e of r.activeEffects as Array<Record<string, unknown>>) {
      if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
      if (activeEffects.length >= 100) break;
      activeEffects.push({
        eventId: typeof e.eventId === 'string' ? e.eventId : typeof e.id === 'string' ? e.id : '',
        id: typeof e.id === 'string' ? e.id : crypto.randomUUID(),
        name: sanitizeInlineText(e.name, 50),
        text: sanitizeInlineText(e.text, 200),
        endsAt: Number.isFinite(e.endsAt) ? Number(e.endsAt) : now,
      });
    }
  }

  const eventLastHit: Record<string, number> = {};
  if (r.eventLastHit && typeof r.eventLastHit === 'object' && !Array.isArray(r.eventLastHit)) {
    for (const [k, v] of Object.entries(r.eventLastHit as Record<string, unknown>)) {
      if (Object.keys(eventLastHit).length >= 200) break;
      const n = Number(v);
      if (typeof k === 'string' && k.trim() && Number.isFinite(n)) eventLastHit[k.trim()] = n;
    }
  }

  const eventLastMinute: Record<string, string> = {};
  if (r.eventLastMinute && typeof r.eventLastMinute === 'object' && !Array.isArray(r.eventLastMinute)) {
    for (const [k, v] of Object.entries(r.eventLastMinute as Record<string, unknown>)) {
      if (Object.keys(eventLastMinute).length >= 200) break;
      if (typeof k === 'string' && k.trim() && typeof v === 'string' && v.trim()) {
        eventLastMinute[k.trim()] = v.trim();
      }
    }
  }

  const moodHistory: MoodHistoryEntry[] = [];
  if (Array.isArray(r.moodHistory)) {
    for (const item of r.moodHistory as Array<Record<string, unknown>>) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const at = Number(item.at);
      if (!Number.isFinite(at) || at <= 0) continue;
      const reason = typeof item.reason === 'string' ? item.reason.trim().slice(0, 200) : '';
      moodHistory.push({ at, reason });
    }
  }
  moodHistory.sort((a, b) => b.at - a.at);

  const out: SessionState = {
    version: 1,
    sessionId: typeof r.sessionId === 'string' ? r.sessionId : fallback.sessionId,
    updatedAt: Number.isFinite(r.updatedAt) ? Number(r.updatedAt) : now,
    sleepiness,
    sleepinessAt,
    emotions: cleanEmotionMap(r.emotions),
    lastMoodUpdate: {
      at: (r.lastMoodUpdate && typeof r.lastMoodUpdate === 'object' && !Array.isArray(r.lastMoodUpdate)
        && Number.isFinite((r.lastMoodUpdate as Record<string, unknown>).at) && Number((r.lastMoodUpdate as Record<string, unknown>).at) > 0)
        ? Number((r.lastMoodUpdate as Record<string, unknown>).at)
        : 0,
      reason: (r.lastMoodUpdate && typeof r.lastMoodUpdate === 'object' && !Array.isArray(r.lastMoodUpdate)
        && typeof (r.lastMoodUpdate as Record<string, unknown>).reason === 'string')
        ? String((r.lastMoodUpdate as Record<string, unknown>).reason).trim().slice(0, 200)
        : '',
    },
    moodHistory: moodHistory.slice(0, 10),
    activeEffects,
    eventLastHit,
    eventLastMinute,
    scheduleItems: sanitizeScheduleItems(r.scheduleItems),
    injectionEnabled: typeof r.injectionEnabled === 'boolean' ? r.injectionEnabled : fallback.injectionEnabled,
  };

  // 仅当字段显式存在时挂载（unset 字段不落盘）。
  if (sleepinessCfg !== undefined) out.sleepinessCfg = sleepinessCfg;
  if (timezone !== undefined) out.timezone = timezone;
  if (budgetChars !== undefined) out.budgetChars = budgetChars;
  if (refreshMinutes !== undefined) out.refreshMinutes = refreshMinutes;
  if (emotionUpdate !== undefined) out.emotionUpdate = emotionUpdate;
  if (emotionCategories !== undefined) out.emotionCategories = emotionCategories;
  if (scheduleTypes !== undefined) out.scheduleTypes = scheduleTypes;
  if (randomEvents !== undefined) out.randomEvents = randomEvents;
  if (randomEventsEnabled !== undefined) out.randomEventsEnabled = randomEventsEnabled;
  if (voiceOutput !== undefined) out.voiceOutput = voiceOutput;

  return out;
}

/** 会话态经 resolveSessionState 解析后的完整形态：配置覆盖字段必存在（已回退全局）。 */
export interface ResolvedSessionState extends SessionState {
  sleepinessCfg: SleepinessCfg;
  timezone: string;
  budgetChars: number;
  refreshMinutes: number;
  emotionUpdate: EmotionUpdateCfg;
  emotionCategories: EmotionCategory[];
  scheduleTypes: ScheduleTypeDef[];
  randomEvents: RandomEvent[];
  randomEventsEnabled: boolean;
  voiceOutput: boolean;
}

/**
 * 把会话态解析为「读取用完整形态」：配置覆盖字段若未显式覆盖（unset）则回退全局 config 值。
 * 返回浅拷贝（...state）+ 解析后的字段，不修改入参；仅用于读取/推进，切勿把回退值写回会话态
 * （写回会破坏 unset 隔离，使回退值固化为显式覆盖）。
 */
export function resolveSessionState(state: SessionState, config: ResolvedConfig): ResolvedSessionState {
  return {
    ...state,
    sleepinessCfg: state.sleepinessCfg ?? config.sleepinessCfg,
    timezone: state.timezone ?? config.timezone,
    budgetChars: state.budgetChars ?? config.budgetChars,
    refreshMinutes: state.refreshMinutes ?? config.refreshMinutes,
    emotionUpdate: state.emotionUpdate ?? {
      updateEnabled: config.emotions.updateEnabled,
      blend: config.emotions.blend,
      debounceMinutes: config.emotions.debounceMinutes,
      timeoutMs: config.emotions.timeoutMs,
      minConfidence: config.emotions.minConfidence,
    },
    emotionCategories: state.emotionCategories ?? config.emotions.categories,
    scheduleTypes: state.scheduleTypes ?? config.scheduleTypes,
    randomEvents: state.randomEvents ?? config.randomEvents,
    randomEventsEnabled: state.randomEventsEnabled ?? config.randomEventsEnabled,
    voiceOutput: state.voiceOutput ?? config.voiceOutput,
  };
}
