/**
 * openclaw-psyche-flow — schedule model.
 *
 * Entries: weekday(1..7) and date(YYYY-MM-DD) are mutually exclusive; start/end use HH:mm.
 * start<end within a day; start>end means the entry crosses midnight (the end is treated as the next
 * day). Entries are routine context: while active they drive the signed sleepiness rate and the
 * voice/sticker output gains; those time-driven changes are settled on read from the stored timestamps.
 * Times are always millisecond timestamps; an invalid timezone falls back to the system timezone
 * (implemented via Intl.DateTimeFormat).
 */
import crypto from 'node:crypto';
import { sanitizeInlineText } from './utils.js';
import { ACTIVITY_KINDS, isActivityKind, legacyKindFor, type ActivityKind } from './bridge/activity.js';

export interface ScheduleItem {
  id: string;
  title: string;
  weekday?: number;
  date?: string;
  start: string;
  end: string;
  note: string;
  /** Behaviourally observable activity type (sleep/rest/work/exercise/meal/social/light/screen). */
  kind: ActivityKind;
  /** Cue strength / mental load in 0..1 (default 1). Scales tau modulation and zeitgeber intensity. */
  intensity?: number;
  /** Multiplier on the voice tendency score while active (0..2, default 1). */
  voiceGain?: number;
  /** Multiplier on the sticker tendency score while active (0..2, default 1). */
  stickerGain?: number;
}

const WEEKDAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86400e3;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function hhmmToMin(hhmm: unknown): number {
  const m = HHMM_RE.exec(String(hhmm ?? ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : 0;
}

function isValidDateStr(s: string): boolean {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function utcOfDateISO(iso: string): number {
  const [y, m, d] = iso.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

function dateISOOfUtc(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

/**
 * Intl.DateTimeFormat construction costs ~150-200us per instance on Node and is the dominant per-turn
 * cost here (timeInZone → isValidTimezone + formatter). Formatter instances are immutable and
 * formatToParts is safe to reuse, so cache them by
 * (variant, resolved timezone). Both caches are bounded: timezone strings come from config/tool input,
 * so an unbounded Map could otherwise grow without limit from arbitrary values.
 */
const DTF_CACHE_MAX = 32;
const dtfCache = new Map<string, Intl.DateTimeFormat>();
const tzValidCache = new Map<string, boolean>();

/** Insert with FIFO eviction when full (reconstruction is cheap; these entries are disposable). */
function cachePut<T>(map: Map<string, T>, key: string, value: T): void {
  if (map.size >= DTF_CACHE_MAX && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

/** Resolve a raw timezone to the value passed into Intl (undefined = system timezone on invalid input). */
function resolvedZone(timezone: unknown): string | undefined {
  return isValidTimezone(timezone) ? String(timezone) : undefined;
}

/** Cached formatter for one of the two field sets used below; zone '' in the key means system timezone. */
function cachedFormatter(kind: 'dateISO' | 'full', zone: string | undefined): Intl.DateTimeFormat {
  const key = `${kind}|${zone ?? ''}`;
  let dtf = dtfCache.get(key);
  if (!dtf) {
    const options: Intl.DateTimeFormatOptions = kind === 'dateISO'
      ? { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }
      : {
        timeZone: zone, weekday: 'short', year: 'numeric', month: '2-digit',
        day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
      };
    dtf = new Intl.DateTimeFormat('en-US', options);
    cachePut(dtfCache, key, dtf);
  }
  return dtf;
}

/** Calendar date YYYY-MM-DD of a moment in the given timezone (falls back to the system timezone when invalid). */
function partOf(parts: Intl.DateTimeFormatPart[], type: Intl.DateTimeFormatPartTypes): string {
  return parts.find((p) => p.type === type)?.value ?? '';
}

function dateISOInZone(ms: number, timezone: unknown): string {
  const parts = cachedFormatter('dateISO', resolvedZone(timezone)).formatToParts(new Date(ms));
  return `${partOf(parts, 'year')}-${partOf(parts, 'month')}-${partOf(parts, 'day')}`;
}

function isValidTimezone(tz: unknown): boolean {
  if (typeof tz !== 'string' || tz.trim() === '') return false;
  const cached = tzValidCache.get(tz);
  if (cached !== undefined) return cached;
  let valid = false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    valid = true;
  } catch {
    valid = false;
  }
  cachePut(tzValidCache, tz, valid);
  return valid;
}

/**
 * Sanitize an array of entries: fully validate each one and drop invalid ones; total ≤200.
 */
export function sanitizeScheduleItems(raw: unknown): ScheduleItem[] {
  if (!Array.isArray(raw)) return [];
  const out: ScheduleItem[] = [];
  for (const entry of raw) {
    // Migration: legacy entries carry a signed sleepinessRate and no kind.
    // Derive an observable activity type from it so a stored schedule still loads.
    let candidate = entry;
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const e = entry as Record<string, unknown>;
      if (!isActivityKind(e.kind)) {
        const rate = Number(e.sleepinessRate);
        candidate = {
          ...e,
          kind: legacyKindFor(e.title, Number.isFinite(rate) ? rate : 0),
        };
      }
    }
    const v = validateEntry(candidate, false);
    if (v.ok) {
      out.push(v.entry);
      if (out.length >= 200) break;
    }
  }
  return out;
}

export type ValidateEntryResult = { ok: true; entry: ScheduleItem } | { ok: false; error: string };

export interface ValidateEntryOptions {
  now?: number;
  timezone?: unknown;
}

/**
 * Validate a single entry.
 * partial=false (add): weekday/date required (one of them), title/start/end required;
 * partial=true (update/remove): id required, other fields keep existing values (cross-field issues are caught
 * by the full validation after merge).
 * opts.now (millisecond timestamp, optional): when a finite number, applies a date-range check to date entries —
 * date must be ≥ the day of `now` (today) and ≤ today +365 days (within one year ahead); out-of-range reports
 * "the date must be within today to one year ahead".
 * opts.timezone optional (falls back to the system timezone when invalid); weekday entries are not range-limited;
 * omitted opts disables the checks (backward compatible).
 * Returns {ok:true, entry} or {ok:false, error} (never throws).
 */
export function validateEntry(entry: unknown, partial = false, opts: ValidateEntryOptions = {}): ValidateEntryResult {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { ok: false, error: 'Entry must be an object' };
  }
  const e = entry as Record<string, unknown>;
  const o = (opts && typeof opts === 'object' && !Array.isArray(opts)) ? opts : {};
  const problems: string[] = [];
  const result: Partial<ScheduleItem> = {};
  const has = (k: string) => e[k] !== undefined && e[k] !== null;

  if (has('id')) {
    if (typeof e.id !== 'string' || e.id.trim() === '') problems.push('id must be a non-empty string');
    else result.id = e.id.trim();
  }
  if (partial && !result.id) return { ok: false, error: 'update/remove must provide an id' };

  if (has('title')) {
    const s = typeof e.title === 'string' ? sanitizeInlineText(e.title) : '';
    if (s === '') problems.push('Title must not be empty');
    else if ([...s].length > 100) problems.push('Title must be at most 100 characters');
    else result.title = s;
  } else if (!partial) problems.push('Missing title');

  if (has('weekday')) {
    if (!Number.isInteger(e.weekday) || (e.weekday as number) < 1 || (e.weekday as number) > 7) problems.push('weekday must be an integer in 1..7');
    else result.weekday = e.weekday as number;
  }
  if (has('date')) {
    if (typeof e.date !== 'string' || !isValidDateStr(e.date)) problems.push('date must be a valid date YYYY-MM-DD');
    else {
      result.date = e.date;
      if (Number.isFinite(o.now)) {
        const todayISO = dateISOInZone(o.now as number, o.timezone);
        const offsetDays = Math.round((utcOfDateISO(e.date) - utcOfDateISO(todayISO)) / DAY_MS);
        if (offsetDays < 0 || offsetDays > 365) problems.push('Date must be within today to one year ahead');
      }
    }
  }
  if (!partial) {
    if (result.weekday !== undefined && result.date !== undefined) problems.push('weekday and date are mutually exclusive');
    if (result.weekday === undefined && result.date === undefined) problems.push('Provide exactly one of weekday or date');
  }

  if (has('start')) {
    if (typeof e.start !== 'string' || !HHMM_RE.test(e.start)) problems.push('start must be in HH:mm format');
    else result.start = e.start;
  } else if (!partial) problems.push('Missing start');
  if (has('end')) {
    if (typeof e.end !== 'string' || !HHMM_RE.test(e.end)) problems.push('end must be in HH:mm format');
    else result.end = e.end;
  } else if (!partial) problems.push('Missing end');

  if (has('note')) {
    const s = typeof e.note === 'string' ? sanitizeInlineText(e.note) : '';
    if ([...s].length > 200) problems.push('Note must be at most 200 characters');
    else result.note = s;
  } else if (!partial) result.note = '';

  // Activity kind is mandatory on add: an observable behaviour, not an invented rate.
  if (has('kind')) {
    if (!isActivityKind(e.kind)) problems.push(`kind must be one of: ${ACTIVITY_KINDS.join(', ')}`);
    else result.kind = e.kind;
  } else if (!partial) problems.push('Missing kind');
  if (has('intensity')) {
    const n = Number(e.intensity);
    if (!Number.isFinite(n) || n < 0 || n > 1) problems.push('intensity must be in 0..1');
    else result.intensity = Math.round(n * 1000) / 1000;
  }
  for (const key of ['voiceGain', 'stickerGain'] as const) {
    if (has(key)) {
      const n = Number(e[key]);
      if (!Number.isFinite(n) || n < 0 || n > 2) problems.push(`${key} must be in 0..2`);
      else result[key] = Math.round(n * 100) / 100;
    }
  }

  if (result.start !== undefined && result.end !== undefined) {
    if (result.start === result.end) problems.push('start and end cannot be the same');
    // start > end is allowed for every entry: it means the entry crosses midnight (the end is next day).
  }

  if (problems.length > 0) return { ok: false, error: problems.join('; ') };
  return { ok: true, entry: result as ScheduleItem };
}

export type ScheduleAction = 'add' | 'update' | 'remove';

export interface ApplyScheduleResult {
  items: ScheduleItem[];
  changed: number;
  errors: string[];
  /** Ids touched by this call: new ids on add, matched ids on update/remove. Use to report back to the model. */
  ids: string[];
}

/**
 * Apply schedule changes in bulk: action ∈ add|update|remove.
 * add generates an id; update/remove match by id; entries are processed one by one and errors
 * are collected into `errors` without aborting.
 * Returns {items, changed, errors, ids} (a new array; the input is not mutated).
 */
export function applySchedule(items: unknown, action: unknown, entries: unknown): ApplyScheduleResult {
  const list: ScheduleItem[] = Array.isArray(items)
    ? (items as ScheduleItem[]).filter((it) => it && typeof it === 'object' && !Array.isArray(it))
    : [];
  const out = list.slice();
  const inputs = Array.isArray(entries) ? entries : [entries];
  let changed = 0;
  const errors: string[] = [];
  const ids: string[] = [];
  const act = String(action ?? '');
  if (!SCHED_ACTIONS.includes(act as ScheduleAction)) {
    return { items: out, changed: 0, errors: [`Unknown action: ${act}`], ids };
  }
  for (const e of inputs) {
    if (act === 'add') {
      const v = validateEntry(e, false);
      if (!v.ok) {
        errors.push(v.error);
        continue;
      }
      if (out.length >= 200) {
        errors.push('Schedule already at the 200-entry limit');
        continue;
      }
      const id = crypto.randomUUID();
      out.push({ ...v.entry, id });
      ids.push(id);
      changed += 1;
    } else if (act === 'update') {
      const v = validateEntry(e, true);
      if (!v.ok) {
        errors.push(v.error);
        continue;
      }
      const idx = out.findIndex((it) => it.id === v.entry.id);
      if (idx < 0) {
        errors.push(`No entry found with id "${v.entry.id}"`);
        continue;
      }
      const merged = { ...out[idx], ...v.entry, id: out[idx].id };
      const full = validateEntry(merged, false);
      if (!full.ok) {
        errors.push(`Failed to update "${merged.title ?? out[idx].title}": ${full.error}`);
        continue;
      }
      out[idx] = full.entry;
      ids.push(out[idx].id);
      changed += 1;
    } else {
      // remove
      const v = validateEntry(e, true);
      if (!v.ok) {
        errors.push(v.error);
        continue;
      }
      const idx = out.findIndex((it) => it.id === v.entry.id);
      if (idx < 0) {
        errors.push(`No entry found with id "${v.entry.id}"`);
        continue;
      }
      ids.push(out[idx].id);
      out.splice(idx, 1);
      changed += 1;
    }
  }
  return { items: out, changed, errors, ids };
}

const SCHED_ACTIONS: readonly ScheduleAction[] = ['add', 'update', 'remove'];

export interface TimeInZone {
  weekday: number;
  hours: number;
  minutes: number;
  hhmm: string;
  dateISO: string;
  weekdayName: string;
}

/**
 * Current time in the given timezone: {weekday 1..7, hours, minutes, hhmm, dateISO, weekdayName}.
 * Invalid timezone falls back to the system timezone; implemented with Intl.DateTimeFormat.
 */
export function timeInZone(now: unknown, timezone: unknown): TimeInZone {
  const ms = Number.isFinite(now as number) ? Number(now) : Date.now();
  const parts = cachedFormatter('full', resolvedZone(timezone)).formatToParts(new Date(ms));
  const weekday = { Sun: 7, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[partOf(parts, 'weekday')] ?? 1;
  const hours = Number(partOf(parts, 'hour')) || 0;
  const minutes = Number(partOf(parts, 'minute')) || 0;
  return {
    weekday,
    hours,
    minutes,
    hhmm: `${pad2(hours)}:${pad2(minutes)}`,
    dateISO: `${partOf(parts, 'year')}-${partOf(parts, 'month')}-${partOf(parts, 'day')}`,
    weekdayName: WEEKDAY_NAMES[weekday - 1],
  };
}

/** Local clock hour as a float, from the same cached formatter as timeInZone. */
export function localHourInZone(now: unknown, timezone: unknown): number {
  const t = timeInZone(now, timezone);
  return t.hours + t.minutes / 60;
}

/** Whether an item is in progress at moment t (minute granularity). */
function itemActiveAt(item: ScheduleItem, t: TimeInZone): boolean {
  const sm = hhmmToMin(item.start);
  const em = hhmmToMin(item.end);
  const nowMin = t.hours * 60 + t.minutes;
  const cross = em < sm;
  if (item.date) {
    if (item.date === t.dateISO) return cross ? nowMin >= sm : sm <= nowMin && nowMin < em;
    if (cross && item.date === yesterdayISO(t)) return nowMin < em;
    return false;
  }
  if (item.weekday === t.weekday) return cross ? nowMin >= sm : sm <= nowMin && nowMin < em;
  if (cross && item.weekday === yesterdayWeekday(t)) return nowMin < em;
  return false;
}

function yesterdayISO(t: TimeInZone): string {
  return dateISOOfUtc(utcOfDateISO(t.dateISO) - DAY_MS);
}

function yesterdayWeekday(t: TimeInZone): number {
  return ((t.weekday - 2 + 7) % 7) + 1;
}

export type CurrentActivity = { kind: 'item'; item: ScheduleItem } | { kind: 'free' };

/**
 * Current activity: start≤t<end (a cross-midnight sleep also counts before its end on the next day);
 * date entries apply only on their day; when several entries are active at the same time, the earliest
 * start wins. Returns {kind:'item', item} or {kind:'free'}.
 */
export function currentActivity(items: unknown, now: unknown, timezone: unknown): CurrentActivity {
  const t = timeInZone(now, timezone);
  let best: ScheduleItem | null = null;
  let bestStart = Infinity;
  const list = Array.isArray(items) ? (items as ScheduleItem[]) : [];
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    if (!itemActiveAt(item, t)) continue;
    const sm = hhmmToMin(item.start);
    if (sm < bestStart) {
      bestStart = sm;
      best = item;
    }
  }
  return best ? { kind: 'item', item: best } : { kind: 'free' };
}

interface Occurrence {
  startMs: number;
  endMs: number;
  offset: number;
}

/**
 * The "future occurrences" of an item at moment t: {startMs, endMs, offset}, where offset is the number of
 * whole days from today. A weekday item already finished today is pushed to next week (offset=7); a date item
 * disappears once it is in the past; a cross-midnight item still has an in-progress occurrence with offset=0
 * in the early hours of the next day.
 * nowCal is the "calendar-shifted current moment" (utcOfDateISO(dateISO) + minutes-of-day · 60e3), in the same
 * coordinate system as startMs/endMs, to avoid mixing timezone offsets.
 */
function occurrencesFor(item: ScheduleItem, t: TimeInZone, nowCal: number): Occurrence[] {
  const sm = hhmmToMin(item.start);
  const em = hhmmToMin(item.end);
  const cross = em < sm;
  const todayUtc = utcOfDateISO(t.dateISO);
  const occs: Occurrence[] = [];
  if (item.date) {
    const dateUtc = utcOfDateISO(item.date);
    const offset = Math.round((dateUtc - todayUtc) / DAY_MS);
    if (offset < 0 && !cross) return occs;
    const startMs = dateUtc + sm * 60e3;
    const endMs = offset < 0
      ? todayUtc + em * 60e3
      : dateUtc + em * 60e3 + (cross ? DAY_MS : 0);
    if (endMs > nowCal) occs.push({ startMs, endMs, offset: offset < 0 ? 0 : offset });
    return occs;
  }
  if (cross && item.weekday === yesterdayWeekday(t)) {
    const startMs = todayUtc - DAY_MS + sm * 60e3;
    const endMs = todayUtc + em * 60e3;
    if (endMs > nowCal) occs.push({ startMs, endMs, offset: 0 });
  }
  const delta = ((item.weekday as number) - t.weekday + 7) % 7;
  const startMs = todayUtc + delta * DAY_MS + sm * 60e3;
  const endMs = todayUtc + delta * DAY_MS + em * 60e3 + (cross ? DAY_MS : 0);
  if (delta === 0) {
    if (endMs > nowCal) occs.push({ startMs, endMs, offset: 0 });
    else occs.push({ startMs: startMs + 7 * DAY_MS, endMs: endMs + 7 * DAY_MS, offset: 7 });
  } else {
    occs.push({ startMs, endMs, offset: delta });
  }
  return occs;
}

/** Day offset relative to today → display label. */
function labelForOffset(offset: number, t: TimeInZone): string {
  if (offset === 0) return 'Today';
  if (offset === 1) return 'Tomorrow';
  if (offset === 2) return 'Day after tomorrow';
  if (offset <= 7) return WEEKDAY_NAMES[(t.weekday - 1 + offset) % 7];
  return dateISOOfUtc(utcOfDateISO(t.dateISO) + offset * DAY_MS);
}

export interface UpcomingEntry {
  label: string;
  item: ScheduleItem;
}

/**
 * Upcoming schedule: today's remainder (including in-progress) + future, sorted by start time, taking the
 * first `count` entries. Returns {label: today|tomorrow|day-after|weekday|dateISO, item}[].
 */
export function upcoming(items: unknown, now: unknown, timezone: unknown, count = 5): UpcomingEntry[] {
  const t = timeInZone(now, timezone);
  const cap = Number.isInteger(count) ? Math.max(0, count) : 5;
  const list = Array.isArray(items) ? (items as ScheduleItem[]) : [];
  const nowCal = utcOfDateISO(t.dateISO) + (t.hours * 60 + t.minutes) * 60e3;
  const occs: Array<Occurrence & { item: ScheduleItem }> = [];
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    for (const occ of occurrencesFor(item, t, nowCal)) occs.push({ ...occ, item });
  }
  occs.sort((a, b) => a.startMs - b.startMs || a.offset - b.offset);
  return occs.slice(0, cap).map((occ) => ({ label: labelForOffset(occ.offset, t), item: occ.item }));
}

/**
 * Text for a single schedule entry, e.g. a cross-midnight sleep or a same-day dinner; a non-empty note is
 * appended after a colon. `showId` appends ` (id …)` — used by the query tool so entries are editable;
 * injection and user commands keep it off to avoid leaking ids into the model prompt.
 */
export function formatItem(item: unknown, showId = false): string {
  const it = (item && typeof item === 'object') ? item as ScheduleItem : ({} as ScheduleItem);
  let s = `"${String(it.title ?? '')}" ${String(it.start ?? '')}-${String(it.end ?? '')}`;
  if (it.note) s += `: ${it.note}`;
  // Query mode exposes the editable parameters; injection keeps the short form.
  if (showId) {
    const bits: string[] = [];
    if (isActivityKind(it.kind)) bits.push(`kind ${it.kind}`);
    if (it.intensity !== undefined && Number.isFinite(it.intensity)) bits.push(`intensity ${it.intensity}`);
    if (it.voiceGain !== undefined && Number.isFinite(it.voiceGain)) bits.push(`voice ${it.voiceGain}`);
    if (it.stickerGain !== undefined && Number.isFinite(it.stickerGain)) bits.push(`sticker ${it.stickerGain}`);
    if (bits.length > 0) s += ` [${bits.join(', ')}]`;
  }
  if (showId && typeof it.id === 'string' && it.id !== '') s += ` (id ${it.id})`;
  return s;
}

/**
 * Group schedule entries by day and render text (for tools/GUI display).
 * range: today|tomorrow|week|all; today highlights the in-progress entry; empty returns a "no schedule" message.
 * `showId` is forwarded to formatItem (query tool only).
 */
export function formatScheduleText(items: unknown, range: unknown, now: unknown, timezone: unknown, showId = false): string {
  const t = timeInZone(now, timezone);
  const list = sanitizeScheduleItems(items);
  const rng = ['today', 'tomorrow', 'week', 'all'].includes(String(range)) ? String(range) : 'week';
  const current = currentActivity(list, now, timezone);
  const nowCal = utcOfDateISO(t.dateISO) + (t.hours * 60 + t.minutes) * 60e3;
  const sections: string[] = [];

  const renderDay = (offset: number, dayOccs: Array<Occurrence & { item: ScheduleItem }>): void => {
    const lines: string[] = [];
    let occs = dayOccs;
    if (offset === 0 && current.kind === 'item') {
      const idx = occs.findIndex(
        (occ) => occ.item === current.item && occ.startMs <= nowCal && nowCal < occ.endMs,
      );
      if (idx >= 0) {
        lines.push(`- In progress: ${formatItem(occs[idx].item, showId)}`);
        occs = occs.filter((_, i) => i !== idx);
      }
    }
    for (const occ of occs) lines.push(`- ${formatItem(occ.item, showId)}`);
    sections.push([`[${labelForOffset(offset, t)}]`, ...lines].join('\n'));
  };

  if (rng === 'all') {
    const dated: Array<{ offset: number; item: ScheduleItem }> = [];
    const weekly: Array<{ weekday: number; item: ScheduleItem }> = [];
    for (const item of list) {
      if (item.date) {
        const offset = Math.round((utcOfDateISO(item.date) - utcOfDateISO(t.dateISO)) / DAY_MS);
        if (offset >= 0) dated.push({ offset, item });
      } else {
        weekly.push({ weekday: item.weekday as number, item });
      }
    }
    dated.sort((a, b) => a.offset - b.offset);
    weekly.sort((a, b) => a.weekday - b.weekday);
    for (const d of dated) {
      sections.push(`[${labelForOffset(d.offset, t)}]\n- ${formatItem(d.item, showId)}`);
    }
    for (const w of weekly) {
      sections.push(`[${WEEKDAY_NAMES[w.weekday - 1]} (weekly)]\n- ${formatItem(w.item, showId)}`);
    }
  } else {
    const offsets = rng === 'today' ? [0] : rng === 'tomorrow' ? [1] : [0, 1, 2, 3, 4, 5, 6];
    for (const offset of offsets) {
      const dayOccs: Array<Occurrence & { item: ScheduleItem }> = [];
      for (const item of list) {
        for (const occ of occurrencesFor(item, t, nowCal)) {
          if (occ.offset === offset) dayOccs.push({ ...occ, item });
        }
      }
      if (dayOccs.length === 0) continue;
      dayOccs.sort((a, b) => a.startMs - b.startMs);
      renderDay(offset, dayOccs);
    }
  }

  if (sections.length === 0) return 'No schedule entries.';
  return sections.join('\n\n');
}

/** Timezone validation helper shared by config.ts / state.ts. */
export { isValidTimezone };
