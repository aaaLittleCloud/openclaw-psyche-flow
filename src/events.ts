/**
 * openclaw-psyche-flow — discrete-time event generator (host-side, produces PsycheInput only).
 *
 * The trigger process is a DISCRETE-TIME HAZARD model, not an ad-hoc dice roll:
 *  - the risk set at minute t is the events whose cron matches t (and whose minute
 *    was not already consumed); this is the standard person-period risk set of
 *    discrete survival analysis (Jenkins 2005; Cox 1972).
 *  - `probability` is the per-opportunity hazard h(t) = P(fire | at risk at t).
 *    Survival after n independent opportunities is S(n) = (1 − h)^n, the discrete
 *    analogue of the exponential survival law. durationMinutes is how long a
 *    produced effect stays visible, NOT a state variable of the core.
 *  - `cooldownDays` is a habituation refractory period implemented as SPONTANEOUS
 *    RECOVERY (Thompson & Spencer 1966): the hazard recovers as h·(1 − e^(−Δt/τ))
 *    rather than snapping back to full at a hard threshold.
 *  - `exclusiveGroup` is a COMPETING-RISKS set (cause-specific hazards; the sum
 *    over causes is bounded by 1). The winner is drawn proportionally to each
 *    member's recovered hazard — a biased-competition / Luce-choice form
 *    (Desimone & Duncan 1995; Luce 1959) rather than config-order priority.
 *
 * These forms are structural analogues: the mathematical shapes follow the cited
 * constructs, while all timescales and the h↔probability mapping are engineering
 * calibrations (agent minutes, not measured human hazard rates). A fired event
 * contributes only a plain PsycheInput (affectDelta / signed dose) to the core.
 *
 * Events fire on a cron schedule (standard 5-field order: minute hour day-of-month month day-of-week);
 * each matching minute consumes at most one risk opportunity (eventLastMinute is the per-minute gate).
 * An effect lives until min(durationMinutes, the next roll): durationMinutes is capped at one day
 * (1440), and when a later round actually faces a risk opportunity, every effect active from before
 * that round is ended at that instant (the caller's expireEffects then drops it). All functions
 * return a new state and never mutate the input.
 */
import crypto from 'node:crypto';
import { clamp, num, sanitizeInlineText } from './utils.js';
import { timeInZone } from './schedule.js';
import { EMOTION_IDS } from './core/index.js';
import type { RandomEvent, RandomEventsConfigLike, AgentState, EmotionDelta, ActiveEffect } from './types.js';

/** Sanitize an event's emotion delta: keep finite values for the eight Plutchik ids, clamp each to −1..1. */
export function sanitizeEmotionDelta(raw: unknown): EmotionDelta {
  const out: EmotionDelta = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const r = raw as Record<string, unknown>;
    for (const id of EMOTION_IDS) {
      const v = Number(r[id]);
      if (Number.isFinite(v)) out[id] = clamp(v, -1, 1);
    }
  }
  return out;
}

/**
 * probability parsing: an explicit finite number is clamped to 0..1; null/undefined/invalid → default 0.5.
 * (Number(null)=0, so null must be excluded explicitly, otherwise it would be misread as 0.)
 */
function probabilityOf(v: unknown): number {
  if (v === null || v === undefined) return 0.5;
  const n = Number(v);
  return Number.isFinite(n) ? clamp(n, 0, 1) : 0.5;
}

/**
 * Habituation spontaneous-recovery factor in [0,1]: 1 − e^(−Δt/τ).
 * Right after a hit (Δt=0) the response is fully suppressed (0); as Δt→∞ it
 * returns to 1. τ = cooldownDays (0 → no habituation, factor 1). This replaces
 * the old hard "cooldown window = absolute no-fire" gate with the smooth
 * recovery curve reported for habituated responses (Thompson & Spencer 1966).
 * Pure and total: any non-finite input degrades safely.
 */
