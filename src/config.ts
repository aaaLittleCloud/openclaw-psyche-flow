/**
 * openclaw-psyche-flow — runtime config resolution.
 *
 * Global config comes from api.pluginConfig (host-injected). This module applies defaults, deep merge
 * and clamping, and never throws. Agent state lives in state.ts.
 */
import { deepFreeze, num } from './utils.js';
import { sanitizeEmotionConfig } from './emotions.js';
import { sanitizeSleepinessCfg, type SleepinessCfg } from './energy.js';
import { sanitizeDisgustCfg, type DisgustCfg } from './disgust.js';
import { sanitizeScheduleItems, isValidTimezone, type ScheduleItem } from './schedule.js';
import { sanitizeEvents, ensureEventIds, type RandomEvent } from './events.js';

/** Whitelist size cap. */
export const MAX_WHITELIST = 10;

/** Injection budget tiers. Global-only: set in openclaw.json, never stored on an agent. */
export type InjectionMode = 'lean' | 'standard' | 'max';
export const INJECTION_LIMITS: Readonly<Record<InjectionMode, number>> = Object.freeze({
  lean: 1200,
  standard: 2400,
  max: 6000,
});

/** Invalid or missing mode falls back to standard. */
export function parseInjectionMode(value: unknown): InjectionMode {
  return value === 'lean' || value === 'standard' || value === 'max' ? value : 'standard';
}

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
  stickersOutput: false,
  whitelist: [] as string[],
  injectionMode: 'standard' as InjectionMode,
  refreshMinutes: 5,
  sleepinessCfg: {
    drainPerReplyChar: 0.02,
    voiceDrainPerChar: 0.02,
    stickerDrainPerItem: 0.01,
    mediaDrainPerItem: 0.5,
  } as SleepinessCfg,
  disgustCfg: {
    textPerChar: 0.05,
    voicePerChar: 0.05,
    stickerPerItem: 0.02,
    mediaPerItem: 1,
  } as DisgustCfg,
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
  stickersOutput: boolean;
  whitelist: string[];
  timezone: string;
  injectionMode: InjectionMode;
  refreshMinutes: number;
  emotions: ReturnType<typeof sanitizeEmotionConfig>;
  sleepinessCfg: SleepinessCfg;
  disgustCfg: DisgustCfg;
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

  // randomEvents: an absent value uses the sanitized defaults; an explicit array is sanitized as given.
  const randomEvents: RandomEvent[] = Array.isArray(r.randomEvents)
    ? sanitizeEvents(ensureEventIds(r.randomEvents))
    : sanitizeEvents(DEFAULTS.randomEvents);

  return {
    allSessions: typeof r.allSessions === 'boolean' ? r.allSessions : DEFAULTS.allSessions,
    voiceOutput: typeof r.voiceOutput === 'boolean' ? r.voiceOutput : DEFAULTS.voiceOutput,
    stickersOutput: typeof r.stickersOutput === 'boolean' ? r.stickersOutput : DEFAULTS.stickersOutput,
    whitelist,
    timezone: isValidTimezone(r.timezone) ? String(r.timezone).trim() : systemTimezone(),
    injectionMode: parseInjectionMode(r.injectionMode),
    refreshMinutes: Math.round(num(r.refreshMinutes, DEFAULTS.refreshMinutes, 1, 60)),
    emotions: sanitizeEmotionConfig(r.emotions),
    sleepinessCfg: sanitizeSleepinessCfg(r.sleepinessCfg),
    disgustCfg: sanitizeDisgustCfg(r.disgustCfg),
    initialSleepiness: Math.round(num(r.initialSleepiness, DEFAULTS.initialSleepiness, 0, 100)),
    scheduleItems: sanitizeScheduleItems(r.scheduleItems),
    randomEventsEnabled: typeof r.randomEventsEnabled === 'boolean' ? r.randomEventsEnabled : DEFAULTS.randomEventsEnabled,
    randomEvents,
  };
}
