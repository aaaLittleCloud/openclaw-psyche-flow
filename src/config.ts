/**
 * openclaw-psyche-flow — 运行时配置解析（对应 DSH 版 lib/config.mjs 的 DEFAULTS + sanitizeConfig）。
 *
 * 差异：OpenClaw 插件不自建 $DSH_HOME 文件目录；全局配置来自 api.pluginConfig（宿主注入），
 * 本模块只负责「默认值 + 深合并 + 钳制 + 绝不 throw」。会话态另见 state.ts。
 */
import { deepClone, deepFreeze, clamp } from './utils.js';
import { sanitizeEmotionConfig, type EmotionCategory } from './emotions.js';
import { sanitizeSleepinessCfg, type SleepinessCfg, type ScheduleTypeDef } from './energy.js';
import { sanitizeScheduleItems, type ScheduleItem, type ScheduleType } from './schedule.js';
import { sanitizeEvents, type RandomEvent } from './events.js';

/** 白名单数量上限。 */
export const MAX_WHITELIST = 10;

/** 数值字段：非有限数回退默认值，否则钳制到 [min,max]。 */
function num(v: unknown, def: number, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return clamp(n, min, max);
}

/** 时区字符串合法性（Intl 校验，非法返回 false）。 */
function isValidTimezone(tz: unknown): boolean {
  if (typeof tz !== 'string' || tz.trim() === '') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** §2 默认配置（深冻结；resolveConfig 先深拷贝再合并）。 */
export const DEFAULTS = deepFreeze({
  allSessions: false,
  whitelist: [] as string[],
  defaultAgentId: 'main',
  timezone: 'Asia/Shanghai',
  budgetChars: 1200,
  refreshMinutes: 5,
  emotions: {
    updateEnabled: true,
    blend: 0.6,
    debounceMinutes: 2,
    timeoutMs: 8000,
    minConfidence: 50,
    categories: [
      { id: 'joy', name: '愉悦', halfLifeHours: 4, baseline: 0.06 },
      { id: 'sadness', name: '悲伤', halfLifeHours: 6, baseline: 0.03 },
      { id: 'anger', name: '愤怒', halfLifeHours: 1.5, baseline: 0.02 },
      { id: 'calm', name: '平静', halfLifeHours: null, baseline: 0.8 },
      { id: 'fear', name: '恐惧', halfLifeHours: 2, baseline: 0.02 },
      { id: 'disgust', name: '厌恶', halfLifeHours: 3, baseline: 0.01 },
      { id: 'surprise', name: '惊讶', halfLifeHours: 0.5, baseline: 0.05 },
      { id: 'contempt', name: '轻蔑', halfLifeHours: 4, baseline: 0.01 },
    ] as EmotionCategory[],
  },
  sleepinessCfg: { drainPerReplyChar: 0.01, idlePerHour: 2 } as SleepinessCfg,
  scheduleTypes: [
    {
      id: 'sleep', name: '睡眠', sleepinessPerHour: -12,
      emotionBias: { calm: 0.85, joy: 0.02, surprise: 0.02, sadness: 0.02, anger: 0.01, fear: 0.01, disgust: 0.01, contempt: 0.01 },
    },
    {
      id: 'rest', name: '休息', sleepinessPerHour: -6,
      emotionBias: { calm: 0.9, joy: 0.04, surprise: 0.02, sadness: 0.01, anger: 0.01, fear: 0.01, disgust: 0.005, contempt: 0.005 },
    },
    {
      id: 'work', name: '工作', sleepinessPerHour: 6,
      emotionBias: { calm: 0.55, joy: 0.08, anger: 0.08, fear: 0.1, surprise: 0.06, sadness: 0.05, disgust: 0.04, contempt: 0.04 },
    },
    {
      id: 'sport', name: '运动', sleepinessPerHour: 8,
      emotionBias: { joy: 0.5, calm: 0.35, surprise: 0.05, sadness: 0.02, anger: 0.02, fear: 0.02, disgust: 0.02, contempt: 0.02 },
    },
    {
      id: 'social', name: '社交', sleepinessPerHour: 3,
      emotionBias: { joy: 0.45, calm: 0.4, surprise: 0.06, sadness: 0.03, anger: 0.02, fear: 0.02, disgust: 0.01, contempt: 0.01 },
    },
    {
      id: 'leisure', name: '娱乐', sleepinessPerHour: 2,
      emotionBias: { joy: 0.5, calm: 0.38, surprise: 0.05, sadness: 0.02, anger: 0.02, fear: 0.01, disgust: 0.01, contempt: 0.01 },
    },
    { id: 'normal', name: '其他', sleepinessPerHour: 0, emotionBias: null },
  ] as ScheduleTypeDef[],
  randomEventsEnabled: true,
  randomEvents: [
    {
      id: 'good-sleep', name: '睡了个好觉', text: '昨晚睡得很好，今天精神不错。', cron: '0 7 * * *',
      probability: 0.6, cooldownDays: 1, durationMinutes: 480, sleepinessDelta: -15,
      emotionDeltas: { joy: 0.05, calm: 0.05 }, exclusiveGroup: 'sleep-quality',
    },
    {
      id: 'nightmare', name: '做了个噩梦', text: '昨晚做了噩梦，有点心神不宁。', cron: '0 3 * * *',
      probability: 0.4, cooldownDays: 2, durationMinutes: 300, sleepinessDelta: 8,
      emotionDeltas: { fear: 0.2, sadness: 0.1, calm: -0.3 }, exclusiveGroup: 'sleep-quality',
    },
    {
      id: 'small-joy', name: '遇到开心的小事', text: '今天遇到了让人开心的小事。', cron: '0 12 * * *',
      probability: 0.5, cooldownDays: 1, durationMinutes: 240, sleepinessDelta: 0,
      emotionDeltas: { joy: 0.15 }, exclusiveGroup: '',
    },
  ] as RandomEvent[],
  scheduleItems: [] as ScheduleItem[],
  testing: { timeScale: 1, moodDebounceMinutes: 2 },
});

/** 运行时解析后的完整配置（全局部分；会话态在 state.ts）。 */
export interface ResolvedConfig {
  allSessions: boolean;
  whitelist: string[];
  defaultAgentId: string;
  timezone: string;
  budgetChars: number;
  refreshMinutes: number;
  emotions: ReturnType<typeof sanitizeEmotionConfig>;
  sleepinessCfg: SleepinessCfg;
  scheduleTypes: ScheduleTypeDef[];
  scheduleItems: ScheduleItem[];
  randomEventsEnabled: boolean;
  randomEvents: RandomEvent[];
  testing: { timeScale: number; moodDebounceMinutes: number };
}

const VALID_TYPES: ScheduleType[] = ['normal', 'sleep', 'rest', 'work', 'sport', 'social', 'leisure'];

/**
 * 清洗日程类型数组：按 id 清洗（未知丢弃、缺 id 补默认、保持默认顺序）；
 * sleepinessPerHour 钳 −20..+20；emotionBias 仅保留 8 类情绪键、每值钳 0..1，空/非法 → null。
 */
export function sanitizeScheduleTypes(raw: unknown): ScheduleTypeDef[] {
  const defaults = deepClone(DEFAULTS.scheduleTypes);
  const seen = new Set<string>();
  const out: ScheduleTypeDef[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw as Array<Record<string, unknown>>) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      if (id === '' || seen.has(id) || !VALID_TYPES.includes(id as ScheduleType)) continue;
      seen.add(id);
      const def = defaults.find((d) => d.id === id) as ScheduleTypeDef;
      const bias: Record<string, number> = {};
      if (item.emotionBias && typeof item.emotionBias === 'object' && !Array.isArray(item.emotionBias)) {
        for (const [k, v] of Object.entries(item.emotionBias as Record<string, unknown>)) {
          const n = Number(v);
          if (Number.isFinite(n)) bias[k] = clamp(n, 0, 1);
        }
      }
      out.push({
        id: id as ScheduleType,
        name: typeof item.name === 'string' && item.name.trim() !== '' ? item.name.trim() : def.name,
        sleepinessPerHour: num(item.sleepinessPerHour, def.sleepinessPerHour, -20, 20),
        emotionBias: Object.keys(bias).length > 0 ? bias : null,
      });
    }
  }
  for (const def of defaults) {
    if (!seen.has(def.id)) out.push(def);
  }
  out.sort((a, b) => defaults.findIndex((d) => d.id === a.id) - defaults.findIndex((d) => d.id === b.id));
  return out;
}