export function hazardRecovery(elapsedMs: unknown, cooldownDays: unknown): number {
  const cd = Number(cooldownDays);
  const tauDays = Number.isFinite(cd) ? Math.max(0, cd) : 0;
  if (tauDays === 0) return 1;
  const dt = Number(elapsedMs);
  const elapsedDays = Number.isFinite(dt) ? Math.max(0, dt) / 86_400_000 : Infinity;
  return 1 - Math.exp(-elapsedDays / tauDays);
}

/** Standard 5-field cron ranges: minute 0-59, hour 0-23, day-of-month 1-31, month 1-12, day-of-week 1-7 (1=Mon). */
const FIELD_RANGES: ReadonlyArray<readonly [number, number]> = [[0, 59], [0, 23], [1, 31], [1, 12], [1, 7]];

/** Unified event-field defaults (sanitizeEvents missing-value fallback). */
export const DEFAULT_EVENT_VALUES = Object.freeze({ cooldownDays: 1, durationMinutes: 1440 });

/**
 * Ids that must never be used: eventLastHit/eventLastMinute are plain objects keyed by event id, and a
 * reserved key (e.g. "__proto__") would silently break the cooldown and per-minute gates. Rejected by
 * sanitizeEvents and the event tool.
 */
export const RESERVED_EVENT_IDS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Parse a cron string → array of allowed values for the 5 fields (ascending, deduped); returns null
 * on invalid syntax. Each field supports: `*` (any), single value, comma list, range a-b, step
 * (`*` followed by /n, or a-b/n). Mutex rule: day-of-week (field 5) and day-of-month (field 3) are
 * mutually exclusive — when day-of-week is not `*`, day-of-month must be `*`; month (field 4) is
 * independent and may be combined with either side.
 */
export function parseCron(cron: unknown): number[][] | null {
  if (typeof cron !== 'string') return null;
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  // day-of-week (index 4) and day-of-month (index 2) are mutually exclusive.
  if (parts[4] !== '*' && parts[2] !== '*') return null;
  const out: number[][] = [];
  for (let i = 0; i < 5; i += 1) {
    const [lo, hi] = FIELD_RANGES[i];
    const values: number[] = [];
    const seen = new Set<number>();
    for (const seg of parts[i].split(',')) {
      const s = seg.trim();
      if (s === '') return null;
      let start: number;
      let end: number;
      let step = 1;
      if (s.includes('/')) {
        const [lhs, rhs] = s.split('/');
        if (!/^\d+$/.test(rhs)) return null;
        step = Number(rhs);
        if (step < 1) return null;
        if (lhs === '*') {
          start = lo;
          end = hi;
        } else {
          const m = lhs.match(/^(\d+)-(\d+)$/);
          if (!m) return null;
          start = Number(m[1]);
          end = Number(m[2]);
        }
      } else if (s === '*') {
        start = lo;
        end = hi;
      } else if (/^\d+$/.test(s)) {
        start = Number(s);
        end = start;
      } else {
        const m = s.match(/^(\d+)-(\d+)$/);
        if (!m) return null;
        start = Number(m[1]);
        end = Number(m[2]);
      }
      if (start < lo || end > hi || start > end) return null;
      for (let v = start; v <= end; v += step) {
        if (!seen.has(v)) {
          seen.add(v);
          values.push(v);
        }
      }
    }
    if (values.length === 0) return null;
    values.sort((a, b) => a - b);
    out.push(values);
  }
  return out;
}

/**
 * Whether a cron matches now (in the given timezone; invalid cron → false).
 * Standard field order: minute hour day-of-month month day-of-week(1=Mon), all AND semantics.
 */
export function cronMatches(cron: unknown, now: unknown, timezone: unknown): boolean {
  const parsed = parseCron(cron);
  if (!parsed) return false;
  const t = timeInZone(now, timezone);
  const values = [
    t.minutes,
    t.hours,
    Number(t.dateISO.slice(8, 10)),
    Number(t.dateISO.slice(5, 7)),
    t.weekday,
  ];
  return parsed.every((allowed, i) => allowed.includes(values[i]));
}

