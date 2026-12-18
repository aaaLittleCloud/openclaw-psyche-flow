/**
 * PsycheFlow 1.0 — global config resolution.
 *
 * Config has one source: the host's pluginConfig, optionally overridden by a persisted template written
 * through psyche_config_set(scope=global). Every effective value is readable via config_query and conflicts
 * are reported explicitly. Never throws; all values sanitized/clamped.
 */
import { deepFreeze, num } from './utils.js';
import { sanitizeDynamics, type EmotionDynamicsMap } from './model/emotions.js';
import { sanitizeSleepinessCfg, type SleepinessCfg } from './model/sleepiness.js';
import { sanitizeIrritationCfg, type IrritationCfg } from './model/irritation.js';
import { sanitizeScheduleItems, isValidTimezone, type ScheduleItem } from './schedule.js';
import { sanitizeEvents, ensureEventIds, type RandomEvent } from './events.js';
import { expandPersona, readPersona, type PersonaId } from './model/personas.js';

export const MAX_WHITELIST = 10;

export type InjectionMode = 'lean' | 'standard' | 'max';
export const INJECTION_LIMITS: Readonly<Record<InjectionMode, number>> = Object.freeze({
  lean: 1200, standard: 2400, max: 6000,
});

export function parseInjectionMode(v: unknown): InjectionMode {
  return v === 'lean' || v === 'standard' || v === 'max' ? v : 'standard';
}

function systemTimezone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
}

export const DEFAULTS = deepFreeze({
  allSessions: false,
  voiceOutput: false,
  stickersOutput: false,
  whitelist: [] as string[],
  injectionMode: 'standard' as InjectionMode,
  refreshMinutes: 5,
  dynamics: {} as EmotionDynamicsMap,
  sleepinessCfg: {} as SleepinessCfg,
  irritationCfg: {} as IrritationCfg,
  initialSleepiness: 0,
  randomEventsEnabled: true,
  randomEvents: [
    {
      id: 'good-sleep', name: 'Slept well', text: 'Slept well last night and feel refreshed today.',
      cron: '0 7 * * *', probability: 0.6, cooldownDays: 1, durationMinutes: 1440,
      exclusiveGroup: '', emotionDelta: { joy: 0.15, sadness: -0.15 }, sleepinessDelta: -25,
    },
    {
      id: 'nightmare', name: 'Had a nightmare', text: 'Had a nightmare last night and feel unsettled.',
      cron: '0 3 * * *', probability: 0.4, cooldownDays: 2, durationMinutes: 1440,
      exclusiveGroup: '', emotionDelta: { fear: 0.2, sadness: 0.1 }, sleepinessDelta: 5,
    },
    {
      id: 'small-joy', name: 'A small joy', text: 'Something pleasant happened today.',
      cron: '0 12 * * *', probability: 0.5, cooldownDays: 1, durationMinutes: 1440,
      exclusiveGroup: '', emotionDelta: { joy: 0.2, sadness: -0.2 }, sleepinessDelta: 0,
    },
  ] as RandomEvent[],
  scheduleItems: [] as ScheduleItem[],
});

export interface ResolvedConfig {
  persona: PersonaId | null;
  allSessions: boolean;
  voiceOutput: boolean;
  stickersOutput: boolean;
  whitelist: string[];
  timezone: string;
  injectionMode: InjectionMode;
  refreshMinutes: number;
  dynamics: EmotionDynamicsMap;
  sleepinessCfg: SleepinessCfg;
  irritationCfg: IrritationCfg;
  initialSleepiness: number;
  scheduleItems: ScheduleItem[];
  randomEventsEnabled: boolean;
  randomEvents: RandomEvent[];
}

export function resolveConfig(raw: unknown): ResolvedConfig {
  const unexpanded = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw as Record<string, unknown> : {};
  const r = expandPersona(unexpanded);
  const whitelist = Array.isArray(r.whitelist)
    ? [...new Set(r.whitelist
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter((item) => item !== ''))].slice(0, MAX_WHITELIST)
    : [];
  const randomEvents: RandomEvent[] = Array.isArray(r.randomEvents)
    ? sanitizeEvents(ensureEventIds(r.randomEvents))
    : sanitizeEvents(DEFAULTS.randomEvents);
  return {
    persona: readPersona(unexpanded.persona) ?? null,
    allSessions: typeof r.allSessions === 'boolean' ? r.allSessions : DEFAULTS.allSessions,
    voiceOutput: typeof r.voiceOutput === 'boolean' ? r.voiceOutput : DEFAULTS.voiceOutput,
    stickersOutput: typeof r.stickersOutput === 'boolean' ? r.stickersOutput : DEFAULTS.stickersOutput,
    whitelist,
    timezone: isValidTimezone(r.timezone) ? String(r.timezone).trim() : systemTimezone(),
    injectionMode: parseInjectionMode(r.injectionMode),
    refreshMinutes: Math.round(num(r.refreshMinutes, DEFAULTS.refreshMinutes, 1, 60)),
    dynamics: sanitizeDynamics(r.dynamics ?? DEFAULTS.dynamics),
    sleepinessCfg: sanitizeSleepinessCfg(r.sleepinessCfg),
    irritationCfg: sanitizeIrritationCfg(r.irritationCfg),
    initialSleepiness: Math.round(num(r.initialSleepiness, DEFAULTS.initialSleepiness, 0, 100)),
    scheduleItems: sanitizeScheduleItems(r.scheduleItems),
    randomEventsEnabled: typeof r.randomEventsEnabled === 'boolean' ? r.randomEventsEnabled : DEFAULTS.randomEventsEnabled,
    randomEvents,
  };
}

/** Merge per-agent overrides over global config → effective config for one agent. */
export function resolveForAgent(global: ResolvedConfig, overrides: unknown): ResolvedConfig {
  const rawOverrides = (overrides && typeof overrides === 'object' && !Array.isArray(overrides))
    ? overrides as Record<string, unknown> : {};
  const o = expandPersona(rawOverrides);
  return {
    ...global,
    persona: readPersona(rawOverrides.persona) ?? global.persona,
    dynamics: o.dynamics !== undefined ? sanitizeDynamics(o.dynamics) : global.dynamics,
    sleepinessCfg: o.sleepinessCfg !== undefined ? sanitizeSleepinessCfg(o.sleepinessCfg) : global.sleepinessCfg,
    irritationCfg: o.irritationCfg !== undefined ? sanitizeIrritationCfg(o.irritationCfg) : global.irritationCfg,
    timezone: typeof o.timezone === 'string' && isValidTimezone(o.timezone) ? o.timezone : global.timezone,
    refreshMinutes: o.refreshMinutes !== undefined ? Math.round(num(o.refreshMinutes, global.refreshMinutes, 1, 60)) : global.refreshMinutes,
    randomEventsEnabled: typeof o.randomEventsEnabled === 'boolean' ? o.randomEventsEnabled : global.randomEventsEnabled,
    randomEvents: Array.isArray(o.randomEvents) ? sanitizeEvents(ensureEventIds(o.randomEvents)) : global.randomEvents,
    voiceOutput: typeof o.voiceOutput === 'boolean' ? o.voiceOutput : global.voiceOutput,
    stickersOutput: typeof o.stickersOutput === 'boolean' ? o.stickersOutput : global.stickersOutput,
    // Global-only fields stay global regardless of overrides.
    allSessions: global.allSessions,
    whitelist: global.whitelist,
    injectionMode: global.injectionMode,
    initialSleepiness: global.initialSleepiness,
    scheduleItems: global.scheduleItems,
  };
}
