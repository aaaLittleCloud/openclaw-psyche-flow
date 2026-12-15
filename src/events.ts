/**
 * openclaw-psyche-flow — random events.
 *
 * Events fire on a cron schedule (field order: minute hour weekday date month, all AND semantics);
 * each matching minute rolls the dice at most once (eventLastMinute is the per-minute gate); a hit
 * only records its text + duration (the model decides the emotional/sleepiness effect);
 * events sharing a non-empty exclusiveGroup have at most one firing per minute (first hit in the
 * group stops it). An effect lives until min(durationMinutes, the next roll): durationMinutes is
 * capped at one day (1440), and when a later round actually casts a die, every effect active from
 * before that round is ended at that instant (the caller's expireEvents then drops it). All
 * functions return a new state and never mutate the input.
 */
import crypto from 'node:crypto';
import { clamp, num, sanitizeInlineText } from './utils.js';
import { timeInZone } from './schedule.js';
import { normalizeEmotions, EMOTION_IDS } from './emotions.js';
import type { RandomEvent, RandomEventsConfigLike, AgentState, EmotionDelta } from './types.js';

/** Per-emotion keys that accept a one-shot delta (all non-calm ids). */
type DeltaId = keyof EmotionDelta;
const DELTA_IDS: readonly DeltaId[] = EMOTION_IDS.filter((id): id is DeltaId => id !== 'calm');