/**
 * Normalize a cron (for validation / consistency comparison): explicit string → must be ≤100 chars
 * after trim and parseCron-valid (otherwise fall back to '* * * * *'); explicit non-string/empty
 * → '* * * * *'; absent → default '0 9 * * *'.
 */
function normalizedCron(item: unknown): string {
  const it = (item && typeof item === 'object') ? item as Record<string, unknown> : {};
  if (typeof it.cron === 'string') {
    const c = it.cron.trim();
    if (c !== '') return ([...c].length <= 100 && parseCron(c)) ? c : '* * * * *';
    return '* * * * *';
  }
  if (it.cron !== undefined && it.cron !== null) return '* * * * *';
  return '0 9 * * *';
}

/**
 * Ensure every event carries a stable id: entries already having a non-empty id are left untouched;
 * entries missing one get a deterministic id derived from name+cron+text (sha1 prefix). This lets a
 * hand-written `randomEvents` list in openclaw.json omit `id` (the schema treats it as optional) while
 * still surviving a reload without its id churning (recovery/minute records are keyed by id). Returns a
 * new array; never throws.
 */
export function ensureEventIds(raw: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(raw)) return [];
  return (raw as Array<Record<string, unknown>>).map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (id) return item;
    // name+cron+text as the seed: same-name/cron events with different text still get distinct ids.
    const seed = `${String(item.name ?? '')}|${String(item.cron ?? '')}|${String(item.text ?? '')}`;
    const hash = crypto.createHash('sha1').update(seed).digest('hex').slice(0, 12);
    return { ...item, id: `ev-${hash}` };
  });
}

/**
 * Sanitize an event array (cap 50, drop the tail beyond it): id dedup; cron decides "when to roll"
 * (default '0 9 * * *', invalid or >100 chars fall back to '* * * * *'), probability decides
 * "whether it happens" (0..1, default 0.5); cooldownDays 0..30, durationMinutes 1..1440 (default 1440, one day);
 * invalid/absent exclusiveGroup → ''.
 * Lenient handling (for disk load / migration):
 * ① members of the same non-empty group whose cron differs from the group head are dropped (order preserved);
 * ② a group probability sum >1 (tolerance 1e-9) is rescaled proportionally to 1.
 * The hard rejection on interactive save is done by validateEventGroups.
 */
export function sanitizeEvents(raw: unknown): RandomEvent[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: RandomEvent[] = [];
  for (const item of raw as Array<Record<string, unknown>>) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    if (out.length >= 50) break; // event cap 50
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id || seen.has(id) || RESERVED_EVENT_IDS.has(id)) continue;
    seen.add(id);
    // probability: explicit 0..1, null/absent/invalid 0.5
    const probability = probabilityOf(item.probability);
    const group = typeof item.exclusiveGroup === 'string' ? item.exclusiveGroup.trim() : '';
    const name = sanitizeInlineText(item.name, 50) || id;
    out.push({
      id,
      name,
      text: sanitizeInlineText(item.text, 200),
      cron: normalizedCron(item),
      probability,
      cooldownDays: num(item.cooldownDays, DEFAULT_EVENT_VALUES.cooldownDays, 0, 30),
      durationMinutes: num(item.durationMinutes, DEFAULT_EVENT_VALUES.durationMinutes, 1, 1440),
      exclusiveGroup: group === '' ? '' : [...group].slice(0, 50).join(''),
      emotionDelta: sanitizeEmotionDelta(item.emotionDelta),
      sleepinessDelta: num(item.sleepinessDelta, 0, -100, 100),
    });
  }
  // Exclusive-group cron consistency (lenient on disk load): drop members whose cron differs from the group head, order preserved.
  const groupCrons = new Map<string, string>();
  for (const ev of out) {
    if (ev.exclusiveGroup === '') continue;
    if (!groupCrons.has(ev.exclusiveGroup)) groupCrons.set(ev.exclusiveGroup, ev.cron);
  }
  const filtered = out.filter(
    (ev) => ev.exclusiveGroup === '' || ev.cron === groupCrons.get(ev.exclusiveGroup),
  );
  // Exclusive-group probability sum ≤1: rescale proportionally to 1 when exceeded (deterministic; order preserved).
  const groupSums = new Map<string, number>();
  for (const ev of filtered) {
    if (ev.exclusiveGroup === '') continue;
    groupSums.set(ev.exclusiveGroup, (groupSums.get(ev.exclusiveGroup) ?? 0) + ev.probability);
  }
  for (const [group, sum] of groupSums) {
    if (sum > 1 + 1e-9) {
      const factor = 1 / sum;
      for (const ev of filtered) {
        if (ev.exclusiveGroup === group) ev.probability *= factor;
      }
    }
  }
  return filtered;
}

