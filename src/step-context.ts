/**
 * Shared per-turn context.
 *
 * The state advance lives entirely in the bridge facade. This module keeps ONLY
 * the two host concepts the facade needs — local clock hour (timezone) and the
 * active schedule slot, translated into a lawful ActivityPlan. No physiological
 * rate is computed here: the model declares an observable activity, the bridge
 * owns every coefficient.
 */
import type { ResolvedConfig } from './config.js';
import { currentActivity, localHourInZone, type CurrentActivity } from './schedule.js';
import { activityPlan, isCueOnset, type ActivityPlan } from './bridge/activity.js';
import type { ScheduleItem } from './types.js';

export interface TurnContext {
  localHour: number;
  activity: CurrentActivity;
  /** Lawful mapping of the active slot; null when free time. */
  plan: ActivityPlan | null;
  /** True when an entraining slot has just started, so its cue should fire once. */
  cueOnset: boolean;
  /** Stable identity of the active slot, used as the once-per-day cue ledger key. */
  cueKey: string | null;
}

/** Build the facade context for `now` from effective config plus this agent's schedule. */
export function stepContext(cfg: ResolvedConfig, now: number, agentSchedule: ScheduleItem[] = []): TurnContext {
  const activity = currentActivity([...cfg.scheduleItems, ...agentSchedule], now, cfg.timezone);
  const localHour = localHourInZone(now, cfg.timezone);
  if (activity.kind === 'free') {
    return { activity, plan: null, cueOnset: false, cueKey: null, localHour };
  }
  const item: ScheduleItem = activity.item;
  const plan = activityPlan(item.kind, item.intensity);
  const cueOnset = plan.zeitgeber !== null && isCueOnset(item.start, localHour);
  return { activity, plan, cueOnset, cueKey: item.id || null, localHour };
}
