/**
 * openclaw-psyche-flow — 会话状态：默认工厂 + 形状清洗。
 *
 * 从 DSH 版 lib/config.mjs 的 defaultSessionState / sanitizeSessionState 裁剪而来：
 * 去掉 persona / memory / episodic 相关字段（改由 OpenClaw 的 SOUL.md / memory-core 承担）。
 * sanitize 函数绝不 throw、不修改入参；非法值钳制/回退默认。
 */
import crypto from 'node:crypto';
import { clamp, deepClone } from './utils.js';
import { DEFAULT_EMOTIONS, normalizeEmotions, sanitizeEmotionConfig } from './emotions.js';
import { sanitizeSleepinessCfg } from './energy.js';
import { sanitizeScheduleItems } from './schedule.js';
import { sanitizeEvents } from './events.js';
import { DEFAULTS, sanitizeScheduleTypes } from './config.js';
import type { SessionState, RandomEvent, ActiveEffect, MoodHistoryEntry } from './types.js';
import type { EmotionMap } from './emotions.js';
import type { SleepinessCfg } from './energy.js';

/** 会话态文件版本号（恒 1）。 */
export const STATE_VERSION = 1 as const;

/** 初始困倦值（0=完全清醒；与 energy.ts 只增不减模型一致）。 */
const DEFAULT_SLEEPINESS = 0;

/**
 * 默认会话状态工厂（updatedAt/sleepinessAt 取同一时刻；情绪 = 基线分布）。
 */
export function defaultSessionState(sessionId: unknown): SessionState {
  const now = Date.now();
  return {
    version: 1,
    sessionId: String(sessionId ?? ''),
    updatedAt: now,
    sleepiness: DEFAULT_SLEEPINESS,
    sleepinessAt: now,
    sleepinessCfg: { drainPerReplyChar: 0.01, idlePerHour: 2 },
    emotions: DEFAULT_EMOTIONS(),
    emotionCategories: sanitizeEmotionConfig(null).categories,
    lastMoodUpdate: { at: 0, reason: '' },
    moodHistory: [],
    activeEffects: [],
    eventLastHit: {},
    eventLastMinute: {},
    scheduleItems: [],
    scheduleTypes: deepClone(DEFAULTS.scheduleTypes),
    randomEvents: deepClone(DEFAULTS.randomEvents),
    randomEventsEnabled: true,
    injectionEnabled: true,
  };
}

function cleanEmotionMap(raw: unknown): EmotionMap {
  return normalizeEmotions(raw);
}

/**
 * 清洗会话状态：结构缺失补默认、非法值钳制；绝不 throw、不修改入参。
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

  const sleepinessCfg: SleepinessCfg = sanitizeSleepinessCfg(r.sleepinessCfg);

  const activeEffects: ActiveEffect[] = [];
  if (Array.isArray(r.activeEffects)) {
    for (const e of r.activeEffects as Array<Record<string, unknown>>) {
      if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
      if (activeEffects.length >= 100) break;
      activeEffects.push({
        eventId: typeof e.eventId === 'string' ? e.eventId : typeof e.id === 'string' ? e.id : '',
        id: typeof e.id === 'string' ? e.id : crypto.randomUUID(),
        name: typeof e.name === 'string' ? e.name : '',
        text: typeof e.text === 'string' ? e.text : '',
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

  const randomEvents: RandomEvent[] = Array.isArray(r.randomEvents)
    ? sanitizeEvents(r.randomEvents)
    : deepClone(fallback.randomEvents);

  return {
    version: 1,
    sessionId: typeof r.sessionId === 'string' ? r.sessionId : fallback.sessionId,
    updatedAt: Number.isFinite(r.updatedAt) ? Number(r.updatedAt) : now,
    sleepiness,
    sleepinessAt,
    sleepinessCfg,
    emotions: cleanEmotionMap(r.emotions),
    emotionCategories: sanitizeEmotionConfig({ categories: r.emotionCategories }).categories,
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
    scheduleTypes: sanitizeScheduleTypes(r.scheduleTypes),
    randomEvents,
    randomEventsEnabled: typeof r.randomEventsEnabled === 'boolean' ? r.randomEventsEnabled : fallback.randomEventsEnabled,
    injectionEnabled: typeof r.injectionEnabled === 'boolean' ? r.injectionEnabled : fallback.injectionEnabled,
  };
}