interface ValidateEventEntryResult { ok: boolean; error?: string; entry?: Partial<RandomEvent>; }

/** Validate a single event entry (add requires name/text/cron; update allows partial fields). */
export function validateEventEntry(raw: unknown, partial: boolean): ValidateEventEntryResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'Entry must be an object' };
  const e = raw as Record<string, unknown>;
  const problems: string[] = [];
  const entry: Partial<RandomEvent> = {};

  if (e.id !== undefined) {
    if (typeof e.id !== 'string' || e.id.trim() === '') problems.push('id must be a non-empty string');
    else if (RESERVED_EVENT_IDS.has(e.id.trim())) problems.push(`id "${e.id.trim()}" is reserved`);
    else entry.id = e.id.trim();
  }
  if (partial && !entry.id) return { ok: false, error: 'update/remove must provide an id' };

  if (e.name !== undefined) {
    const s = typeof e.name === 'string' ? e.name.trim() : '';
    if (s === '') problems.push('Event name must not be empty');
    else if ([...s].length > 50) problems.push('Event name must be at most 50 characters');
    else entry.name = s;
  } else if (!partial) problems.push('Missing event name');

  if (e.text !== undefined) {
    const s = typeof e.text === 'string' ? e.text : '';
    if ([...s].length > 200) problems.push('Event text must be at most 200 characters');
    else entry.text = s;
  } else if (!partial) problems.push('Missing event text');

  if (e.cron !== undefined) {
    if (typeof e.cron !== 'string' || parseCron(e.cron) === null) problems.push('Invalid cron syntax (standard field order: minute hour day-of-month month day-of-week)');
    else entry.cron = e.cron.trim();
  } else if (!partial) problems.push('Missing cron');

  const rangeField = (key: string, rawValue: unknown, lo: number, hi: number): number | null => {
    const n = Number(rawValue);
    if (typeof rawValue !== 'number' || !Number.isFinite(n) || n < lo || n > hi) {
      problems.push(`${key} must be a number in ${lo}..${hi}`);
      return null;
    }
    return n;
  };

  if (e.probability !== undefined && e.probability !== null) {
    const n = rangeField('probability', e.probability, 0, 1);
    if (n !== null) entry.probability = n;
  } else if (!partial) entry.probability = 0.5;
  if (e.cooldownDays !== undefined) {
    const n = rangeField('cooldownDays', e.cooldownDays, 0, 30);
    if (n !== null) entry.cooldownDays = n;
  } else if (!partial) entry.cooldownDays = 0;
  if (e.durationMinutes !== undefined) {
    const n = rangeField('durationMinutes', e.durationMinutes, 1, 1440);
    if (n !== null) entry.durationMinutes = n;
  } else if (!partial) entry.durationMinutes = 1440;
  if (e.exclusiveGroup !== undefined) {
    const s = typeof e.exclusiveGroup === 'string' ? e.exclusiveGroup.trim() : '';
    if ([...s].length > 50) problems.push('Exclusive group name must be at most 50 characters');
    else entry.exclusiveGroup = s;
  } else if (!partial) entry.exclusiveGroup = '';

  if (e.emotionDelta !== undefined && e.emotionDelta !== null) {
    if (typeof e.emotionDelta !== 'object' || Array.isArray(e.emotionDelta)) {
      problems.push('emotionDelta must be an object');
    } else {
      const entries = Object.entries(e.emotionDelta as Record<string, unknown>);
      if (entries.length > 3) problems.push('emotionDelta must have at most 3 emotions (same limit as psyche_feel)');
      for (const [k, v] of entries) {
        if (!(EMOTION_IDS as readonly string[]).includes(k)) problems.push(`Unknown emotionDelta key "${k}"`);
        else if (typeof v !== 'number' || !Number.isFinite(v)) problems.push(`emotionDelta.${k} must be a number`);
        else if (v < -1 || v > 1) problems.push(`emotionDelta.${k} must be in -1..1`);
      }
    }
    if (problems.length === 0) entry.emotionDelta = sanitizeEmotionDelta(e.emotionDelta);
  } else if (!partial) entry.emotionDelta = {};

  if (e.sleepinessDelta !== undefined && e.sleepinessDelta !== null) {
    const n = rangeField('sleepinessDelta', e.sleepinessDelta, -100, 100);
    if (n !== null) entry.sleepinessDelta = n;
  } else if (!partial) entry.sleepinessDelta = 0;

  if (problems.length > 0) return { ok: false, error: problems.join('; ') };
  return { ok: true, entry };
}

