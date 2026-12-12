/**
 * openclaw-psyche-flow — schedule model (ported from the DSH lib/schedule.mjs, CONTRACT §4/§5).
 *
 * Entries: weekday(1..7) and date(YYYY-MM-DD) are mutually exclusive; start/end use HH:mm,
 * start<end (sleep may cross midnight with start>end, and the end after midnight is treated as
 * the next day); type ∈ normal|sleep|rest|work|sport|social|leisure.
 * Times are always millisecond timestamps; an invalid timezone falls back to the system timezone
 * (implemented via Intl.DateTimeFormat).
 */
import crypto from 'node:crypto';
import { sanitizeInlineText } from './utils.js';
import { TYPE_LABELS } from './prompts.js';

export type ScheduleType = 'normal' | 'sleep' | 'rest' | 'work' | 'sport' | 'social' | 'leisure';

export interface ScheduleItem {
  id: string;
  title: string;
  weekday?: number;
  date?: string;
  start: string;
  end: string;
  type: ScheduleType;
  note: string;
}

const WEEKDAY_NAMES = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const TYPES: ScheduleType[] = ['normal', 'sleep', 'rest', 'work', 'sport', 'social', 'leisure'];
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

/** Calendar date YYYY-MM-DD of a moment in the given timezone (falls back to the system timezone when invalid). */
function dateISOInZone(ms: number, timezone: unknown): string {
  const tz = isValidTimezone(timezone) ? String(timezone) : undefined;
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const parts = dtf.formatToParts(new Date(ms));
  const part = (type: Intl.DateTimeFormatPartTypes) => {
    const p = parts.find((x) => x.type === type);
    return p ? p.value : '';
  };
  return `${part('year')}-${part('month')}-${part('day')}`;
}

