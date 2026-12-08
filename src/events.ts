/**
 * openclaw-psyche-flow — random events (ported from DSH lib/events.mjs, CRON-EVENTS §1-§4).
 *
 * Events fire on a cron schedule (field order: minute hour weekday date month, all AND semantics);
 * each matching minute rolls the dice at most once (eventLastMinute is the per-minute gate); the
 * effect applies only on a hit whose cooldown has expired. Effect = emotionDeltas (emotion
 * distribution increments) + sleepinessDelta (sleepiness increment, positive = sleepier);
 * events sharing a non-empty exclusiveGroup have at most one firing per minute (first hit in the
 * group stops it); forceRoll ignores cron/probability/per-minute gate/cooldown and applies directly.
 * All functions return a new state and never mutate the input.
 */
import crypto from 'node:crypto';
import { clamp, sanitizeInlineText } from './utils.js';
import { timeInZone, isValidTimezone } from './schedule.js';
import { applyEmotionDeltas, EMOTION_IDS } from './emotions.js';
import type { RandomEvent, RandomEventsConfigLike, AgentState, ActiveEffect } from './types.js';

/** Numeric field: non-finite falls back to default, otherwise clamped to [min,max]. */
function num(v: unknown, def: number, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return clamp(n, min, max);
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
export const DEFAULT_EVENT_VALUES = Object.freeze({ cooldownDays: 1, durationMinutes: 60 });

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
 * Sanitize an event array (cap 50, drop the tail beyond it): id dedup; cron decides "when to roll"
 * (default '0 9 * * *', invalid or >100 chars fall back to '* * * * *'), probability decides
 * "whether it happens" (0..1, default 0.5); cooldownDays 0..30, durationMinutes 1..1440;
 * emotionDeltas keeps only the 8 EMOTION_IDS keys, each clamped −0.5..0.5; invalid/absent
 * exclusiveGroup → ''.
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
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const emotionDeltas: Record<string, number> = {};
    if (item.emotionDeltas && typeof item.emotionDeltas === 'object' && !Array.isArray(item.emotionDeltas)) {
      for (const [k, v] of Object.entries(item.emotionDeltas as Record<string, unknown>)) {
        if (!EMOTION_IDS.includes(k as (typeof EMOTION_IDS)[number])) continue; // keep only the 8 emotion keys
        const n = Number(v);
        if (Number.isFinite(n)) emotionDeltas[k] = clamp(n, -0.5, 0.5);
      }
    }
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
      sleepinessDelta: num(item.sleepinessDelta, 0, -50, 50),
      emotionDeltas,
      exclusiveGroup: group === '' ? '' : [...group].slice(0, 50).join(''),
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
      return { ok: false, error: `互斥组「${group}」内事件的定时不一致（cron 必须相同）` };
    }
    const prob = probabilityOf(item.probability);
    groupSums.set(group, (groupSums.get(group) ?? 0) + prob);
  }
  for (const [group, sum] of groupSums) {
    if (sum > 1 + 1e-9) {
      return { ok: false, error: `互斥组「${group}」的概率总和 ${Math.round(sum * 100) / 100} 超过 1` };
    }
  }
  return null;
}