export type EventGroupsValidation = { ok: false; error: string } | null;

/**
 * Validate exclusive groups (for interactive save):
 * ① cron consistency: any group member's cron ≠ group head's cron → {ok:false, error:'events in exclusive group "X" have inconsistent timing (cron must match)'};
 * ② probability sum (float tolerance 1e-9): any non-empty exclusiveGroup's total >1 → {ok:false, error:'exclusive group "X" probability sum Y exceeds 1'}.
 * All compliant (or non-array input) → null. Missing/invalid probability counts as default 0.5,
 * out-of-range clamped 0..1; cron comparison uses normalizedCron (same on-disk convention as sanitizeEvents).
 */
export function validateEventGroups(events: unknown): EventGroupsValidation {
  if (!Array.isArray(events)) return null;
  const groupCrons = new Map<string, string>();
  const groupSums = new Map<string, number>();
  for (const item of events as Array<Record<string, unknown>>) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    // Aligned with sanitizeEvents survival rules: entries without a valid id are dropped on sanitize, so they don't participate.
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id) continue;
    const group = typeof item.exclusiveGroup === 'string' ? item.exclusiveGroup.trim() : '';
    if (group === '') continue;
    const cron = normalizedCron(item);
    if (!groupCrons.has(group)) groupCrons.set(group, cron);
    else if (groupCrons.get(group) !== cron) {
      return { ok: false, error: `Exclusive group "${group}" has inconsistent scheduling (cron must match)` };
    }
    const prob = probabilityOf(item.probability);
    groupSums.set(group, (groupSums.get(group) ?? 0) + prob);
  }
  for (const [group, sum] of groupSums) {
    if (sum > 1 + 1e-9) {
      return { ok: false, error: `Exclusive group "${group}" probability sum ${Math.round(sum * 100) / 100} exceeds 1` };
    }
  }
  return null;
}

/**
 * One fired event, expressed as data for the single step() operator. This separates "which event fired"
 * from "how it changes state": this module owns the former, step() owns the latter. The layer that calls
 * both folds each FiredEvent into a step() input, so mood/sleepiness deltas follow exactly the same path
 * as psyche_feel and output fatigue — no parallel mutation path exists.
 */
export interface FiredEvent {
  eventId: string;
  name: string;
  text: string;
  effect: ActiveEffect;
  emotionDelta: EmotionDelta;
  sleepinessDelta: number;
}

/** Result of a roll: fired events plus the bookkeeping records to persist. */
export interface RollResult {
  fired: FiredEvent[];
  activeEffects: ActiveEffect[];
  eventLastHit: Record<string, number>;
  eventLastMinute: Record<string, number>;
}

