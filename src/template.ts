/**
 * openclaw-psyche-flow — template + global master schedule persistence.
 *
 * The global template is "the initial value for all agents", and reset (psyche_state_reset)
 * restores to it too. Template fields editable by tools (timezone/budgetChars/refreshMinutes/
 * emotions/sleepinessCfg/scheduleTypes/randomEventsEnabled/randomEvents) plus the global master
 * schedule (scheduleItems) must survive restarts, so they are persisted in a separate
 * openKeyedStoreV2 namespace; the whitelist / allSessions / defaultAgentId /
 * allowSharedSchedule / allowTemplateWrites (shared-write admin switches) remain user-managed in
 * openclaw.json and always come from api.pluginConfig — they are not persisted here.
 */
import { resolveConfig, type ResolvedConfig } from './config.js';
import type { EmotionConfig } from './emotions.js';
import type { SleepinessCfg, ScheduleTypeDef } from './energy.js';
import type { RandomEvent } from './types.js';
import type { ScheduleItem } from './schedule.js';
import type { KeyedStoreBackend } from './state-store.js';

/** Persisted template (tool-editable fields that must survive restarts + global master schedule). voiceOutput is an agent-level switch, not a template field. */
export interface TemplateState {
  version: 1;
  timezone: string;
  budgetChars: number;
  refreshMinutes: number;
  emotions: EmotionConfig;
  sleepinessCfg: SleepinessCfg;
  initialSleepiness: number;
  scheduleTypes: ScheduleTypeDef[];
  randomEventsEnabled: boolean;
  randomEvents: RandomEvent[];
  scheduleItems: ScheduleItem[];
}

/** Extract the persistable template fields from ResolvedConfig (excluding whitelist/allSessions/defaultAgentId/voiceOutput and admin switches). */
export function templateFromConfig(cfg: ResolvedConfig): TemplateState {
  return {
    version: 1,
    timezone: cfg.timezone,
    budgetChars: cfg.budgetChars,
    refreshMinutes: cfg.refreshMinutes,
    emotions: cfg.emotions,
    sleepinessCfg: cfg.sleepinessCfg,
    initialSleepiness: cfg.initialSleepiness,
    scheduleTypes: cfg.scheduleTypes,
    randomEventsEnabled: cfg.randomEventsEnabled,
    randomEvents: cfg.randomEvents,
    scheduleItems: cfg.scheduleItems,
  };
}

/** Sanitize a persisted template on read: invalid/missing fields fall back to defaults (via resolveConfig), then extract; non-object → null. */
export function sanitizeTemplateState(raw: unknown): TemplateState | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return templateFromConfig(resolveConfig(raw));
  }
  return null;
}

/** Template persistence wrapper (key is always config:template, never throws). */
export class TemplateStore {
  private readonly key: string;

  constructor(
    private readonly backend: KeyedStoreBackend<TemplateState>,
    key = 'config:template',
  ) {
    this.key = key;
  }

  async load(): Promise<TemplateState | null> {
    try {
      const raw = await this.backend.lookup(this.key);
      return sanitizeTemplateState(raw);
    } catch (error) {
      console.warn('psyche-flow: template load failed', error);
      return null;
    }
  }

  async save(template: TemplateState): Promise<void> {
    try {
      await this.backend.register(this.key, template);
    } catch (error) {
      console.warn('psyche-flow: template persist failed', error);
    }
  }
}
