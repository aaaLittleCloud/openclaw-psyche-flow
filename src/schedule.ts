/**
 * openclaw-psyche-flow — 日程模型（移植自 DSH 版 lib/schedule.mjs，CONTRACT §4/§5）。
 *
 * 条目：weekday(1..7) 与 date(YYYY-MM-DD) 二选一；start/end 为 HH:mm，
 * start<end（sleep 允许跨天 start>end，跨零点视作次日结束）；type ∈ normal|sleep|rest|work|sport|social|leisure。
 * 时间一律毫秒时间戳；timezone 非法回退系统时区（Intl.DateTimeFormat 实现）。
 */
import crypto from 'node:crypto';
import { sanitizeInlineText } from './utils.js';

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
/** 类型内置中文标签（SCHEDULE-TYPES §3；typeNames 参数可覆盖）。 */
const TYPE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  normal: '其他', sleep: '睡眠', rest: '休息', work: '工作', sport: '运动', social: '社交', leisure: '娱乐',
});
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

/** 某时刻在指定时区（非法回退系统时区）的日历日期 YYYY-MM-DD。 */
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
 * 清洗条目数组：逐条全量校验，非法丢弃；总数 ≤200。
 */
export function sanitizeScheduleItems(raw: unknown): ScheduleItem[] {
  if (!Array.isArray(raw)) return [];
  const out: ScheduleItem[] = [];
  for (const entry of raw) {
    const v = validateEntry(entry, false);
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
 * 校验单个条目。
 * partial=false（add）：weekday/date 必选一、title/start/end 必填、type 缺省 normal；
 * partial=true（update/remove）：id 必填、其余缺省保留（跨字段问题由合并后全量校验兜底）。
 * opts.now（毫秒时间戳，可选）：有限数时对 date 条目做日期范围校验——date 必须
 * ≥ now 所在日（今天）且 ≤ 今天 +365 天（未来一年内），超范围报「日期必须在今天到未来一年内」；
 * opts.timezone 可选（非法回退系统时区）；weekday 条目不受范围限制；opts 缺省不启用（向后兼容）。
 * 返回 {ok:true, entry} 或 {ok:false, error}（绝不 throw）。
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
  } else if (!partial) result.type = 'normal';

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
 * 批量应用日程变更：action ∈ add|update|remove。
 * add 生成 id；update/remove 按 id；逐条处理，错误进 errors 不中断；
 * 返回 {items, changed, errors}（新数组，不修改入参）。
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
 * 当前时区时间：{weekday 1..7, hours, minutes, hhmm, dateISO, weekdayName}。
 * timezone 非法回退系统时区；用 Intl.DateTimeFormat 实现。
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

/** 条目在 t 时刻（分钟粒度）是否处于进行中。 */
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
 * 当前活动：start≤t<end（跨天睡眠在次日 end 前也算）；date 条目仅当天；
 * 同一时刻多个条目取 start 最早的。返回 {kind:'item', item} 或 {kind:'free'}。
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
 * 今日视图：{dateISO, weekdayName, items:[{...item, active}]}。
 * 收集今天生效的条目：date===今天 或 weekday===今天的星期（1-7）；
 * 另含昨日开始、今天 end 前仍在进行的跨天睡眠（与 currentActivity 语义一致）。
 * 按 start 升序排序；active = 现在正在进行中（start≤t<end，含跨天睡眠在次日 end 前）。
 * 纯函数：不修改入参。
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
 * 某条目在 t 时刻的"未来出现"列表：{startMs, endMs, offset}，offset 为距今天的整日数。
 * 今天已结束的 weekday 条目推到下周（offset=7）；date 条目过去即消失；
 * 跨天睡眠在次日凌晨仍有 offset=0 的进行中出现。
 * nowCal 为"日历平移后的当前时刻"（utcOfDateISO(dateISO) + 当天分钟数·60e3），
 * 与 startMs/endMs 同坐标系，避免混用时区偏移。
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

/** 相对今天的日偏移 → 展示标签。 */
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
 * 未来安排：今天剩余（含进行中）+未来，按开始时间排序，取前 count 条。
 * 返回 {label: 今天|明天|后天|周X|dateISO, item}[]。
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

/** 类型展示标签：typeNames 映射优先，缺省内置中文映射，再兜底 type 原值。 */
function typeLabel(type: string, typeNames: unknown): string {
  if (typeNames && typeof typeNames === 'object' && !Array.isArray(typeNames)) {
    const custom = (typeNames as Record<string, unknown>)[type];
    if (typeof custom === 'string' && custom.trim() !== '') return custom.trim();
  }
  return TYPE_LABELS[type] ?? type;
}

/**
 * 单条日程文本：跨天「睡觉」23:30–07:30（睡眠）；不跨天「晚饭」18:30–19:00；
 * note 非空追加「：备注」；type 非 normal 追加括号标签（typeNames={id:name} 可覆盖，缺省内置中文映射）。
 */
export function formatItem(item: unknown, typeNames?: unknown): string {
  const it = (item && typeof item === 'object') ? item as ScheduleItem : ({} as ScheduleItem);
  let s = `「${String(it.title ?? '')}」${String(it.start ?? '')}–${String(it.end ?? '')}`;
  if (it.type && it.type !== 'normal') s += `（${typeLabel(it.type, typeNames)}）`;
  if (it.note) s += `：${it.note}`;
  return s;
}

/**
 * 按天分组输出日程文本（工具/GUI 展示）。
 * range: today|tomorrow|week|all；today 高亮「正在进行：…」；空返回「暂无日程安排。」。
 * typeNames 可选 {id:name}，透传给 formatItem 的类型标签映射。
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

/** 供 energy.ts / events.ts 复用的时区工具（保持单一实现）。 */
export { isValidTimezone, hhmmToMin, utcOfDateISO, dateISOOfUtc };