/** Defensive clones of the mutable bookkeeping maps (keeps rollEvents pure). */
function cloneRecords(state: AgentState): { effects: ActiveEffect[]; hits: Record<string, number>; minutes: Record<string, number> } {
  return {
    effects: state.activeEffects.map((e) => ({ ...e })),
    hits: { ...state.eventLastHit },
    minutes: { ...state.eventLastMinute },
  };
}

/**
 * Lazy trigger (advanced on state access): only when config.randomEventsEnabled.
 * minuteKey = UTC minutes since the epoch (Math.floor(to / 60000), timezone-independent, fully
 * avoiding the fragility of parsing timezone-offset strings, while naturally preventing re-roll in
 * the same minute and re-roll/suppression across timezone switches);
 * for each event: cronMatches is true AND eventLastMinute[id] ≠ minuteKey → consume that minute and
 * roll against the recovered hazard h·(1−e^(−Δt/τ)); a hit → apply the effect. A cron miss does not
 * consume the minute; eventLastMinute is written for every risk opportunity.
 * Within a (non-empty) exclusiveGroup the members form one competing-risks set: at most one fires
 * per minute, chosen proportionally to each member's recovered hazard (survival if u ≥ Σh); a
 * member in recovery still competes, just with a suppressed hazard.
 * Effect lifetime = min(durationMinutes (≤1 day), until the next roll): when this round casts any
 * die (a cron match that actually consumes its minute and passes cooldown, hit or miss), every
 * effect that was active before this round is ended at `to`; the caller's expireEffects then drops
 * it. Effects fired in this round are unaffected and keep their full duration. An event's text stays
 * visible until a later roll decides the next state; the one-day cap bounds how long it can persist.
 * Returns a RollResult for the caller to translate into facade inputs; never mutates state.
 */