function isValidTimezone(tz: unknown): boolean {
  if (typeof tz !== 'string' || tz.trim() === '') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Sanitize an array of entries: fully validate each one and drop invalid ones; total ≤200.
 */
export function sanitizeScheduleItems(raw: unknown): ScheduleItem[] {
  if (!Array.isArray(raw)) return [];
  const out: ScheduleItem[] = [];
  for (const entry of raw) {
    // Backward-compatible load: entries without `type` default to 'normal' (older data / hand-written config),
    // so enforcing `type` only affects new tool adds, not previously stored schedules.
    const normalized = (entry && typeof entry === 'object' && !Array.isArray(entry) && (entry as Record<string, unknown>).type === undefined)
      ? { ...(entry as Record<string, unknown>), type: 'normal' }
      : entry;
    const v = validateEntry(normalized, false);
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
 * partial=false (add): weekday/date required (one of them), title/start/end required, type defaults to normal;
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
    return { ok: false, error: '条目必须是对象' };
  }
  const e = entry as Record<string, unknown>;
  const o = (opts && typeof opts === 'object' && !Array.isArray(opts)) ? opts : {};
  const problems: string[] = [];
  const result: Partial<ScheduleItem> = {};
  const has = (k: string) => e[k] !== undefined && e[k] !== null;

  if (has('id')) {
    if (typeof e.id !== 'string' || e.id.trim() === '') problems.push('id 必须是非空字符串');
    else result.id = e.id.trim();
  }
  if (partial && !result.id) return { ok: false, error: 'update/remove 必须提供 id' };

  if (has('title')) {
    const s = typeof e.title === 'string' ? sanitizeInlineText(e.title) : '';
    if (s === '') problems.push('标题不能为空');
    else if ([...s].length > 100) problems.push('标题不能超过 100 字');
    else result.title = s;
  } else if (!partial) problems.push('缺少标题');

  if (has('weekday')) {
    if (!Number.isInteger(e.weekday) || (e.weekday as number) < 1 || (e.weekday as number) > 7) problems.push('weekday 必须是 1..7 的整数');
    else result.weekday = e.weekday as number;
  }
  if (has('date')) {
    if (typeof e.date !== 'string' || !isValidDateStr(e.date)) problems.push('date 必须是合法日期 YYYY-MM-DD');
    else {
      result.date = e.date;
      if (Number.isFinite(o.now)) {
        const todayISO = dateISOInZone(o.now as number, o.timezone);
        const offsetDays = Math.round((utcOfDateISO(e.date) - utcOfDateISO(todayISO)) / DAY_MS);
        if (offsetDays < 0 || offsetDays > 365) problems.push('日期必须在今天到未来一年内');
      }
    }
  }
  if (!partial) {
    if (result.weekday !== undefined && result.date !== undefined) problems.push('weekday 与 date 只能二选一');
    if (result.weekday === undefined && result.date === undefined) problems.push('weekday 与 date 必须二选一');
  }

  if (has('start')) {
    if (typeof e.start !== 'string' || !HHMM_RE.test(e.start)) problems.push('start 必须是 HH:mm 格式');
    else result.start = e.start;
  } else if (!partial) problems.push('缺少 start');
  if (has('end')) {
    if (typeof e.end !== 'string' || !HHMM_RE.test(e.end)) problems.push('end 必须是 HH:mm 格式');
    else result.end = e.end;
  } else if (!partial) problems.push('缺少 end');

  if (has('type')) {
    if (!TYPES.includes(e.type as ScheduleType)) problems.push('type 必须是 normal/sleep/rest/work/sport/social/leisure 之一');
    else result.type = e.type as ScheduleType;
  } else if (!partial) problems.push('缺少 type（日程类型，决定困倦速率：normal/sleep/rest/work/sport/social/leisure）');

  if (has('note')) {
    const s = typeof e.note === 'string' ? sanitizeInlineText(e.note) : '';
    if ([...s].length > 200) problems.push('备注不能超过 200 字');
    else result.note = s;
  } else if (!partial) result.note = '';

  if (result.start !== undefined && result.end !== undefined && result.type !== undefined) {
    if (result.start === result.end) problems.push('start 与 end 不能相同');
    else if (result.start > result.end && result.type !== 'sleep') problems.push('start 必须早于 end（仅睡眠条目允许跨天）');
  }

  if (problems.length > 0) return { ok: false, error: problems.join('；') };
  return { ok: true, entry: result as ScheduleItem };
}

export type ScheduleAction = 'add' | 'update' | 'remove';

export interface ApplyScheduleResult {
  items: ScheduleItem[];
  changed: number;
  errors: string[];
}

/**
 * Apply schedule changes in bulk: action ∈ add|update|remove.
 * add generates an id; update/remove match by id; entries are processed one by one and errors
 * are collected into `errors` without aborting.
 * Returns {items, changed, errors} (a new array; the input is not mutated).
 */
export function applySchedule(items: unknown, action: unknown, entries: unknown): ApplyScheduleResult {
  const list: ScheduleItem[] = Array.isArray(items)
    ? (items as ScheduleItem[]).filter((it) => it && typeof it === 'object' && !Array.isArray(it))
    : [];
  const out = list.slice();
  const inputs = Array.isArray(entries) ? entries : [entries];
  let changed = 0;
  const errors: string[] = [];
  const act = String(action ?? '');
  if (!TYPES_SCHED_ACTIONS.includes(act)) {
    return { items: out, changed: 0, errors: [`未知操作：${act}`] };
  }
  for (const e of inputs) {
    if (act === 'add') {
      const v = validateEntry(e, false);
      if (!v.ok) {
        errors.push(v.error);
        continue;
      }
      if (out.length >= 200) {
        errors.push('日程条目已达上限 200 条');
        continue;
      }
      out.push({ ...v.entry, id: crypto.randomUUID() });
      changed += 1;
    } else if (act === 'update') {
      const v = validateEntry(e, true);
      if (!v.ok) {
        errors.push(v.error);
        continue;
      }
      const idx = out.findIndex((it) => it.id === v.entry.id);
      if (idx < 0) {
        errors.push(`未找到 id 为「${v.entry.id}」的条目`);
        continue;
      }
      const merged = { ...out[idx], ...v.entry, id: out[idx].id };
      const full = validateEntry(merged, false);
      if (!full.ok) {
        errors.push(`更新「${merged.title ?? out[idx].title}」失败：${full.error}`);
        continue;
      }
      out[idx] = full.entry;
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
        errors.push(`未找到 id 为「${v.entry.id}」的条目`);
        continue;
      }
      out.splice(idx, 1);
      changed += 1;
    }
  }
  return { items: out, changed, errors };
}

