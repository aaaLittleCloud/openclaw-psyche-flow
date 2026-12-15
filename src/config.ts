/**
 * openclaw-psyche-flow — runtime config resolution.
 *
 * Global config comes from api.pluginConfig (host-injected). This module applies defaults, deep merge
 * and clamping, and never throws. Agent state lives in state.ts.
 */
import { deepFreeze, num } from './utils.js';
import { sanitizeEmotionConfig, type EmotionCategory } from './emotions.js';
import { sanitizeSleepinessCfg, type SleepinessCfg } from './energy.js';
import { sanitizeScheduleItems, isValidTimezone, type ScheduleItem } from './schedule.js';
import { sanitizeEvents, ensureEventIds, type RandomEvent } from './events.js';

/** Whitelist size cap. */
export const MAX_WHITELIST = 10;

/** System timezone via Intl (falls back to 'UTC' when unavailable). */
function systemTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/** Default config (deep-frozen; resolveConfig deep-clones before merging). */
export const DEFAULTS = deepFreeze({
  allSessions: false,
  voiceOutput: false,
  whitelist: [] as string[],
  budgetChars: 1200,
  refreshMinutes: 5,
  emotions: {
    categories: [
      { id: 'joy', name: 'Joy', halfLifeHours: 4 },
      { id: 'sadness', name: 'Sadness', halfLifeHours: 6 },
      { id: 'anger', name: 'Anger', halfLifeHours: 1.5 },
      { id: 'calm', name: 'Calm', halfLifeHours: null },
      { id: 'fear', name: 'Fear', halfLifeHours: 2 },
      { id: 'disgust', name: 'Disgust', halfLifeHours: 3 },
      { id: 'surprise', name: 'Surprise', halfLifeHours: 0.5 },
      { id: 'contempt', name: 'Contempt', halfLifeHours: 4 },
    ] as EmotionCategory[],
  },
  sleepinessCfg: { drainPerReplyChar: 0.01 } as SleepinessCfg,
  initialSleepiness: 0,
  randomEventsEnabled: true,
  randomEvents: [
    {
      id: 'good-sleep', name: 'Slept well', text: 'Slept well last night and feel refreshed today.', cron: '0 7 * * *',
      probability: 0.6, cooldownDays: 1, durationMinutes: 1440, exclusiveGroup: '',
      emotionDelta: { joy: 0.15 }, sleepinessDelta: -25,
    },
    {
      id: 'nightmare', name: 'Had a nightmare', text: 'Had a nightmare last night and feel a bit unsettled.', cron: '0 3 * * *',
      probability: 0.4, cooldownDays: 2, durationMinutes: 1440, exclusiveGroup: '',
      emotionDelta: { fear: 0.2, sadness: 0.1 }, sleepinessDelta: 5,
    },
    {
      id: 'small-joy', name: 'A small joy', text: 'Something small and pleasant happened today.', cron: '0 12 * * *',
      probability: 0.5, cooldownDays: 1, durationMinutes: 1440, exclusiveGroup: '',
      emotionDelta: { joy: 0.2 }, sleepinessDelta: 0,
    },
  ] as RandomEvent[],
  scheduleItems: [] as ScheduleItem[],
});

/** Full resolved config (global part; agent state is in state.ts). */
export interface ResolvedConfig {
  allSessions: boolean;
  voiceOutput: boolean;
  whitelist: string[];
  timezone: string;
  budgetChars: number;
  refreshMinutes: number;
  emotions: ReturnType<typeof sanitizeEmotionConfig>;
  sleepinessCfg: SleepinessCfg;
  initialSleepiness: number;
  scheduleItems: ScheduleItem[];
  randomEventsEnabled: boolean;
  randomEvents: RandomEvent[];
}

/**
 * Resolve plugin config → ResolvedConfig: deep-merge DEFAULTS, clamp, never throw.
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

  // randomEvents: explicit undefined (absent) → sanitized default; explicit array → sanitize.
  // Sanitizing the defaults too keeps them self-consistent (no exclusive-group cron conflict) and
  // symmetric with the explicit path, instead of trusting a raw deepClone.
  const randomEvents: RandomEvent[] = Array.isArray(r.randomEvents)
    ? sanitizeEvents(ensureEventIds(r.randomEvents))
    : sanitizeEvents(DEFAULTS.randomEvents);

  const emoRaw = (r.emotions && typeof r.emotions === 'object' && !Array.isArray(r.emotions))
    ? r.emotions as Record<string, unknown>
    : {};

  return {
    allSessions: typeof r.allSessions === 'boolean' ? r.allSessions : DEFAULTS.allSessions,
    voiceOutput: typeof r.voiceOutput === 'boolean' ? r.voiceOutput : DEFAULTS.voiceOutput,
    whitelist,
    timezone: isValidTimezone(r.timezone) ? String(r.timezone).trim() : systemTimezone(),
    budgetChars: Math.round(num(r.budgetChars, DEFAULTS.budgetChars, 200, 4000)),
    refreshMinutes: Math.round(num(r.refreshMinutes, DEFAULTS.refreshMinutes, 1, 60)),
    emotions: sanitizeEmotionConfig({ ...emoRaw, categories: emoRaw.categories ?? DEFAULTS.emotions.categories }),
    sleepinessCfg: sanitizeSleepinessCfg(r.sleepinessCfg),
    initialSleepiness: Math.round(num(r.initialSleepiness, DEFAULTS.initialSleepiness, 0, 100)),
    scheduleItems: sanitizeScheduleItems(r.scheduleItems),
    randomEventsEnabled: typeof r.randomEventsEnabled === 'boolean' ? r.randomEventsEnabled : DEFAULTS.randomEventsEnabled,
    randomEvents,
  };
}