export function rollEvents(state: AgentState, config: RandomEventsConfigLike, now: unknown, timezone: unknown): RollResult {
  const cfg = (config && typeof config === 'object' && !Array.isArray(config)) ? config as Record<string, unknown> : {};
  const rec = cloneRecords(state);
  const to = Number.isFinite(now as number) ? Number(now) : Date.now();
  const empty: RollResult = { fired: [], activeEffects: rec.effects, eventLastHit: rec.hits, eventLastMinute: rec.minutes };
  if (cfg.randomEventsEnabled !== true) return empty;
  const minuteKey = Math.floor(to / 60000);
  const events = sanitizeEvents(cfg.randomEvents);
  const priorCount = rec.effects.length;
  const fired: FiredEvent[] = [];
  // Group member indices (in config array order); '' does not participate in exclusivity.
  const groupMembers = new Map<string, number[]>();
  for (let i = 0; i < events.length; i += 1) {
    const g = events[i].exclusiveGroup;
    if (g === '') continue;
    if (!groupMembers.has(g)) groupMembers.set(g, []);
    groupMembers.get(g)!.push(i);
  }
  /**
   * Effective hazard for one event at this opportunity:
   *   h_eff = h · (1 − e^(−Δt/τ)),  τ = cooldownDays.
   * This is habituation spontaneous recovery (Thompson & Spencer 1966): right
   * after a firing the response is suppressed, then recovers smoothly toward the
   * baseline hazard. cooldownDays=0 disables habituation (factor 1). The hard
   * "no fire inside the window" gate this replaces was not a biological law.
   */
  const effectiveHazard = (ev: RandomEvent): number => {
    const lastHit = rec.hits[ev.id];
    const elapsed = Number.isFinite(lastHit) ? to - lastHit : Infinity;
    return clamp(ev.probability * hazardRecovery(elapsed, ev.cooldownDays), 0, 1);
  };
  /** Record a hit and produce its effect + PsycheInput payload. */
  const fire = (ev: RandomEvent): void => {
    rec.hits[ev.id] = to;
    const effect: ActiveEffect = {
      eventId: ev.id, id: crypto.randomUUID(), name: ev.name, text: ev.text,
      endsAt: to + ev.durationMinutes * 60e3,
    };
    fired.push({
      eventId: ev.id, name: ev.name, text: ev.text, effect,
      emotionDelta: ev.emotionDelta ?? {}, sleepinessDelta: ev.sleepinessDelta,
    });
  };
  /** A cron match that has not consumed this minute is one risk opportunity. */
  const atRisk = (ev: RandomEvent): boolean =>
    rec.minutes[ev.id] !== minuteKey && cronMatches(ev.cron, to, timezone);

  let castDie = false;
  /** Singleton event: one Bernoulli draw at its recovered hazard. */
  const rollOne = (ev: RandomEvent): void => {
    if (!atRisk(ev)) return;
    rec.minutes[ev.id] = minuteKey;
    castDie = true;
    if (Math.random() < effectiveHazard(ev)) fire(ev);
  };
  /**
   * Competing risks: members share one opportunity; at most one cause fires.
   * The total hazard is the sum of cause-specific hazards (bounded by 1, as
   * sanitizeEvents enforces Σh≤1 per group). A uniform draw decides survival
   * (u ≥ Σh), and conditional on a firing the cause is chosen in proportion to
   * its hazard — biased competition / Luce choice, not config-array priority.
   */
  const rollGroup = (members: number[]): void => {
    const candidates = members.map((mi) => events[mi]).filter(atRisk);
    if (candidates.length === 0) return;
    for (const ev of candidates) rec.minutes[ev.id] = minuteKey;
    castDie = true;
    const hazards = candidates.map(effectiveHazard);
    const total = Math.min(1, hazards.reduce((a, b) => a + b, 0));
    let u = Math.random();
    if (u >= total) return;
    for (let k = 0; k < candidates.length; k += 1) {
      u -= hazards[k];
      if (u < 0) { fire(candidates[k]); return; }
    }
  };

  const doneGroups = new Set<string>();
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (ev.exclusiveGroup !== '') {
      if (doneGroups.has(ev.exclusiveGroup)) continue;
      doneGroups.add(ev.exclusiveGroup);
      rollGroup(groupMembers.get(ev.exclusiveGroup)!);
    } else {
      rollOne(ev);
    }
  }
  // "Until next roll": retire effects active before this round when any die was cast.
  if (castDie && priorCount > 0) {
    for (let i = 0; i < priorCount; i += 1) {
      const eff = rec.effects[i];
      if (Number.isFinite(eff.endsAt) && eff.endsAt > to) eff.endsAt = to;
    }
  }
  // Newly fired effects are appended after the retired ones; expireEffects drops the retired ones.
  for (const f of fired) rec.effects.push(f.effect);
  return { fired, activeEffects: rec.effects, eventLastHit: rec.hits, eventLastMinute: rec.minutes };
}

/** Shared expiry/shape pass: only finite effects ending after `now` survive. Pure. */
function liveEffects(effects: unknown, now: unknown): ActiveEffect[] {
  const to = Number.isFinite(now as number) ? Number(now) : Date.now();
  if (!Array.isArray(effects)) return [];
  const out: ActiveEffect[] = [];
  for (const raw of effects as Array<Record<string, unknown>>) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const endsAt = Number(raw.endsAt);
    if (!Number.isFinite(endsAt) || endsAt <= to) continue;
    const id = typeof raw.id === 'string' && raw.id !== '' ? raw.id : crypto.randomUUID();
    out.push({
      eventId: typeof raw.eventId === 'string' && raw.eventId !== '' ? raw.eventId : (typeof raw.id === 'string' ? raw.id : ''),
      id,
      name: typeof raw.name === 'string' ? raw.name : '',
      text: typeof raw.text === 'string' ? raw.text : '',
      endsAt,
    });
  }
  return out;
}

/** Expiry cleanup: filter activeEffects with endsAt≤now. Pure. */
export function expireEffects(effects: unknown, now: unknown): ActiveEffect[] {
  return liveEffects(effects, now);
}

/** Currently active events (expire first, then return, without mutating input). */
export function activeEvents(state: AgentState, now: unknown): ActiveEffect[] {
  return liveEffects(state.activeEffects, now);
}

/** RandomEvent is re-exported here for config.ts. */
export type { RandomEvent };