const TYPES_SCHED_ACTIONS: string[] = ['add', 'update', 'remove'];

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
  const tz = isValidTimezone(timezone) ? String(timezone) : undefined;
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts = dtf.formatToParts(new Date(ms));
  const part = (type: Intl.DateTimeFormatPartTypes) => {
    const p = parts.find((x) => x.type === type);
    return p ? p.value : '';
  };
  const weekday = { Sun: 7, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[part('weekday')] ?? 1;
  const hours = Number(part('hour')) || 0;
  const minutes = Number(part('minute')) || 0;
  return {
    weekday,
    hours,
    minutes,
    hhmm: `${pad2(hours)}:${pad2(minutes)}`,
    dateISO: `${part('year')}-${part('month')}-${part('day')}`,
    weekdayName: WEEKDAY_NAMES[weekday - 1],
  };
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

export interface TodayItem extends ScheduleItem {
  active: boolean;
}

export interface TodayView {
  dateISO: string;
  weekdayName: string;
  items: TodayItem[];
}

/**
 * Today view: {dateISO, weekdayName, items:[{...item, active}]}.
 * Collects entries effective today: date===today or weekday===today's weekday (1-7);
 * also includes cross-midnight sleep that started yesterday and is still in progress before its end
 * today (consistent with currentActivity semantics).
 * Sorted by start ascending; active = currently in progress (start≤t<end, including cross-midnight sleep
 * before its end on the next day).
 * Pure function: does not mutate its input.
 */
export function todayItems(items: unknown, now: unknown, timezone: unknown): TodayView {
  const t = timeInZone(now, timezone);
  const list = sanitizeScheduleItems(items);
  const nowMin = t.hours * 60 + t.minutes;
  const collected: ScheduleItem[] = [];
  for (const item of list) {
    if (item.date) {
      if (item.date === t.dateISO) collected.push(item);
      else if (
        hhmmToMin(item.end) < hhmmToMin(item.start)
        && item.date === yesterdayISO(t)
        && nowMin < hhmmToMin(item.end)
      ) collected.push(item);
      continue;
    }
    if (item.weekday === t.weekday) collected.push(item);
    else if (
      hhmmToMin(item.end) < hhmmToMin(item.start)
      && item.weekday === yesterdayWeekday(t)
      && nowMin < hhmmToMin(item.end)
    ) collected.push(item);
  }
  const out = collected
    .map((item) => ({ ...item, active: itemActiveAt(item, t) }))
    .sort((a, b) => hhmmToMin(a.start) - hhmmToMin(b.start));
  return { dateISO: t.dateISO, weekdayName: t.weekdayName, items: out };
}

interface Occurrence {
  startMs: number;
  endMs: number;
  offset: number;
}

/**
 * The "future occurrences" of an item at moment t: {startMs, endMs, offset}, where offset is the number of
 * whole days from today. A weekday item already finished today is pushed to next week (offset=7); a date item
 * disappears once it is in the past; a cross-midnight sleep still has an in-progress occurrence with offset=0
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
    if (offset > 0) {
      occs.push({ startMs: dateUtc + sm * 60e3, endMs: dateUtc + em * 60e3 + (cross ? DAY_MS : 0), offset });
    } else if (offset === 0) {
      const startMs = dateUtc + sm * 60e3;
      const endMs = dateUtc + em * 60e3 + (cross ? DAY_MS : 0);
      if (endMs > nowCal) occs.push({ startMs, endMs, offset: 0 });
    } else if (cross) {
      const startMs = dateUtc + sm * 60e3;
      const endMs = todayUtc + em * 60e3;
      if (endMs > nowCal) occs.push({ startMs, endMs, offset: 0 });
    }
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
  if (offset === 0) return '今天';
  if (offset === 1) return '明天';
  if (offset === 2) return '后天';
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

/** Display label for a type: typeNames mapping wins, then the built-in Chinese mapping, then the raw type value. */
function typeLabel(type: string, typeNames: unknown): string {
  if (typeNames && typeof typeNames === 'object' && !Array.isArray(typeNames)) {
    const custom = (typeNames as Record<string, unknown>)[type];
    if (typeof custom === 'string' && custom.trim() !== '') return custom.trim();
  }
  return TYPE_LABELS[type] ?? type;
}

/**
 * Text for a single schedule entry, e.g. a cross-midnight sleep or a same-day dinner; a non-empty note is
 * appended after a colon; a non-normal type appends a parenthesized label (typeNames={id:name} overrides,
 * falling back to the built-in Chinese mapping).
 */
export function formatItem(item: unknown, typeNames?: unknown): string {
  const it = (item && typeof item === 'object') ? item as ScheduleItem : ({} as ScheduleItem);
  let s = `「${String(it.title ?? '')}」${String(it.start ?? '')}–${String(it.end ?? '')}`;
  if (it.type && it.type !== 'normal') s += `（${typeLabel(it.type, typeNames)}）`;
  if (it.note) s += `：${it.note}`;
  return s;
}

/**
 * Group schedule entries by day and render text (for tools/GUI display).
 * range: today|tomorrow|week|all; today highlights the in-progress entry; empty returns a "no schedule" message.
 * typeNames is an optional {id:name} mapping passed through to formatItem for type labels.
 */
export function formatScheduleText(items: unknown, range: unknown, now: unknown, timezone: unknown, typeNames?: unknown): string {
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
        lines.push(`- 正在进行：${formatItem(occs[idx].item, typeNames)}`);
        occs = occs.filter((_, i) => i !== idx);
      }
    }
    for (const occ of occs) lines.push(`- ${formatItem(occ.item, typeNames)}`);
    sections.push([`【${labelForOffset(offset, t)}】`, ...lines].join('\n'));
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
      sections.push(`【${labelForOffset(d.offset, t)}】\n- ${formatItem(d.item, typeNames)}`);
    }
    for (const w of weekly) {
      sections.push(`【${WEEKDAY_NAMES[w.weekday - 1]}（每周）】\n- ${formatItem(w.item, typeNames)}`);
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

  if (sections.length === 0) return '暂无日程安排。';
  return sections.join('\n\n');
}

/** Timezone helpers reused by energy.ts / events.ts (kept as a single implementation). */
export { isValidTimezone, hhmmToMin, utcOfDateISO, dateISOOfUtc };