/** Apply one event's effect to the state (sleepiness/emotions/activeEffects/eventLastHit). */
function applyEvent(st: AgentState, ev: RandomEvent, to: number): void {
  st.sleepiness = clamp(st.sleepiness + ev.sleepinessDelta, 0, 100);
  st.emotions = applyEmotionDeltas(st.emotions, ev.emotionDeltas);
  st.activeEffects.push({
    eventId: ev.id,
    id: crypto.randomUUID(),
    name: ev.name,
    text: ev.text,
    endsAt: to + ev.durationMinutes * 60e3,
  });
  st.eventLastHit[ev.id] = to;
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
 * Returns a new state (the caller saves it).
 */
export function rollDailyEvents(state: AgentState, config: RandomEventsConfigLike, now: unknown, timezone: unknown): AgentState {
  const cfg = (config && typeof config === 'object' && !Array.isArray(config)) ? config as Record<string, unknown> : {};
  const st = cloneState(state);
  const to = Number.isFinite(now as number) ? Number(now) : Date.now();
  if (cfg.randomEventsEnabled !== true) return st;
  const minuteKey = Math.floor(to / 60000);
  const events = sanitizeEvents(cfg.randomEvents);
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
  const rollOne = (ev: RandomEvent): boolean => {
    if (st.eventLastMinute[ev.id] === minuteKey) return false;
    if (!cronMatches(ev.cron, to, timezone)) return false;
    st.eventLastMinute[ev.id] = minuteKey;
    if (inCooldown(ev)) return false;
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
      // Roll members in config order: cooldown/miss does not block the rest, one hit stops this group.
      for (const mi of groupMembers.get(ev.exclusiveGroup)!) {
        if (rollOne(events[mi])) break;
      }
    } else {
      rollOne(ev);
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

/**
 * Immediate roll (panel "roll once now"): ignores cron/probability/per-minute gate/cooldown/exclusiveGroup
 * group gate, applies once directly to the specified event (eventId absent → all); writes eventLastHit
 * (cooldown marker) but not eventLastMinute (per-minute gate marker); returns a shallow copy of the
 * original state when eventId matches no event.
 */
export function forceRoll(state: AgentState, config: RandomEventsConfigLike, eventId: unknown, now: unknown): AgentState {
  const cfg = (config && typeof config === 'object' && !Array.isArray(config)) ? config as Record<string, unknown> : {};
  const st = cloneState(state);
  const to = Number.isFinite(now as number) ? Number(now) : Date.now();
  const events = sanitizeEvents(cfg.randomEvents);
  const target = eventId === undefined || eventId === null ? null : String(eventId).trim();
  for (const ev of events) {
    if (target !== null && ev.id !== target) continue;
    applyEvent(st, ev, to);
  }
  return st;
}

export interface EventPreviewRow {
  id: string;
  name: string;
  nextAt: number | null;
  probability: number;
  blockedUntil: number | null;
  exclusiveGroup: string;
}

/**
 * Preview each event's next cron trigger within the next 24 hours (panel "foreseeability").
 * events = the array after sanitizeEvents (defensively re-sanitized); state.eventLastHit drives the
 * cooldown check. In cooldown (now − eventLastHit[id] < cooldownDays days): blockedUntil = hit +
 * cooldownDays·86400e3, and nextAt is the next match after cooldown ends (no match within 24h →
 * nextAt=null, blockedUntil kept). Single pass: outer loop over the next 1440 minutes (one
 * Intl.DateTimeFormat.formatToParts call per minute), inner loop compares all events; output sorted
 * by nextAt ascending (null last), at most 20 rows.
 */
export function previewEvents(events: unknown, state: AgentState, now: unknown, timezone: unknown): EventPreviewRow[] {
  const list = sanitizeEvents(events);
  const lastHitMap = (state.eventLastHit && typeof state.eventLastHit === 'object') ? state.eventLastHit : {};
  const to = Number.isFinite(now as number) ? Number(now) : Date.now();
  const minuteBase = Math.floor(to / 60000) * 60000;
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: isValidTimezone(timezone) ? String(timezone) : undefined,
    weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const weekdayMap: Record<string, number> = { Sun: 7, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const entries = list.map((ev) => {
    const parsed = parseCron(ev.cron);
    let blockedUntil: number | null = null;
    const lastHit = Number(lastHitMap[ev.id]);
    if (parsed && Number.isFinite(lastHit) && (to - lastHit) < ev.cooldownDays * 86400e3) {
      blockedUntil = lastHit + ev.cooldownDays * 86400e3;
    }
    return { ev, parsed, blockedUntil, nextAt: null as number | null };
  });
  const pending = new Set(entries.map((_, i) => i).filter((i) => entries[i].parsed));
  // Single pass: 1440 minutes, one formatToParts per minute.
  for (let m = 1; m <= 1440 && pending.size > 0; m += 1) {
    const ts = minuteBase + m * 60000;
    const parts = dtf.formatToParts(new Date(ts));
    const get = (type: Intl.DateTimeFormatPartTypes): string => {
      const p = parts.find((x) => x.type === type);
      return p ? p.value : '';
    };
    const vals = [
      Number(get('minute')),
      Number(get('hour')),
      weekdayMap[get('weekday')] ?? 1,
      Number(get('day')),
      Number(get('month')),
    ];
    for (const idx of [...pending]) {
      const entry = entries[idx];
      if (entry.blockedUntil !== null && ts < entry.blockedUntil) continue;
      if (entry.parsed!.every((allowed, i) => allowed.includes(vals[i]))) {
        entry.nextAt = ts;
        pending.delete(idx);
      }
    }
  }
  const rows: EventPreviewRow[] = entries.map((entry) => ({
    id: entry.ev.id,
    name: entry.ev.name,
    nextAt: entry.nextAt,
    probability: entry.ev.probability,
    blockedUntil: entry.blockedUntil,
    exclusiveGroup: entry.ev.exclusiveGroup,
  }));
  rows.sort((a, b) => (a.nextAt ?? Infinity) - (b.nextAt ?? Infinity));
  return rows.slice(0, 20);
}

/** Exports for tests (same-name semantics as DSH). */
export type { ActiveEffect, RandomEvent };