/**
 * 解析插件配置 → ResolvedConfig：深合并 DEFAULTS、钳制、绝不 throw。
 * 兼容旧字段 energy（等价 sleepinessCfg）与 randomEvents[].energyDelta（等价 sleepinessDelta）。
 */
export function resolveConfig(raw: unknown): ResolvedConfig {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw as Record<string, unknown> : {};

  const whitelist: string[] = [];
  if (Array.isArray(r.whitelist)) {
    const seen = new Set<string>();
    for (const item of r.whitelist) {
      if (typeof item !== 'string') continue;
      const s = item.trim();
      if (!s || seen.has(s)) continue;
      seen.add(s);
      whitelist.push(s);
      if (whitelist.length >= MAX_WHITELIST) break;
    }
  }

  // randomEvents：显式 undefined（缺省）→ 默认；显式数组 → 清洗
  const randomEvents: RandomEvent[] = Array.isArray(r.randomEvents)
    ? sanitizeEvents(r.randomEvents)
    : deepClone(DEFAULTS.randomEvents);

  const emoRaw = (r.emotions && typeof r.emotions === 'object' && !Array.isArray(r.emotions))
    ? r.emotions as Record<string, unknown>
    : {};

  const testingRaw = (r.testing && typeof r.testing === 'object' && !Array.isArray(r.testing))
    ? r.testing as Record<string, unknown>
    : {};

  return {
    allSessions: typeof r.allSessions === 'boolean' ? r.allSessions : DEFAULTS.allSessions,
    whitelist,
    defaultAgentId: typeof r.defaultAgentId === 'string' && r.defaultAgentId.trim() !== ''
      ? r.defaultAgentId.trim()
      : DEFAULTS.defaultAgentId,
    timezone: isValidTimezone(r.timezone) ? String(r.timezone).trim() : DEFAULTS.timezone,
    budgetChars: Math.round(num(r.budgetChars, DEFAULTS.budgetChars, 200, 4000)),
    refreshMinutes: Math.round(num(r.refreshMinutes, DEFAULTS.refreshMinutes, 1, 60)),
    emotions: sanitizeEmotionConfig({ ...emoRaw, categories: emoRaw.categories ?? DEFAULTS.emotions.categories }),
    sleepinessCfg: sanitizeSleepinessCfg(r.sleepinessCfg !== undefined ? r.sleepinessCfg : r.energy),
    scheduleTypes: sanitizeScheduleTypes(r.scheduleTypes),
    scheduleItems: sanitizeScheduleItems(r.scheduleItems),
    randomEventsEnabled: typeof r.randomEventsEnabled === 'boolean' ? r.randomEventsEnabled : DEFAULTS.randomEventsEnabled,
    randomEvents,
    testing: {
      timeScale: num(testingRaw.timeScale, DEFAULTS.testing.timeScale, 0.1, 3600),
      moodDebounceMinutes: num(testingRaw.moodDebounceMinutes, DEFAULTS.testing.moodDebounceMinutes, 0.05, 1440),
    },
  };
}