/** Sanitize an event's emotion delta: keep finite values for the 7 non-calm ids, clamp each to −1..1. */
export function sanitizeEmotionDelta(raw: unknown): EmotionDelta {
  const out: EmotionDelta = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const r = raw as Record<string, unknown>;
    for (const id of DELTA_IDS) {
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

/** 5-field value ranges: minute 0-59, hour 0-23, weekday 1-7 (1=Mon), date 1-31, month 1-12. */
const FIELD_RANGES: ReadonlyArray<readonly [number, number]> = [[0, 59], [0, 23], [1, 7], [1, 31], [1, 12]];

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
 * (`*` followed by /n, or a-b/n). Mutex rule: the weekday field and the (date/month) fields can only
 * be set on one side — when weekday is not `*`, both date and month must be `*`; date and month on
 * the same side may be set together.
 */
export function parseCron(cron: unknown): number[][] | null {
  if (typeof cron !== 'string') return null;
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  // weekday and (date/month) are mutually exclusive: when weekday is non-*, the other side must be all '*'.
  if (parts[2] !== '*' && (parts[3] !== '*' || parts[4] !== '*')) return null;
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
 * Field order: minute hour weekday(1=Mon) date month, all AND semantics.
 */
export function cronMatches(cron: unknown, now: unknown, timezone: unknown): boolean {
  const parsed = parseCron(cron);
  if (!parsed) return false;
  const t = timeInZone(now, timezone);
  const values = [
    t.minutes,
    t.hours,
    t.weekday,
    Number(t.dateISO.slice(8, 10)),
    Number(t.dateISO.slice(5, 7)),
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
 * still surviving a reload without its id churning (cooldown/dice records are keyed by id). Returns a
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
    out.push({
      id,
      name: (() => {
        const n = sanitizeInlineText(item.name, 50);
        return n !== '' ? n : id;
      })(),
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
 * Record one event's occurrence: append its active effect (text + expiry) and apply its one-shot
 * deltas directly to the agent's emotion distribution and sleepiness. Emotion deltas are added to
 * the 7 non-calm shares and renormalized (calm takes the remainder); the sleepiness delta is added
 * to the current value, both clamped to their valid ranges.
 */
function applyEvent(st: AgentState, ev: RandomEvent, to: number): void {
  st.activeEffects.push({
    eventId: ev.id,
    id: crypto.randomUUID(),
    name: ev.name,
    text: ev.text,
    endsAt: to + ev.durationMinutes * 60e3,
  });
  st.eventLastHit[ev.id] = to;

  const hasEmotionDelta = Object.keys(ev.emotionDelta ?? {}).some((k) => (ev.emotionDelta as EmotionDelta)[k as keyof EmotionDelta] !== 0);
  if (hasEmotionDelta) {
    const base = st.emotions && typeof st.emotions === 'object' ? st.emotions : {};
    const next: Record<string, number> = {};
    for (const id of EMOTION_IDS) next[id] = Number((base as Record<string, unknown>)[id]) || 0;
    for (const id of DELTA_IDS) {
      const d = (ev.emotionDelta as EmotionDelta)[id];
      if (typeof d === 'number' && Number.isFinite(d)) next[id] = Math.max(0, (next[id] ?? 0) + d);
    }
    st.emotions = normalizeEmotions(next);
    // A direct emotion change restarts the decay clock for the new distribution.
    st.updatedAt = to;
  }
  const ds = Number(ev.sleepinessDelta);
  if (Number.isFinite(ds) && ds !== 0) {
    const base = Number.isFinite(Number(st.sleepiness)) ? clamp(Number(st.sleepiness), 0, 100) : 0;
    st.sleepiness = clamp(base + ds, 0, 100);
    // Anchor after the one-shot change so it is not re-integrated from an older timestamp; never regress on a clock rollback.
    st.sleepinessAt = Math.max(to, Number.isFinite(Number(st.sleepinessAt)) ? Number(st.sleepinessAt) : to);
  }
}

/** Defensive shallow clone of agent state (copies nested containers that will be mutated, keeping rollDailyEvents pure). */
function cloneState(state: AgentState): AgentState {
  return {
    ...state,
    emotions: { ...state.emotions },
    activeEffects: state.activeEffects.map((e) => ({ ...e })),
    eventLastHit: { ...state.eventLastHit },
    eventLastMinute: { ...state.eventLastMinute },
  };
}

/**
 * Lazy trigger (advanced on state access): only when config.randomEventsEnabled.
 * minuteKey = UTC minutes since the epoch (Math.floor(to / 60000), timezone-independent, fully
 * avoiding the fragility of parsing timezone-offset strings, while naturally preventing re-roll in
 * the same minute and re-roll/suppression across timezone switches);
 * for each event: cronMatches is true AND eventLastMinute[id] ≠ minuteKey → consume that minute and
 * (when cooldown has expired) roll probability; a hit → apply the effect. A cron miss does not
 * consume the minute; eventLastMinute is written whether or not it hits.
 * Within a (non-empty) exclusiveGroup at most one fires per minute (first hit in the group stops it;
 * cooldown/miss does not block the rest).
 * Effect lifetime = min(durationMinutes (≤1 day), until the next roll): when this round casts any
 * die (a cron match that actually consumes its minute and passes cooldown, hit or miss), every
 * effect that was active before this round is ended at `to`; the caller's expireEvents then drops
 * it. Effects fired in this round are unaffected and keep their full duration. An event's text stays
 * visible until a later roll decides the next state; the one-day cap bounds how long it can persist.
 * Returns a new state (the caller saves it).
 */
export function rollDailyEvents(state: AgentState, config: RandomEventsConfigLike, now: unknown, timezone: unknown): AgentState {
  const cfg = (config && typeof config === 'object' && !Array.isArray(config)) ? config as Record<string, unknown> : {};
  const st = cloneState(state);
  const to = Number.isFinite(now as number) ? Number(now) : Date.now();
  if (cfg.randomEventsEnabled !== true) return st;
  const minuteKey = Math.floor(to / 60000);
  const events = sanitizeEvents(cfg.randomEvents);
  // Count of effects active before this round; new ones are push()ed onto the same (already cloned)
  // array, so a numeric snapshot is needed to retire only the old effects and not this round's hits.
  const priorCount = st.activeEffects.length;
  // Group member indices (in config array order); '' does not participate in exclusivity.
  const groupMembers = new Map<string, number[]>();
  for (let i = 0; i < events.length; i += 1) {
    const g = events[i].exclusiveGroup;
    if (g === '') continue;
    if (!groupMembers.has(g)) groupMembers.set(g, []);
    groupMembers.get(g)!.push(i);
  }
  const inCooldown = (ev: RandomEvent): boolean => {
    const lastHit = st.eventLastHit[ev.id];
    return Number.isFinite(lastHit) && (to - lastHit) < ev.cooldownDays * 86400e3;
  };
  /** Roll one event; returns whether it fired. A cron miss does not consume the minute. */
  let castDie = false;
  const rollOne = (ev: RandomEvent): boolean => {
    if (st.eventLastMinute[ev.id] === minuteKey) return false;
    if (!cronMatches(ev.cron, to, timezone)) return false;
    st.eventLastMinute[ev.id] = minuteKey;
    if (inCooldown(ev)) return false;
    castDie = true; // a real probability roll happened this round (hit or miss)
    if (Math.random() >= ev.probability) return false;
    applyEvent(st, ev, to);
    return true;
  };
  const doneGroups = new Set<string>();
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (ev.exclusiveGroup !== '') {
      if (doneGroups.has(ev.exclusiveGroup)) continue;
      doneGroups.add(ev.exclusiveGroup);
      const members = groupMembers.get(ev.exclusiveGroup)!;
      // Roll members in config order: cooldown/miss does not block the rest, one hit stops this group.
      for (const mi of members) {
        if (rollOne(events[mi])) break;
      }
      // Per-minute gate for the whole group: once any member has consumed this minute (cron matched,
      // whether it hit or not), mark every member consumed so a later call in the same minute cannot
      // re-roll a non-fired member. Members all share one cron (sanitizeEvents enforces it), so a
      // cron miss leaves none marked and the minute stays unconsumed.
      if (members.some((mi) => st.eventLastMinute[events[mi].id] === minuteKey)) {
        for (const mi of members) st.eventLastMinute[events[mi].id] = minuteKey;
      }
    } else {
      rollOne(ev);
    }
  }
  // "Until next roll": retire effects that were active before this round. Pull endsAt back to `to`
  // (never forward, so an effect that was already due earlier is not extended). The caller applies
  // expireEvents immediately after, which removes endsAt ≤ to. Effects created this round are kept
  // at their full endsAt and remain visible.
  if (castDie && priorCount > 0) {
    for (let i = 0; i < priorCount; i += 1) {
      const eff = st.activeEffects[i];
      if (Number.isFinite(eff.endsAt) && eff.endsAt > to) eff.endsAt = to;
    }
  }
  return st;
}

/** Expiry cleanup: filter activeEffects with endsAt≤now, return a new state. */
export function expireEvents(state: AgentState, now: unknown): AgentState {
  const st = cloneState(state);
  const to = Number.isFinite(now as number) ? Number(now) : Date.now();
  st.activeEffects = st.activeEffects.filter((e) => Number.isFinite(e.endsAt) && e.endsAt > to);
  return st;
}

/** Currently active events (expire first, then return, without mutating input): {eventId,name,text,endsAt}[]. */
export function activeEvents(state: AgentState, now: unknown): Array<{ eventId: string; name: string; text: string; endsAt: number }> {
  const to = Number.isFinite(now as number) ? Number(now) : Date.now();
  const arr = Array.isArray(state.activeEffects) ? state.activeEffects : [];
  return arr
    .filter((e) => e && typeof e === 'object' && Number.isFinite(e.endsAt) && e.endsAt > to)
    .map((e) => ({
      eventId: e.eventId ?? e.id ?? '',
      name: e.name ?? '',
      text: e.text ?? '',
      endsAt: e.endsAt,
    }));
}

/** RandomEvent is re-exported here for config.ts. */
export type { RandomEvent };
