/**
 * PsycheFlow 4.0 — global config + master schedule persistence.
 *
 * The template persists the RAw model fields (personality / dynamics / affect /
 * sleep / friction) extracted from the resolved core config, so tool edits survive
 * restarts. The resolved CoreConfig is always RE-DERIVED via resolveConfig — it is
 * never persisted as a second source of truth.
 */
import { resolveConfig, type ResolvedConfig } from './config.js';
import { sanitizeScheduleItems, type ScheduleItem } from './schedule.js';
import type { KeyedStoreBackend } from './state-store.js';
import { noopLog, type Logger } from './log.js';

export type TemplateState = Record<string, unknown>;

/** Fields persisted in the global template. Admin switches stay in openclaw.json. */
export const TEMPLATE_FIELD_KEYS = [
  'personality', 'dynamics', 'affect', 'sleep', 'friction',
  'timezone', 'refreshMinutes', 'initialSleepiness',
  'randomEventsEnabled', 'randomEvents', 'voiceOutput', 'stickersOutput',
] as const;

/** Extract persistable fields from ResolvedConfig (model fields from the core). */
export function templateFromConfig(cfg: ResolvedConfig): TemplateState {
  const core = cfg.core;
  return {
    version: 3,
    personality: core.personality,
    dynamics: core.dynamics,
    affect: core.affect,
    sleep: core.sleep,
    friction: core.friction,
    timezone: cfg.timezone,
    refreshMinutes: cfg.refreshMinutes,
    initialSleepiness: cfg.initialSleepiness,
    randomEventsEnabled: cfg.randomEventsEnabled,
    randomEvents: cfg.randomEvents,
    voiceOutput: cfg.voiceOutput,
    stickersOutput: cfg.stickersOutput,
  };
}

export interface ScheduleState { version: 2; items: ScheduleItem[]; }

export function scheduleFromConfig(cfg: ResolvedConfig): ScheduleState {
  return { version: 2, items: cfg.scheduleItems };
}

export function sanitizeScheduleState(raw: unknown): ScheduleState | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return { version: 2, items: sanitizeScheduleItems((raw as Record<string, unknown>).items) };
  }
  return null;
}

export function sanitizeTemplateState(raw: unknown): TemplateState | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return templateFromConfig(resolveConfig(raw));
  }
  return null;
}

/** Merge admin config, a persisted template and a persisted schedule into one raw source. */
export function mergeTemplateConfig(
  pluginRaw: Record<string, unknown>,
  persisted: TemplateState | null,
  persistedSchedule: ScheduleState | null,
): Record<string, unknown> {
  // An admin-set personality replaces the whole model bundle; stale template groups must not win.
  const modelKeys = ['dynamics', 'affect', 'sleep', 'friction'];
  const base = 'personality' in pluginRaw && persisted
    ? Object.fromEntries(Object.entries(persisted).filter(([k]) => !modelKeys.includes(k)))
    : persisted ?? {};
  const merged: Record<string, unknown> = { ...base, ...pluginRaw };
  if (!('scheduleItems' in merged) && persistedSchedule) merged.scheduleItems = persistedSchedule.items;
  return merged;
}

export class TemplateStore {
  constructor(
    private readonly backend: KeyedStoreBackend<TemplateState>,
    private readonly key = 'config:template',
    private readonly log: Logger = noopLog,
  ) {}

  async load(): Promise<TemplateState | null> {
    try {
      const raw = await this.backend.lookup(this.key);
      if (!raw || typeof raw !== 'object') return null;
      return templateFromConfig(resolveConfig(raw));
    } catch (error) {
      this.log.warn(`template load failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  async save(template: TemplateState): Promise<void> {
    try { await this.backend.register(this.key, template); }
    catch (error) { this.log.error(`template persist failed: ${error instanceof Error ? error.message : String(error)}`); }
  }
}

export class ScheduleStore {
  private readonly key: string;
  constructor(
    private readonly backend: KeyedStoreBackend<Record<string, unknown>>,
    key = 'config:schedule',
    private readonly log: Logger = noopLog,
  ) { this.key = key; }

  async load(): Promise<ScheduleState | null> {
    try {
      const raw = await this.backend.lookup(this.key);
      return sanitizeScheduleState(raw);
    } catch (error) {
      this.log.warn(`schedule load failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  async save(state: ScheduleState): Promise<void> {
    try { await this.backend.register(this.key, state as unknown as Record<string, unknown>); }
    catch (error) { this.log.error(`schedule persist failed: ${error instanceof Error ? error.message : String(error)}`); }
  }
}
