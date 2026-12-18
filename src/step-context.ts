/**
 * PsycheFlow 1.1 — shared step() environment builder.
 *
 * The hooks, commands and tools all need the same six fields for one moment and one agent. Building them
 * here keeps schedule lookup, local-hour conversion and slot-rate selection in one place; every caller
 * then passes the resulting env to the same step() operator.
 */
import type { ResolvedConfig } from './config.js';
import { currentActivity, localHourInZone, type CurrentActivity } from './schedule.js';
import type { StepConfig } from './model/step.js';
import type { ScheduleItem } from './types.js';

export interface StepContext {
  env: StepConfig;
  activity: CurrentActivity;
}

/** Build the step() env for `now` from effective config plus this agent's own schedule items. */
export function stepContext(cfg: ResolvedConfig, now: number, agentSchedule: ScheduleItem[] = []): StepContext {
  const activity = currentActivity([...cfg.scheduleItems, ...agentSchedule], now, cfg.timezone);
  return {
    activity,
    env: {
      dynamics: cfg.dynamics,
      sleepinessCfg: cfg.sleepinessCfg,
      irritationCfg: cfg.irritationCfg,
      slotRate: activity.kind === 'item' ? (activity.item.sleepinessRate ?? 0) : null,
      localHour: localHourInZone(now, cfg.timezone),
    },
  };
}
